# @-apps/paperclip-plugin-leon

Paperclip plugin (`leonsilicon.leon`, on `@paperclipai/plugin-sdk`) that connects the Paperclip agent to Leon's Slack and gives it his tools.

## What it does

Runs the shared TypeScript policies of [`@-/ai.leonsilicon.configs.leon-policies`](../../packages/ai/leonsilicon/configs/leon-policies/README.md) inside a single Paperclip plugin worker:

- **Slack Socket Mode gateway** dispatching into Paperclip agent sessions (`ctx.agents.sessions`), with:
  - `autolinear` (`POST /intake` + Linear issue channel move + `@Autolinear` status prompt)
  - `slack_always_react` (👀 → ✅ / ❌ lifecycle for `slack22linear`)
  - `slack_flat_replies` (flat top-level channel replies, threaded replies in threads/DMs/bots)
  - `slack_as_leon_guard` (drops `de1e6a7e-` echoes, labels Grok `b075` & Codex `c0de` reports)
  - `slack_auto_join` (instant join on `channel_created`/`channel_unarchive` + periodic sweep + optional private-channel inviter)
  - `slack_lost_turns` (automatic startup settlement of interrupted Slack turns)
  - `slack_catch_up` (reads Slack's history for messages that never arrived; see [Reliability](#reliability))
  - `agent_threads` (dedicated top-level Slack threads per agent handoff + SQLite Codex reply relay via `beeperd`)
- **Tools registered in Paperclip Tool Gateway:**
  - `gmail_{search,get_thread,get_message,download_attachment,attach_to_slack}`
  - `dropbox_task_memory_{list,read,write,move}`
  - `slack_reply_own_thread`
  - `muse_{handoff,schedule,reply,wait,approvals,approve,app_methods,app,file}`, `slack_task_progress`
  - `slack22orca_delegate` (plus `!orca` Slack command)
  - `grok_box_browser_{action,session,status,retire}` (plus local Tailscale forwarder, keepalive & Linear retirement)
  - `beeper_{list_conversations,get_conversation,list_messages,get_message,download_attachment,send_message,send_file,send_reaction,inbox_status}`
  - `grok_{bots,bot_send,grok_bot_read,grok_task_complete}`
  - `orca_{cli,guide,projects}`
- **Autodeploy HTTP API** (`/api/plugins/leonsilicon.leon/api/deploy` and `/status`).

## Build & Test

```sh
vp -C apps/paperclip-plugin-leon pack
node --test apps/paperclip-plugin-leon/__tests__/*.test.ts
```

`gateway-restarts.test.ts` also holds random sequences of messages, redirects and failures of Paperclip's, with the worker left alone, stopped at a random moment or killed at one. Each must answer every message once. They take minutes, so they run only when asked for:

```sh
GATEWAY_SEQUENCES=250 node --test apps/paperclip-plugin-leon/__tests__/gateway-restarts.test.ts
```

## Deploy

```sh
PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/paperclip-plugin-leon/_deploy-paperclip-plugin.sh
```

The script builds `dist/`, uploads it and runs [`plugin-install.ts`](plugin-install.ts) in the container. The installer waits for running agents to finish (up to 15 minutes), disables the plugin, replaces `dist/`, enables the plugin and checks that the Slack gateway reports healthy. If it does not within two minutes, the installer puts the previous bundle back and exits 1. `--force` skips the wait, `--rollback` restores the bundle that ran before the last install, and `--no-build` uploads `dist/` as it is. Earlier bundles (the last five) and `install.log` are in `/paperclip/leon-plugin/plugin-installs`.

**Never copy files into `/paperclip/custom-plugins/paperclip-plugin-leon` by hand.** Paperclip watches a local plugin's files and restarts its worker when one changes, and after that restart it refuses every agent message ("Host services have been disposed") until the plugin is disabled and enabled again. A hand-copied `worker.js` did this on 2026-12-07 and Slack went unanswered for 53 minutes. The gateway now reloads itself when it happens, and the [watchdog](../paperclip-watchdog/README.md) tells Leon when the bundle on the server is not the one the installer recorded. From inside the container, an agent installs a bundle it built the same way:

```sh
INSTALL_INCOMING=/path/to/dist INSTALL_LABEL=<commit> node /paperclip/leon-plugin/plugin-install.ts
```

## Reliability

What the Slack gateway does so that a message is answered, or its sender is told why not:

- **Paperclip refuses the message** (its plugin host is unavailable, it skipped the wakeup, or it did not open the session in time). No run exists, so the gateway keeps the message, tells the owner it is queued, and sends it again: after 15 s, then with a doubling delay up to 5 minutes, for 2 hours.
- **The plugin host is disposed.** The gateway probes Paperclip 3 s and 15 s after it starts and every 5 minutes, by sending to a session that cannot exist: "Session not found" means healthy. When Paperclip answers "disposed", the gateway asks Paperclip's API to disable and enable the plugin (at most once in 10 minutes), which takes about 5 seconds. Queued messages go out as soon as the new worker starts.
- **Paperclip does not say in time whether it started the run.** The plugin SDK stops waiting for the answer after 30 seconds, and Paperclip starts the run whenever it gets to the request. The gateway does not call that a failure and does not send the message again: the message carries :hourglass_flowing_sand: while the gateway looks for the run among Paperclip's, 10, 30, 70 and 150 seconds later, and follows it when it is there. Only when it is not there after the last look is the owner told, and asked to reply to have it tried again.
- **A run fails and Paperclip retries it** (a usage limit, a transient provider error, a lost process). The gateway follows the retry chain through Paperclip's API for up to 24 hours and delivers the reply of the run that succeeds. It never sends the message a second time. When the retry is more than 90 seconds away, the owner is told when it is due, with the provider's own words about its limit.
- **The run's event stream is lost.** The gateway reads the run's stored result every 10 seconds, so the reply still arrives.
- **The worker restarts mid-turn.** Turns are stored with their request in `slack-gateway.db`, in the same write that takes their messages off the held list, so a message is never both. The next worker delivers the reply of a run that was in flight. For a turn with no run on record, it first looks for the run among Paperclip's (the reason a run is started with names its turn) and follows that one. Only when there is none does it send the message again. A worker that is stopped keeps its database open for up to 7 seconds, until a run Paperclip is starting is recorded and a reply being posted is recorded as posted (`STOP_GRACE_MS`; Paperclip allows a worker 10 seconds). Slack redeliveries of a message already seen are ignored (`seen_messages`, kept 14 days).
- **The worker ends before a message's turn starts.** A received message is only in the worker's memory while the gateway works out what to do with it, and while it waits for a running turn in its conversation, also after a redirect stopped its turn and put it back among the waiting. For that time `unsettled_messages` holds its key, the event as Slack sent it and, once the gateway has worked it out, the turn's request. The next worker takes each one up from there (`recallHeld`): a waiting request goes back among the waiting of its conversation, in order, and an event is handled again as it arrived, with the owner's own words even where AutoLinear has since replaced the message with a link. Nothing is read from Slack for this, so a reply in an old thread comes back too. One that waited more than 2 hours is listed for the owner instead of acted on. A message whose handling failed is handled again by the same worker after 1 minute and after 5, and after that at each read of history. A redirect that was under way is on record with its turn (`redirect_asked`), so the next worker gives the stopped turn's messages and the newer one their turn instead of reporting the stopped run as a failure: it puts back what was held before it looks at any turn, so the stopped run is never found without the message that stopped it. `unsettledMessagesAtBoot` in the gateway's status counts what a worker found held.
- **Slack does not take a reply.** A reply is recorded with its turn before it is posted (`delivering`), with how many of its parts Slack has taken. One Slack refuses for a reason that passes is posted again: after 15 s, then with a doubling delay up to 5 minutes, about 6 hours in all. One Slack will never take there (the channel is archived or gone, the bot was removed) goes to the owner's DM with the reason, and so does one that was refused all that time. Whenever a post may have reached Slack without the gateway hearing of it, the gateway asks Slack whether the message is there before it posts it again: after a request that got no answer (a timeout, a dropped connection, a 5xx), and for a post that was under way when the worker before it ended. The same holds for an answer that pings the owner and for the Task Progress card itself: a card Slack has from this request that nobody recorded is taken up, not opened a second time, so none is left saying "Thinking…". A Task Progress card Slack does not update is tried again the same way, or its answer is posted as a message. A failure notice is owed from before it is posted until Slack has taken it, and a worker that is stopped waits for that to be on record, as it does for the hourglass on a waiting message. The follower reads each turn again before it handles it, so a reply its own handler finished meanwhile is not posted a second time. `repliesNotPosted` in the gateway's status says how many replies wait or could be posted nowhere (those stay in `active_turns.reply`), and the watchdog tells Leon.
- **Nothing more will happen.** The owner gets a message saying why and what to do. Messages from anyone else, such as the Gmail feed, get the :x: reaction only. While a turn waits, its message carries :hourglass_flowing_sand:.
- **The owner writes while a turn runs (a redirect, as Hermes did).** A conversation runs one turn at a time, and a turn can take minutes. When the owner sends a message while the owner's own turn runs, the gateway stops that run through Paperclip's API (`POST /api/heartbeat-runs/<id>/cancel`, as a board operator, so Paperclip does not wake the agent again) and waits until it has stopped. The next turn then answers the stopped turn's messages and the new one in one reply, oldest first. The agent is told which message it was answering when it was stopped, that some of that run's actions may already have happened, and that a later message overrides an earlier one. A run that finishes before it can be stopped keeps its reply, and the new message gets its own turn. A request to stop that gets no answer still counts as made: if the run ends cancelled, its messages go to the newer one's turn, and a later message asks again. Someone else's message, or an agent's report, never stops a turn: it waits, and the owner's messages that arrive while someone else's turn runs wait too, to be answered together by the next turn. Without the API key, or with the `slack_redirect` feature switched off, the owner's messages wait the same way. Until 2026-12-08 each waiting message got a turn of its own, so after a long turn every reply arrived after the next message and read as an answer to it.
- **Anything the above did not take up.** Every wait of the gateway has an end, so no turn and no held message should outlive it. The gateway checks that itself: a turn or a held message more than 15 minutes past its own limit is among the status's `problems` for an hour, so the watchdog loads the plugin again and the new worker takes it up from the record. One that is still there after that hour, and a history read that has not completed for more than 75 minutes, is in `stuck`, which the watchdog reports to Leon without reloading.
- **Slack's socket.** The replacement connection opens before the old one closes, and the connection is recycled every 10 minutes.
- **A message never arrives** (the plugin or the server was down, or a connection lost events without closing). Slack sends an event again after about 1 minute and after 5, then drops it. So the gateway also reads the history of every conversation the bot is in: 3 seconds after its socket connects when it had no connection, and every 30 minutes. A message it has no record of in `seen_messages` is handled as if it had just arrived when it is less than 2 hours old, at most 10 from people per read. An older one is not acted on, because an instruction that old may no longer be wanted: the owner gets one DM listing those from people the gateway answers ("Slack messages I missed…"). A read reaches back at most 3 days, and replies are found in threads started up to a day before the missed time. When Slack fails to return a conversation for a reason that passes (anything but a conversation that is gone or closed to the bot), the same time is read again on the next read, for 6 hours at most. `slack-catch-up.ts` holds the limits; the `slack_catch_up` feature switches it off.

The gateway needs `LEON_PAPERCLIP_API_KEY` in `/paperclip/leon-plugin/env` for all of this except the queue: a board API key of an instance admin (in Paperclip, the key named "leon-plugin-gateway"). Without it the gateway falls back to the run's events alone and cannot reload itself.

`GET /api/plugins/leonsilicon.leon/api/status?companyId=<company>&brief=1` (board auth) returns the gateway's state: `healthy`, `problems`, `hostState`, `socketConnected`, queued, followed and delivering turns, `repliesNotPosted`, `stuck`, the last turn's outcome, `lastCatchUp` (the last history read) and `providerLimit`. The plugin's health in Paperclip is `degraded` while `problems` is not empty. `problems` holds only what loading the plugin again can repair, because the watchdog does that when it is not empty. The [watchdog](../paperclip-watchdog/README.md) on the host reads this route every minute.

## Configuration

Set instance config in Paperclip Settings → Plugins → `leonsilicon.leon`, or place runtime secrets in `/paperclip/leon-plugin/env` (`0600`) on the Paperclip persistent volume. `slackSocketModeEnabled` (or `LEON_SLACK_SOCKET_MODE=true`) connects the Slack gateway. Only one gateway may connect, because Slack splits events between connections.

The Muse relay (`paperclip22muse`) keeps its state in `/paperclip/leon-plugin/paperclip22muse` (`relay.db`, and `muse-login.json` for the Muse app) and reads `PAPERCLIP22MUSE_MCP_URL`, `PAPERCLIP22MUSE_MCP_SECRET`, `PAPERCLIP22MUSE_PYTHON_BIN`, `PAPERCLIP22MUSE_WEB_SCRIPT` and `PAPERCLIP22MUSE_ROUTES_JSON` from the env file. `LEON_PLUGIN_DISABLED` lists features to switch off by name, such as `paperclip22muse` or `slack_catch_up`. The relay works the Muse app through [`@assets/museweb.py`](@assets/museweb.py) and its method table [`@assets/muse-routes.json`](@assets/muse-routes.json), run with the Muse Gadget's Python (`PAPERCLIP22MUSE_PYTHON_BIN`); the deploy script installs both in `/paperclip/leon-plugin`. Their tests (`__tests__/test_museweb.py`) need `cryptography` and run in CI.

The Slack bot needs `files:read` for uploaded images. The gateway downloads images from the original Slack message and gives the agent local files to inspect on its first turn, including after AutoLinear moves the message. The agent and plugin worker need a shared local filesystem. Each turn can load up to 20 MiB of images. The gateway removes the temporary files when the turn ends.

## Gmail

The Gmail tools use the Gmail REST API with the same `gmail.readonly` grant Gmail2Slack uses. Supply `GMAIL_FEED_GOOGLE_CLIENT_ID`, `GMAIL_FEED_GOOGLE_CLIENT_SECRET`, and `GMAIL_FEED_GOOGLE_REFRESH_TOKEN` from Infisical's `/gmail-feed` in the private plugin env file. The tool handlers require the configured company and primary agent to match the calling run.

Enable the four Gmail tools (`gmail_search`, `gmail_get_thread`, `gmail_get_message`, `gmail_download_attachment`) for the primary agent in the Paperclip Tool Gateway, document them in the agent's `AGENTS.md` / `MEMORY.md` (replacing any legacy `$GAPI` or "Gmail isn't connected" note), and verify with a search, thread lookup, and message read. Search accepts standard Gmail queries and returns snippets, labels, and `next_cursor`. Pass it unchanged as the string `cursor` with the same query, page size, and spam/trash setting. Continue until `next_cursor` is null, including when a page is empty. The plugin keeps the Gmail API page token in the worker. If a cursor expires, for example after a worker restart, restart the query without a cursor and deduplicate by message ID. The response lists messages that disappeared during the metadata lookup in `unavailable_message_ids`.

For exhaustive searches, review all pages for each query, deduplicate message IDs, and inspect relevant message bodies and attachments. Downloads up to 25 MiB are written to private directories under `<dataDir>/gmail-downloads`. The agent needs access to that filesystem to inspect them.

Enable `gmail_attach_to_slack` for the primary agent in the Tool Gateway and grant the Paperclip Slack bot `files:write`. When Leon asks for a Gmail attachment in Slack, pass the message ID and attachment number from `gmail_get_message`. The file is shared in the original request thread, including when AutoLinear moves the task. If the tool returns `pending`, call it again with the same arguments to check delivery.

## Grok Bot browser

Paperclip agents use `grok_box_browser_action` to navigate, inspect, and interact with Chrome on Grok Bot's cloud computer. Start with `navigate` or `tabs`, take a `snapshot`, and pass its `tab_id` and a fresh `ref` to `click` or `type`. When a page opens a new tab, use `tabs` for its ID. Slack runs use the current Linear issue or Slack conversation profile by default. Other runs can pass a stable `task` to keep using the same profile across runs.

Use `grok_bot_send` for sign-in assistance in a dedicated Grok task thread. Once Grok Bot saves the login, pass a fresh task name such as `paperclip-leon-532-after-sign-in` on subsequent browser calls so the new profile can pick up the saved cookies. `grok_box_browser_session` supplies a loopback CDP URL for clients on the Paperclip host.

Set `GROK_BOX_BROWSER_TOKEN` to the broker bearer token. The plugin uses the Orca device's userspace Tailscale at `/paperclip/orca-device/tailscale` by default. Set `GROK_BOX_TAILSCALE` and `GROK_BOX_TAILSCALE_SOCKET` for a different binary or socket. Use `grok_box_browser_status` to check broker connectivity and repair status.

### Through the sandbox's freezes

Grok Bot hibernates its sandbox every two and a half minutes unless one of its bots is running, and the Tool Gateway ends every plugin tool call after 10 seconds. A freeze can outlast a call, so no call depends on reaching the box in one go:

- **The box runs the action, and the plugin collects the result.** `grok_box_browser_action` sends the action to the broker under an ID the plugin chooses (`POST /v1/sessions/<task>/actions`). The broker runs it beside Chrome and keeps the result for 10 minutes. The plugin asks for the result about once a second, each time on a new connection, until 8.5 seconds have passed. Every request is safe to send again, so a freeze or a lost connection delays the answer and can neither lose an action nor run it twice.
- **`pending: true` means "call again", never "failed".** A call that runs out of time returns `pending`, `retry_after_seconds` and a `message`. The same call made again continues the same action and returns its result. A different action drops what the agent left uncollected, so a later call never gets a stale result. Two identical calls made at once are two actions.
- **The box is woken as early as Grok Bot allows.** A wake request made during a hibernation waits at Grok Bot and resumes the sandbox the moment it can be. So for 3 minutes after each browser call, and while a DevTools connection from `grok_box_browser_session` carries traffic, the plugin sends one every 2 seconds. Measured 2026-12-08 over three hibernations: the box was frozen for 3 to 12 seconds, against 8 to 38 seconds with a wake every 10 seconds or less often.
- **The box is told when to expect the plugin.** With each wake the plugin tells the broker that its next call is due within 10 seconds (`POST /v1/hold`), and when the use has ended it says so. A call that does not come is the box's one sign that nobody reaches it any more, and the broker starts a new tailscaled.
- **An action the sandbox undid is carried out again.** The sandbox comes back from a hibernation as it was a few seconds before it stopped, so an action it had already answered can be gone from the page ([grok-box-browser](../grok-box-browser/README.md#when-the-sandbox-is-frozen)). With each action the plugin names the task's last answered actions that changed something or were snapshots (up to 16, answered within 15 seconds of the last one, for 6 hours) and the broker process that answered them. A broker that no longer knows one carries it out again before the new action, and the result says so in `notice`. A snapshot is named with what it showed (the `sum` in its answer, which the agent is not shown), and an action on a ref with the snapshot the ref is from (the plugin keeps the refs of a task's last 6 snapshots): the broker takes a lost snapshot again and uses its refs when it shows the same, and otherwise the action's `error` says to take a fresh snapshot. A task's last action has no next one to name it (the click that sends the form), so 25 seconds after an answered action the plugin asks the box by itself, with a `tabs` action that carries the same names, and keeps asking for two and a half minutes while the box does not answer. What the box says to that question (an action carried out again, a Chrome that stopped) is kept and given to the agent in the `notice` of the task's next action. A click or a key press that made the page send something other than a read (a form, a save, a payment) is answered with `sent`, which the agent is not shown either, and is named with it: the broker does not carry such an action out a second time, and the agent is told to check whether it went through before repeating it. The plugin's own question says that it only asks (`ask`), so the broker leaves such an action, and one that fails when carried out again, for the agent's next action: that one is kept back if it would change the page, and told either way. Needs broker 1.7.0, 1.8.0 for the snapshots and 1.9.0 for what an action sent; an older one ignores what it does not know.
- **A Chrome that ended is said.** When a task's Chrome ended by itself, or the broker stopped it without the agent asking (30 idle minutes, a new build of the broker), the broker starts a new one and the next action's result carries `notice` (or its `error` begins with it): the tabs are gone, logins are kept, and the agent opens the page again.
- **A box that stays away is repaired.** The first unanswered call starts a watch that wakes and probes the box every 2 seconds and logs how long the outage lasted (`the box answers again after N s`). A box out of reach for 2 minutes gets one repair request per outage. `grok_box_browser_status` reports `outOfReachSeconds`.

The broker needs version 1.3.0 or later, and 1.4.0 to wait for the plugin's calls. An older one answers 404 for an action, and the tool says the box needs its setup run again. What the broker does at a thaw is in [grok-box-browser](../grok-box-browser/README.md#when-the-sandbox-is-frozen).

## Remote Beeper and Grok

Set `BEEPER_REMOTE_MCP=true` or enable **Use remote Beeper and Grok tools** in the plugin settings after the Workers have been provisioned. The default uses the local beeperd commands and Codex relay. A missing endpoint or credential in remote mode fails that capability.

| Settings                                                   | Capability                                        |
| ---------------------------------------------------------- | ------------------------------------------------- |
| `BEEPER_INBOX_MCP_URL`, `BEEPER_INBOX_MCP_TOKEN`           | Inbox tools and streaming attachments             |
| `BEEPER_CODEX_ROUTE_TOKEN`                                 | Codex route and receipt on the inbox URL's origin |
| `SLACK22GROKBOT_MCP_URL`, `SLACK22GROKBOT_MCP_TOKEN`       | Grok tools                                        |
| `SLACK22GROKBOT_REPAIR_URL`, `SLACK22GROKBOT_REPAIR_TOKEN` | Grok box repair request and status                |

Use a dedicated Slack thread for Grok and Codex follow-ups. The Worker owns reply forwarding after the Codex route has a verified receipt. The Paperclip SDK identifies the run, so an identical send in the same run reuses its operation key. For a deliberate new inbox send with identical arguments, supply a new `idempotency_key`. After an ambiguous Slack root post, check the channel for its dedicated root before continuing.

Attachments are saved under `<dataDir>/beeper-downloads` in private directories. `beeper_send_file` still accepts a local absolute `path`. The Grok box browser keeps its local broker connection and uses the Worker for repairs. Configure `GROK_BOX_WAKE_TOKEN` separately if the browser needs the direct wake capability.

Fence and reconcile the Worker writers before switching back. The original Codex database remains available for the cutover export and rollback.
