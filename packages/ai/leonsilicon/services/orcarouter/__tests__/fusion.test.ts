import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fusionHook } from "#fusion";

const SESSION = "d7b673f9-007b-42ae-b455-024463fb1cfe";
const PLAN = { primaryModel: "gpt-6-luna", pattern: "single", scores: { reasoning: 0.03 } };

function copilotHome(events: string | undefined) {
  const home = mkdtempSync(join(tmpdir(), "orcarouter-fusion-"));
  if (events !== undefined) {
    mkdirSync(join(home, "session-state", SESSION), { recursive: true });
    writeFileSync(join(home, "session-state", SESSION, "events.jsonl"), events);
  }
  return { home, out: join(home, "plan.json") };
}

test("the hook copies Fusion's plan out of the session's log, then stops Copilot", async () => {
  const events = [
    JSON.stringify({ type: "session.start", data: {} }),
    JSON.stringify({ type: "session.fusion_resolved", data: PLAN }),
    JSON.stringify({ type: "hook.start", data: {} }),
  ].join("\n");
  const { home, out } = copilotHome(events);
  let stopped = 0;
  const code = await fusionHook({
    env: { COPILOT_HOME: home, ORCAROUTER_PLAN_OUT: out },
    input: JSON.stringify({ sessionId: SESSION, prompt: "Reply with OK" }),
    stopCopilot: () => stopped++,
  });
  assert.equal(code, 0);
  assert.equal(stopped, 1);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { sessionId: SESSION, plan: PLAN });
});

test("without a plan in the log the hook still answers, with none, and stops Copilot", async () => {
  const { home, out } = copilotHome(undefined);
  let stopped = 0;
  await fusionHook({
    env: { COPILOT_HOME: home, ORCAROUTER_PLAN_OUT: out },
    input: JSON.stringify({ sessionId: SESSION }),
    waitMs: 100,
    stopCopilot: () => stopped++,
  });
  assert.equal(stopped, 1);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { sessionId: SESSION, plan: null });
});

test("outside a router probe the hook leaves the session alone", async () => {
  let stopped = 0;
  const code = await fusionHook({ env: {}, input: "{}", stopCopilot: () => stopped++ });
  assert.equal(code, 0);
  assert.equal(stopped, 0);
});
