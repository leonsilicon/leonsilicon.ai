# @-/ai.leonsilicon.services.linear-issue-metadata

Publishes the existing slack22linear issue metadata snapshot to the Beeper account's Matrix account data. The publisher has no MCP tools or public routes.

## Worker wiring

- Task 14 hosts the publisher under the SQLite Durable Object class `LinearMetadata`, with the name `publisher`. Construct this package's `LinearMetadata` with `ctx.storage` and the account adapters. Its `alarm()` handles work. Forward committed directory hints to `journalChanged(wake)` and the cron watchdog to `ensureAlarm()`.
- Use `createLinearSnapshotSource` with the slack22linear service binding's fetch, its trusted origin and the existing `LINEAR_ISSUE_METADATA_TOKEN`. Missing or blank settings leave the object idle. The durable publisher switch starts disabled. Call `setEnabled` from the account's authenticated per-consumer mode controls, and include `status()` in authenticated admin status. Bind the account writer only for this publisher. Enable `nodejs_compat` for the SHA-256 signatures.
- The directory adapter supplies `mode()`, `journalHead()` and `callInbox("list_conversations", …)`. Its refresh argument must use the internal service policy that reuses a directory snapshot up to 24 hours old. The publisher requests a mapping refresh once per minute, pages by 100, and rebuilds earlier when the committed directory revision changes. The account's mode, journal generation and directory revision must refer to the same account.
- After each settled attempt the publisher schedules another snapshot in 10 seconds. A backlog can schedule a one-second continuation, and retries use finite delays of up to 60 seconds. Disabling immediately fences new reservations and dispatches. Its result reports unresolved operations by scope and room, up to 100, and their total count. Requests that already reached the account may still settle, so the account must enforce its own last-step gate.

## Account writer contract

The original `MetadataPublisher.publishMetadata(input): Promise<void>` is insufficient to distinguish a pre-PUT refusal from a lost receipt. Keep that contract for existing callers and add this private capability to `beeper-contracts/services.ts` and its public exports. The types are provisionally exported here in [ports.ts](ports.ts).

- `readMetadata(input: MetadataTarget & { expectedGeneration: number }): Promise<MetadataRead>` checks the current account generation and reads the exact room or global scope. `MetadataRead` is `{ state: "found"; record: JsonObject } | { state: "missing" } | { state: "unavailable" }`. Use `missing` for an authenticated, definitive absence on the requested scope. Treat other responses as unavailable.
- `publishMetadataChecked(input: MetadataWrite & MetadataFence): Promise<MetadataWriteOutcome>` checks the account's verified live mode, publisher gate, `expectedGeneration`, and `expectedDirectoryRevision` immediately before dispatch. Return `"not_attempted"` only when no PUT was sent. Send one PUT and return `"verified"` after matching JSON GET readback. Return `"unknown"` for anything unresolved after dispatch. Both calls have finite deadlines and are tied to the same stable account identity. A new account identity requires a different publisher object.
- `MetadataTarget` is the existing `MetadataWrite` union without `record`. The issue and project types require `roomId`. The global visibility type has no room ID. `MetadataFence` has the two expected numbers above.
- In `integrations.ts`, `LinearIssueRecord` should distinguish the normal record with `statusType` and `statusName` from the emitted tombstone `{ channelId: string; identifier: string; deleted: true }`, which omits both fields. The decoder here preserves snapshots as they are sent by slack22linear and accepts the older Go fixture fields.

## Publication and recovery

The Go rules match the snapshot's exact Slack workspace and channel, including composite bridge IDs. Issue rooms also match the issue identifier or its hyphenated name prefix. Direct rooms, group DMs and spaces are excluded. Project color and icon go to their Slack channel room, and project visibility goes to the global account. Omitting the visibility array preserves the existing global record. An empty array clears it.

The publisher revalidates the snapshot after waiting for account reads. It atomically supersedes desired records and persists each write reservation before sending it. A lost response parks that scope while independent rooms continue. The publisher retries only the readback on an unresolved attempt. A matching record verifies it and unblocks publication of the latest desired record. A missing or different record leaves it parked. An initial readback also seeds signatures from account data already written before cutover.

The publisher limits each activation to four simultaneous writer calls. Directory scans accept up to 5,000 rooms and discard incomplete or inconsistent revisions. The snapshot reader limits the body to 4 MiB and each record to 64 KiB. Status includes the Go success timestamp, published and unmatched counts and failure, along with the alarm deadline and pending and ambiguous counts.

## Offline verification

`node --test packages/ai/leonsilicon/services/linear-issue-metadata/__tests__/*.test.ts` runs the Go parity cases, timed failure and remapping cases, and a local workerd restart with a committed Matrix PUT and its response withheld. The workspace `vp test` includes the same tests. Live acceptance still needs the assembled account writer, the deployed bindings and verification that Beeper's client sees the three records during the authorized single-writer cutover.
