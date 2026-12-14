import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { BUILD, createBroker, settings, tailnetKeeper } from "../box/broker.mjs";

/** A stand-in tailscaled, and a clock the test moves. */
function world({ running = true, ready = true } = {}) {
  const calls = [];
  const state = { clock: 1_000_000, running, starting: null, told: 0 };
  const tailscaled = {
    pid: () => (state.running ? 4242 : 0),
    async stop(pid) {
      calls.push(`stop ${pid}`);
      state.running = false;
    },
    start() {
      calls.push("start");
      state.running = true;
    },
    ready() {
      calls.push("ready");
      state.starting = Promise.withResolvers();
      return state.starting.promise;
    },
  };
  const keeper = tailnetKeeper("/nowhere", 9400, {
    now: () => state.clock,
    tailscaled,
    thawed: () => state.told++,
  });
  /** One timer tick, `ms` after the last. */
  const tick = (ms = 1_000) => {
    state.clock += ms;
    return keeper.tick();
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  /** Lets the start under way reach its wait, then ends the wait. */
  const finish = async () => {
    await settle();
    state.starting.resolve(ready);
    await settle();
  };
  /** `seconds` ticks, each start they bring seen through. */
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      const starting = tick();
      if (!starting) continue;
      await finish();
      await starting;
    }
  };
  return { calls, state, keeper, tick, finish, run };
}

test("a thaw replaces tailscaled at once, and a steady clock leaves it alone", async () => {
  const w = world();
  for (let i = 0; i < 60; i++) assert.equal(w.tick(), null);
  assert.deepEqual(w.calls, []);
  assert.equal(w.state.told, 0);

  // The sandbox was frozen for 27 seconds: the next tick comes 28 seconds after the last.
  const replacing = w.tick(28_000);
  await w.finish();
  await replacing;
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  assert.equal(w.keeper.vitals.thaws, 1);
  // Whoever holds connections that a freeze kills is told of each thaw, once.
  assert.equal(w.state.told, 1);
  assert.equal(w.keeper.vitals.lastThawAt, w.state.clock);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
  assert.equal(w.keeper.vitals.lastStartMs, 0);

  assert.equal(w.tick(), null);
  assert.equal(w.tick(5_500), null, "a slow tick is not a thaw");
  assert.equal(w.calls.length, 3);
});

test("a short freeze replaces tailscaled as a long one does: nothing asked from inside proves the way in", async () => {
  const w = world();
  // Frozen for 7 seconds, as when a caller keeps waking the box.
  const replacing = w.tick(8_000);
  await w.finish();
  await replacing;
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  assert.equal(w.keeper.vitals.thaws, 1);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
});

test("a caller whose next call does not come gets a new tailscaled, a minute apart and three times", async () => {
  const w = world();
  // The plugin says every 2 seconds that it calls again within 10.
  for (let i = 0; i < 30; i++) {
    if (i % 2 === 0) assert.equal(w.keeper.hold(10_000), 10_000);
    assert.equal(w.tick(), null);
  }
  assert.equal(w.keeper.held(), true);
  assert.deepEqual(w.calls, []);

  // No freeze, and its calls stop arriving: tailscaled lost the way in without one.
  for (let i = 0; i < 8; i++) assert.equal(w.tick(), null);
  const replacing = w.tick();
  assert.ok(replacing);
  await w.finish();
  await replacing;
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  assert.equal(w.keeper.vitals.silences, 1);
  assert.equal(w.keeper.vitals.thaws, 0);

  // Still silent: the new one may not have taken. Twice more, then the caller is taken for gone.
  await w.run(59);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
  await w.run(1);
  assert.equal(w.keeper.vitals.tailscaledStarts, 2);
  await w.run(600);
  assert.equal(w.keeper.vitals.tailscaledStarts, 3);
  assert.equal(w.keeper.vitals.silences, 3);
  assert.equal(w.keeper.held(), false);
});

test("a caller that says it is leaving, or never said it would call, is not waited for", () => {
  const w = world();
  w.keeper.hold(10_000);
  assert.equal(w.keeper.hold(0), 0);
  for (let i = 0; i < 60; i++) assert.equal(w.tick(), null);
  // A wait is at most a minute, and nonsense is no wait at all.
  assert.equal(w.keeper.hold(3_600_000), 60_000);
  assert.equal(w.keeper.hold("soon"), 0);
  assert.equal(w.keeper.hold(-5), 0);
  for (let i = 0; i < 90; i++) assert.equal(w.tick(), null);
  assert.deepEqual(w.calls, []);
});

test("a caller's time starts again after a thaw's new tailscaled, and a second silence waits out the minute", async () => {
  const w = world();
  w.keeper.hold(10_000);
  // Frozen for 12 seconds: the thaw replaces tailscaled, and the freeze is not the caller's silence.
  const thawed = w.tick(13_000);
  await w.finish();
  await thawed;
  assert.equal(w.keeper.vitals.silences, 0);
  for (let i = 0; i < 30; i++) assert.equal(w.tick(), null);
  // Half a minute with the new tailscaled and still no call: one more.
  const silent = w.tick();
  await w.finish();
  await silent;
  assert.equal(w.keeper.vitals.silences, 1);
  assert.equal(w.keeper.vitals.tailscaledStarts, 2);

  // The caller is back and gone again within the minute: the next one waits until the minute is over.
  w.keeper.hold(10_000);
  for (let i = 0; i < 59; i++) assert.equal(w.tick(), null);
  const later = w.tick();
  assert.ok(later);
  await w.finish();
  await later;
  assert.equal(w.keeper.vitals.silences, 2);
  assert.equal(w.keeper.vitals.tailscaledStarts, 3);
});

test("a caller that let the box stay frozen for an hour is no longer waited for", async () => {
  const w = world();
  // Its last call came just before a freeze nobody ended: it had stopped waking the box.
  w.keeper.hold(10_000);
  const thawed = w.tick(3_600_000);
  await w.finish();
  await thawed;
  assert.equal(w.keeper.held(), false);
  await w.run(300);
  assert.equal(w.keeper.vitals.silences, 0);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
});

test("a caller heard again in the minute after a replacement is not answered with another", async () => {
  const w = world();
  w.keeper.hold(10_000);
  await w.run(11);
  assert.equal(w.keeper.vitals.silences, 1);
  // Its calls arrive again, with a gap of 15 seconds in them that mends itself.
  for (let i = 0; i < 20; i += 2) {
    w.keeper.hold(10_000);
    await w.run(2);
  }
  await w.run(15);
  for (let i = 0; i < 200; i += 2) {
    w.keeper.hold(10_000);
    await w.run(2);
  }
  assert.equal(w.keeper.vitals.silences, 1);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
});

test("a thaw during a start is followed by one more start", async () => {
  const w = world();
  void w.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  // Frozen twice more while the first start waits: its connections are dead again.
  void w.tick(30_000);
  void w.tick(30_000);
  assert.equal(w.calls.length, 3);
  await w.finish();
  assert.deepEqual(w.calls.slice(3), ["stop 4242", "start", "ready"]);
  await w.finish();
  assert.equal(w.calls.length, 6);
  assert.equal(w.keeper.vitals.thaws, 3);
  assert.equal(w.keeper.vitals.tailscaledStarts, 2);
});

test("a tailscaled that stays gone is started, and one up.sh is starting is not", async () => {
  const w = world({ running: false });
  for (let i = 0; i < 14; i++) assert.equal(w.tick(), null);
  // up.sh brought it up within the wait.
  w.state.running = true;
  assert.equal(w.tick(), null);
  w.state.running = false;
  for (let i = 0; i < 14; i++) assert.equal(w.tick(), null);
  const starting = w.tick();
  await w.finish();
  await starting;
  assert.deepEqual(w.calls, ["start", "ready"]);
});

test("a tailscaled that never comes online is tried again at the next thaw, not in a loop", async () => {
  const w = world({ ready: false });
  void w.tick(40_000);
  await w.finish();
  for (let i = 0; i < 30; i++) w.tick();
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
});

test("/health names the broker's build and the keeper's counts, without a token", async (t) => {
  const broker = createBroker(settings({ GBB_HOME: "/nowhere" }), {
    token: "t".repeat(32),
    state: { tasks: {} },
    log() {},
    vitals: () => ({
      startedAt: 7,
      thaws: 3,
      lastThawAt: 9,
      tailscaledStarts: 4,
      lastStartMs: 2,
      silences: 1,
      held: true,
    }),
  });
  await new Promise((resolve) => broker.server.listen(0, "127.0.0.1", resolve));
  t.after(() => broker.server.close());
  const health = await fetch(`http://127.0.0.1:${broker.server.address().port}/health`);
  assert.match(BUILD, /^[0-9a-f]{12}$/);
  assert.deepEqual(await health.json(), {
    ok: true,
    version: "1.10.0",
    build: BUILD,
    running: 0,
    max: 6,
    startedAt: 7,
    thaws: 3,
    lastThawAt: 9,
    tailscaledStarts: 4,
    lastStartMs: 2,
    silences: 1,
    held: true,
  });
});

test("the broker's source keeps the marker beeperd's keeper looks for before it upgrades a box", () => {
  // apps/beeperd/internal/grokrelay/box.go, buildMarker: a broker.mjs without it never names a build.
  const source = fs.readFileSync(new URL("../box/broker.mjs", import.meta.url), "utf8");
  assert.ok(source.includes("build: BUILD"));
});
