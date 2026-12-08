# @-/ai.leonsilicon.services.grok-bot-roster

Leon's own client of the Grok Bot API, with two jobs: an MCP server that lets his Grok Bot bots list his bots and delete any of them, and the [card endpoints](#cards) through which slack22grokbot shows a bot's approvals, questions and secret forms in Slack and answers them, and grokbot22zami brings its 1Password requests to Zami. It is the only holder of Leon's Grok Bot sign-in. The Grok Bot app gives bots tools to create, rename and message bots, but not to delete one: only Leon can, by right-clicking it in the sidebar. So a bot that spins up a helper for one task (to work in parallel, or to answer in one place) had no way to clean up, and the roster fills toward its limit of about 50 bots. It is served as `grokbot-admin.leonsilicon.ai` (named `grokbot-admin` in Grok Bot) and runs as a Cloudflare Worker; the package, app and Worker kept their first name, grok-bot-roster. Deployment is in [`apps/grok-bot-roster`](../../../../../apps/grok-bot-roster/README.md).

## How it reaches Grok Bot

Grok Bot's backend is Cursor's `aiserver.v1.GrokBotService`, a Connect RPC API on `api2.cursor.sh` that also takes JSON. The desktop app deletes a bot with `DeleteGrokBotAgent {id}` and lists them with `ListGrokBotAgents {}`; this server makes the same two calls (`api.ts`), with the headers the app sends (`x-cursor-client-type: sand`).

It signs in as Leon with a session of its own, made with Cursor's CLI sign-in (`cursor.com/loginDeepControl`, then `api2.cursor.sh/auth/poll`), not the desktop app's. So it can be signed out on its own, and its refreshes never touch the app's session. A session token lasts 60 days. `POST /oauth/token` with Cursor's public client ID returns a new 60-day token and no new refresh token, and the newest token works as the next refresh token (checked 2026-11-21). The Worker refreshes once less than 30 days are left, on any call and in a daily cron, so it stays signed in without anyone.

## Tools

| Tool              | Does                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grok_bots_list`  | Every bot: `id` (numeric, what the API takes), `agent_id` (the UUID a bot sees as its own ID), `name` and `created_at`.                                  |
| `grok_bot_delete` | Deletes one bot, by `bot` (its ID or agent ID) alone. Deleting erases its profile, conversations, memory, routines and attachments, and can't be undone. |

A refused call comes back as `{ ok: false, refused }` with a message written for the bot that asked.

## Which bots can be deleted

Any of them, Leon's own bots and the calling bot included, as often as asked (Leon's decision, 2026-11-21; the first version allowed only bots named "Helper …" or "Reply …", never his 14 original bots, at most 20 an hour). The ID alone is enough; a version that also asked for the bot's exact name lasted under an hour. Deleting is permanent and the API has no restore call. An ID that isn't one of Leon's bots is refused, and Grok Bot's backend decides the rest (it refuses a bot Leon may not delete).

Each deletion is logged with the bot's ID and name (Workers observability).

## Where Grok Bot gets it

It is in Leon's account-wide MCP config, which every bot uses, as `grokbot-admin` with the URL `https://grokbot-admin.leonsilicon.ai/mcp` and an `Authorization: Bearer …` header. That config is `DashboardService/GetMcpConfig` and `SetMcpConfig` on the same API. The app edits it by reading it with secrets redacted and saving it back with one change, the server keeping the redacted values; the entry was added the same way on 2026-11-21 (as `grok-bot-roster`, renamed the same day with `serverRenames`), and the other servers' headers were checked afterwards.

## Cards

A bot that needs Leon stops and shows a card in the Grok Bot app: a question, an approval, a secret or a form to fill in, a login to allow. Two services read and answer them through two endpoints here, with the same bearer token (`cards.ts`): [slack22grokbot](../../../../../apps/beeperd/internal/grokrelay/README.md#approvals-in-slack) posts them in Slack, and [grokbot22zami](../grokbot22zami/README.md) takes the 1Password requests to Zami (Leon's split, 2026-11-30).

| Request                                     | Does                                                                                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /cards {track?: [key]}`               | The cards waiting for Leon, plus the current state of each card in `track` (the ones the caller has on screen). Answers `{ ok, cards, gone, hot }`: `gone` lists tracked cards whose bot was deleted, and `hot` says a bot is working or a card is waiting. |
| `POST /cards/answer {key, option, values?}` | Answers one card: `option` is one of the card's `options[].id`, or `submit` with `values` keyed by its `fields[].key`. Answers `{ ok: true, done, outcome? }`, or `{ ok: false, error }` with a reason written for Leon.                                    |

A card is `{ key, bot, type, title, lines, code?, options, fields, links, state, outcome?, unsupported?, asked_at?, expires_at?, slack?, onepassword? }`. `onepassword` marks a 1Password access request: `{ access_request_id, app_link, logins: [{ website, reason }] }`, where `app_link` is the `onepassword://grant-brokered-access?…` link that opens it in the 1Password app. `key` is `<agent ID>/<entry ID>`, and `slack` is the thread the bot works for: the one a task bot is named for (`Task slack:<channel>/<thread_ts>`), or the one named in the last handoff the bot got.

The Worker relay uses a separate `GROK_ROSTER_RELAY_TOKEN`. This scope can query an exact card, receives `actionVersion` for supported pending actions, and must send `expectedVersion`, `expectedAction` and `interactionId` to answer. The existing roster bearer continues to use the card fields and request shapes above.

**Reading.** `ListGrokBotAgents`, then `ListGrokBotAgentStatuses`, then `ListGrokBotTranscriptEntries` for each bot that worked in the last half hour or has a tracked card (the last 60 rows, further back for a tracked card). A row is JSON, `{ kind: "send-message", id, message: { type, … } }`, and the card's outcome is in the row (`respondedValue`, `credentialResolution`, `formResolution`, …) or in the card's own `status`. A poll with nothing to read is two calls and about 0.4 s.

**Answering** makes the call the desktop app makes for that card, after reading the card again, so a card that ended meanwhile is refused:

| Card (`message.type`)                            | Call                                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `widget`                                         | `RespondGrokBotWidget`, `DismissGrokBotWidget`                                       |
| `secret-request`                                 | `SubmitGrokBotSecret`                                                                |
| `user-form`                                      | `SubmitGrokBotUserForm`, `DismissGrokBotUserForm` (a phone call's question)          |
| `app-secrets-request`                            | `AppPublishService/CreateAppSecret`, `DeclineAppSecrets`                             |
| `credential-request`, `browser-login`            | `ApproveOnePasswordCredentialRequest`, `DenyOnePasswordCredentialRequest`            |
| `credential-request`, `brokered-login`           | None: approved in 1Password. Option `recheck`: `NudgeOnePasswordAccessRequest`       |
| `auto-review-approval`, `meeting-join-consent`   | `ResolveGrokBotAutoReviewApproval`                                                   |
| `connector-grant`                                | `ResolveGrokBotConnectorGrant`                                                       |
| `local-tool-permission`, `virtual-card-approval` | Deny only (`ResolveGrokBotLocalToolPermission`, `ResolveGrokBotVirtualCardApproval`) |
| `wallet-approval`                                | None: a link to its approval page                                                    |

**An answer Grok Bot doesn't confirm.** Grok Bot can take an answer and still drop the connection: on 2026-11-30 a secret for the cloud computer, which was paused, came back as HTTP 502 and was saved a minute later. So before a secret that is written into the cloud computer, the service wakes it (`EnsureSandBox`), and after a 5xx, no answer within 10 seconds, or a refusal that says the secret is still being saved, it watches the card for 12 seconds. A card that closed means the answer landed. One that is still open answers `{ ok: true, done: false, note }`: slack22grokbot leaves the card up and tells Leon it may yet close.

The shapes and calls were read from Grok Bot 1.3.0's desktop app on 2026-11-30 and checked against Leon's own transcripts; a newer app can change them. The app answers this way for bots on the `temporal` harness, which all of Leon's are. A card of a type this doesn't know is ignored, and one it can't read is logged as `card_unreadable`.

**What it never does:** log a request or a value (an answer can be a password; the log has the card's ID, its type and the button), approve a payment (that takes Leon's passkey), or save anything typed to Grok Bot's vault.

## Waking the cloud computer

`POST /sandbox/ensure` with the same bearer token calls `GrokBotService/EnsureSandBox`, as the desktop app does, and answers only `{ runState }`. Grok Bot pauses Leon's cloud computer when no bot is running, so the [Paperclip plugin](../../../../../apps/paperclip-plugin-leon/README.md) calls this before it uses [grok-box-browser](../../../../../apps/grok-box-browser/README.md), the Chrome in that machine. The descriptor's gateway, VNC and port tokens stay in the Worker.

## API

- `GrokBotApi(store, options?)`: `call(method, body)`, `ensureFresh()`, `sessionState()` (`ok`, `signed_out` or `unknown`). A `SessionStore` holds `{ accessToken, refreshToken }`; `memorySessionStore()` is the in-memory one.
- `Roster(api, options?)`: `list()`, `delete({ bot })`.
- `Cards(api, options?)`: `list(track?)`, `answer({ key, option, values? })`. A refused answer throws `CardRefused`.
- `createHandler(config, roster, api, cards?)`: stateless MCP over Streamable HTTP as a `(Request) => Promise<Response>`. `POST /` or `/mcp` needs the bearer token, as do `/sandbox/ensure` and, with `cards`, `/cards` and `/cards/answer`; `GET /healthz` answers 503 when the sign-in is gone.
- `loadConfig(env)`, `TOOLS`, `instructions`, `jwtExpiryMs(token)`.

## Test

```sh
node --test packages/ai/leonsilicon/services/grok-bot-roster/__tests__/*.test.ts
```

Offline, with a fake GrokBotService: the list, deleting any bot by ID or agent ID, no hourly limit, refusals that delete nothing, refreshing near expiry and after a 401, the fallback to the newest token, and the MCP endpoint. For the cards: which are listed, the Slack thread each belongs to, every kind's answer as the app sends it, refusals, 1Password requests and their recheck, and the endpoints.
