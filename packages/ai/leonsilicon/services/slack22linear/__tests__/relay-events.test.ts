import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hmacHex } from "@-/ai.leonsilicon.services.slack22linear";
import {
  createWorkerdHarness,
  listenLocal,
  readFakeObject,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import type { WorkerdInstance } from "@-/ai.leonsilicon.testing.beeper-integrations";

const config = fileURLToPath(
  new URL("../../../../../../apps/slack22linear/__tests__/relay-worker.jsonc", import.meta.url),
);

async function eventually(check: () => boolean | Promise<boolean>, wait = 5000) {
  const end = Date.now() + wait;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(35);
  }
  assert.fail("relay transition did not occur");
}

test(
  "real signed Slack path preserves legacy jobs and durably fans out independent coordinate-only wakes",
  { timeout: 80_000 },
  async (t) => {
    const delivered: { path: string; body: unknown }[] = [];
    let grokFailures = 0;
    const receiver = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      assert.ok(path === "/grok" || path === "/codex");
      const body = await readFakeObject(request);
      delivered.push({ path, body });
      return path === "/grok" && grokFailures++ === 0
        ? new Response(null, { status: 503 })
        : new Response(null, { status: 204 });
    });
    t.after(() => receiver.close());
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const start = () =>
      harness.start({ configs: [config], vars: { RELAY_TEST_UPSTREAM: receiver.origin } });
    const first = await start();
    const event = {
      type: "message",
      subtype: "bot_message",
      bot_id: "BBOT",
      channel_type: "group",
      channel: "G00000010",
      ts: "1800000001.123456",
      thread_ts: "1800000000.123456",
    };
    const envelope = { type: "event_callback", team_id: "TLOCAL", event_id: "Ev1", event };
    const signed = async (
      worker: WorkerdInstance,
      value: unknown,
      path = "/slack/events",
      key = "signed-slack-fixture",
      offset = 0,
    ) => {
      const ts = String(Math.floor(Date.now() / 1e3) + offset);
      const body = JSON.stringify(value);
      const sig = await hmacHex(key, `v0:${ts}:${body}`);
      return worker.fetch(worker.origin + path, {
        method: "POST",
        body,
        headers: {
          "x-slack-request-timestamp": ts,
          "x-slack-signature": `v0=${sig}`,
        },
      });
    };

    const legacyEvent = {
      ...event,
      user: "UOTHER",
      bot_id: undefined,
      subtype: undefined,
      text: "known legacy event",
    };
    const legacy = await signed(first, { ...envelope, event: legacyEvent }, "/legacy");
    const result = (await legacy.json()) as {
      status: number;
      actions: { path: string; body: unknown }[];
    };
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.actions.sort((a, b) => a.path.localeCompare(b.path)),
      [
        {
          path: "/enqueue",
          body: {
            id: "slack:Ev1",
            kind: "slack",
            payload: JSON.parse(JSON.stringify(legacyEvent)),
          },
        },
        { path: "/waker", body: JSON.parse(JSON.stringify(legacyEvent)) },
      ],
    );
    const oversized = { ...envelope, event: legacyEvent, padding: "x".repeat(260 * 1024) };
    const legacyLarge = await signed(first, oversized, "/legacy");
    assert.equal(((await legacyLarge.json()) as typeof result).status, 200);
    assert.equal((await signed(first, oversized)).status, 413);
    const largeHook = JSON.stringify({
      type: "Untracked",
      webhookTimestamp: Date.now(),
      padding: "x".repeat(1025 * 1024),
    });
    const linear = await first.fetch(first.origin + "/linear/webhook", {
      method: "POST",
      body: largeHook,
      headers: { "linear-signature": await hmacHex("signed-linear-fixture", largeHook) },
    });
    assert.equal(linear.status, 200);
    for (const path of ["/relays-off", "/relay-unavailable"]) {
      const response = await signed(first, { ...envelope, event: legacyEvent }, path);
      const observed = (await response.json()) as typeof result;
      assert.equal(observed.status, 200);
      assert.deepEqual(
        observed.actions.sort((a, b) => a.path.localeCompare(b.path)),
        result.actions,
      );
    }
    assert.equal((await signed(first, envelope, "/slack/events", "forged")).status, 401);
    assert.equal(
      (await signed(first, envelope, "/slack/events", "signed-slack-fixture", -360)).status,
      401,
    );
    for (const ineligible of [
      { ...envelope, team_id: "TFOREIGN" },
      { ...envelope, is_ext_shared_channel: true },
      { ...envelope, event: { ...event, channel_type: "im" } },
      { ...envelope, event: { ...event, thread_ts: event.ts } },
    ])
      assert.equal((await signed(first, ineligible)).status, 200);
    assert.equal(delivered.length, 0);
    assert.equal((await signed(first, envelope)).status, 200);
    assert.equal((await signed(first, envelope)).status, 200);
    await eventually(() => delivered.length === 2);
    const wake = {
      eventId: "Ev1",
      thread: { team: "TLOCAL", channel: event.channel, root: event.thread_ts },
      ts: event.ts,
    };
    assert.deepEqual(
      delivered.filter((item) => item.path === "/codex"),
      [{ path: "/codex", body: wake }],
    );
    assert.deepEqual(
      delivered.filter((item) => item.path === "/grok"),
      [{ path: "/grok", body: wake }],
    );
    const status = async (worker: WorkerdInstance) => {
      const response = await worker.fetch(worker.origin + "/admin/status", {
        headers: { authorization: "Bearer admin-fixture" },
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { jobs: { id: string; attempts: number }[] };
    };
    await eventually(async () =>
      (await status(first)).jobs.some((job) => job.id === "relay:grok:Ev1" && job.attempts === 1),
    );
    await first.stop();
    const second = await start();
    assert.equal(
      (
        await signed(second, {
          ...envelope,
          event_id: "EvCodex",
          event: { ...event, blocks: [{ block_id: "leonsilicon_agent_post/de1e6a7e-c0de-echo" }] },
        })
      ).status,
      200,
    );
    await eventually(() =>
      delivered.some(
        (item) => item.path === "/grok" && (item.body as { eventId: string }).eventId === "EvCodex",
      ),
    );
    assert.equal(delivered.filter((item) => item.path === "/codex").length, 1);
    await eventually(
      () =>
        delivered.filter(
          (item) => item.path === "/grok" && (item.body as { eventId: string }).eventId === "Ev1",
        ).length === 2,
      40_000,
    );
    assert.deepEqual((await status(second)).jobs, []);
  },
);

test(
  "real workerd drains a legacy Linear job before allocating the optional relay backlog budget",
  { timeout: 80_000 },
  async (t) => {
    const receiver = await listenLocal(async () => {
      await sleep(750);
      return new Response(null, { status: 503 });
    });
    t.after(() => receiver.close());
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const runtime = await harness.start({
      configs: [config],
      vars: { RELAY_TEST_UPSTREAM: receiver.origin },
      readyTimeoutMs: 45_000,
    });
    assert.equal(
      (await runtime.fetch(runtime.origin + "/fixture/relay-backlog", { method: "POST" })).status,
      204,
    );
    await eventually(async () => {
      const response = await runtime.fetch(runtime.origin + "/admin/status", {
        headers: { authorization: "Bearer admin-fixture" },
      });
      const { jobs } = (await response.json()) as { jobs: { id: string }[] };
      return (
        jobs.some(({ id }) => id.startsWith("backlog-")) &&
        !jobs.some(({ id }) => id === "legacy-behind-relay")
      );
    }, 4_000);
  },
);
