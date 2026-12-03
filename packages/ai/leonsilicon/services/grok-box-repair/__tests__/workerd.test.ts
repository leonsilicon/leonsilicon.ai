import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { BoxRepairStatus } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  listenLocal,
} from "@-/ai.leonsilicon.testing.beeper-integrations";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));
const release = {
  commit: "7508f60af76104d31450f3b599138d0581ea8179",
  upSha256: "a".repeat(64),
  brokerSha256: "b".repeat(64),
};
const repairToken = "test-repair";

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(30);
  }
  assert.fail("The real Durable Object alarm did not settle");
}

test(
  "workerd restarts between repair send and native verification alarm",
  { timeout: 100_000 },
  async (t) => {
    const fakes = createFakeUpstreams();
    const upstreams = await listenLocal((request) => fakes.handle(request));
    t.after(() => upstreams.close());
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const options = {
      configs: [config],
      vars: { FAKE_ROSTER: upstreams.origin },
      readyTimeoutMs: 40_000,
    };
    let worker = await harness.start(options);
    const post = (path: string, input: unknown, token = repairToken) =>
      worker.fetch(worker.origin + path, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    const leap = (ms: number) => post("/test/advance", ms);
    const state = async () =>
      (await (await worker.fetch(worker.origin + "/test/state")).json()) as {
        next: number | null;
        text: string[];
      };
    const status = async () =>
      (await (
        await worker.fetch(worker.origin + "/repair/status", {
          headers: { authorization: "Bearer " + repairToken },
        })
      ).json()) as BoxRepairStatus;
    const input = { id: "restarted-request", requestedAt: Date.now(), callerProbe: "unreachable" };
    assert.equal((await post("/repair/request", input, "test-heartbeat")).status, 401);
    assert.equal((await post("/repair/request", input)).status, 200);
    await until(() => fakes.grok.sandbox.wakes === 1);
    await until(
      async () =>
        (await (await worker.fetch(worker.origin + "/test/wake-confirmed")).json()) === true,
    );
    assert.equal((await leap(30_000)).status, 204);
    await until(async () => (await status()).result === "sent");
    const saved = await state();
    assert.equal(saved.text.length, 1);
    assert.ok(saved.next && saved.next > Date.now());
    const token = /gbb-enroll-v1\.[a-f0-9-]{36}\.[a-f0-9]{64}/.exec(saved.text[0])![0];
    assert.equal((await post("/box/enroll", release, token)).status, 200);
    await worker.stop();

    worker = await harness.start(options);
    assert.equal((await post("/box/enroll", release, token)).status, 403);
    assert.equal((await post("/repair/request", input)).status, 200);
    assert.deepEqual(await state(), saved);
    assert.equal((await leap(300_000)).status, 204);
    await until(() => fakes.grok.sandbox.wakes === 2);
    assert.equal(
      (
        await post(
          "/box/health",
          { release, brokerHealthy: true, tailnet: "online" },
          "test-heartbeat",
        )
      ).status,
      204,
    );
    await until(async () => (await status()).result === "ok");
    assert.deepEqual(await state(), { next: null, text: saved.text });
  },
);
