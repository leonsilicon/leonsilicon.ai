# @-apps/beeper-to-slack

The private Worker runs one SQLite `SlackFeed` Durable Object under each of the seven exact service names. Its default HTTP handler returns 404, and its config disables public routing (no domain, workers.dev or preview URLs). The Worker has no tools.

`cloudflare.config.ts` registers the private Worker and the seven named feed objects. The account binding supplies each feed's additional writer gate. `FeedControls` is available only to authorized Worker bindings. The optional Slack Puppet binding looks up exact feed-delivery metadata when the configured bot cannot read it.

## Assembly contracts

- Bind `BEEPER_INBOX` to `beeper-inbox#InboxService`. The consumer uses `journalHead`, `changes`, `rooms`, `senderNames`, `mode`, and `callInbox("list_conversations", { refresh: true, limit: 1 })` for an unknown room. Unfiltered journal pages must include canonical revisions in order. The fresh check reads a room-filtered page at `after = rev - 1` and expects the current revision first.
- Bind the inbox queue fanout to `beeper-to-slack#FeedWakes` and call `journalChanged(JournalWake)`. It awaits fanout to every feed, with at most three calls in flight. A failed call fails the wake so the queue can retry it. The per-minute Cron Trigger repairs alarms for enabled feeds.
- Bind `beeper-to-slack#FeedControls` separately and only to the inbox admin Worker. It exposes `status(name)`, `setEnabled(name, enabled)`, `importLegacy(name, state)`, `exportLegacy(name)`, and `resolve(name, eventId, slackTs)`. A pause fences new Slack attempts immediately, waits for any issued call to settle, and returns unresolved identifiers. A feed starts disabled. First live enable without imported state starts at the current head.
- `importLegacy` accepts the Go feed state for a fresh paused object while the account is fenced. The state cursor must be within the promoted journal's floor and head. Stage, verify and promote the matching journal first. Export requires a paused consumer and resolved message writes. The admin caller must protect the message content in imports and exports and retain quarantined operations during cutover.
- Optionally bind `SLACK_MARKERS` to a scoped reader implementing `SlackPuppet.findMarker`. It must recognize `metadata.event_type = "beeper_feed_delivery"` and `metadata.event_payload.key` in the requested channel or thread. The fallback uses the feed bot and Slack history or reply history with metadata enabled. Missing, failed and incomplete reads retain a parked operation. Use `resolve` while paused only after verifying the exact Slack receipt.

## Bindings

The `#beeper-to-slack` Varlock filter supplies `SLACK_BOT_TOKEN`, `OPENAI_API_KEY`, and optional comma-separated `FEED_INVITE`. The optional `BEEPER_FEED_ROOM_IDS_JSON` object maps exact feed names to arrays of exact Matrix room IDs. An omitted entry copies all rooms of the network. An empty array copies none. For credentials or invites that differ from the common settings, `BEEPER_FEED_OVERRIDES_JSON` maps feed names to objects with only `SLACK_BOT_TOKEN`, `OPENAI_API_KEY`, and `FEED_INVITE` overrides. Absent or invalid settings leave that feed inert.

Verify live Slack membership, history and metadata visibility, including private rooms and thread replies, before enabling a feed. FeedWaker and AutoLinear continue to receive the same Slack feed events and text.

The [service README](../../packages/ai/leonsilicon/services/beeper-to-slack/README.md) describes the delivery state machine and offline tests.
