package grokrelay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	cardsNow    = int64(1796050000000) // 2026-11-30 15:26:40 UTC
	cardsOwner  = "U0LEON00001"
	cardsTask   = "C0TASK00001"
	cardsKey    = "agent-1/t1s1"
	cardsSecret = "sk_live_do_not_leak"
)

func questionCard(extra func(*card)) card {
	c := card{
		Key: cardsKey, Bot: "Task slack:" + cardsTask + "/1796010676.617399", Type: "widget",
		Title: "How should I sign in to Google?", State: "pending", AskedAt: cardsNow - 60_000,
		Options: []cardOption{{ID: "o0", Label: "Ask 1Password again", Style: "primary"}, {ID: "dismiss", Label: "Skip"}},
		Slack:   &cardThread{Channel: cardsTask, ThreadTS: "1796010676.617399"},
	}
	if extra != nil {
		extra(&c)
	}
	return c
}

func secretCard() card {
	return questionCard(func(c *card) {
		c.Type, c.Title, c.Options, c.InputLabel = "secret-request", "Stripe API key", nil, "Enter it"
		c.Fields = []cardField{{Key: "value", Label: "Stripe API key", Secret: true, Multiline: true}}
	})
}

func blocksText(message slackMessage) string {
	return mustJSON(message.Blocks)
}

func buttonsOf(message slackMessage) []map[string]any {
	for _, b := range message.Blocks {
		if b.(block)["type"] == "actions" {
			var buttons []map[string]any
			for _, element := range b.(block)["elements"].([]any) {
				buttons = append(buttons, element.(block))
			}
			return buttons
		}
	}
	return nil
}

func TestACardIsPostedOnceInItsBotsChannelPingingLeon(t *testing.T) {
	posts, updates, _ := planCards([]card{questionCard(nil)}, nil, map[string]postedCard{}, cardsNow, cardsOwner, "D0LEONDM01")
	mustEqual(t, len(posts), 1)
	mustEqual(t, len(updates), 0)
	post := posts[0]
	mustEqual(t, post.Channel, cardsTask)
	mustEqual(t, post.Message.Text, "Grok Bot needs you: How should I sign in to Google?")
	shown := blocksText(post.Message)
	for _, want := range []string{"<@" + cardsOwner + "> it's waiting for you", "archives/" + cardsTask + "/p1796010676617399|its Slack conversation", "Grok task bot"} {
		if !strings.Contains(shown, want) {
			t.Errorf("the card lacks %q: %s", want, shown)
		}
	}
	var labels []string
	for _, b := range buttonsOf(post.Message) {
		labels = append(labels, b["action_id"].(string)+"="+b["text"].(block)["text"].(string))
	}
	mustEqual(t, strings.Join(labels, ","), "grok_bot_card_option_0=Ask 1Password again,grok_bot_card_option_1=Skip")
	// On record, the same card is left alone.
	posted := map[string]postedCard{cardsKey: {Channel: cardsTask, TS: "1.1", State: "pending", Digest: post.Record.Digest, At: cardsNow}}
	posts, updates, _ = planCards([]card{questionCard(nil)}, nil, posted, cardsNow, cardsOwner, "")
	mustEqual(t, len(posts)+len(updates), 0)
}

func TestCardsThatArentSlack22grokbotsAreLeftOut(t *testing.T) {
	onePassword := questionCard(func(c *card) {
		c.Key, c.Type = "agent-1/1p", "credential-request"
		c.OnePassword = json.RawMessage(`{"access_request_id":"r","app_link":"onepassword://grant-brokered-access?x=1","logins":[]}`)
	})
	old := questionCard(func(c *card) { c.Key, c.AskedAt = "agent-1/old", cardsNow-13*3_600_000 })
	done := questionCard(func(c *card) { c.Key, c.State, c.Outcome = "agent-1/done", "done", "Skipped" })
	noThread := questionCard(func(c *card) { c.Key, c.Slack, c.Bot = "agent-1/dm", nil, "Instagram Bot" })
	posts, _, _ := planCards([]card{onePassword, old, done, noThread}, nil, map[string]postedCard{}, cardsNow, cardsOwner, "D0LEONDM01")
	mustEqual(t, len(posts), 1)
	mustEqual(t, posts[0].Key, "agent-1/dm")
	mustEqual(t, posts[0].Channel, "D0LEONDM01")
	if !strings.Contains(blocksText(posts[0].Message), "🤖 *Instagram Bot*") {
		t.Error("a bot that isn't a task bot is named")
	}
	// Without a DM to fall back on, a card with no thread waits.
	posts, _, _ = planCards([]card{noThread}, nil, map[string]postedCard{}, cardsNow, cardsOwner, "")
	mustEqual(t, len(posts), 0)
}

func TestABotsTextCantMentionAnyoneOrMakeALink(t *testing.T) {
	c := questionCard(func(c *card) {
		c.Title, c.Lines, c.Code = "Ping <!channel> and <@U0SOMEONE1>", []string{"<https://evil.test|click>"}, "a ``` b"
	})
	shown := blocksText(pendingCardMessage(&c, cardsOwner))
	for _, banned := range []string{"<!channel>", "<@U0SOMEONE1>", "<https://evil"} {
		if strings.Contains(shown, banned) {
			t.Errorf("the card keeps %q", banned)
		}
	}
	if !strings.Contains(shown, "&lt;!channel&gt;") {
		t.Error("the text is escaped, not dropped")
	}
	code := pendingCardMessage(&c, cardsOwner).Blocks[2].(block)["text"].(block)["text"].(string)
	if strings.Count(code, "```") != 2 {
		t.Errorf("the bot's fence closes the code block: %s", code)
	}
}

func TestACardThatEndedIsRewrittenWithoutButtonsOrAPing(t *testing.T) {
	c := questionCard(nil)
	posted := map[string]postedCard{cardsKey: {Channel: cardsTask, TS: "1.1", State: "pending", At: cardsNow, Card: &c}}
	ended := questionCard(func(c *card) { c.State, c.Outcome, c.Options = "done", "Answered: Ask 1Password again", nil })
	_, updates, _ := planCards([]card{ended}, nil, posted, cardsNow, cardsOwner, "")
	mustEqual(t, len(updates), 1)
	mustEqual(t, updates[0].Record.State, "done")
	if updates[0].Record.Card != nil {
		t.Error("a closed card's text isn't kept")
	}
	shown := blocksText(updates[0].Message)
	if strings.Contains(shown, "<@"+cardsOwner+">") || buttonsOf(updates[0].Message) != nil {
		t.Errorf("a closed card pings or has buttons: %s", shown)
	}
	if !strings.Contains(shown, "✅ Answered: Ask 1Password again") {
		t.Errorf("the outcome is missing: %s", shown)
	}

	// Grok Bot stopped listing it: the bot was deleted, or its time ran out.
	gone := map[string]postedCard{cardsKey: {Channel: cardsTask, TS: "1.1", State: "pending", At: cardsNow, Card: &c}}
	_, updates, _ = planCards(nil, []string{cardsKey}, gone, cardsNow, cardsOwner, "")
	if !strings.Contains(blocksText(updates[0].Message), "⚪ The bot was deleted") {
		t.Error("a deleted bot's card says so")
	}
	expired := map[string]postedCard{cardsKey: {Channel: cardsTask, TS: "1.1", State: "pending", At: cardsNow, ExpiresAt: cardsNow - 120_000, Card: &c}}
	_, updates, _ = planCards(nil, nil, expired, cardsNow, cardsOwner, "")
	if !strings.Contains(blocksText(updates[0].Message), "⚪ Expired") {
		t.Error("an expired card says so")
	}
	_, updates, _ = planCards(nil, nil, gone, cardsNow, cardsOwner, "")
	mustEqual(t, len(updates), 0)
	// A day after it closed, its record goes.
	_, _, forget := planCards(nil, nil, map[string]postedCard{cardsKey: {State: "done", DoneAt: cardsNow - 25*3_600_000}}, cardsNow, cardsOwner, "")
	mustEqual(t, strings.Join(forget, ","), cardsKey)
}

func TestACardsExpiryIsLeonsTime(t *testing.T) {
	c := questionCard(func(c *card) { c.ExpiresAt = time.Date(2026, 11, 30, 15, 13, 0, 0, time.UTC).UnixMilli() })
	if shown := blocksText(pendingCardMessage(&c, cardsOwner)); !strings.Contains(shown, "Expires 10:13 a.m. Toronto time") {
		t.Errorf("expiry: %s", shown)
	}
}

func TestASecretOpensAFormAndItsValuesComeBackByFieldName(t *testing.T) {
	c := secretCard()
	message := pendingCardMessage(&c, cardsOwner)
	buttons := buttonsOf(message)
	mustEqual(t, len(buttons), 1)
	mustEqual(t, buttons[0]["action_id"], any("grok_bot_card_open"))
	mustEqual(t, buttons[0]["style"], any("primary"))
	if !strings.Contains(blocksText(message), "isn't posted or logged") {
		t.Error("a secret card says where the value goes")
	}
	mustEqual(t, readCardAction("grok_bot_card_open", cardsKey), cardAction{Kind: "open", Key: cardsKey})

	form := cardModal(&c)
	mustEqual(t, form["callback_id"], any(cardViewCallback))
	mustEqual(t, form["private_metadata"], any(`{"f":["value"],"k":"agent-1/t1s1"}`))
	var view submittedView
	_ = json.Unmarshal([]byte(`{"private_metadata":`+mustJSON(form["private_metadata"])+`,"state":{"values":{"f0":{"v":{"type":"plain_text_input","value":"`+cardsSecret+`"}}}}}`), &view)
	key, values := readCardSubmission(view)
	mustEqual(t, key, cardsKey)
	mustEqual(t, values["value"], cardsSecret)
}

func TestAFormsPickListsComeBackJoined(t *testing.T) {
	c := questionCard(func(c *card) {
		c.Fields = []cardField{
			{Key: "region", Label: "Region", Optional: true, Choices: []cardChoice{{Label: "US", Value: "0"}, {Label: "EU", Value: "1"}}},
			{Key: "tags", Label: "Tags", Optional: true, Multiple: true, Choices: []cardChoice{{Label: "A", Value: "0"}, {Label: "B", Value: "1"}}},
			{Key: "user", Label: "Username", Initial: "leon"},
		}
	})
	form := cardModal(&c)
	inputs := form["blocks"].([]any)[1:4]
	mustEqual(t, inputs[0].(block)["element"].(block)["type"], any("static_select"))
	mustEqual(t, inputs[1].(block)["element"].(block)["type"], any("multi_static_select"))
	mustEqual(t, inputs[2].(block)["element"].(block)["initial_value"], any("leon"))
	var view submittedView
	_ = json.Unmarshal([]byte(`{"private_metadata":`+mustJSON(form["private_metadata"])+`,"state":{"values":{
		"f0":{"v":{"selected_option":{"value":"1"}}},
		"f1":{"v":{"selected_options":[{"value":"0"},{"value":"1"}]}},
		"f2":{"v":{"value":null}}}}}`), &view)
	_, values := readCardSubmission(view)
	mustEqual(t, len(values), 2)
	mustEqual(t, values["region"], "1")
	mustEqual(t, values["tags"], "0\n1")
	key, _ := readCardSubmission(submittedView{PrivateMetadata: "not json"})
	mustEqual(t, key, "")
}

func TestAButtonSaysWhichCardAndChoice(t *testing.T) {
	c := questionCard(nil)
	first := buttonsOf(pendingCardMessage(&c, cardsOwner))[0]
	mustEqual(t, readCardAction(first["action_id"].(string), first["value"].(string)), cardAction{Kind: "option", Key: cardsKey, Option: "o0"})
	mustEqual(t, readCardAction("paperclip_approve_once", first["value"].(string)).Kind, "unknown")
	mustEqual(t, readCardAction("grok_bot_card_option_0", "not json").Kind, "unknown")
	mustEqual(t, answeredOutcome(&c, "o0", false), "Ask 1Password again (from Slack)")
	mustEqual(t, answeredOutcome(&c, "submit", true), "Sent from Slack")
}

// mustJSON writes JSON as Slack reads it: < and > as they are.
func mustJSON(value any) string {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return strings.TrimSuffix(out.String(), "\n")
}

// fakeCardAdmin is grokbot-admin's card endpoints.
type fakeCardAdmin struct {
	mu      sync.Mutex
	list    cardList
	answer  cardAnswer
	err     error
	delay   time.Duration
	tracked [][]string
	answers []map[string]any
}

func (f *fakeCardAdmin) cards(_ context.Context, track []string) (cardList, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tracked = append(f.tracked, track)
	list := f.list
	list.OK = true
	return list, nil
}

func (f *fakeCardAdmin) answerCard(_ context.Context, key, option string, values map[string]string) (cardAnswer, error) {
	time.Sleep(f.delay)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answers = append(f.answers, map[string]any{"key": key, "option": option, "values": values})
	return f.answer, f.err
}

// fakeSlackAPI is Slack's Web API.
type fakeSlackAPI struct {
	mu    sync.Mutex
	calls []slackCall
	fail  map[string]error
	ts    int
}

type slackCall struct {
	method string
	body   map[string]any
}

func (f *fakeSlackAPI) call(_ context.Context, method string, body any, result any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, _ := json.Marshal(body)
	var fields map[string]any
	_ = json.Unmarshal(data, &fields)
	f.calls = append(f.calls, slackCall{method, fields})
	if err := f.fail[method+":"+asString(fields["channel"])]; err != nil {
		return err
	}
	answer := `{"ok":true}`
	switch method {
	case "chat.postMessage":
		f.ts++
		answer = `{"ok":true,"channel":"` + asString(fields["channel"]) + `","ts":"1796020000.00010` + string(rune('0'+f.ts)) + `"}`
	case "conversations.open":
		answer = `{"ok":true,"channel":{"id":"D0LEONDM01"}}`
	}
	if result != nil {
		return json.Unmarshal([]byte(answer), result)
	}
	return nil
}

func (f *fakeSlackAPI) made(method string) []slackCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	var calls []slackCall
	for _, call := range f.calls {
		if call.method == method {
			calls = append(calls, call)
		}
	}
	return calls
}

func asString(value any) string {
	text, _ := value.(string)
	return text
}

type approvalsHarness struct {
	a     *approvals
	admin *fakeCardAdmin
	slack *fakeSlackAPI
	logs  *[]string
	dir   string
}

func newApprovalsHarness(t *testing.T, cards ...card) approvalsHarness {
	t.Helper()
	dir := t.TempDir()
	admin := &fakeCardAdmin{list: cardList{Cards: cards}, answer: cardAnswer{OK: true}}
	slack := &fakeSlackAPI{fail: map[string]error{}}
	logs := &[]string{}
	var mu sync.Mutex
	a := newApprovals(approvalsOptions{
		admin: admin, slack: slack, owner: cardsOwner, stateFile: filepath.Join(dir, "state", "approvals.json"),
		now: func() int64 { return cardsNow },
		log: func(event string, fields map[string]any) {
			data, _ := json.Marshal(fields)
			mu.Lock()
			*logs = append(*logs, event+" "+string(data))
			mu.Unlock()
		},
	})
	return approvalsHarness{a: a, admin: admin, slack: slack, logs: logs, dir: dir}
}

func TestPollPostsAWaitingCardOnceAndRemembersItAcrossRestarts(t *testing.T) {
	h := newApprovalsHarness(t, questionCard(nil))
	hot, err := h.a.poll(context.Background())
	mustEqual(t, err, nil)
	mustEqual(t, hot, true)
	posts := h.slack.made("chat.postMessage")
	mustEqual(t, len(posts), 1)
	mustEqual(t, posts[0].body["channel"], any(cardsTask))
	if _, threaded := posts[0].body["thread_ts"]; threaded {
		t.Error("a card goes top-level: a thread reply notifies no one")
	}
	_, _ = h.a.poll(context.Background())
	mustEqual(t, len(h.slack.made("chat.postMessage")), 1)
	mustEqual(t, strings.Join(h.admin.tracked[1], ","), cardsKey)
	info, err := os.Stat(h.a.stateFile)
	mustEqual(t, err, nil)
	mustEqual(t, info.Mode().Perm(), os.FileMode(0o600))

	again := newApprovals(h.a.approvalsOptions)
	_, _ = again.poll(context.Background())
	mustEqual(t, len(h.slack.made("chat.postMessage")), 1)
}

func TestACardTheGrokBotAppCantPostInGoesToLeonsDM(t *testing.T) {
	h := newApprovalsHarness(t, questionCard(nil))
	h.slack.fail["chat.postMessage:"+cardsTask] = errors.New("Slack chat.postMessage: not_in_channel")
	_, _ = h.a.poll(context.Background())
	posts := h.slack.made("chat.postMessage")
	mustEqual(t, len(posts), 2)
	mustEqual(t, posts[1].body["channel"], any("D0LEONDM01"))
	mustEqual(t, h.a.posted[cardsKey].Channel, "D0LEONDM01")
}

func click(t *testing.T, h approvalsHarness, user, actionID, value string) []any {
	t.Helper()
	payload := mustJSON(map[string]any{
		"type": "block_actions", "trigger_id": "trigger-1", "user": map[string]any{"id": user},
		"channel": map[string]any{"id": cardsTask}, "actions": []any{map[string]any{"action_id": actionID, "value": value}},
	})
	var acks []any
	h.a.handle(context.Background(), json.RawMessage(payload), func(response any) { acks = append(acks, response) })
	return acks
}

func submit(t *testing.T, h approvalsHarness, user string, value string) []any {
	t.Helper()
	payload := mustJSON(map[string]any{
		"type": "view_submission", "user": map[string]any{"id": user},
		"view": map[string]any{
			"callback_id": cardViewCallback, "private_metadata": `{"k":"` + cardsKey + `","f":["value"]}`,
			"state": map[string]any{"values": map[string]any{"f0": map[string]any{"v": map[string]any{"value": value}}}},
		},
	})
	var acks []any
	var mu sync.Mutex
	h.a.handle(context.Background(), json.RawMessage(payload), func(response any) {
		mu.Lock()
		acks = append(acks, response)
		mu.Unlock()
	})
	return acks
}

func TestLeonsClickAnswersTheCardAndClosesIt(t *testing.T) {
	h := newApprovalsHarness(t, questionCard(nil))
	_, _ = h.a.poll(context.Background())
	h.admin.answer = cardAnswer{OK: true, Outcome: "Answered: Ask 1Password again"}
	acks := click(t, h, cardsOwner, "grok_bot_card_option_0", `{"k":"`+cardsKey+`","o":"o0"}`)
	mustEqual(t, len(acks), 1)
	mustEqual(t, acks[0], nil)
	mustEqual(t, len(h.admin.answers), 1)
	mustEqual(t, h.admin.answers[0]["option"], any("o0"))
	updates := h.slack.made("chat.update")
	mustEqual(t, len(updates), 1)
	if !strings.Contains(mustJSON(updates[0].body["blocks"]), "Answered: Ask 1Password again") {
		t.Error("the closed card says how it ended")
	}
	mustEqual(t, h.a.posted[cardsKey].State, "done")
	// Grok Bot still listing it as waiting doesn't post it again.
	_, _ = h.a.poll(context.Background())
	mustEqual(t, len(h.slack.made("chat.postMessage")), 1)
}

func TestOnlyLeonCanAnswer(t *testing.T) {
	h := newApprovalsHarness(t, secretCard())
	_, _ = h.a.poll(context.Background())
	click(t, h, "U0SOMEONE01", "grok_bot_card_option_0", `{"k":"`+cardsKey+`","o":"o0"}`)
	mustEqual(t, len(h.admin.answers), 0)
	notes := h.slack.made("chat.postEphemeral")
	mustEqual(t, len(notes), 1)
	mustEqual(t, notes[0].body["user"], any("U0SOMEONE01"))
	acks := submit(t, h, "U0SOMEONE01", cardsSecret)
	mustEqual(t, len(h.admin.answers), 0)
	if !strings.Contains(mustJSON(acks[0]), "Only Leon") {
		t.Errorf("someone else's form is refused in the form: %v", acks)
	}
}

func TestARefusedAnswerLeavesTheCardOpenAndTellsLeon(t *testing.T) {
	h := newApprovalsHarness(t, questionCard(nil))
	_, _ = h.a.poll(context.Background())
	h.admin.answer = cardAnswer{OK: false, Error: "That question is closed."}
	click(t, h, cardsOwner, "grok_bot_card_option_0", `{"k":"`+cardsKey+`","o":"o0"}`)
	mustEqual(t, len(h.slack.made("chat.update")), 0)
	mustEqual(t, h.a.posted[cardsKey].State, "pending")
	notes := h.slack.made("chat.postEphemeral")
	mustEqual(t, len(notes), 1)
	if !strings.Contains(asString(notes[0].body["text"]), "That question is closed.") {
		t.Error("the refusal's reason is shown")
	}
}

func TestTheOpenButtonOpensTheCardsForm(t *testing.T) {
	h := newApprovalsHarness(t, secretCard())
	_, _ = h.a.poll(context.Background())
	click(t, h, cardsOwner, "grok_bot_card_open", cardsKey)
	opened := h.slack.made("views.open")
	mustEqual(t, len(opened), 1)
	mustEqual(t, opened[0].body["trigger_id"], any("trigger-1"))
	mustEqual(t, opened[0].body["view"].(map[string]any)["callback_id"], any(cardViewCallback))
	// A link button needs nothing but its ack.
	click(t, h, cardsOwner, "grok_bot_card_link_0", cardsKey)
	mustEqual(t, len(h.admin.answers), 0)
}

func TestASecretGoesFromTheFormToGrokBotAndNowhereElse(t *testing.T) {
	h := newApprovalsHarness(t, secretCard())
	_, _ = h.a.poll(context.Background())
	acks := submit(t, h, cardsOwner, cardsSecret)
	mustEqual(t, len(acks), 1)
	mustEqual(t, acks[0], nil)
	mustEqual(t, h.admin.answers[0]["values"].(map[string]string)["value"], cardsSecret)
	mustEqual(t, h.a.posted[cardsKey].State, "done")
	everything := mustJSON(h.slack.calls) + strings.Join(*h.logs, "\n")
	state, _ := os.ReadFile(h.a.stateFile)
	if strings.Contains(everything+string(state), cardsSecret) {
		t.Error("the secret reached Slack, the log or the state file")
	}
	if !strings.Contains(mustJSON(h.slack.made("chat.update")[0].body["blocks"]), "Sent from Slack") {
		t.Error("the card says it was sent, without the value")
	}
}

func TestARefusedSecretKeepsTheFormOpen(t *testing.T) {
	h := newApprovalsHarness(t, secretCard())
	_, _ = h.a.poll(context.Background())
	h.admin.answer = cardAnswer{OK: false, Error: "Type the value first."}
	acks := submit(t, h, cardsOwner, "x")
	if !strings.Contains(mustJSON(acks[0]), "Type the value first.") || !strings.Contains(mustJSON(acks[0]), `"response_action":"errors"`) {
		t.Errorf("the form shows the refusal: %v", acks)
	}
	mustEqual(t, h.a.posted[cardsKey].State, "pending")
}

func TestASlowAnswerClosesTheFormFirstThenTellsLeonInTheCardsChannel(t *testing.T) {
	h := newApprovalsHarness(t, secretCard())
	_, _ = h.a.poll(context.Background())
	h.admin.delay = submitWait + 200*time.Millisecond
	no := false
	h.admin.answer = cardAnswer{OK: true, Done: &no, Note: "Grok Bot is slow to take that."}
	started := time.Now()
	acks := submit(t, h, cardsOwner, cardsSecret)
	if time.Since(started) < submitWait {
		t.Error("the answer was waited for")
	}
	mustEqual(t, len(acks), 1)
	mustEqual(t, acks[0], nil)
	notes := h.slack.made("chat.postEphemeral")
	mustEqual(t, len(notes), 1)
	mustEqual(t, notes[0].body["channel"], any(cardsTask))
	mustEqual(t, h.a.posted[cardsKey].State, "pending")
}

func TestHandingABotWorkMakesReadsFast(t *testing.T) {
	h := newApprovalsHarness(t)
	h.a.nudge()
	mustEqual(t, h.a.hotUntil, cardsNow+cardsAfterSend.Milliseconds())
	select {
	case <-h.a.wake:
	default:
		t.Error("a nudge reads now")
	}
}

func TestApprovalsNeedTheGrokBotAppsTokensAndLeonsID(t *testing.T) {
	_, _, _, problem := approvalSettings(map[string]string{"SLACK_LEON_USER_ID": cardsOwner})
	mustEqual(t, problem, "approvals need SLACK22GROKBOT_SLACK_APP_TOKEN, SLACK22GROKBOT_SLACK_BOT_TOKEN")
	bot, app, owner, problem := approvalSettings(map[string]string{
		"SLACK22GROKBOT_SLACK_BOT_TOKEN": "xoxb-1", "SLACK22GROKBOT_SLACK_APP_TOKEN": "xapp-1", "SLACK_LEON_USER_ID": cardsOwner,
	})
	mustEqual(t, problem, "")
	mustEqual(t, bot+app+owner, "xoxb-1xapp-1"+cardsOwner)
}

// fakeSocket is a Socket Mode connection fed from a list.
type fakeSocket struct {
	mu       sync.Mutex
	incoming chan string
	sent     []string
	closed   bool
}

func (f *fakeSocket) receive() (string, error) {
	text, ok := <-f.incoming
	if !ok {
		return "", errors.New("closed")
	}
	return text, nil
}

func (f *fakeSocket) send(text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, text)
	return nil
}

func (f *fakeSocket) close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	return nil
}

func TestSocketModeAcknowledgesEachEnvelopeWithItsAnswer(t *testing.T) {
	conn := &fakeSocket{incoming: make(chan string, 8)}
	var handled []string
	var mu sync.Mutex
	socket := &socketMode{
		open: func(context.Context) (string, error) { return "wss://slack.test/link", nil },
		dial: func(_ context.Context, url string) (socketConn, error) {
			mustEqual(t, url, "wss://slack.test/link")
			return conn, nil
		},
		handle: func(_ context.Context, payload json.RawMessage, ack func(any)) {
			mu.Lock()
			handled = append(handled, string(payload))
			mu.Unlock()
			if strings.Contains(string(payload), "view_submission") {
				ack(map[string]any{"response_action": "errors"})
			}
		},
		log: func(string, map[string]any) {},
	}
	conn.incoming <- `{"type":"hello"}`
	conn.incoming <- `{"type":"interactive","envelope_id":"e1","payload":{"type":"block_actions"}}`
	conn.incoming <- `{"type":"interactive","envelope_id":"e2","payload":{"type":"view_submission"}}`
	conn.incoming <- `{"type":"events_api","envelope_id":"e3","payload":{}}`
	conn.incoming <- `{"type":"disconnect","reason":"refresh_requested"}`
	connected, err := socket.connect(context.Background())
	mustEqual(t, connected, true)
	mustEqual(t, err, nil)
	mustEqual(t, socket.status(), "connected")
	mustEqual(t, len(handled), 2)
	acks := strings.Join(conn.sent, "\n")
	for _, want := range []string{`{"envelope_id":"e1"}`, `{"envelope_id":"e2","payload":{"response_action":"errors"}}`, `{"envelope_id":"e3"}`} {
		if !strings.Contains(acks, want) {
			t.Errorf("missing ack %s in %s", want, acks)
		}
	}
	mustEqual(t, len(conn.sent), 3)
	mustEqual(t, conn.closed, true)
}
