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
- **Tools registered in Paperclip Tool Gateway (35 tools):**
  - `dropbox_task_memory_{list,read,write,move}`
  - `slack_reply_own_thread`
  - `muse_{handoff,schedule,reply,wait,approvals,approve,app_methods,app,file}`, `slack_task_progress`
  - `slack22orca_delegate` (plus `!orca` Slack command)
  - `grok_box_browser_{session,status,retire}` (plus local Tailscale forwarder, keepalive & Linear retirement)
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
