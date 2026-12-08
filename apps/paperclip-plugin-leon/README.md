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

- **Paperclip refuses the message** (its plugin host is unavailable, or it skipped the wakeup). No run exists, so the gateway keeps the message, tells the owner it is queued, and sends it again: after 15 s, then with a doubling delay up to 5 minutes, for 2 hours.
- **The plugin host is disposed.** The gateway probes Paperclip 3 s and 15 s after it starts and every 5 minutes, by sending to a session that cannot exist: "Session not found" means healthy. When Paperclip answers "disposed", the gateway asks Paperclip's API to disable and enable the plugin (at most once in 10 minutes), which takes about 5 seconds. Queued messages go out as soon as the new worker starts.
- **A run fails and Paperclip retries it** (a usage limit, a transient provider error, a lost process). The gateway follows the retry chain through Paperclip's API for up to 24 hours and delivers the reply of the run that succeeds. It never sends the message a second time. When the retry is more than 90 seconds away, the owner is told when it is due, with the provider's own words about its limit.
- **The run's event stream is lost.** The gateway reads the run's stored result every 10 seconds, so the reply still arrives.
- **The worker restarts mid-turn.** Turns are stored with their request in `slack-gateway.db`. The next worker delivers the reply of a run that was in flight and sends a message that had not reached Paperclip. Slack redeliveries of a message already seen are ignored (`seen_messages`, kept 14 days).
- **Nothing more will happen.** The owner gets a message saying why and what to do. Messages from anyone else, such as the Gmail feed, get the :x: reaction only. While a turn waits, its message carries :hourglass_flowing_sand:.
- **Slack's socket.** The replacement connection opens before the old one closes, and the connection is recycled every 10 minutes.
- **A message never arrives** (the plugin or the server was down, or a connection lost events without closing). Slack sends an event again after about 1 minute and after 5, then drops it. So the gateway also reads the history of every conversation the bot is in: 3 seconds after its socket connects when it had no connection, and every 30 minutes. A message it has no record of in `seen_messages` is handled as if it had just arrived when it is less than 2 hours old, at most 10 from people per read. An older one is not acted on, because an instruction that old may no longer be wanted: the owner gets one DM listing those from people the gateway answers ("Slack messages I missed…"). A read reaches back at most 3 days, and replies are found in threads started up to a day before the missed time. When Slack fails to return a conversation for a reason that passes (anything but a conversation that is gone or closed to the bot), the same time is read again on the next read, for 6 hours at most. `slack-catch-up.ts` holds the limits; the `slack_catch_up` feature switches it off.

The gateway needs `LEON_PAPERCLIP_API_KEY` in `/paperclip/leon-plugin/env` for all of this except the queue: a board API key of an instance admin (in Paperclip, the key named "leon-plugin-gateway"). Without it the gateway falls back to the run's events alone and cannot reload itself.

`GET /api/plugins/leonsilicon.leon/api/status?companyId=<company>&brief=1` (board auth) returns the gateway's state: `healthy`, `problems`, `hostState`, `socketConnected`, queued and followed turns, the last turn's outcome, `lastCatchUp` (the last history read) and `providerLimit`. The plugin's health in Paperclip is `degraded` while `problems` is not empty. The [watchdog](../paperclip-watchdog/README.md) on the host reads this route every minute.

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

Grok Bot's sandbox is frozen for about half a minute every few minutes (measured 2026-12-08: every 2.6 minutes, for 23 to 38 seconds, day and night). A browser call that meets a freeze returns `pending: true` with `retry_after_seconds` inside the Tool Gateway's 10-second deadline, and the agent calls again. The failed call starts a watch that wakes and probes the box every 2 seconds, so the next call finds it ready, and the plugin log records how long each outage lasted (`the box answers again after N s`). Only a box that stays out of reach for 2 minutes gets a repair request, once per outage. `grok_box_browser_status` reports `outOfReachSeconds`. In the box, the broker restarts its tailscaled at each thaw, because a thawed sandbox has a new network address and tailscaled's old connections stay dead for a minute or two.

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
