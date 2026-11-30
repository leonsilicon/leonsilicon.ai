package grokrelay

// A Slack Socket Mode connection: how the Grok Bot Slack app's button clicks and form submissions
// reach slack22grokbot, which has no public address. Slack hands out a WebSocket URL for the app's
// app-level token (apps.connections.open); each interaction arrives as an envelope that must be
// acknowledged within 3 seconds, with the answer a form submission may carry.

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"sync"
	"time"

	"golang.org/x/net/websocket"
)

const (
	// socketQuiet: a connection that delivers nothing for this long is replaced. Slack's own pings
	// don't count, and it asks for a reconnect every few hours anyway.
	socketQuiet = 10 * time.Minute
	socketRetry = 5 * time.Second
	socketMax   = 2 * time.Minute
)

// socketEnvelope is one Socket Mode message.
type socketEnvelope struct {
	EnvelopeID string          `json:"envelope_id"`
	Type       string          `json:"type"`
	Reason     string          `json:"reason"`
	Payload    json.RawMessage `json:"payload"`
}

// socketConn is the part of a WebSocket connection Socket Mode uses, so tests can stand in for it.
type socketConn interface {
	receive() (string, error)
	send(text string) error
	close() error
}

type wsConn struct{ conn *websocket.Conn }

func (c *wsConn) receive() (string, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(socketQuiet))
	var text string
	err := websocket.Message.Receive(c.conn, &text)
	return text, err
}

func (c *wsConn) send(text string) error { return websocket.Message.Send(c.conn, text) }
func (c *wsConn) close() error           { return c.conn.Close() }

func dialSocket(ctx context.Context, url string) (socketConn, error) {
	config, err := websocket.NewConfig(url, "https://slack.com")
	if err != nil {
		return nil, err
	}
	config.Dialer = &net.Dialer{Timeout: 20 * time.Second, KeepAlive: 30 * time.Second}
	conn, err := config.DialContext(ctx)
	if err != nil {
		return nil, err
	}
	return &wsConn{conn: conn}, nil
}

// socketHandler handles one interactive envelope. It must call ack exactly once, within 3 seconds,
// with nil or the response a form submission gives Slack.
type socketHandler func(ctx context.Context, payload json.RawMessage, ack func(response any))

// socketMode keeps one Socket Mode connection open, and opens another when it ends.
type socketMode struct {
	open   func(ctx context.Context) (string, error)
	dial   func(ctx context.Context, url string) (socketConn, error)
	handle socketHandler
	log    logFunc
	// state is "connecting", "connected" or why the last connection failed, for the status.
	mu    sync.Mutex
	state string
}

func (s *socketMode) status() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *socketMode) setState(state string) {
	s.mu.Lock()
	s.state = state
	s.mu.Unlock()
}

// run connects until ctx ends, waiting longer after each failure in a row.
func (s *socketMode) run(ctx context.Context) {
	wait := socketRetry
	for ctx.Err() == nil {
		s.setState("connecting")
		connected, err := s.connect(ctx)
		if ctx.Err() != nil {
			return
		}
		if connected {
			wait = socketRetry
		}
		if err != nil {
			s.setState(err.Error())
			s.log("slack22grokbot_socket_error", map[string]any{"message": err.Error()})
		}
		if !sleep(ctx, wait) {
			return
		}
		wait = min(wait*2, socketMax)
	}
}

// connect runs one connection to its end. connected says Slack said hello on it.
func (s *socketMode) connect(ctx context.Context) (connected bool, err error) {
	url, err := s.open(ctx)
	if err != nil {
		return false, err
	}
	conn, err := s.dial(ctx, url)
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = conn.close() })
	defer stop()
	defer conn.close()
	var writing sync.Mutex
	var handlers sync.WaitGroup
	defer handlers.Wait()
	for {
		text, err := conn.receive()
		if err != nil {
			if ctx.Err() != nil {
				return connected, nil
			}
			return connected, err
		}
		var envelope socketEnvelope
		if json.Unmarshal([]byte(text), &envelope) != nil {
			continue
		}
		switch envelope.Type {
		case "hello":
			connected = true
			s.setState("connected")
			continue
		case "disconnect":
			// Slack is about to close this connection (a refresh, or a deploy on its side).
			return connected, nil
		}
		if envelope.EnvelopeID == "" {
			continue
		}
		var once sync.Once
		ack := func(response any) {
			once.Do(func() {
				message := map[string]any{"envelope_id": envelope.EnvelopeID}
				if response != nil {
					message["payload"] = response
				}
				data, _ := json.Marshal(message)
				writing.Lock()
				defer writing.Unlock()
				if err := conn.send(string(data)); err != nil {
					s.log("slack22grokbot_socket_ack_error", map[string]any{"message": err.Error()})
				}
			})
		}
		if envelope.Type != "interactive" {
			// Events and commands aren't subscribed; acknowledge whatever comes so Slack doesn't retry.
			ack(nil)
			continue
		}
		handlers.Go(func() {
			defer ack(nil)
			s.handle(ctx, envelope.Payload, ack)
		})
	}
}

// errNoSocket says the app-level token can't open a connection.
var errNoSocket = errors.New("Slack gave no Socket Mode URL")
