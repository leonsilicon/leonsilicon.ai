import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverRelayWake, type SlackThreadWake } from "#relay-wake";

const wake: SlackThreadWake = {
  eventId: "Ev1",
  thread: { team: "TLOCAL", channel: "C00000001", root: "1800000000.000001" },
  ts: "1800000001.000001",
};

function fakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realAbortTimeout = AbortSignal.timeout;
  let nextId = 1;
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const leakedSignals: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;
  AbortSignal.timeout = ((ms: number) => {
    leakedSignals.push(ms);
    return realAbortTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  return {
    pending: () => timers.size + leakedSignals.length,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers)
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      AbortSignal.timeout = realAbortTimeout;
    },
  };
}

test("deliverRelayWake clears its 4 s timer on every exit path and rejects after 4 s", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());

  await deliverRelayWake({ slackThreadChanged: async () => "accepted" }, wake);
  assert.equal(timers.pending(), 0);

  await deliverRelayWake({ slackThreadChanged: async () => "disabled" }, wake);
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    deliverRelayWake({ slackThreadChanged: async () => "rejected" as "accepted" }, wake),
    /relay unavailable/,
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    deliverRelayWake(
      {
        slackThreadChanged: async () => {
          throw new Error("sink down");
        },
      },
      wake,
    ),
    /sink down/,
  );
  assert.equal(timers.pending(), 0);

  let settled = false;
  const pending = deliverRelayWake(
    { slackThreadChanged: () => new Promise(() => {}) },
    wake,
  ).finally(() => {
    settled = true;
  });
  timers.advance(3999);
  await Promise.resolve();
  assert.equal(settled, false);
  timers.advance(1);
  await assert.rejects(pending, /relay wake deadline elapsed/);
  assert.equal(timers.pending(), 0);
});
