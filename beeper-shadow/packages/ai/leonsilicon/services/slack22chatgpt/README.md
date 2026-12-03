# @-/ai.leonsilicon.services.slack22chatgpt

Codex handoff formatting and the SQLite relay for Silicon Dot. Use `parseThread`, `isDotNetwork` and `formatCodexDispatch` at the inbox tool boundary. The canonical Go network is `chatgpt`. Pass identifiers already normalized by the inbox directory, including Go's alias mapping. Other networks keep their ordinary send path. The formatter returns the Go wire text, Slack identifier and Codex session title. The private relay uses the follow-up variant with the original Slack reply marker, participant attribution and file references.

## Route and writer wiring

The inbox app owns one SQLite Durable Object and constructs `CodexRelay` with the object SQL, alarm and its durable enablement check. Wire the object's alarm to `relay.alarm()` and the Cron watchdog to `relay.rearm()`. `relay.status()` returns counts, bounded parked-operation coordinates and the next deadline. Use `createCodexSlackReader` with Slack Puppet's service binding and the dedicated Codex-thread bearer.

The scoped agent route capability calls `reserveRoute({team, channel, root, roomId, idempotencyKey})` before the initial inbox send. Use the actual Slack app-authored root, the authenticated workspace and the same room-scoped send key throughout retries. A repeated reservation for the same intent returns its pending or ready route. An attempt to redirect either its Slack coordinates or its initial room-and-key is refused. Pass the successful initial tool receipt to `recordInitialReceipt`. The relay compares room, event and transaction against the private ledger proof for that exact reserved intent. A lost callback can recover through the same proof on the alarm. A ready route starts reading Slack history at the root, including replies posted before activation or without a callback.

The inbox writer implements these private methods, defined in `types.ts`.

- `policy(roomId)` checks live mode, current membership and the Dot network, returning the current account generation with the verdict.
- `initialReceipt(input)` finds the already-landed receipt by room and explicit key and verifies the original trusted Slack route and initial-send purpose. Persist that provenance with the initial operation so a restart can resolve it. Return null while verification is pending.
- `sendFollowUp(input)` writes the supplied, already formatted body verbatim as a scoped inbox mutation. Use its explicit key in the send ledger and atomically fence the supplied generation at reservation. Return the receipt with its verified Slack identifier. Keep this capability out of public MCP arguments.

The relay drains at most two ready routes per invocation. It advances the Slack cursor and reserves reply text together, delivers each thread in timestamp order and clears delivered text while retaining keys. Failed attempts retry after 30 seconds with Paperclip's deterministic UUID on the same account generation. A generation change or expiry of the same-device retry window parks the unresolved reply and holds later replies in that thread. Other routes can continue. An active route gets a history reconciliation deadline every 15 seconds.

## Offline evidence

- `handoff.test.ts` checks the Go golden Codex bytes, follow-up instructions, Slack coordinate validation and JavaScript trim semantics.
- `relay.test.ts` runs real local workerd with SQLite and the offline fake. It checks conflicting routes, a mismatched receipt, replies before activation, recovery without a Slack event, out-of-order and duplicate wakes, the deterministic UUID and one external effect after an accepted send loses its response.
- `alarm.test.ts` checks durable reservation after failed scheduling, independent routes and parking on an account generation change.
