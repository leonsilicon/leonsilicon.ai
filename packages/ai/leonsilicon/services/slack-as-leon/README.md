# @-/ai.leonsilicon.services.slack-as-leon

An MCP server that lets the Paperclip agent post in Slack as Leon, with no bot marker, using Leon's own Slack web session: a double puppet of his Slack account, in chat-bridge terms. It is served as `slack-puppet.leonsilicon.ai`, Paperclip's Slack Puppet connection. It runs as a Cloudflare Worker. Deployment is in [`apps/slack-as-leon`](../../../../../apps/slack-as-leon/README.md).

## Why

Leon's Grok Bot bots in Slack answer only Leon. Anything a bot posts is ignored, including Paperclip's own posts and Composio posts in Leon's name. A Slack app can only post as a user with that user's `xoxp-` token, and Slack stamps those posts with the app's `bot_id` and `app_id`. The only way to post without that stamp is the session Leon's browser uses: the `xoxc-` token plus its `d` cookie. A post made that way has the same shape as one Leon typed (`user`, `client_msg_id`, no `bot_id`, `app_id` or `bot_profile`; checked 2026-11-13).

## Tools

| Tool                 | Does                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slack_send_as_leon` | Posts `text` to `channel` (a `C…`/`G…`/`D…` ID, a `U…` user ID to DM, `#name` or `@Name`), optionally in `thread_ts`. Written-out bot names (`@Task Bot`) become real mentions. When a bot is mentioned or DMed it waits for the answer (default 90 s, max 150 s) until the answer has stopped changing for 8 s. Returns `channel`, `ts`, `thread_ts`, `permalink`, `replies` and a `cursor`. |
| `slack_read_as_leon` | Reads the answers to a message sent with `slack_send_as_leon`: its thread, plus top-level messages in a DM with a bot. `after` takes the cursor; `wait_seconds` waits for an answer. Refuses anything not sent through this server.                                                                                                                                                           |
| `slack_bots`         | Lists the workspace's bots with their `<@ID>` mention and Leon's DM channel with each.                                                                                                                                                                                                                                                                                                        |

The server's instructions tell Paperclip to write as Leon (first person, never mentioning Paperclip). They also tell it not to post where people will read it unless Leon asked, and never to raise money, login or security matters.

## Grok bots

Since 2026-11-21 (v2.2.0, Codex since v2.3.0) Leon's Grok Bot bots, and the Codex sessions Silicon Dot starts, use it too, to talk to Paperclip in the Slack thread of a task Paperclip handed them (see [the slack22grokbot handoff](../slack22grokbot/README.md#slack-handoff)). Grok bots connect with `SLACK_AS_LEON_GROK_TOKEN`, set as the `slack-puppet` server in Grok Bot's account-wide MCP config; Codex sessions with `SLACK_AS_LEON_CODEX_TOKEN`, through the [paperclip-thread](../../configs/silicon-dot/paperclip-thread/README.md) proxy on Leon's MacBook or in a Codex cloud environment. Each gets its own instructions and two tools only:

| Tool                    | Does                                                                                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paperclip_thread_send` | Posts a reply in a channel thread as Leon, starting `🤖 *<from_bot>*:`, and waits (default 90 s) for Paperclip, or Leon, to answer. Needs `thread_ts` and `from_bot`. |
| `paperclip_thread_read` | Reads what came after one of the bot's own posts in its thread.                                                                                                       |

- **Marked as a bot's.** Their `client_msg_id` is `de1e6a7e-b075-…` (Grok) or `de1e6a7e-c0de-…` (Codex): the usual first group, so autolinear, slack22linear and the Paperclip plugin's autolinear feature still skip it as "not Leon's words", and a second group Paperclip's own posts never use. The Paperclip plugin's `slack_as_leon_guard` lets those through with a note that a Grok bot or a Codex session wrote it, and its `slack_always_react` puts no 👀/✅ on them, so slack22linear never reads one as Leon's message being answered.
- **Contained.** Only replies in channel threads: no DMs, no top-level posts, no mentions of people, bots or channels, and no broadcasts. A bot reads only the threads of its own posts.
- **Counted apart.** `SLACK_AS_LEON_GROK_MAX_PER_HOUR` and `SLACK_AS_LEON_CODEX_MAX_PER_HOUR` (120 each) an hour, in KV keys `grok:`/`codex:<ms>:<ts>`, so a busy task can't use up Paperclip's 30.
- **Read back by Paperclip**, an agent's post shows `from: "grok_bot"` or `"codex"`; read by the agent, Paperclip's posts as Leon show `from: "paperclip"`.
- **No gateway notices.** What Paperclip's Slack gateway posts about itself (that a turn is queued, waiting for a retry or has failed, and the list of messages it missed: the notices in [`turn-failures.ts`](../../../../../apps/paperclip-plugin-leon/turn-failures.ts)) is skipped in every read and never counts as an answer, so it reaches neither the [Grok relay](../slack22grokbot/README.md#slack-handoff) nor a Codex session (Leon's rule, 2026-11-25). Relayed as Paperclip's reply, a notice makes a Grok bot stop and wait for Paperclip, spending a run to say so.
- **Task progress stays in Slack.** Paperclip's progress notes (block ID `paperclip-task-progress-note/…`) remain visible in the original Slack thread. Slack Puppet skips them when the Grok relay or a delegated agent reads the thread, so they never satisfy a wait for an answer.
- **Archived channels.** When the Grok relay checks a task thread's root (`/slack22grokbot/thread` without `after`), the answer carries `archived: true` if the thread's channel is archived (v2.5.0). The relay deletes a task bot only once its issue is Done and its channel is archived (Leon's rule, 2026-11-30).

## Limits

- **Marker.** Every post's `client_msg_id` starts with `de1e6a7e` (`CLIENT_MSG_ID_PREFIX`), and the rest is random. The [Paperclip plugin](../../../../../apps/paperclip-plugin-leon/README.md)'s `slack_as_leon_guard` drops events carrying it, so Paperclip doesn't answer its own posts. Other bots don't see any difference.
- **Refused.** The users in `SLACK_AS_LEON_BLOCKED_USERS`, which is required (Silicon Dot, in practice): no DM and no mention. Silicon Dot acts on Leon's own messages, and Paperclip hands it tasks through its Beeper chat (Leon's rule, 2026-11-12), not in Leon's name in Slack. Change this with `SLACK_AS_LEON_BLOCKED_USERS`. `@channel`, `@here` and `@everyone` are refused too.
- **Rate.** 30 messages per rolling hour (`SLACK_AS_LEON_MAX_PER_HOUR`), counted in a `RateStore` (Workers KV in production).
- **Reading.** It reads only the answers to its own posts, never other conversations.
- **Records.** None are kept. Slack is the record: `slack_read_as_leon` fetches the message and checks its marker, so any instance can read the answers and nothing but the rate counter is stored. The log has one `sent` line per post with its length, never the text.

## API

- `loadConfig(env)`: settings from a string map (the Worker's secrets and vars).
- `sessionClient(session, fetch?)`: a `SlackCall` that sends the session the way the web client does, with one retry after a short 429.
- `new SlackAsLeon(settings, slack, rateStore, options?)`: `send`, `read`, `bots`, `sessionState()` (`ok`, `invalid` or `unknown`) and `leonId()`. `memoryRateStore()` is the in-memory `RateStore`.
- `createHandler(config, service, base?)`: stateless MCP over Streamable HTTP as a `(Request) => Promise<Response>`. `POST <base>` needs the bearer token; `GET <base>/healthz` answers 503 when the session is signed out or revoked. Tool calls are answered as an SSE stream with a keepalive comment every 15 s, because proxies cut responses that stay silent for about two minutes.
- `TOOLS`, `CLIENT_MSG_ID_PREFIX`, `newClientMsgId()`, `isMarked(id)`, `linkBotMentions(text, bots)`, `tsKey(ts)`.

## Test

```sh
node --test packages/ai/leonsilicon/services/slack-as-leon/__tests__/*.test.ts
```

The tests use a fake Slack and a fake clock, so they need no session.

## Scoped Beeper reads

- `POST /internal/beeper/codex-thread` accepts `{thread: {team, channel, root}, after?}`. It verifies Leon's workspace, the exact non-shared Slack channel and an app-authored `leonsilicon_agent_thread/codex` root. Omit `after` to validate a route. Set it to the returned `cursor` to read one page. Each reply carries `ts`, `actor`, `principal`, `text` and `files`. The principal is `owner`, `workspace_bot` or `participant`. The cursor advances across skipped messages, and `more` requests another reconciliation pass. Codex's own posts, gateway notices and progress notes are skipped.
- `POST /internal/beeper/slack-marker` accepts `{channel, threadTs?, key, since}`. The channel and sending bot or user must be explicitly configured. Match the exact key in `metadata.event_payload.marker`, `client_msg_id` or a block ID. The result is `{ts}` for one matching post, `{missing: true}` after a complete scan, or `{uncertain: true}` on conflicting markers, read failure or an incomplete scan. Feed and card writers should set the metadata marker and persist the attempt time before posting. A caller must reconcile a lost write according to its own delivery policy.

These endpoints use separate bearer credentials from the MCP and legacy Grok bridge scopes. They perform bounded Slack reads. A rate limit returns to the caller so its durable alarm can schedule the retry.

`POST /slack22grokbot/marker` is available when a dedicated `SLACK_PUPPET_GROK_MARKER_TOKEN` and exact `SLACK_PUPPET_GROK_THREAD_PINS` are configured. The same thread pins scope the dedicated Grok relay bearer. beeperd's Grok relay continues to use the legacy thread and message paths with `SLACK_AS_LEON_MCP_TOKEN`.
