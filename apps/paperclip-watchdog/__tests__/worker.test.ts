import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { SILENT_AFTER_MS } from "#monitor";
import worker, { MonitorObject, type DurableObjectState, type Env } from "../worker.ts";

const ORIGIN = "https://paperclip-watchdog.leonsilicon.ai";
const TOKEN = "a".repeat(64);
const LEON = "U0000000001";
const PROBE = "https://paperclip.example/api/health";

interface Slack {
  channel: string;
  text: string;
}

/** A Worker with one Durable Object in memory, and Slack and Paperclip's address answered here. */
function setup(overrides: Partial<Env> = {}) {
  const stored = new Map<string, unknown>();
  const alarms: number[] = [];
  const state: DurableObjectState = {
    storage: {
      get: async (key) => structuredClone(stored.get(key)),
      put: async (key, value) => void stored.set(key, structuredClone(value)),
      setAlarm: async (time) => void alarms.push(time),
    },
  };
  const sent: Slack[] = [];
  const world = { slackError: null as string | null, probeStatus: 200, probes: 0 };
  const env: Env = {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    MONITOR: {
      idFromName: (name) => name,
      get: (id) => {
        assert.equal(id, "paperclip");
        return { fetch: (request) => object.fetch(request) };
      },
    },
    PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN: TOKEN,
    PAPERCLIP_WATCHDOG_PROBE_URL: PROBE,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_LEON_USER_ID: LEON,
    ...overrides,
  };
  const object = new MonitorObject(state, env);
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === PROBE) {
      world.probes += 1;
      return Response.json({ status: "ok" }, { status: world.probeStatus });
    }
    assert.equal(url, "https://slack.com/api/chat.postMessage");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer xoxb-test");
    if (world.slackError) return Response.json({ ok: false, error: world.slackError });
    sent.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Slack);
    return Response.json({ ok: true });
  });
  const report = (body: unknown = { problems: [], paused: false }, token = TOKEN) =>
    worker.fetch(
      new Request(`${ORIGIN}/beat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
    );
  const check = async () => {
    const waits: Promise<unknown>[] = [];
    await worker.scheduled(null, env, { waitUntil: (promise) => void waits.push(promise) });
    await Promise.all(waits);
  };
  const health = async () =>
    (await (await worker.fetch(new Request(`${ORIGIN}/healthz`), env)).json()) as Record<
      string,
      unknown
    >;
  return { env, object, sent, world, alarms, report, check, health };
}

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: 1_796_660_000_000 });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("a report needs the token", async () => {
  const { report, sent, health, env } = setup();
  assert.equal((await report({}, "b".repeat(64))).status, 401);
  assert.equal((await report({}, "")).status, 401);
  assert.equal(
    (await worker.fetch(new Request(`${ORIGIN}/beat`, { method: "POST" }), env)).status,
    401,
  );
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/beat`), env)).status, 404);
  assert.equal(sent.length, 0);
  assert.equal((await health()).armed, false);
});

test("a short or missing token on the Worker refuses every report", async () => {
  const short = setup({ PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN: "short" });
  assert.equal((await short.report({}, "short")).status, 401);
  const none = setup({ PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN: undefined });
  assert.equal((await none.report({}, "")).status, 401);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/healthz`), none.env)).status, 503);
});

test("an oversized report is refused", async () => {
  const { report } = setup();
  assert.equal((await report({ problems: ["x".repeat(5000)] })).status, 413);
});

test("the first report reaches Leon's DM, and later ones are silent", async () => {
  const { report, sent, health } = setup();
  const first = await report();
  assert.deepEqual(await first.json(), { ok: true, slack: "ok", checking: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.channel, LEON);
  assert.match(
    sent[0]?.text ?? "",
    /^\*Paperclip outside monitor\*\n:satellite_antenna: I now hear/,
  );
  await report();
  await report({ problems: ["disk"], paused: false });
  assert.equal(sent.length, 1);
  assert.deepEqual(await health(), {
    ok: true,
    armed: true,
    reporting: true,
    lastReportSecondsAgo: 0,
    lastCheckSecondsAgo: null,
    paused: false,
    addressAnswers: true,
    unsent: 0,
    slack: "ok",
  });
});

test("silence is reported by the check, and the return by the next report", async () => {
  const { report, check, sent, world, health, alarms } = setup();
  await report();
  mock.timers.tick(2 * 60_000);
  await check();
  assert.equal(sent.length, 1);
  assert.equal(world.probes, 1);
  assert.equal(alarms.length, 1);

  world.probeStatus = 502;
  mock.timers.tick(SILENT_AFTER_MS);
  await check();
  assert.equal(sent.length, 2);
  assert.match(sent[1]?.text ?? "", /The Paperclip server has gone silent\..*\(HTTP 502\)/);
  assert.equal((await health()).reporting, false);
  await check();
  assert.equal(sent.length, 2);

  world.probeStatus = 200;
  mock.timers.tick(10 * 60_000);
  await report();
  assert.equal(sent.length, 3);
  assert.match(sent[2]?.text ?? "", /reports again, after 18 min of silence\. Slack messages/);
  assert.equal((await health()).reporting, true);
});

test("a message Slack refuses is kept, the host is told, and it goes out later in order", async () => {
  const { report, check, sent, world, health } = setup();
  world.slackError = "invalid_auth";
  assert.deepEqual(await (await report()).json(), {
    ok: true,
    slack: "invalid_auth",
    checking: true,
  });
  mock.timers.tick(SILENT_AFTER_MS + 60_000);
  await check();
  assert.equal(sent.length, 0);
  const broken = await health();
  assert.equal(broken.unsent, 2);
  assert.equal(broken.slack, "invalid_auth");

  world.slackError = null;
  await check();
  assert.equal(sent.length, 2);
  assert.match(sent[0]?.text ?? "", /I now hear/);
  assert.match(sent[1]?.text ?? "", /gone silent/);
  const mended = await health();
  assert.equal(mended.unsent, 0);
  assert.equal(mended.slack, "ok");
});

test("a monitor whose checks have stopped tells the host so", async () => {
  const { report, check, health } = setup();
  await report();
  await check();
  mock.timers.tick(14 * 60_000);
  assert.equal(((await (await report()).json()) as { checking: boolean }).checking, true);
  mock.timers.tick(2 * 60_000);
  assert.equal(((await (await report()).json()) as { checking: boolean }).checking, false);
  assert.equal((await health()).lastCheckSecondsAgo, 16 * 60);
  await check();
  assert.equal(((await (await report()).json()) as { checking: boolean }).checking, true);
});

test("the alarm checks only when the cron has not", async () => {
  const { report, check, object, world } = setup();
  await report();
  await check();
  assert.equal(world.probes, 1);
  mock.timers.tick(60_000);
  await object.alarm();
  assert.equal(world.probes, 1);
  mock.timers.tick(10 * 60_000);
  await object.alarm();
  assert.equal(world.probes, 2);
});

test("an address that does not answer in time counts as down", async () => {
  const { report, check, health } = setup();
  await report();
  mock.method(globalThis, "fetch", async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  });
  await check();
  assert.equal((await health()).addressAnswers, false);
});

test("other paths are not found", async () => {
  const { env } = setup();
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/`), env)).status, 404);
  assert.equal(
    (await worker.fetch(new Request(`${ORIGIN}/tick`, { method: "POST" }), env)).status,
    404,
  );
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/status`), env)).status, 404);
});
