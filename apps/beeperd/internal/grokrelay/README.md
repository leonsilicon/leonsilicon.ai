# grokrelay (slack22grokbot)

The `slack22grokbot` service delivers Paperclip’s browser work, including work in signed-in sessions, in the bot's Beeper chat as Leon and connects the resulting task bot to its Slack thread. It also posts the bots' approvals, questions and secret forms in Slack and answers them from there ([Approvals in Slack](#approvals-in-slack)).

It is a service inside [beeperd](../../README.md) on the Paperclip host and uses its inbox to reach Grok Bot over Matrix. It was ported from TypeScript on 2026-11-26; what it sends to Grok and to Slack is byte for byte what the TypeScript relay sent (`testdata/text.json`), except where Leon changed a rule since (2026-11-27: Paperclip's Slack replies reach Grok as his own messages; 2026-11-30: every request, sign-ins included, gets its own task bot).

## Tools

| Tool                 | Does                                                                                                                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grok_bots`          | Lists the bots: the one-to-one chats on Beeper's Grok Bot network, with when each was last active and how many messages are queued for it.                                                                                                                                                                        |
| `grok_bot_send`      | Sends one task as Leon, with its Slack thread (`slack_channel`, `slack_thread_ts`, both required) and the handoff below, and waits up to `wait_seconds` (default 90, at most 150) for the reply, stopping 20 s after the bot goes quiet. A message to a bot that is still working is queued instead (see Policy). |
| `grok_bot_read`      | The latest messages of one bot's chat, oldest first, with Paperclip's own shown as "Paperclip (as Leon)". `after` takes the cursor a send or an earlier read returned.                                                                                                                                            |
| `grok_task_complete` | After Paperclip verifies the result, drains pending Grok replies and marks the bot named for that exact Slack thread for deletion. The bot is deleted once the thread's issue is Done and its channel archived ([Retiring a task bot](#retiring-a-task-bot)).                                                     |

A refused call comes back as `{ ok: false, error: { code: "slack22grokbot_error", message } }`, with a message written for Paperclip: an unknown bot lists the ones there are, and a reached budget says what to ask Leon. The tool descriptions and the server instructions in `tools.json` carry Leon's rules (how to write as him, what Paperclip may approve for him, how to save Grok usage), so they change only when he changes a rule.

## Slack handoff

Every delegation carries the channel and root timestamp. The service validates the thread with Slack before sending the handoff. The parent bot creates a worker named exactly `Task slack:<channel>/<thread_ts>`. The name gives the bridge its route.

Paperclip opens a dedicated Grok Bot discussion for the handoff and passes its exact Slack root to the relay. Paperclip brings relevant findings from other agent threads into that conversation.

- Beeper's [official Grok Bot connector](https://help.beeper.com/en_US/quick-references/ai-assistants-in-beeper) delivers the task bot's messages to the inbox journal. `slack22grokbot` copies them to Slack as marked Grok replies, about two seconds after the bot stops writing (a new message in a task bot's chat starts the next cycle 1.5 s later; otherwise the cycle runs every 15 s) and applies Beeper edits to the same Slack message. Slack replies go back to the bot's Beeper conversation. Paperclip writes to the bot for Leon (his rule, 2026-11-27), so Paperclip's and Leon's replies go as plain messages from Leon, without a leading `To Grok Bot:`; Codex's, Muse's and anyone else's start with `Slack reply from <name>:`, so the bot can tell peer input from Leon's directions. The bridge skips its own messages in both directions. Attachment messages carry their text or a file reference. Binary files and interactive cards stay in their source app.
- Paperclip starts every Grok request with `grok_bot_send`, sign-ins and setup included, so each one gets a new task bot; the primary Grok Bot only creates task bots (and runs the relay's own Grok box repairs, below). Paperclip then answers the task bot in Slack. Once Paperclip has verified the final result, it calls `grok_task_complete` with the same thread. The service drains pending Grok replies and marks the task bot for deletion; it is deleted only once its task is closed ([Retiring a task bot](#retiring-a-task-bot)).
- Task bot names use the channel ID. Ambiguous routes and missing Slack roots show up in status. The service picks up new activity after installation and uses persisted cursors on restart.

### Retiring a task bot

Leon's rule (2026-11-30): Paperclip doesn't delete a task bot until the task of its collaboration thread is marked Done and the thread is archived. A task thread lives in its Linear issue's Slack channel, and [slack22linear](../../../../packages/ai/leonsilicon/services/slack22linear/README.md) archives that channel when the issue closes, so the bot is deleted only when both hold:

- **The issue is Done.** The channel's issue, in slack22linear's issue list (`/matrix/issue-metadata`, the list the Linear publisher reads, with `LINEAR_ISSUE_METADATA_TOKEN`), has a status of Linear's `completed` type. Canceled, Duplicate and deleted issues don't count.
- **The channel is archived.** Slack Puppet says so when it checks the thread's root.

`grok_task_complete` marks the route (`closing` in `slack22grokbot.json`), copies what the bot still has for Slack, and deletes the bot at once only if its task is already closed. Otherwise it answers `deleted: false` with what it is waiting for (`kept`), and the bot keeps working in its thread, so a follow-up still reaches it. Every two minutes a cycle checks each marked route again (one read of the issue list serves them all for 30 seconds) and deletes the bot through [grokbot-admin](../../../../packages/ai/leonsilicon/services/grok-bot-roster/README.md), by its pinned roster ID, once both hold. Its channel is archived by then, so nothing more goes to Slack. Whatever it can't tell keeps the bot: no token, a channel that isn't an issue's, a list or a Slack check that fails (that one is retried two minutes later). `status.extensions.slack22grokbot.kept` lists each kept bot and why, and `daemon.log` has `slack22grokbot_task_kept` when the reason changes and `slack22grokbot_task_closed` when the bot is deleted. Paperclip never calls grokbot-admin itself.

### Enable on the Paperclip host

Render `vpx _env-file slack22grokbot-legacy` into `/paperclip/beeperd/slack22grokbot/slack22grokbot.env` with mode 600. The settings use the Slack Puppet and Grok Bot admin tokens, and slack22linear's `LINEAR_ISSUE_METADATA_TOKEN`, without which no task bot is deleted. The Paperclip plugin calls its tools with `beeperd extension slack22grokbot <tool> <json>`. Restart the daemon (`beeperd restart`) to load changed settings, and check `status.extensions.slack22grokbot`.

## Approvals in Slack

A Grok bot that needs Leon stops on a card in the Grok Bot app: a question, an approval of something its safety rules hold back, a secret or a form to fill in, a login to allow. Since 2026-11-30 (Leon: the approvals belong to slack22grokbot, so he can work without the Grok Bot app) the **Grok Bot** Slack app posts each one in Slack, and Leon answers it there. 1Password access requests are left out: only 1Password can approve one, and [grokbot22zami](../../../../packages/ai/leonsilicon/services/grokbot22zami/README.md) brings them to Zami.

```text
Grok Bot ◀─ grokbot-admin (/cards, /cards/answer) ◀─ slack22grokbot ─▶ Slack (Grok Bot app)
                                                          ▲
                                   Leon's clicks ─────────┘ Socket Mode
```

- **Reading.** [grokbot-admin](../../../../packages/ai/leonsilicon/services/grok-bot-roster/README.md#cards), which holds Leon's Grok Bot sign-in, reads the bots' transcripts. slack22grokbot asks it for the waiting cards, and the state of the ones it has on screen, every 4 seconds while a bot works or a card waits, for 10 minutes after each `grok_bot_send`, and every 20 seconds otherwise.
- **Posting.** Each waiting card is posted once, at the top level of the channel of the bot's Slack thread, pinging Leon, or in the Grok Bot app's DM with him when the bot has no thread or the app can't post there. A bot's text is escaped, so it can't mention anyone or make a link. A card more than 12 hours old when first seen isn't posted.
- **Answering.** A choice or an approval is one click. Anything typed (a secret, a form, a free answer) opens a Slack form whose values go to grokbot-admin and on to Grok Bot: never into Slack, the log or a state file. Slack closes a form 3 seconds after it is sent, so the form waits 2.3 seconds for Grok Bot; a slower answer finishes after the form closed, and a refusal or a note reaches Leon as a message only he sees, in the card's channel. Only Leon's clicks count (`SLACK_LEON_USER_ID`).
- **Ending.** When a card ends, in Slack, in the app or by running out of time, its message is rewritten to say how, without buttons or a ping. A closed card's record is kept for a day, so a late read can't post it again.
- **Clicks reach the Paperclip host** over Socket Mode: slack22grokbot holds a WebSocket to Slack open with the app's app-level token (`apps.connections.open`), opens another when Slack ends one, and acknowledges each click within 3 seconds.

The Slack app is the **Grok Bot** app: bot scopes `chat:write`, `chat:write.public` and `im:write`, Socket Mode, interactivity. Its settings in `slack22grokbot.env`:

| Key                              | Value                                                                   |
| -------------------------------- | ----------------------------------------------------------------------- |
| `SLACK22GROKBOT_SLACK_BOT_TOKEN` | The app's bot token (`xoxb-`), for posting, rewriting and opening forms |
| `SLACK22GROKBOT_SLACK_APP_TOKEN` | Its app-level token (`xapp-`, `connections:write`), for Socket Mode     |
| `SLACK_LEON_USER_ID`             | Leon's Slack user ID: the only one who may answer                       |

Without all three the approvals stay off and `status.extensions.slack22grokbot.approvals.off` says what is missing. When they run, `approvals` shows how many cards wait, the last read and the Socket Mode connection (`connected`, `connecting`, or why the last one failed). `cards.go` builds the messages and decides what to post; `approvals.go` talks to Slack and grokbot-admin; `socketmode.go` is the connection.

## Policy

Grok Bot bills by agent steps and tokens, so every message starts a costly run (`policy.go`).

- **Busy bots.** A bot counts as busy when Leon's last message has no reply yet (for up to 10 minutes), when it posted in the last 60 s, or when it has only acknowledged so far. A message for a busy bot is queued. The flusher sends a bot's queue as one numbered message when the bot goes idle, or after 20 minutes. `urgent: true` skips the queue, for a stop or a correction.
- **Budget.** 25 relayed messages per rolling hour. At the limit the call is refused and tells Paperclip to ask Leon. His words, passed as `leon_approved_more`, allow 25 more that hour. Up to 5 urgent sends an hour go out past the limit.
- **Linear Bot and Todoist Bot** are refused unless `needs_bot_because` says what Paperclip's own Linear and Todoist tools can't do.

## Grok box upkeep

Every Grok bot runs in Leon's Grok Bot cloud computer, which also hosts [grok-box-browser](../../../grok-box-browser/README.md), the Chrome per Linear task that the Paperclip plugin's `grok_box_browser` tools drive. That machine restarts without notice and nothing in it starts the broker again, so the relay keeps it set up (`grok-box.ts`):

- **On the way out.** Before each message it sends a bot, the relay checks the broker's `/health` over the Paperclip host's tailnet link (`tailscale nc`, cached for a minute). While the box is down it puts the setup before the message, at most once every 30 minutes, for the bot to run in its own terminal first. That costs no extra Grok run.
- **On its own.** When Paperclip's browser finds the box down, the plugin leaves a repair request, which the relay reads from `$PAPERCLIP_HOME/grok-box-browser/repair-request.json`. Within a minute the relay sends the setup to the parent bot (`Grok Bot`) as a message of its own, at most once an hour and only while that bot is idle, and checks the broker five minutes later. The outcome goes to `repair-status.json`, which the plugin turns into what Paperclip is told; after two failed repairs in a row, Paperclip is told to ask Leon.
- **The setup** downloads `apps/grok-box-browser/box/up.sh` and `broker.mjs` from this public repository (`leonsilicon/leonsilicon.ai`) at the commit checked out in `$PAPERCLIP_HOME/grok-box-source`, a sparse checkout of that folder, checks them against that checkout's sha256, writes the broker's token and runs `up.sh` with `GBB_HOME=/workspace/paperclip-browsers`, the box's home. When the box is off the tailnet, the relay mints a one-time `tag:grok-box` join key with a Tailscale OAuth client that can only create such keys.

It reads `GROK_BOX_BROWSER_TOKEN`, `GROK_BOX_BROWSER_HOST`, `GROK_BOX_BROWSER_PORT`, `GROK_BOX_TAILSCALE`, `GROK_BOX_TAILSCALE_SOCKET`, `GROK_BOX_TS_OAUTH_CLIENT_ID` and `GROK_BOX_TS_OAUTH_CLIENT_SECRET` from `$GROK_BOX_ENV_FILE`, else `$PAPERCLIP_HOME/.env` (the plugin reads the same keys), and does nothing without the token. `GROK_BOX_HOME`, `GROK_BOX_MIRROR`, `GROK_BOX_SOURCE_PATH` and `GROK_BOX_SOURCE` in the same file name a box that was set up under other names, so that the keeper keeps it where it is ([the Grok box](../../../grok-box-browser/README.md#the-grok-box)). `status.extensions.slack22grokbot.grokBox` shows the last upkeep and repair.

## How it works

```text
Paperclip plugin ─▶ beeperd extension slack22grokbot ─unix socket─▶ beeperd daemon ─▶ relay ─inbox tools─▶ matrix.beeper.com
```

- **A service inside the daemon** (`service.go`). Each tool call comes from a process of its own (`beeperd extension` or `beeperd mcp`), and the queue, the budget and the flusher need exactly one owner. The daemon already is the one owner of the Beeper device, so the relay runs in it, and every caller is a stateless client of its socket.
- **It reaches Beeper only through the inbox** (`backend.go`): `list_conversations` for the bots (network `grok`, one-to-one chats), `send_message` to send, and the inbox's journal of new messages to follow a chat. So the inbox's send ledger and its plaintext guard apply to the relay too.
- **It follows chats through the journal, not through history.** A page of history costs the inbox about half a second per message. The journal has every message as sync delivered it, so the relay waits on it for a reply (it answers the moment something arrives), judges whether a bot is busy from the chat's last 25 minutes in it, and serves a follow-up `grok_bot_read` from it. It reads one capped page of history (20 events at most) only when the journal can't answer: in its first 25 minutes after a gap, for a cursor older than its coverage, or for more of the latest messages than it holds.
- **Sends can't double.** Each send carries its own key, which the inbox turns into one Matrix transaction ID. A queue flush derives its key from the queued items, so a flush retried after a lost answer reuses it and the homeserver drops the repeat.
- **Bridge failures are errors.** When the Grok Bot bridge reports that a message failed, the send is refused with the bridge's reason and doesn't count against the budget.
- **Cursors** use `<timestamp>:<event ID>`.
- **Replies that are still being written.** A bot may edit one message as it writes. An edit counts as activity, and the replies returned are the texts as they last read.
- **Old messages aren't replies.** Reading history, or a bridge filling in the past, can make sync deliver an old message. The wait only counts messages sent after the relay's own (with a minute of slack for clocks).

## State

Under the service's directory, `/paperclip/beeperd/slack22grokbot/state/` on the Paperclip host (mode 600, written atomically):

| File                  | What                                                                      |
| --------------------- | ------------------------------------------------------------------------- |
| `outbox.json`         | Messages queued for busy bots                                             |
| `budget.json`         | The last hour's sends and Leon's approvals                                |
| `paperclip-sent.json` | The last 2,000 message IDs Paperclip sent, so reads can tell it from Leon |
| `approvals.json`      | The cards posted in Slack: where each message is, and whether it waits    |

`slack22grokbot.json` in the service's directory holds the Slack routes, delivery cursors, and the routes marked for deletion (`closing`). Events go to the inbox's `logs/daemon.log` tagged `slack22grokbot`: bot names, counts and reasons, never message text.

## Test

```sh
go -C apps/beeperd test ./internal/grokrelay/ ./internal/handoff/
```

Offline, with fakes for the inbox, the journal, Slack Puppet, the admin service, Slack's Web API and Socket Mode, and `tailscale`: the policy, the queue and its merged flush, a flush retried with the same key, the budget and its extension, waiting for a reply that is still being edited, cursors, the Slack bridge both ways, the Grok box upkeep, the state files the TypeScript relay saved, and the approvals: what is posted where and when it is rewritten, Leon's clicks and forms (and nobody else's), a secret that reaches nothing but grokbot-admin, slow and refused answers, and the acknowledgements Slack gets.
