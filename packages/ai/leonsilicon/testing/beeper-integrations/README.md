# @-/ai.leonsilicon.testing.beeper-integrations

Offline Beeper test helpers for Node 24 and local workerd. Import through the package root from tests. No helper calls a live upstream.

- `createFakeUpstreams()` returns one transport for synthetic Slack, Decisions, Grok and Linear endpoints. It denies every other origin. The separate Matrix fake belongs to task 2. Give an adapter the fake URL and transport explicitly.
- `listenLocal(fakes.handle)` serves the same endpoints on a random loopback port under `/slack`, `/openai`, `/grok` and `/linear`. For example, append `/openai/v1` for the Decisions base URL. The runner closes its listener after the test.
- Use each service's `faults.inject(match, fault, { phase, times })` to inject rate limits, hangs, truncated bodies and failures after an effect committed. `dropReply` at the `after` phase leaves the effect's fake state in place. Observe and change the seeded state to test a promotion, closure, archive or stale policy between reads.
- `ManualClock` and `ManualAlarm` consume the installed alarm when firing, allow deterministic time jumps and can fail the next schedule. Tests can re-deliver a thrown invocation and verify that a separately healthy job proceeds after a failing lookup.
- `readGoFixture` loads the existing feed state/scenario/wire fixtures, Grok text and settings, handoff blocks and both MCP catalogs from Go. Its names are listed in `fixtures.ts`. Callers validate the shape they need before use.
- `createWorkerdHarness()` runs the workspace's Wrangler in local mode with no live credentials. Pass test configs and synthetic vars. Stop and restart the process using the same harness to exercise SQLite recovery. Close the harness to remove its private state under `.wrangler/beeper-tests`. Use explicit loopback URLs and guard Worker-side fetches against other origins in each fixture. The runner is not an OS network sandbox.

`vpr -w test` runs the workspace's Node tests, including a real SQLite restart smoke test. `vp test` runs the same workspace suite through a Vitest adapter because the existing tests use `node:test`. The workerd harness is independent of the incompatible Workers Vitest pool.
