# handoff (slack22chatgpt)

Paperclip hands work to Silicon Dot through the inbox’s `send_message` on the `chatgpt` network. It passes the issue’s Slack channel ID and the root of a dedicated Codex conversation. The inbox appends instructions to start or resume the Codex session named `Task slack:<channel>/<thread_ts>` and return its private session link. Both coordinates are used to find the session.

Codex exchanges messages with Paperclip in its Slack conversation using [Slack Puppet](../../../../packages/ai/leonsilicon/services/slack-as-leon/README.md#grok-bots). It posts its start, milestones, blockers, and final result. On its first read it can use the thread root as `after` to pick up peer replies that arrived before its own post. Silicon Dot also receives each reply through Beeper for delivery to that specific session. Paperclip coordinates across collaborators and keeps the issue channel updated.

Configure the Codex environment with Slack Puppet before dispatching. The [paperclip-thread client](../../../../packages/ai/leonsilicon/configs/silicon-dot/paperclip-thread/README.md) supports the MacBook’s Keychain and the cloud environment’s secret store.

This package also checks the Slack thread Paperclip gives (`slack_channel`, `slack_thread_ts`) and writes the blocks appended to a task for Codex and for a Grok bot. Their text is byte for byte what the TypeScript wrote (`testdata/blocks.json`).
