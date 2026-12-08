package grokrelay

// Approvals in Slack: Grok Bot's cards (questions, approvals, secrets and forms a bot waits on)
// posted by the Grok Bot Slack app, and answered from there. Leon asked for this on 2026-11-30 so he
// can work without the Grok Bot app installed. grokbot-admin, which holds his Grok Bot sign-in, reads
// and answers the cards; this posts them, follows them, and takes his clicks over Socket Mode.
// 1Password requests are left to grokbot22zami, which brings them to Zami.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// cardsHot and cardsIdle are the pauses between reads: while a bot works or a card waits, and
	// otherwise. After a handoff (grok_bot_send) reads stay fast for cardsAfterSend.
	cardsHot       = 4 * time.Second
	cardsIdle      = 20 * time.Second
	cardsAfterSend = 10 * time.Minute
	// submitWait: Slack closes a form's submit after 3 s without an answer, so the form waits this
	// long for Grok Bot before it closes and the answer finishes in the background.
	submitWait  = 2300 * time.Millisecond
	slackAPIURL = "https://slack.com/api/"
)

// cardList is grokbot-admin's answer to POST /cards.
type cardList struct {
	OK    bool     `json:"ok"`
	Error string   `json:"error"`
	Cards []card   `json:"cards"`
	Gone  []string `json:"gone"`
	Hot   bool     `json:"hot"`
}

// cardAnswer is grokbot-admin's answer to POST /cards/answer.
type cardAnswer struct {
	OK      bool   `json:"ok"`
	Error   string `json:"error"`
	Done    *bool  `json:"done"`
	Outcome string `json:"outcome"`
	Note    string `json:"note"`
}

// cardsService is grokbot-admin's card endpoints.
type cardsService interface {
	cards(ctx context.Context, track []string) (cardList, error)
	answerCard(ctx context.Context, key, option string, values map[string]string) (cardAnswer, error)
}

func (s *httpServices) cards(ctx context.Context, track []string) (cardList, error) {
	if track == nil {
		track = []string{}
	}
	var list cardList
	if err := s.request(ctx, s.roster+"/cards", s.rosterToken, map[string]any{"track": track}, &list); err != nil {
		return list, err
	}
	if !list.OK {
		return list, errors.New(cmpOr(list.Error, "grokbot-admin refused to list cards"))
	}
	return list, nil
}

func (s *httpServices) answerCard(ctx context.Context, key, option string, values map[string]string) (cardAnswer, error) {
	body := map[string]any{"key": key, "option": option}
	if len(values) > 0 {
		body["values"] = values
	}
	var answer cardAnswer
	err := s.request(ctx, s.roster+"/cards/answer", s.rosterToken, body, &answer)
	return answer, err
}

// slackCaller calls one Slack Web API method with a JSON body.
type slackCaller interface {
	call(ctx context.Context, method string, body any, result any) error
}

// slackWebAPI is Slack's Web API with one token: the Grok Bot app's bot token, or its app-level token.
type slackWebAPI struct {
	client httpDoer
	token  string
	base   string
}

func (s *slackWebAPI) call(ctx context.Context, method string, body any, result any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, cmpOr(s.base, slackAPIURL)+method, bytes.NewReader(data))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+s.token)
	request.Header.Set("Content-Type", "application/json; charset=utf-8")
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(response.Body)
	if err != nil {
		return err
	}
	var status struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(answer, &status); err != nil {
		return fmt.Errorf("Slack %s answered HTTP %d", method, response.StatusCode)
	}
	if !status.OK {
		return fmt.Errorf("Slack %s: %s", method, cmpOr(status.Error, "not ok"))
	}
	if result != nil {
		return json.Unmarshal(answer, result)
	}
	return nil
}

// approvalsOptions is what the approvals need from the outside world.
type approvalsOptions struct {
	admin     cardsService
	slack     slackCaller
	owner     string
	stateFile string
	log       logFunc
	now       func() int64
}

// approvals posts Grok Bot's cards in Slack and answers them.
type approvals struct {
	approvalsOptions
	wake chan struct{}

	mu       sync.Mutex
	posted   map[string]postedCard
	current  map[string]card
	hotUntil int64
	dm       string
	// answering holds the cards with an answer on its way, so a double click answers once.
	answering map[string]bool
	readAt    int64
	problem   string
}

func newApprovals(options approvalsOptions) *approvals {
	a := &approvals{
		approvalsOptions: options,
		wake:             make(chan struct{}, 1),
		posted:           map[string]postedCard{},
		current:          map[string]card{},
		answering:        map[string]bool{},
	}
	if data, err := os.ReadFile(options.stateFile); err == nil {
		var state struct {
			Cards map[string]postedCard `json:"cards"`
		}
		if json.Unmarshal(data, &state) == nil && state.Cards != nil {
			a.posted = state.Cards
		}
	}
	return a
}

// save writes state/approvals.json, readable only by the daemon's user. Holds a.mu.
func (a *approvals) save() {
	data, err := json.Marshal(map[string]any{"cards": a.posted})
	if err == nil {
		err = os.MkdirAll(filepath.Dir(a.stateFile), 0o700)
	}
	if err == nil {
		err = os.WriteFile(a.stateFile+".tmp", data, 0o600)
	}
	if err == nil {
		err = os.Rename(a.stateFile+".tmp", a.stateFile)
	}
	if err != nil {
		a.log("slack22grokbot_approvals_save_error", map[string]any{"message": err.Error()})
	}
}

// nudge reads now, and keeps reading fast for a while: the agent just handed a bot work.
func (a *approvals) nudge() {
	a.mu.Lock()
	a.hotUntil = a.now() + cardsAfterSend.Milliseconds()
	a.mu.Unlock()
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

// run reads and posts until ctx ends.
func (a *approvals) run(ctx context.Context) {
	failures := 0
	for {
		hot, err := a.poll(ctx)
		if ctx.Err() != nil {
			return
		}
		a.mu.Lock()
		if err != nil {
			failures++
			a.problem = err.Error()
			// One line when reads start failing, then one every ~10 minutes.
			if failures == 1 || failures%30 == 0 {
				a.log("slack22grokbot_approvals_read_error", map[string]any{"message": err.Error(), "inRow": failures})
			}
		} else {
			failures, a.problem = 0, ""
		}
		pause := cardsIdle
		if hot || a.now() < a.hotUntil {
			pause = cardsHot
		}
		a.mu.Unlock()
		timer := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-a.wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// poll reads the cards once, posts the new ones and rewrites the changed ones. It reports whether
// there is reason to read again soon.
func (a *approvals) poll(ctx context.Context) (bool, error) {
	a.mu.Lock()
	var track []string
	for key, record := range a.posted {
		if record.State == "pending" {
			track = append(track, key)
		}
	}
	a.mu.Unlock()
	list, err := a.admin.cards(ctx, track)
	if err != nil {
		return false, err
	}
	fallback, err := a.leonsDM(ctx)
	if err != nil {
		// Cards with a Slack thread still go out; the others wait for the next read.
		a.log("slack22grokbot_approvals_dm_error", map[string]any{"message": err.Error()})
	}

	a.mu.Lock()
	now := a.now()
	a.readAt = now
	a.current = map[string]card{}
	for _, c := range list.Cards {
		a.current[c.Key] = c
	}
	posts, updates, forget := planCards(list.Cards, list.Gone, a.posted, now, a.owner, fallback)
	a.mu.Unlock()

	changed := false
	for _, post := range posts {
		channel, ts, err := a.post(ctx, post, fallback)
		if err != nil {
			a.log("slack22grokbot_card_post_error", map[string]any{"key": post.Key, "message": err.Error()})
			continue
		}
		post.Record.Channel, post.Record.TS = channel, ts
		a.mu.Lock()
		a.posted[post.Key] = post.Record
		a.mu.Unlock()
		changed = true
		a.log("slack22grokbot_card_posted", map[string]any{"key": post.Key, "type": post.Record.Card.Type, "channel": channel})
	}
	for _, update := range updates {
		a.mu.Lock()
		record := a.posted[update.Key]
		a.mu.Unlock()
		if err := a.slack.call(ctx, "chat.update", map[string]any{
			"channel": record.Channel, "ts": record.TS, "text": update.Message.Text, "blocks": update.Message.Blocks,
		}, nil); err != nil {
			// A deleted message can't be rewritten; the record stays, so the card isn't posted again.
			a.log("slack22grokbot_card_update_error", map[string]any{"key": update.Key, "message": err.Error()})
		}
		update.Record.Channel, update.Record.TS = record.Channel, record.TS
		a.mu.Lock()
		a.posted[update.Key] = update.Record
		a.mu.Unlock()
		changed = true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, key := range forget {
		delete(a.posted, key)
		changed = true
	}
	if changed {
		a.save()
	}
	waiting := false
	for _, record := range a.posted {
		waiting = waiting || record.State == "pending"
	}
	return list.Hot || waiting, nil
}

// post sends a card in its channel, or in Leon's DM when the Grok Bot app can't post there.
func (a *approvals) post(ctx context.Context, post cardPost, fallback string) (channel, ts string, err error) {
	channels := []string{post.Channel}
	if fallback != "" && fallback != post.Channel {
		channels = append(channels, fallback)
	}
	for _, channel := range channels {
		var posted struct {
			Channel string `json:"channel"`
			TS      string `json:"ts"`
		}
		err = a.slack.call(ctx, "chat.postMessage", map[string]any{
			"channel": channel, "text": post.Message.Text, "blocks": post.Message.Blocks,
			"unfurl_links": false, "unfurl_media": false,
		}, &posted)
		if err == nil && posted.TS != "" {
			return cmpOr(posted.Channel, channel), posted.TS, nil
		}
	}
	if err == nil {
		err = errors.New("Slack gave no message timestamp")
	}
	return "", "", err
}

// leonsDM is the Grok Bot app's DM with Leon, where a card without a Slack thread goes.
func (a *approvals) leonsDM(ctx context.Context) (string, error) {
	a.mu.Lock()
	dm := a.dm
	a.mu.Unlock()
	if dm != "" {
		return dm, nil
	}
	var opened struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	if err := a.slack.call(ctx, "conversations.open", map[string]any{"users": a.owner}, &opened); err != nil {
		return "", err
	}
	a.mu.Lock()
	a.dm = opened.Channel.ID
	a.mu.Unlock()
	return opened.Channel.ID, nil
}

// cardFor is the card a click or a form is about: from the last read, or as it was posted.
func (a *approvals) cardFor(key string) *card {
	a.mu.Lock()
	defer a.mu.Unlock()
	if c, ok := a.current[key]; ok {
		return &c
	}
	if record, ok := a.posted[key]; ok && record.Card != nil {
		c := *record.Card
		return &c
	}
	return nil
}

// closeCard rewrites a card's message to say how it ended, and stops following it.
func (a *approvals) closeCard(ctx context.Context, key, outcome string) {
	a.mu.Lock()
	record, ok := a.posted[key]
	if !ok || record.State == "done" {
		a.mu.Unlock()
		return
	}
	c := record.Card
	record.State, record.DoneAt, record.Card = "done", a.now(), nil
	a.posted[key] = record
	a.save()
	a.mu.Unlock()
	if c == nil {
		return
	}
	message := doneCardMessage(c, outcome)
	if err := a.slack.call(ctx, "chat.update", map[string]any{
		"channel": record.Channel, "ts": record.TS, "text": message.Text, "blocks": message.Blocks,
	}, nil); err != nil {
		a.log("slack22grokbot_card_update_error", map[string]any{"key": key, "message": err.Error()})
	}
}

// tell sends a note only Leon sees, in the card's channel.
func (a *approvals) tell(ctx context.Context, user, channel, key, text string) {
	if channel == "" {
		a.mu.Lock()
		channel = a.posted[key].Channel
		a.mu.Unlock()
	}
	if channel == "" || user == "" {
		return
	}
	if err := a.slack.call(ctx, "chat.postEphemeral", map[string]any{"channel": channel, "user": user, "text": text}, nil); err != nil {
		a.log("slack22grokbot_card_note_error", map[string]any{"key": key, "message": err.Error()})
	}
}

// interaction is the part of a Socket Mode interactive payload that is read.
type interaction struct {
	Type      string `json:"type"`
	TriggerID string `json:"trigger_id"`
	User      struct {
		ID string `json:"id"`
	} `json:"user"`
	Channel struct {
		ID string `json:"id"`
	} `json:"channel"`
	Actions []struct {
		ActionID string `json:"action_id"`
		Value    string `json:"value"`
	} `json:"actions"`
	View struct {
		CallbackID string `json:"callback_id"`
		submittedView
	} `json:"view"`
}

// handle answers one click or form from Slack (socketHandler).
func (a *approvals) handle(ctx context.Context, payload json.RawMessage, ack func(response any)) {
	var event interaction
	if json.Unmarshal(payload, &event) != nil {
		ack(nil)
		return
	}
	switch event.Type {
	case "block_actions":
		a.handleClick(ctx, event, ack)
	case "view_submission":
		if event.View.CallbackID == cardViewCallback {
			a.handleSubmit(ctx, event, ack)
			return
		}
		ack(nil)
	default:
		ack(nil)
	}
}

func (a *approvals) handleClick(ctx context.Context, event interaction, ack func(response any)) {
	ack(nil)
	if len(event.Actions) == 0 {
		return
	}
	action := readCardAction(event.Actions[0].ActionID, event.Actions[0].Value)
	if action.Kind == "unknown" || action.Kind == "link" {
		return
	}
	if event.User.ID != a.owner {
		a.tell(ctx, event.User.ID, event.Channel.ID, action.Key, "Only Leon can answer Grok Bot's cards.")
		return
	}
	if action.Kind == "open" {
		c := a.cardFor(action.Key)
		if c == nil {
			a.tell(ctx, event.User.ID, event.Channel.ID, action.Key, "That card is over. Grok Bot will ask again if it still needs it.")
			return
		}
		if err := a.slack.call(ctx, "views.open", map[string]any{"trigger_id": event.TriggerID, "view": cardModal(c)}, nil); err != nil {
			a.log("slack22grokbot_card_form_error", map[string]any{"key": action.Key, "message": err.Error()})
			a.tell(ctx, event.User.ID, event.Channel.ID, action.Key, "Slack didn't open the form. Tap the button again.")
		}
		return
	}
	a.mu.Lock()
	busy := a.answering[action.Key]
	a.answering[action.Key] = true
	a.mu.Unlock()
	if busy {
		return
	}
	defer func() {
		a.mu.Lock()
		delete(a.answering, action.Key)
		a.mu.Unlock()
	}()
	answer, err := a.admin.answerCard(ctx, action.Key, action.Option, nil)
	a.finish(ctx, event.User.ID, event.Channel.ID, action.Key, action.Option, false, answer, err)
}

func (a *approvals) handleSubmit(ctx context.Context, event interaction, ack func(response any)) {
	key, values := readCardSubmission(event.View.submittedView)
	if event.User.ID != a.owner {
		ack(map[string]any{"response_action": "errors", "errors": map[string]string{"f0": "Only Leon can answer Grok Bot's cards."}})
		return
	}
	type result struct {
		answer cardAnswer
		err    error
	}
	done := make(chan result, 1)
	// What Leon typed lives only in this goroutine and its request to grokbot-admin.
	go func(values map[string]string) {
		answer, err := a.admin.answerCard(ctx, key, "submit", values)
		done <- result{answer, err}
	}(values)
	typed := len(values) > 0
	values = nil
	timer := time.NewTimer(submitWait)
	defer timer.Stop()
	select {
	case got := <-done:
		if got.err == nil && !got.answer.OK {
			// The form stays open with what Leon typed, so he can try again.
			ack(map[string]any{"response_action": "errors", "errors": map[string]string{
				"f0": clip("Grok Bot didn't take that: "+cmpOr(got.answer.Error, "no reason given"), 150),
			}})
			return
		}
		ack(nil)
		a.finish(ctx, event.User.ID, "", key, "submit", typed, got.answer, got.err)
	case <-timer.C:
		// Grok Bot is slow: close the form now and finish when it answers.
		ack(nil)
		got := <-done
		a.finish(ctx, event.User.ID, "", key, "submit", typed, got.answer, got.err)
	}
}

// finish shows Leon what came of an answer: the card closes, or he is told why it didn't.
func (a *approvals) finish(ctx context.Context, user, channel, key, option string, typed bool, answer cardAnswer, err error) {
	defer a.nudge()
	switch {
	case err != nil:
		a.log("slack22grokbot_card_answer_error", map[string]any{"key": key, "message": err.Error()})
		a.tell(ctx, user, channel, key, "Grok Bot didn't take that: "+clip(err.Error(), 400))
	case !answer.OK:
		a.tell(ctx, user, channel, key, "Grok Bot didn't take that: "+clip(cmpOr(answer.Error, "no reason given"), 400))
	case answer.Done == nil || *answer.Done:
		a.log("slack22grokbot_card_answered", map[string]any{"key": key, "typed": typed})
		a.closeCard(ctx, key, cmpOr(answer.Outcome, answeredOutcome(a.cardFor(key), option, typed)))
	case answer.Note != "":
		a.tell(ctx, user, channel, key, clip(answer.Note, 400))
	}
}

// status is what `beeperd status` shows of the approvals.
func (a *approvals) status() map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	waiting := 0
	for _, record := range a.posted {
		if record.State == "pending" {
			waiting++
		}
	}
	status := map[string]any{"waiting": waiting}
	if a.readAt > 0 {
		status["readAt"] = time.UnixMilli(a.readAt).UTC().Format(time.RFC3339)
	}
	if a.problem != "" {
		status["problem"] = a.problem
	}
	return status
}

// approvalSettings are the Grok Bot Slack app's two tokens and Leon's Slack ID, from
// slack22grokbot.env. Without all three the approvals stay off.
func approvalSettings(env map[string]string) (bot, app, owner string, problem string) {
	bot = strings.TrimSpace(env["SLACK22GROKBOT_SLACK_BOT_TOKEN"])
	app = strings.TrimSpace(env["SLACK22GROKBOT_SLACK_APP_TOKEN"])
	owner = strings.TrimSpace(env["SLACK_LEON_USER_ID"])
	var missing []string
	for name, value := range map[string]string{
		"SLACK22GROKBOT_SLACK_BOT_TOKEN": bot, "SLACK22GROKBOT_SLACK_APP_TOKEN": app, "SLACK_LEON_USER_ID": owner,
	} {
		if value == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		slices.Sort(missing)
		problem = "approvals need " + strings.Join(missing, ", ")
	}
	return bot, app, owner, problem
}

// openSocket asks Slack for a Socket Mode URL with the app-level token.
func openSocket(api slackCaller) func(ctx context.Context) (string, error) {
	return func(ctx context.Context) (string, error) {
		var opened struct {
			URL string `json:"url"`
		}
		if err := api.call(ctx, "apps.connections.open", map[string]any{}, &opened); err != nil {
			return "", err
		}
		if opened.URL == "" {
			return "", errNoSocket
		}
		return opened.URL, nil
	}
}
