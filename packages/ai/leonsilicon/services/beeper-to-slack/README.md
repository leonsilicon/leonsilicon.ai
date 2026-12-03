# @-/ai.leonsilicon.services.beeper-to-slack

Shared implementation for the seven Beeper network feeds. `FeedEngine` accepts a journal, a SQLite database, an alarm, a clock, and explicit Slack and Decisions transports. `NetworkFeed` definitions pair one service name with its bridge network and Slack channel. The app supplies Cloudflare bindings.

Journal cursor and pending changes commit in the same transaction. Unknown rooms stay pending and can request a directory refresh once a minute. Pending edits keep their queue position and age and reset the verdict. A redaction removes the pending copy. The live sender rechecks account generation, room and canonical revision immediately before a write.

Each Slack post gets a deterministic metadata key derived from the feed, room and original event ID. The reservation is durable before sending. A known rejection can retry, and a confirmed missing thread can open a replacement root. A lost response triggers exact marker readback. A parked delivery holds later messages in its room while unrelated rooms can continue. A confirmed receipt commits the thread root, counter and queue removal together. Reconciliation deadlines survive restarts. Unresolved attempts keep their identifiers after pending copy expiry.

Decisions uses the Go `gpt-6-luna` prompt, fixed injection rules and probability thresholds. A verdict stays with the pending message through Slack retries. Failures on or after the 15-minute screening window label the message flagged. Ordinary delivery retries double from 30 seconds up to ten minutes, and pending copies expire after seven days. Alarm continuation replaces the Go process's waits, including its short provider retries.

The [offline tests](../../../../../apps/beeper-to-slack/__tests__) replay the Go wire, scenario and legacy state fixtures. The workerd test uses the real SQLite and alarm APIs, stops the runtime after fake Slack accepts a root and a reply, and checks recovery across a restart and overlapping retries.
