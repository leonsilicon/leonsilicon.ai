// Stage 1's shadow profile must write nothing: it reaches no other Worker, queue, bucket or asset,
// and its BEEPER_SHADOW_ONLY switch is "1" and cannot be replaced by an item spread before it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { shadowEnv } from "../cloudflare.config.ts";

test("the shadow profile binds only its own objects, rate limit, origins and three secrets", () => {
  assert.deepEqual(Object.keys(shadowEnv).sort(), [
    "ACCOUNT",
    "BEEPER_INBOX_ADMIN_TOKEN",
    "BEEPER_INBOX_PUBLIC_ORIGIN",
    "BEEPER_INBOX_PUSH_KEY",
    "BEEPER_INBOX_SESSION_WRAP_KEY",
    "BEEPER_MATRIX_ORIGIN",
    "BEEPER_MATRIX_PUSH_LIMIT",
    "BEEPER_SHADOW_ONLY",
    "CODEX",
    "LINEAR",
  ]);
  assert.equal(Object.keys(shadowEnv).at(-1), "BEEPER_SHADOW_ONLY");
  const bindings = shadowEnv as Record<string, { type: string; worker?: string; value?: string }>;
  for (const [name, binding] of Object.entries(bindings)) {
    assert.ok(["durable-object", "rate-limit", "text", "secret"].includes(binding.type), name);
    if (binding.type === "durable-object") assert.equal(binding.worker, "beeper-inbox", name);
  }
  assert.deepEqual(bindings.BEEPER_SHADOW_ONLY, { type: "text", value: "1" });
});
