import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerdHarness, listenLocal } from "@-/ai.leonsilicon.testing.beeper-integrations";
import config from "./workerd.config.ts";

test("local workerd reopens a SQLite object after restart", { timeout: 45_000 }, async (t) => {
  const harness = await createWorkerdHarness();
  t.after(() => harness.close());
  const first = await harness.start({ workers: [config] });
  assert.deepEqual(await (await first.fetch(first.origin, { method: "POST" })).json(), {
    value: 1,
  });
  await first.stop();
  const second = await harness.start({ workers: [config] });
  assert.deepEqual(await (await second.fetch(second.origin)).json(), { value: 1 });
});

test(
  "a start whose port another server took in the meantime is made again on a free one",
  { timeout: 60_000 },
  async (t) => {
    // The other server answers every path with 200, the health check's too.
    const other = await listenLocal(() => new Response("not the worker"));
    t.after(() => other.close());
    let asked = 0;
    const harness = await createWorkerdHarness({
      freeOrigin: async () => {
        if (asked++ === 0) return other.origin;
        const probe = await listenLocal(() => new Response(null, { status: 204 }));
        await probe.close();
        return probe.origin;
      },
    });
    t.after(() => harness.close());
    const worker = await harness.start({ workers: [config] });
    assert.equal(asked, 2);
    assert.notEqual(worker.origin, other.origin);
    assert.deepEqual(await (await worker.fetch(worker.origin, { method: "POST" })).json(), {
      value: 1,
    });
  },
);
