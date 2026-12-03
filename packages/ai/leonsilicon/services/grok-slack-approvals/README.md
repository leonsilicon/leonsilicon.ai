# @-/ai.leonsilicon.services.grok-slack-approvals

Publishes Grok Bot's waiting cards in Slack and accepts Leon's signed button and modal callbacks.
Cards use a top-level task-channel post, with Leon's app DM as the fallback after a definite channel
rejection or when the card has no task route. The first post mentions Leon. Updates keep the same
Slack timestamp. A closed message shows its outcome and has no mention or actions. Discovery skips
cards first seen after 12 hours. Closed records stay for 24 hours. Zami continues to read 1Password
cards directly from the roster.

## Worker wiring

- Make a private named Worker entrypoint implement the task 8 `ApprovalRelay` port with
  `GrokSlackApprovals.tick(input)` and `GrokSlackApprovals.interactivity(request)`. Build the
  service with the entrypoint's `ctx.waitUntil` for each invocation. The Slack request goes to the
  entrypoint with its original headers and form body. The service checks the live gate within the
  callback deadline. Keep the outer app route to a binding check and direct dispatch so an additional
  relay or account RPC cannot consume Slack's three seconds before verification.
- Re-export `GrokApprovalStateObject` from the `/worker` subpath, add a private SQLite migration
  and binding, and use a stable name such as `approvals`. The object's stub is the `state` port.
  Task 8's existing relay alarm owns scheduling at four seconds hot and 20 seconds idle. The approval
  state contains due times, sweep leases, delivery receipts and interaction reservations. There is
  no separate approval poller or queue.
- Pass the live `GrokService.canWrite()` gate, the Grok app's signing secret, the expected team
  and app IDs, and Leon's Slack user ID. Use `approvalSlack` with the Grok app bot token and
  `https://slack.com`. Use `approvalRoster` with the existing scoped roster binding and bearer.
  The roster adapter distinguishes an HTTP 200 application refusal from a transport failure.
  The roster checks the current card before answering it.
- Wire `ApprovalMarkerReader.findMarker` to the scoped Slack reader. It receives the exact
  `channel`, decimal `since`, `appId`, `eventType` and hex `key`, with no thread timestamp
  for these cards. Look for an app-authored top-level message with
  `metadata.event_type = "grok_card_approval"` and `metadata.event_payload.key = key`.
  Return the timestamp only for one matching message. Return uncertainty for incomplete history
  or multiple matches. The Grok app retains its three posting and DM scopes.
- Include the private state object's `status()` counts in administrative fence and recovery
  reporting. A cutover needs to seed Go `approvals.json` entries while fenced, with the original
  key, channel, opaque timestamp, age and expiry. Verify an old pending post before importing it as
  `posted` and reconcile unknown sends before enabling output. The private `replace` port uses
  revision zero for new records. Keep imported closed entries in `closed` with `closedAt` set
  and `dirty: false`. Assembly owns export, import and operator authorization.

## Callback and recovery behavior

The HTTP endpoint checks a five-minute timestamp window and HMAC on the bounded form bytes before
decoding Slack's payload. A callback names the stored card and its exact message or the recorded
Slack view and opener. Blocks acknowledge without waiting for the roster. An opener spends its
single-use Slack trigger immediately in the request's background work. A submission waits at most
2.3 seconds for its inline response. A fast, definite refusal keeps the view open. Slack deliveries
without a per-submit trigger use the view ID for deduplication, so Leon opens a fresh view to retry
such a refusal.

The background continuation shares the request's lifetime. The roster receives field values
directly, and SQLite RPC, post bodies and logs have only presentation and action metadata. Typed
outcomes and unexpected typed refusal details use fixed wording to avoid echoing the form.
An ambiguous answer stays reserved until the roster confirms closure or a fresh read after three
minutes still finds the card pending. A new manual interaction can then re-enter the value. An
ambiguous Slack post stays parked until marker readback identifies the original timestamp, even
when complete history currently looks empty. Once the timestamp is known, edits can safely retry.

## Offline checks

| Evidence                                                                                  | Test                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go question text, modal controls, escaping, choice decoding and Toronto expiry            | `Go card text, choices, Toronto expiry, escaping and form field mapping`                                                                                                                                                                                                                        |
| Signature, timestamp, actor, app, exact message and option validation                     | `signed HTTP refuses forged, stale, oversized, wrong actor, channel, app, workspace and choice callbacks`                                                                                                                                                                                       |
| Top-level routing, DM fallback, current post updates and closed retention                 | `Go top-level task channel, one ping, exact DM fallback and same-post updates across reopen` and `Go age, terminal rewrite, deleted bot, expiry and 24-hour closed record retention`                                                                                                            |
| Acknowledgement, duplicate interaction, fast modal, refusal, timeout and secret isolation | `Go option ACK does not wait for the roster, concurrent and restarted retries answer once`, `Go fast views.open and typed refusal, exact view receipt, fresh retry and no echoed submission` and `Go slow form acknowledges at 2.3 seconds, then only Leon sees a safe delayed note`            |
| Parked Slack delivery and ambiguous answer readback                                       | `ambiguous Slack post parks on missing readback, then reconciles the exact original message`, `unknown answer stays reserved until a fresh pending read and requires a new manual action` and `real workerd alarm and SQLite recover after lost Slack and typed roster replies across restarts` |
| 1Password card goes through the existing Zami flow                                        | `1Password fixture reaches the existing fake-backed Zami/OpenID flow and is absent from Slack`                                                                                                                                                                                                  |

Live validation needs the authorized Slack manifest switch, signing secret and app and workspace
IDs. Check private and DM marker visibility, exact callback payloads, trigger and acknowledgement
latency, and roster state after an ambiguous answer.
