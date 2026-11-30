package grokrelay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/leonsilicon/leonsilicon.ai/apps/beeperd/internal/handoff"
	"github.com/leonsilicon/leonsilicon.ai/apps/beeperd/internal/linearmeta"
)

// httpDoer is the part of *http.Client the relay uses, so tests can stand in for the network.
type httpDoer interface {
	Do(request *http.Request) (*http.Response, error)
}

// bridgeTimeout bounds one call to slack-puppet or the Grok Bot admin service.
const bridgeTimeout = 45 * time.Second

// httpServices reaches slack-puppet (the task threads) and the Grok Bot admin service (the roster)
// over HTTPS, each with its own bearer token.
type httpServices struct {
	client      httpDoer
	slack       string
	slackToken  string
	roster      string
	rosterToken string
}

// newBridgeServices reads the four settings the bridge can't run without from slack22grokbot.env,
// and LINEAR_ISSUE_METADATA_TOKEN, without which no task bot is ever deleted (its issue's status
// can't be read).
func newBridgeServices(env map[string]string, client httpDoer) (bridgeServices, error) {
	services := &httpServices{client: client}
	for _, setting := range []struct {
		key  string
		into *string
	}{
		{"SLACK_AS_LEON_PUBLIC_ORIGIN", &services.slack},
		{"SLACK_AS_LEON_MCP_TOKEN", &services.slackToken},
		{"GROK_BOT_ROSTER_PUBLIC_ORIGIN", &services.roster},
		{"GROK_BOT_ROSTER_MCP_TOKEN", &services.rosterToken},
	} {
		if *setting.into = handoff.TrimSpace(env[setting.key]); *setting.into == "" {
			return bridgeServices{}, errors.New("slack22grokbot needs " + setting.key)
		}
	}
	found := bridgeServices{slack: services, roster: services}
	if token := handoff.TrimSpace(env["LINEAR_ISSUE_METADATA_TOKEN"]); token != "" {
		found.issues = &linearIssues{client: client, url: linearmeta.SnapshotURL, token: token, now: time.Now}
	}
	return found, nil
}

func (s *httpServices) wakeBox(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()
	return s.request(ctx, s.roster+"/sandbox/ensure", s.rosterToken, struct{}{}, &struct{}{})
}

// request posts JSON and reads the JSON answer into result. A refusal carries the service's own
// "error" text when it gives one.
func (s *httpServices) request(ctx context.Context, url, token string, body, result any) error {
	var payload bytes.Buffer
	encoder := json.NewEncoder(&payload)
	// The text goes to Slack as it is, so it isn't escaped for HTML on the way.
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(body); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, bridgeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bytes.TrimSuffix(payload.Bytes(), []byte("\n"))))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "beeperd-slack22grokbot/1.0")
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return err
	}
	var refusal struct {
		Error any `json:"error"`
	}
	if err := json.Unmarshal(data, &refusal); err != nil {
		return err
	}
	if response.StatusCode < 200 || response.StatusCode > 299 {
		if message, ok := refusal.Error.(string); ok && message != "" {
			return errors.New(message)
		}
		return fmt.Errorf("Bridge HTTP %d", response.StatusCode)
	}
	return json.Unmarshal(data, result)
}

func (s *httpServices) thread(ctx context.Context, thread handoff.SlackThread, after string) (slackThreadPage, error) {
	var page slackThreadPage
	err := s.request(ctx, s.slack+"/slack22grokbot/thread", s.slackToken, struct {
		handoff.SlackThread
		After string `json:"after,omitempty"`
	}{thread, after}, &page)
	return page, err
}

func (s *httpServices) mirror(ctx context.Context, thread handoff.SlackThread, post mirrorPost) (string, error) {
	var posted struct {
		TS string `json:"ts"`
	}
	err := s.request(ctx, s.slack+"/slack22grokbot/message", s.slackToken, struct {
		handoff.SlackThread
		Bot        string `json:"bot"`
		EventID    string `json:"eventId"`
		Text       string `json:"text"`
		RetrySince string `json:"retrySince,omitempty"`
		SlackTS    string `json:"slackTs,omitempty"`
	}{thread, post.Bot, post.EventID, post.Text, post.RetrySince, post.SlackTS}, &posted)
	return posted.TS, err
}

// rosterAnswer is what a tool of the Grok Bot admin service says, inside its MCP envelope.
type rosterAnswer struct {
	OK      any             `json:"ok"`
	Error   any             `json:"error"`
	Refused any             `json:"refused"`
	Bots    json.RawMessage `json:"bots"`
}

// rosterCall runs one tool of the Grok Bot admin service, a stateless MCP server.
func (s *httpServices) rosterCall(ctx context.Context, name string, args map[string]any) (rosterAnswer, error) {
	type params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	var envelope struct {
		Result struct {
			Content []struct {
				Text *string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	err := s.request(ctx, s.roster+"/mcp", s.rosterToken, struct {
		JSONRPC string `json:"jsonrpc"`
		ID      int    `json:"id"`
		Method  string `json:"method"`
		Params  params `json:"params"`
	}{"2.0", 1, "tools/call", params{name, args}}, &envelope)
	if err != nil {
		return rosterAnswer{}, err
	}
	text := "{}"
	if content := envelope.Result.Content; len(content) > 0 && content[0].Text != nil {
		text = *content[0].Text
	}
	var answer rosterAnswer
	if err := json.Unmarshal([]byte(text), &answer); err != nil {
		return rosterAnswer{}, err
	}
	if answer.OK != true {
		for _, reason := range []any{answer.Error, answer.Refused} {
			if reason != nil {
				return rosterAnswer{}, errors.New(fmt.Sprint(reason))
			}
		}
		return rosterAnswer{}, errors.New("Grok Bot admin refused " + name)
	}
	return answer, nil
}

func (s *httpServices) list(ctx context.Context) ([]rosterBot, error) {
	answer, err := s.rosterCall(ctx, "grok_bots_list", map[string]any{})
	if err != nil {
		return nil, err
	}
	var bots []rosterBot
	if !bytes.HasPrefix(bytes.TrimSpace(answer.Bots), []byte("[")) || json.Unmarshal(answer.Bots, &bots) != nil {
		return nil, errors.New("Grok Bot admin returned no roster")
	}
	return bots, nil
}

func (s *httpServices) remove(ctx context.Context, id string) error {
	_, err := s.rosterCall(ctx, "grok_bot_delete", map[string]any{"bot": id})
	return err
}

// taskIssue is the Linear issue whose Slack channel holds a task thread, as slack22linear lists it.
type taskIssue struct {
	Identifier string `json:"identifier"`
	ChannelID  string `json:"channelId"`
	StatusName string `json:"statusName"`
	// StatusType is Linear's kind of status: "completed" is Done.
	StatusType string `json:"statusType"`
	Deleted    bool   `json:"deleted"`
}

// issueSnapshotAge is how long one read of slack22linear's issue list answers for: the routes
// waiting to be retired are checked together, with one read.
const issueSnapshotAge = 30 * time.Second

// linearIssues reads slack22linear's issue records (the list the Linear publisher reads), to find
// the issue of a task thread's channel.
type linearIssues struct {
	client httpDoer
	url    string
	token  string
	now    func() time.Time

	// mu is held across a read, so that routes checked at once share it.
	mu        sync.Mutex
	readAt    time.Time
	byChannel map[string]taskIssue
}

// issue is the issue whose channel is the given one; found is false when the channel is no issue's.
func (l *linearIssues) issue(ctx context.Context, channel string) (issue taskIssue, found bool, err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.byChannel == nil || l.now().Sub(l.readAt) >= issueSnapshotAge {
		if err := l.read(ctx); err != nil {
			return taskIssue{}, false, err
		}
	}
	issue, found = l.byChannel[channel]
	return issue, found, nil
}

func (l *linearIssues) read(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, bridgeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, l.url, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+l.token)
	request.Header.Set("User-Agent", "beeperd-slack22grokbot/1.0")
	response, err := l.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return fmt.Errorf("Linear issue list HTTP %d", response.StatusCode)
	}
	var snapshot struct {
		Records []taskIssue `json:"records"`
	}
	if err := json.NewDecoder(response.Body).Decode(&snapshot); err != nil || snapshot.Records == nil {
		return errors.New("invalid Linear issue list")
	}
	byChannel := make(map[string]taskIssue, len(snapshot.Records))
	for _, record := range snapshot.Records {
		byChannel[record.ChannelID] = record
	}
	l.byChannel, l.readAt = byChannel, l.now()
	return nil
}
