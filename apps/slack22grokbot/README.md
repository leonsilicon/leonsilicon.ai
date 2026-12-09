# @-apps/slack22grokbot

The Worker serves authenticated Grok MCP over Streamable HTTP and exports the SQLite `GrokRelay`
Durable Object under the fixed name `relay`. Its private `GrokJournalWakes` and `GrokService` receive journal and Slack
thread wake hints. Its private `GrokRepairHost` provides the box module's budgeted parent send.

The checked `cloudflare.config.ts` describes the connected topology, including approval and repair state.
The persisted relay switch starts off and requires complete settings and a matching live account
generation before outbound work. A minute Cron rearms enabled work after a lost alarm. See the
[relay ports](../../packages/ai/leonsilicon/services/slack22grokbot/README.md) for binding and readback
contracts and the [runbook](../beeperd/SERVERLESS-RUNBOOK.md) for bootstrap order.

| HTTP                                         | Capability                                                                                                                                                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /healthz`                               | Public availability, with no account information                                                                                                                                                                                     |
| `POST /mcp`                                  | `SLACK22GROKBOT_MCP_TOKEN` and optional matching Origin. Use a stable `Idempotency-Key` for every mutation.                                                                                                                          |
| `POST /slack/interactivity`                  | Approval module validates the raw Slack signature and payload. Requires a live relay and the approvals binding.                                                                                                                      |
| `POST /repair/request`, `GET /repair/status` | `SLACK22GROKBOT_REPAIR_TOKEN`                                                                                                                                                                                                        |
| `POST /box/health`                           | `SLACK22GROKBOT_HEARTBEAT_TOKEN`                                                                                                                                                                                                     |
| `POST /box/enroll`                           | Single-use grant bound to the approved release and origin.                                                                                                                                                                           |
| `PUT /admin/mode`                            | `SLACK22GROKBOT_ADMIN_TOKEN`, body `{enabled,expectedGeneration}`. The response includes active route/cursor and in-flight/unresolved counts. Fence and wait for in-flight work to settle or quarantine it before switching writers. |

The test configuration binds the real Worker and Durable Object to named test entrypoints. All
upstream test requests are restricted to an explicit loopback server, using the shared offline fakes.
Run with `vp test`.

## Offline evidence

| Evidence                                                                                                                                            | Test                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact task handoff, journal-only reply waits, edited replies, attribution and retirement only after completion plus archive                         | `Go relay route starts a separate task, waits on journal edits, reads attribution, and retires only after Done plus archive`                                         |
| Debounce, duplicate Slack hints, lost hints, lost Slack receipts, same-post edits, echo and gateway filtering, authors and attachment chunk keys    | `Go mirror and forward cursors recover missed wakes, dropped acknowledgements, and edits without duplicate effects`                                                  |
| Exact merge key across restart and bridge failures outside the completed-send budget                                                                | `Go queue merges once with its original flush key after restart and refuses a bridge failure`                                                                        |
| 90 s and 150 s deadlines, 25-send rolling budget, five over-budget urgent sends, quoted extension, generation fencing and failed alarm registration | `Grok defaults, wait cap, approval quota, overlapping sends, failure rearm and paused generation`                                                                    |
| Duplicate roster or room names and mismatched Matrix receipts cannot silently reroute work                                                          | `ambiguous names and receipts never redirect a send or falsely count a budget debit`                                                                                 |
| Original Go handoff and policy fixtures, Grok tool schemas, origin checks and the authenticated MCP text envelope                                   | `Go golden compose, handoff, busy, acknowledgements, HTML, UTF-16 and cursors` and `tool names, schemas, instructions and authenticated MCP text envelope follow Go` |
| Real Worker, SQLite and alarm reopen after losing Matrix and Slack replies, with one event and one edited Slack post                                | `real workerd recovers lost Matrix and Slack replies across restarts and overlapping MCP retries`                                                                    |

The relay tests record the account's active-lease RPC. Assembly verifies that the real account honors
that lease on its 3 s sweep and that signed Slack intake reaches the private wake binding. Refresh
the shared lockfile in the assembly branch with the app's `@cloudflare/workers-types` catalog entry.
The live gates are Slack private-thread visibility and marker coverage, actual Beeper bridge
receipts and Grok roster identity, archive and Linear visibility, and observed latency and cost.
