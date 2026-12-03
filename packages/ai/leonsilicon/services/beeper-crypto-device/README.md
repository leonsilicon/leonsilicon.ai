# @-/ai.leonsilicon.services.beeper-crypto-device

This package opens the Matrix SDK's IndexedDB store over the account Durable Object's SQLite storage.
The SDK retains the device identity, Olm and Megolm sessions, replay state and verified backup
decryption key. The account passes only its user and device IDs. It owns authentication, transport,
the serial executor, mode and generation checks, and alarm scheduling.

The loader, persistence adapter, backup, bridge fixture and restart tests originated in
[Jaws at `f9a25fc`](https://github.com/leonsilicon/jaws/tree/f9a25fc188a877ef3e6dc4b6fa10d4fe52d38d15/packages/com/leonsilicon/jaws/crypto-device).
The workspace pins the Apache-2.0 Matrix crypto-wasm SDK at 19.1.0, the IndexedDB SQLite adapter
at 0.2.0 and fake-indexeddb at 6.2.7. The foundation's fake-indexeddb patch matches the one in
that Jaws commit byte for byte.

## Account integration

- Call `openCryptoDevice(ctx, { userId, deviceId })` with the account's SQLite Durable Object
  context. Reopening with the same context reuses the machine. A different identity needs a fresh
  store. Run only one persistent account object in a crypto isolate because the adapter uses the
  global IndexedDB factory. Use a separate deployment or environment for staging devices.
- Await `flush(request)` on setup to upload device keys and on sync to drain SDK key queries. Await
  `receive(slice)` and its IndexedDB commits before decoding the timeline or acknowledging the
  to-device data. Feed batches in stream order. The SDK's automatic key requests and forwarding are
  disabled.
- `decrypt(envelope)` accepts the shared checked Matrix envelope. The decrypted body and outer
  identity stay separate. It rejects explicit SDK sender mismatches and only returns a message for
  `m.room.message`. Restored sessions whose original sender is unproven require the caller's scoped
  device-key query and an exact signed match to the outer sender or the corroborated room bridge.
  The caller owns validation of raw control events.
- Install a backup with `setBackupKey(base64, version, expectedPublicKey)` after the admin route has
  authenticated the descriptor for the supported backup algorithm. A key mismatch returns false.
  For `missing_key`, use `restoreFromBackup(roomId, sessionId, fetchSession)`, then retry decryption
  if the import succeeds. The callback gets the stored version and fetches the exact room and
  session. Absent or invalid backups return false. Transport and SDK storage failures propagate.
- Run `flushBackup(request)` in live mode through the account's bounded maintenance job. It checks that the installed
  key still matches the current server backup, then sends one SDK batch and acknowledges it. A true
  result allows another batch. Keep the job and its alarm durable if the attempt fails.
- Call `prune(request, { protectedSession, deadlineAt })` under the same executor. Supply the
  account's pending-key check. Continue bounded batches if `more` is true. Backoff and per-key
  eligibility live in SQLite. `stats()` exposes counts, byte totals, adapter timings and the most
  recent prune summary. Schedule normal maintenance even after a handled failure.

## Outbound integration

Pass the outbound room's fresh joined users, Megolm settings and history visibility to
`encryptMessage({ room, content, transport, refreshRoom })`. For bridged rooms, set
`room.expectedBridgeUserId` to the actual joined bridge sender. The optional `refreshRoom` uses
the caller's authenticated policy checks. Its default reads joined members and encryption and
history visibility state from Matrix. The device queries the SDK for current eligible devices for
that joined set, resolves missing Olm sessions, refreshes the roster during sharing and waits for
the key shares to be acknowledged before producing encrypted `m.room.message` content. Text and file
descriptors use this API. The inbox sends plaintext `m.reaction` annotations through its own ledger.

Stage the returned `m.room.encrypted` payload and its Matrix transaction ID in the send ledger.
Call `assertOutboundCurrent(room, sessionId, request, refreshRoom)` immediately before the first
event PUT. Keep the same crypto executor through staging and the first PUT, and check the live
generation at the send boundary. Once a PUT may have reached Matrix, reconcile that exact
ciphertext and transaction on the originating device. The inbox owns timeline event PUTs and media
uploads. Use an independently scheduled backup job after an encrypted send.

Room-key shares reserve their fixed Matrix transaction IDs before the PUT. An ambiguous share can
replay with the same ciphertext inside a 30-minute window and only while the roster digest is
current. A roster or policy change invalidates the group session and supersedes the old key shares.
The device parks an ambiguous key upload or one-time-key claim, which lack transaction IDs, and
surfaces `CryptoRequestParked` for operator reconciliation. A validated provider upload reply is
saved before SDK acknowledgement so a restart can complete the existing intent. An ambiguous share that outlives its
retry window needs reconciliation before reusing that room's pending key. The SDK persistently adds
tracked users from outbound rooms. Expect Olm and device records to accumulate across those rooms.

## Retention and storage limits

The seven-day hot window applies to the pinned schema 107 `inbound_group_sessions3` store. The
adapter tracks records and age in the same SQLite transaction as each IndexedDB commit. It
backfills older stores in small batches and advances age when a session is used. Pruning preserves
pending keys and the current outbound session. Before removing an older key, it reads one session
from the verified current backup and compares the decrypted index, ratchet bytes and sender keys
with the audited local pickle. It retains keys whose backup is absent, unusable or uncertain. The
SDK must remain at the pinned schema for this comparison. Recheck the
[SDK's base64 serialization](https://github.com/matrix-org/matrix-rust-sdk/blob/0063d318286423a61cad28ac7839bb617a0e8006/crates/matrix-sdk-indexeddb/src/serializer/safe_encode/types.rs)
and [vodozemac ratchet layout](https://github.com/matrix-org/vodozemac/blob/0.11.2/src/megolm/ratchet.rs)
when upgrading.

Olm replay hashes, pairwise sessions, identity and device stores remain intact. Keep SQLite,
recovery data and backups private. The production growth guard budgets 48 MiB of working space
plus three times the live record bytes and the current wasm allocation. It stops new
receive/encryption growth at an 88 MiB estimate and blocks cold hydration at 96 MiB. Watch
`growthGuardReached`, counts of aged unbacked keys and observed isolate memory. Use a separately
verified device for approved rotation if the nonprunable state keeps growing.

## Offline evidence

Run `node --test packages/ai/leonsilicon/services/beeper-crypto-device/__tests__/crypto.workerd.test.ts`
from the workspace. Both tests also run through `vp test`. They use the shared loopback fault
helpers and Wrangler runner, SQLite persistence and independent memory-only SDK devices.

- `persistent crypto receives, shares only with fresh eligible recipients and restores backup in workerd`
  covers receive and reopen, sender mismatch and encrypted control handling, a lost room-key share
  response followed by an exact transaction replay across a process restart, a parked key claim,
  text and file decryption by the bridge and another owner device, membership and device changes,
  Megolm rotation, backup readback, late-index recovery, and key eviction and restoration through a
  cold reopen.
- `profiles 2,400 rooms across real workerd cold opens` reports live record bytes, SQLite allocated
  bytes, fresh and populated open times, IndexedDB hydration, sampled V8 heap from the loopback
  workerd inspector, and SDK wasm linear memory. The heap and wasm maxima are summed conservatively.
  The fixture creates actual to-device key deliveries for 2,400 rooms across six synthetic device
  periods. The account and transport
  suites own streamed Matrix state and the combined account/parser profile.

Live Beeper must still establish bridge recipient shapes and trust, representative text and file
delivery to the bridge and a second owner device, and production backup behavior. Shadow also
validates unbacked-key growth and memory with the production account's traffic and parser.
