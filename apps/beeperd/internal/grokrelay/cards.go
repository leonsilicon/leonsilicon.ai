package grokrelay

// Grok Bot's cards in Slack: what a bot shows when it stops for Leon (a question, an approval, a
// secret or a form to fill in), read from grokbot-admin and posted as Block Kit messages by the
// Grok Bot Slack app. This file builds the messages and decides what to post; approvals.go talks to
// Slack and grokbot-admin. 1Password requests are grokbot22zami's, which brings them to Zami.

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	_ "time/tzdata" // The binary is static: Toronto's zone has to be in it.
	"unicode/utf8"
)

// cardActionPrefix starts every action_id of a card's buttons; cardViewCallback is its form's.
const (
	cardActionPrefix = "grok_bot_card_"
	cardViewCallback = "grok_bot_card_submit"
	// cardMaxAge: a card older than this when first seen is history, not something to post.
	cardMaxAge = 12 * time.Hour
	// cardKeepDone: a closed card's record is kept this long, so a late read can't post it again.
	cardKeepDone = 24 * time.Hour
)

// card is one of Grok Bot's cards as grokbot-admin's POST /cards answers it. Its text is the bot's.
type card struct {
	Key         string          `json:"key"`
	Bot         string          `json:"bot"`
	Type        string          `json:"type"`
	Title       string          `json:"title"`
	Lines       []string        `json:"lines,omitempty"`
	Code        string          `json:"code,omitempty"`
	Options     []cardOption    `json:"options,omitempty"`
	Fields      []cardField     `json:"fields,omitempty"`
	InputLabel  string          `json:"input_label,omitempty"`
	Links       []cardLink      `json:"links,omitempty"`
	State       string          `json:"state"`
	Outcome     string          `json:"outcome,omitempty"`
	Unsupported string          `json:"unsupported,omitempty"`
	AskedAt     int64           `json:"asked_at,omitempty"`
	ExpiresAt   int64           `json:"expires_at,omitempty"`
	Slack       *cardThread     `json:"slack,omitempty"`
	OnePassword json.RawMessage `json:"onepassword,omitempty"`
}

type cardOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Style string `json:"style,omitempty"`
}

type cardField struct {
	Key         string       `json:"key"`
	Label       string       `json:"label"`
	Secret      bool         `json:"secret,omitempty"`
	Optional    bool         `json:"optional,omitempty"`
	Multiline   bool         `json:"multiline,omitempty"`
	Hint        string       `json:"hint,omitempty"`
	Placeholder string       `json:"placeholder,omitempty"`
	Initial     string       `json:"initial,omitempty"`
	Choices     []cardChoice `json:"choices,omitempty"`
	Multiple    bool         `json:"multiple,omitempty"`
}

type cardChoice struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type cardLink struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

type cardThread struct {
	Channel  string `json:"channel"`
	ThreadTS string `json:"thread_ts"`
}

// isOnePassword: a 1Password access request, which grokbot22zami brings to Zami instead.
func (c *card) isOnePassword() bool {
	return len(c.OnePassword) > 0 && string(c.OnePassword) != "null"
}

// postedCard is what slack22grokbot remembers of a card it posted (state/approvals.json).
type postedCard struct {
	Channel string `json:"channel"`
	TS      string `json:"ts"`
	// State is "pending" until the card ended, then "done".
	State string `json:"state"`
	// Digest is what the message showed, so an unchanged card isn't sent to Slack again.
	Digest    string `json:"digest"`
	At        int64  `json:"at"`
	DoneAt    int64  `json:"doneAt,omitempty"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	// Card is the card as it was posted, for answering it and for closing it when Grok Bot no
	// longer lists it. It holds the bot's text, never an answer.
	Card *card `json:"card,omitempty"`
}

// slackMessage is a message's fallback text and its blocks.
type slackMessage struct {
	Text   string `json:"text"`
	Blocks []any  `json:"blocks"`
}

type block = map[string]any

const (
	sectionLimit = 2900
	codeLimit    = 1200
	buttonLimit  = 75
)

var toronto = func() *time.Location {
	location, err := time.LoadLocation("America/Toronto")
	if err != nil {
		return time.UTC
	}
	return location
}()

// clip shortens text to limit characters (not bytes), with an ellipsis.
func clip(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit-1]) + "…"
}

// escapeMrkdwn keeps a bot's text from mentioning anyone or making a link: Slack reads <…> as one.
func escapeMrkdwn(text string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(text)
}

func permalink(channel, ts string) string {
	return "https://app.slack.com/archives/" + channel + "/p" + strings.ReplaceAll(ts, ".", "")
}

// torontoTime writes a time as Leon reads it: "10:13 a.m.".
func torontoTime(ms int64) string {
	t := time.UnixMilli(ms).In(toronto)
	return strings.NewReplacer("AM", "a.m.", "PM", "p.m.").Replace(t.Format("3:04 PM"))
}

func plainText(text string) block {
	return block{"type": "plain_text", "text": text, "emoji": true}
}

func mrkdwnContext(text string) block {
	return block{"type": "context", "elements": []any{block{"type": "mrkdwn", "text": text}}}
}

func cardHeader(c *card, owner string, ping bool) block {
	name := "Grok task bot"
	if !strings.HasPrefix(c.Bot, "Task slack:") {
		name = escapeMrkdwn(clip(cmpOr(c.Bot, "Grok Bot"), 80))
	}
	parts := []string{"🤖 *" + name + "*"}
	if c.Slack != nil && c.Slack.Channel != "" && c.Slack.ThreadTS != "" {
		parts = append(parts, "<"+permalink(c.Slack.Channel, c.Slack.ThreadTS)+"|its Slack conversation>")
	}
	if ping && owner != "" {
		parts = append(parts, "<@"+owner+"> it's waiting for you")
	}
	return mrkdwnContext(strings.Join(parts, " · "))
}

func cardBody(c *card) []any {
	lines := []string{"*" + escapeMrkdwn(cmpOr(strings.TrimSpace(c.Title), "Grok Bot is asking")) + "*"}
	for _, line := range c.Lines {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, escapeMrkdwn(line))
		}
	}
	blocks := []any{block{"type": "section", "text": block{"type": "mrkdwn", "text": clip(strings.Join(lines, "\n"), sectionLimit)}}}
	if code := strings.TrimSpace(c.Code); code != "" {
		code = strings.ReplaceAll(clip(code, codeLimit), "```", "ʼʼʼ")
		blocks = append(blocks, block{"type": "section", "text": block{"type": "mrkdwn", "text": "```" + escapeMrkdwn(code) + "```"}})
	}
	return blocks
}

func button(label, id, value string, extra block) block {
	element := block{
		"type":      "button",
		"text":      plainText(clip(label, buttonLimit)),
		"action_id": cardActionPrefix + id,
		"value":     value,
	}
	for key, val := range extra {
		element[key] = val
	}
	return element
}

// pendingCardMessage is the card as Leon sees it while Grok Bot waits.
func pendingCardMessage(c *card, owner string) slackMessage {
	blocks := append([]any{cardHeader(c, owner, true)}, cardBody(c)...)
	var buttons []any
	for index, link := range c.Links {
		if index == 3 {
			break
		}
		extra := block{"url": link.URL}
		if index == 0 {
			extra["style"] = "primary"
		}
		buttons = append(buttons, button(link.Label, fmt.Sprintf("link_%d", index), c.Key, extra))
	}
	var options []any
	styled := false
	for index, option := range c.Options {
		if index == 20 {
			break
		}
		value, _ := json.Marshal(map[string]string{"k": c.Key, "o": option.ID})
		extra := block{}
		if option.Style == "primary" || option.Style == "danger" {
			extra["style"] = option.Style
			styled = true
		}
		options = append(options, button(option.Label, fmt.Sprintf("option_%d", index), string(value), extra))
	}
	// The form is the card's main button unless a link or a styled choice already is.
	main := len(c.Links) == 0 && !styled
	var form []any
	if len(c.Fields) > 0 {
		extra := block{}
		if main {
			extra["style"] = "primary"
		}
		form = append(form, button(cmpOr(c.InputLabel, "Fill in"), "open", c.Key, extra))
	}
	if main {
		buttons = append(append(buttons, form...), options...)
	} else {
		buttons = append(append(buttons, options...), form...)
	}
	if len(buttons) > 0 {
		blocks = append(blocks, block{"type": "actions", "elements": buttons})
	}
	var notes []string
	if c.Unsupported != "" {
		notes = append(notes, escapeMrkdwn(c.Unsupported))
	}
	if slices.ContainsFunc(c.Fields, func(field cardField) bool { return field.Secret }) {
		notes = append(notes, "What you type goes straight to Grok Bot: it isn't posted or logged.")
	}
	if c.ExpiresAt > 0 {
		notes = append(notes, "Expires "+torontoTime(c.ExpiresAt)+" Toronto time")
	}
	if len(notes) > 0 {
		blocks = append(blocks, mrkdwnContext(strings.Join(notes, " · ")))
	}
	return slackMessage{Text: "Grok Bot needs you: " + clip(c.Title, 200), Blocks: blocks}
}

// doneCardMessage is the same card once it is over: what was asked, and how it ended. No buttons,
// no ping.
func doneCardMessage(c *card, outcome string) slackMessage {
	mark := "✅"
	lower := strings.ToLower(outcome)
	for _, prefix := range []string{"den", "expir", "fail", "dismiss", "skip", "cancel", "no longer", "the bot"} {
		if strings.HasPrefix(lower, prefix) {
			mark = "⚪"
			break
		}
	}
	blocks := append([]any{cardHeader(c, "", false)}, cardBody(c)...)
	blocks = append(blocks, mrkdwnContext(mark+" "+escapeMrkdwn(outcome)))
	return slackMessage{Text: "Grok Bot: " + clip(c.Title, 200) + " (" + outcome + ")", Blocks: blocks}
}

func cardDigest(c *card) string {
	options := make([][2]string, 0, len(c.Options))
	for _, option := range c.Options {
		options = append(options, [2]string{option.ID, option.Label})
	}
	fields := make([]string, 0, len(c.Fields))
	for _, field := range c.Fields {
		fields = append(fields, field.Key)
	}
	links := make([]string, 0, len(c.Links))
	for _, link := range c.Links {
		links = append(links, link.URL)
	}
	data, _ := json.Marshal([]any{c.Title, c.Lines, c.Code, options, fields, links, c.ExpiresAt, c.Unsupported})
	return string(data)
}

// cardPost is a card to post; cardUpdate a posted card's message to rewrite.
type cardPost struct {
	Key     string
	Channel string
	Message slackMessage
	Record  postedCard
}

type cardUpdate struct {
	Key     string
	Message slackMessage
	Record  postedCard
}

// planCards is one read's work: which cards to post, which posted cards to rewrite, and which
// records to forget. A card is posted once, while it is pending; after that its message only
// changes. now is in Unix milliseconds.
func planCards(cards []card, gone []string, posted map[string]postedCard, now int64, owner, fallback string) (posts []cardPost, updates []cardUpdate, forget []string) {
	seen := map[string]bool{}
	for index := range cards {
		c := &cards[index]
		if c.isOnePassword() || c.Key == "" {
			continue
		}
		seen[c.Key] = true
		record, known := posted[c.Key]
		if !known {
			if c.State != "pending" || (c.AskedAt > 0 && now-c.AskedAt > cardMaxAge.Milliseconds()) {
				continue
			}
			channel := fallback
			if c.Slack != nil && c.Slack.Channel != "" {
				channel = c.Slack.Channel
			}
			if channel == "" {
				continue
			}
			kept := *c
			posts = append(posts, cardPost{
				Key:     c.Key,
				Channel: channel,
				Message: pendingCardMessage(c, owner),
				Record:  postedCard{State: "pending", Digest: cardDigest(c), At: now, ExpiresAt: c.ExpiresAt, Card: &kept},
			})
			continue
		}
		if record.State == "done" {
			continue
		}
		if c.State == "done" {
			record.State, record.DoneAt, record.Card = "done", now, nil
			updates = append(updates, cardUpdate{Key: c.Key, Message: doneCardMessage(c, cmpOr(c.Outcome, "No longer waiting")), Record: record})
		} else if digest := cardDigest(c); digest != record.Digest {
			kept := *c
			record.Digest, record.Card = digest, &kept
			if c.ExpiresAt > 0 {
				record.ExpiresAt = c.ExpiresAt
			}
			updates = append(updates, cardUpdate{Key: c.Key, Message: pendingCardMessage(c, owner), Record: record})
		}
	}
	keys := make([]string, 0, len(posted))
	for key := range posted {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, key := range keys {
		record := posted[key]
		if record.State == "done" {
			if now-max(record.DoneAt, record.At) > cardKeepDone.Milliseconds() {
				forget = append(forget, key)
			}
			continue
		}
		if seen[key] || record.Card == nil {
			continue
		}
		// Grok Bot no longer lists it: its bot is gone, or it expired while nothing read it.
		outcome := ""
		switch {
		case slices.Contains(gone, key):
			outcome = "The bot was deleted"
		case record.ExpiresAt > 0 && now > record.ExpiresAt+60_000:
			outcome = "Expired"
		}
		if outcome == "" {
			continue
		}
		message := doneCardMessage(record.Card, outcome)
		record.State, record.DoneAt, record.Card = "done", now, nil
		updates = append(updates, cardUpdate{Key: key, Message: message, Record: record})
	}
	return posts, updates, forget
}

// cardModal is the form that collects a card's fields. Its metadata carries the card and the field
// keys.
func cardModal(c *card) block {
	fields := c.Fields
	if len(fields) > 40 {
		fields = fields[:40]
	}
	lines := []string{"*" + escapeMrkdwn(c.Title) + "*"}
	for _, line := range c.Lines {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, escapeMrkdwn(line))
		}
	}
	blocks := []any{block{"type": "section", "text": block{"type": "mrkdwn", "text": clip(strings.Join(lines, "\n"), sectionLimit)}}}
	keys := make([]string, 0, len(fields))
	for index, field := range fields {
		keys = append(keys, field.Key)
		var element block
		if len(field.Choices) > 0 {
			choices := field.Choices
			if len(choices) > 100 {
				choices = choices[:100]
			}
			options := make([]any, 0, len(choices))
			for _, choice := range choices {
				options = append(options, block{"text": block{"type": "plain_text", "text": clip(cmpOr(choice.Label, choice.Value), 75)}, "value": clip(choice.Value, 150)})
			}
			kind := "static_select"
			if field.Multiple {
				kind = "multi_static_select"
			}
			element = block{"type": kind, "action_id": "v", "options": options}
		} else {
			element = block{"type": "plain_text_input", "action_id": "v"}
			if field.Multiline {
				element["multiline"] = true
			}
			if field.Placeholder != "" {
				element["placeholder"] = block{"type": "plain_text", "text": clip(field.Placeholder, 150)}
			}
			if field.Initial != "" {
				element["initial_value"] = clip(field.Initial, 3000)
			}
		}
		input := block{
			"type":     "input",
			"block_id": fmt.Sprintf("f%d", index),
			"optional": field.Optional,
			"label":    block{"type": "plain_text", "text": clip(cmpOr(field.Label, field.Key), 150)},
			"element":  element,
		}
		if field.Hint != "" {
			input["hint"] = block{"type": "plain_text", "text": clip(field.Hint, 150)}
		}
		blocks = append(blocks, input)
	}
	blocks = append(blocks, mrkdwnContext("This goes straight to Grok Bot. It isn't posted in Slack or logged."))
	metadata, _ := json.Marshal(map[string]any{"k": c.Key, "f": keys})
	return block{
		"type":             "modal",
		"callback_id":      cardViewCallback,
		"private_metadata": string(metadata),
		"title":            block{"type": "plain_text", "text": "Grok Bot"},
		"submit":           block{"type": "plain_text", "text": "Send"},
		"close":            block{"type": "plain_text", "text": "Cancel"},
		"blocks":           blocks,
	}
}

// cardAction is what a clicked button means: open the form, follow a link, or answer with an option.
type cardAction struct {
	Kind   string // "open", "link", "option" or "unknown"
	Key    string
	Option string
}

func readCardAction(actionID, value string) cardAction {
	name, ok := strings.CutPrefix(actionID, cardActionPrefix)
	switch {
	case !ok:
	case name == "open":
		return cardAction{Kind: "open", Key: value}
	case strings.HasPrefix(name, "link_"):
		return cardAction{Kind: "link", Key: value}
	case strings.HasPrefix(name, "option_"):
		var parsed struct {
			K string `json:"k"`
			O string `json:"o"`
		}
		if json.Unmarshal([]byte(value), &parsed) == nil && parsed.K != "" && parsed.O != "" {
			return cardAction{Kind: "option", Key: parsed.K, Option: parsed.O}
		}
	}
	return cardAction{Kind: "unknown"}
}

// submittedView is the part of a view_submission payload's view that is read.
type submittedView struct {
	PrivateMetadata string `json:"private_metadata"`
	State           struct {
		Values map[string]map[string]struct {
			Value          *string `json:"value"`
			SelectedOption *struct {
				Value string `json:"value"`
			} `json:"selected_option"`
			SelectedOptions []struct {
				Value string `json:"value"`
			} `json:"selected_options"`
		} `json:"values"`
	} `json:"state"`
}

// readCardSubmission is the card and the typed values from a submitted form, keyed as Grok Bot named
// the fields.
func readCardSubmission(view submittedView) (key string, values map[string]string) {
	var metadata struct {
		K string   `json:"k"`
		F []string `json:"f"`
	}
	_ = json.Unmarshal([]byte(view.PrivateMetadata), &metadata)
	values = map[string]string{}
	for index, name := range metadata.F {
		given, ok := view.State.Values[fmt.Sprintf("f%d", index)]["v"]
		if !ok {
			continue
		}
		value := ""
		switch {
		case len(given.SelectedOptions) > 0:
			picks := make([]string, 0, len(given.SelectedOptions))
			for _, pick := range given.SelectedOptions {
				picks = append(picks, pick.Value)
			}
			value = strings.Join(picks, "\n")
		case given.SelectedOption != nil:
			value = given.SelectedOption.Value
		case given.Value != nil:
			value = *given.Value
		}
		if value != "" {
			values[name] = value
		}
	}
	return metadata.K, values
}

// answeredOutcome is the line under a card Leon answered in Slack. A typed value is never repeated.
func answeredOutcome(c *card, option string, typed bool) string {
	if typed {
		return "Sent from Slack"
	}
	if c != nil {
		for _, candidate := range c.Options {
			if candidate.ID == option {
				return candidate.Label + " (from Slack)"
			}
		}
	}
	return "Answered from Slack"
}

func cmpOr(value, fallback string) string {
	if value != "" {
		return value
	}
	return fallback
}
