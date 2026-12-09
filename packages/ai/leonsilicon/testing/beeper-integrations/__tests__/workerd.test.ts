import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerdHarness } from "@-/ai.leonsilicon.testing.beeper-integrations";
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
