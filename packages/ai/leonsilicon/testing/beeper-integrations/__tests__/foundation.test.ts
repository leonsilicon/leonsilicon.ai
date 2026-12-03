import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boundedRetryAt,
  checkedSweepCadence,
  settleAlarm,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  ManualAlarm,
  ManualClock,
  chunkedResponse,
  createFakeUpstreams,
  dropReply,
  fakeOrigins,
  listenLocal,
  offlineFetch,
  rateLimit,
  readGoFixture,
  waitForAbort,
} from "@-/ai.leonsilicon.testing.beeper-integrations";

test("malformed rate limit falls back, and a wake cannot report success with no new alarm", async () => {
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const upstream = createFakeUpstreams();
  upstream.linear.faults.inject(() => true, rateLimit("9".repeat(500)));
  const snapshot = `${fakeOrigins.linear}/matrix/issue-metadata`;
  await alarm.setAlarm(clock.now());
  const work = async () => {
    const response = await upstream.fetch(snapshot);
    const at = boundedRetryAt({
      now: clock.now(),
      retryAfter: response.headers.get("retry-after"),
      fallbackMs: 1_000,
      maxMs: 30_000,
    });
    await settleAlarm(alarm, { kind: "scheduled", at });
  };
  alarm.failNextSet();
  await assert.rejects(alarm.fireDue(work), /injected alarm scheduling failure/);
  assert.equal(alarm.at, null);
  // Model Cloudflare re-delivery after a thrown alarm, followed by an ordinary successful wake.
  upstream.linear.faults.inject(() => true, rateLimit("9".repeat(500)));
  await alarm.setAlarm(clock.now());
  assert(await alarm.fireDue(work));
  assert.equal(alarm.at, clock.now() + 1_000);
  assert(!(await alarm.fireDue(work)));
  clock.advance(1_000);
  assert(
    await alarm.fireDue(async () => {
      assert((await upstream.fetch(snapshot)).ok);
      await settleAlarm(alarm, { kind: "idle" });
    }),
  );
  assert.equal(alarm.at, null);
});

test("retry hints and configured sweeps always give a bounded finite delay", () => {
  const now = new ManualClock().now();
  const options = { now, fallbackMs: 2_000, maxMs: 10_000 };
  assert.equal(boundedRetryAt({ ...options, retryAfter: "8" }), now + 8_000);
  assert.equal(
    boundedRetryAt({ ...options, matrixRetryAfterMs: Infinity, retryAfter: "8" }),
    now + 8_000,
  );
  assert.equal(
    boundedRetryAt({ ...options, matrixRetryAfterMs: -1, retryAfter: "2e6" }),
    now + 2_000,
  );
  assert.equal(
    boundedRetryAt({ ...options, retryAfter: "999999999999999999999999999" }),
    now + 10_000,
  );
  assert.equal(
    boundedRetryAt({ ...options, retryAfter: new Date(now + 4_000).toUTCString() }),
    now + 4_000,
  );
  assert.equal(boundedRetryAt({ ...options, now: 8_640_000_000_000_000 }), 8_640_000_000_000_000);
  assert.deepEqual(
    checkedSweepCadence({ ordinaryMs: Infinity, activeGrokMs: 1e200, afterSendMs: 0 }),
    { ordinaryMs: 30_000, activeGrokMs: 300_000, afterSendMs: 1_000 },
  );
});

test("fake effects can commit before losing the real HTTP response", async (t) => {
  const upstream = createFakeUpstreams();
  const channel = upstream.slack.addChannel("test-feed");
  const server = await listenLocal((request) => upstream.handle(request));
  t.after(() => server.close());
  const fetchLocal = offlineFetch(new Map(), { loopbackOrigins: [server.origin] });
  const post = (key: string) =>
    fetchLocal(`${server.origin}/slack/api/chat.postMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: channel.id, text: "test", metadata: { key } }),
    });
  upstream.slack.faults.inject(
    (request) => request.url.endsWith("/api/chat.postMessage"),
    dropReply,
    { phase: "after" },
  );
  await assert.rejects(post("one"));
  assert.deepEqual(
    upstream.slack.messages.map((message) => message.metadata),
    [{ key: "one" }],
  );
  assert((await post("two")).ok);
  assert.equal(upstream.slack.messages.length, 2);
});

test("the other fakes serve the expected wire paths and support scoped faults", async () => {
  const upstream = createFakeUpstreams();
  const decisions = `${fakeOrigins.openai}/v1/decisions`;
  const call = (url: string, body: object, signal?: AbortSignal) =>
    upstream.fetch(url, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  const valid = { model: "synthetic", questions: [] };
  assert((await call(decisions, valid)).ok);
  const abort = new AbortController();
  upstream.openai.faults.inject(() => true, waitForAbort);
  const pending = call(decisions, valid, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(upstream.openai.callCount(), 1);

  upstream.grok.cards.set("card", {
    key: "card",
    type: "option",
    bot: "Task",
    title: "Question",
    state: "pending",
  });
  assert.deepEqual(
    await (await call(`${fakeOrigins.grok}/cards/answer`, { key: "card", option: "yes" })).json(),
    { ok: true, done: true, outcome: "answered" },
  );
  assert.equal(upstream.grok.cards.get("card")?.state, "done");
  upstream.linear.faults.inject(
    () => true,
    () => chunkedResponse(['{"partial"'], { truncate: true }),
  );
  await assert.rejects(async () =>
    (await upstream.fetch(`${fakeOrigins.linear}/matrix/issue-metadata`)).json(),
  );
  await assert.rejects(upstream.fetch("https://unexpected.invalid/"), /network denied/);
  assert(await readGoFixture("inboxTools"));
});
