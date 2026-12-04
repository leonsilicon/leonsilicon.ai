# @-apps/paperclip-plugin-leon

Paperclip plugin (`leonsilicon.leon`) porting every feature of Leon's Hermes Cloud setup onto Paperclip (`@paperclipai/plugin-sdk`).

## What it ports

Reuses the shared TypeScript policies from [`apps/hermes-plugin-leon`](../hermes-plugin-leon/README.md) and [`apps/hermes-plugin-autodeploy`](../hermes-plugin-autodeploy/README.md) natively inside a single Paperclip plugin worker (no Python bridge):

- **Slack Socket Mode gateway** dispatching into Paperclip agent sessions (`ctx.agents.sessions`), with:
  - `autolinear` (`POST /intake` + Linear issue channel move + `@Autolinear` status prompt)
  - `slack_always_react` (👀 → ✅ / ❌ lifecycle for `slack22linear`)
  - `slack_flat_replies` (flat top-level channel replies, threaded replies in threads/DMs/bots)
  - `slack_as_leon_guard` (drops `de1e6a7e-` echoes, labels Grok `b075` & Codex `c0de` reports)
  - `slack_auto_join` (instant join on `channel_created`/`channel_unarchive` + periodic sweep + optional private-channel inviter)
  - `slack_lost_turns` (automatic startup settlement of interrupted Slack turns)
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

## Configuration

Set instance config in Paperclip Settings → Plugins → `leonsilicon.leon`, or place runtime secrets in `/paperclip/leon-plugin/env` (`0600`) on the Paperclip persistent volume. Leave `slackSocketModeEnabled: false` until Hermes Cloud's Slack gateway is stopped so Slack Socket Mode does not split events.

The Slack bot needs `files:read` for uploaded images. The gateway downloads images from the original Slack message and gives the agent local files to inspect on its first turn, including after AutoLinear moves the message. The agent and plugin worker need a shared local filesystem. Each turn can load up to 20 MiB of images. The gateway removes the temporary files when the turn ends.

## Gmail

The Gmail tools use the Gmail REST API with the same `gmail.readonly` grant Hermes and Gmail2Slack use. Supply `GMAIL_FEED_GOOGLE_CLIENT_ID`, `GMAIL_FEED_GOOGLE_CLIENT_SECRET`, and `GMAIL_FEED_GOOGLE_REFRESH_TOKEN` from Infisical's `/gmail-feed` in the private plugin env file. The tool handlers require the configured company and primary agent to match the calling run.

Enable the four Gmail tools (`gmail_search`, `gmail_get_thread`, `gmail_get_message`, `gmail_download_attachment`) for the primary agent in the Paperclip Tool Gateway, document them in the agent's `AGENTS.md` / `MEMORY.md` (replacing any legacy `$GAPI` or "Gmail isn't connected" note), and verify with a search, thread lookup, and message read. Search accepts standard Gmail queries and returns snippets, labels, and `next_cursor`. Pass it unchanged as the string `cursor` with the same query, page size, and spam/trash setting. Continue until `next_cursor` is null, including when a page is empty. The plugin keeps the Gmail API page token in the worker. If a cursor expires, for example after a worker restart, restart the query without a cursor and deduplicate by message ID. The response lists messages that disappeared during the metadata lookup in `unavailable_message_ids`.

For exhaustive searches, review all pages for each query, deduplicate message IDs, and inspect relevant message bodies and attachments. Downloads up to 25 MiB are written to private directories under `<dataDir>/gmail-downloads`. The agent needs access to that filesystem to inspect them.

Enable `gmail_attach_to_slack` for the primary agent in the Tool Gateway and grant the Paperclip Slack bot `files:write`. When Leon asks for a Gmail attachment in Slack, pass the message ID and attachment number from `gmail_get_message`. The file is shared in the original request thread, including when AutoLinear moves the task. If the tool returns `pending`, call it again with the same arguments to check delivery.

## Grok Bot browser

Paperclip agents use `grok_box_browser_action` to navigate, inspect, and interact with Chrome on Grok Bot's cloud computer. Start with `navigate` or `tabs`, take a `snapshot`, and pass its `tab_id` and a fresh `ref` to `click` or `type`. When a page opens a new tab, use `tabs` for its ID. Slack runs use the current Linear issue or Slack conversation profile by default. Other runs can pass a stable `task` to keep using the same profile across runs.

Use `grok_bot_send` for sign-in assistance in a dedicated Grok task thread. Once Grok Bot saves the login, pass a fresh task name such as `paperclip-leon-532-after-sign-in` on subsequent browser calls so the new profile can pick up the saved cookies. `grok_box_browser_session` supplies a loopback CDP URL for clients on the Paperclip host.

Set `GROK_BOX_BROWSER_TOKEN` to the broker bearer token. The plugin uses the Orca device's userspace Tailscale at `/paperclip/orca-device/tailscale` by default. Set `GROK_BOX_TAILSCALE` and `GROK_BOX_TAILSCALE_SOCKET` for a different binary or socket. Use `grok_box_browser_status` to check broker connectivity and repair status.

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
