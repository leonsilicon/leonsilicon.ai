# @-/ai.leonsilicon.services.beeper-inbox

Beeper's nine inbox tools over Matrix. The catalog preserves the Go tools and their consent policy. The remote media tools use upload and download handles. `createInboxMcp` serves stateless JSON-RPC over HTTP with JSON or finite SSE responses. The authenticated adapter supplies a media principal and can attach the client's existing idempotency key.

## Account wiring

Keep one `BeeperInbox` and one `CheckedMetadataWriter` per signed-in account Durable Object. Pass the account's SQLite storage for the send ledger, the authenticated Matrix transport through `createInboxMatrix`, and the persistent crypto device. Use the account's serial crypto executor for `withCrypto`. Keep directory lookup, mode, bridge observations and backup scheduling in the same account.

Room reads fetch membership, history and events directly. Validate the Matrix event room and ID before using content. The event-by-ID adapter requires the outer response to name the exact room. The crypto adapter receives the checked outer envelope and can restore a missing session from the verified backup. History accounts for edits, redactions, reactions, thread replies, other events and missing keys, with up to 100 raw events per page.

Return current trusted room classification from `sendRoom`. A send rechecks joined users, encryption, route policy and relevant device revisions. Bridged text and files require verified encryption before preparation. Encrypted sends verify current recipients immediately before each event PUT. Reactions use the Go plaintext annotation. The account's synchronous `writer(purpose)` check fences live generation, credentials and consumer intent before dispatch. Bind `sendGrok` separately from public tools. For Silicon Dot, wire `authorizeCodex` to the registered Slack route and return its authenticated workspace. Use `recordCodexReceipt` to activate on the matching Matrix receipt. The private relay can recover the receipt through `initialCodexReceipt`. It calls `sendCodexFollowUp` with its already formatted text, current generation and deterministic reply key.

`watchBridge` records the requested event window and awaits arming the account alarm. One account sweep checks immediately and then every second through the eight-second deadline. The optional request-bound wait in `bridgeStatus` must run outside the account's executors. Accept only checked receipts for the exact room, bridge sender and event. Schedule outbound backup independently by room. The account owns the alarm and its recovery.

## Ledger and publisher

The ledger preserves the Go `sends` column layout. The auxiliary `send_attempt` table freezes event type, payload, origin device, policy and first PUT time. An ambiguous PUT can be replayed only within 30 minutes on the originating device with the original transaction and payload. A changed policy or an old-device row parks that intent for reconciliation. Terminal rows drop stored wire payloads. Identical content within 15 minutes shares one send, including across explicit keys through `inbox_send_alias`. After expiry a retired derived key advances its transaction generation. The daily account job calls `ledger.prune(now)` for 30-day retention. Export canonical keys and aliases from the account, and preserve each originating device on import.

`CheckedMetadataWriter` exposes the original publication capability and the checked contract for the Linear publisher. Room issue and project data use the room scope. Project visibility uses the global user scope. The checked writer validates the live generation and directory revision immediately before the PUT and reads back exact JSON. It reserves a digest per scope and reconciles an interrupted write by a matching GET. An ambiguous scope remains parked while independent scopes can progress.

Local workerd acceptance uses the real Matrix transport, pinned crypto device and R2. The Node parity tests use Go fixtures and a synthetic transport with injected faults.
