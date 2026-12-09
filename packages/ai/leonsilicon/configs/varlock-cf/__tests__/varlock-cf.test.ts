import assert from "node:assert/strict";
import { test } from "node:test";
import {
  splitItems,
  VARLOCK_CF_ENV,
  varlockBindings,
  varlockItems,
} from "@-/ai.leonsilicon.configs.varlock-cf";

test("sensitive items are secrets, the rest vars, and unset items are left out", () => {
  assert.deepEqual(
    splitItems({
      PUBLIC_ORIGIN: { value: "https://example.test", isSensitive: false },
      TOKEN: { value: "t0k3n", isSensitive: true },
      MAX_PER_HOUR: { value: 30, isSensitive: false },
      UNSET: { isSensitive: true },
      EMPTY: { value: null, isSensitive: false },
    }),
    {
      vars: { PUBLIC_ORIGIN: "https://example.test", MAX_PER_HOUR: "30" },
      secrets: { TOKEN: "t0k3n" },
    },
  );
});

test("outside _varlock-cf deploy there are no varlock bindings", () => {
  assert.equal(varlockItems({}), null);
  assert.deepEqual(varlockBindings({}), {});
});

test("cloudflare.config.ts gets the vars as text and the secrets by name only", () => {
  const env = {
    [VARLOCK_CF_ENV]: JSON.stringify({
      vars: { PUBLIC_ORIGIN: "https://example.test" },
      secrets: ["TOKEN"],
    }),
  };
  const result = varlockBindings(env) as Record<string, unknown>;
  assert.deepEqual(Object.keys(result).sort(), ["PUBLIC_ORIGIN", "TOKEN"]);
  assert.ok(!JSON.stringify(result).includes("t0k3n"));
  assert.ok(JSON.stringify(result.PUBLIC_ORIGIN).includes("https://example.test"));
});

test("a malformed handoff fails instead of deploying without the Worker's settings", () => {
  assert.throws(() =>
    varlockItems({ [VARLOCK_CF_ENV]: JSON.stringify({ vars: { A: 1 }, secrets: [] }) }),
  );
  assert.throws(() => varlockItems({ [VARLOCK_CF_ENV]: JSON.stringify({ vars: {} }) }));
});
