import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { bytes, memorySql, sha256 } from "#fixtures";
import { BACKUP_LATE_AFTER_MS, SILENT_AFTER_MS } from "#monitor";
import worker, {
  BackupStore,
  MonitorObject,
  SERVICES,
  type DurableObjectState,
  type Env,
} from "#worker";

const ORIGIN = "https://paperclip-watchdog.leonsilicon.ai";
const TOKEN = "a".repeat(64);
const RESTORE_TOKEN = "r".repeat(64);
const SET = "2026-12-07T0920Z";
const LEON = "U0000000001";
const PROBE = "https://paperclip.example/api/health";

interface Slack {
  channel: string;
  text: string;
}

const DAY = 24 * 60 * 60_000;

/** What each service answers when all is well. The others say only `ok`. */
const healthy = (name: string): Record<string, unknown> =>
  ({
    "Slack Puppet": { service: "slack-puppet", up: true, session: "ok" },
    "The Linear–Slack sync": { ok: true, session: "ok", queued: 0, dead: 0 },
    Gmail2Slack: { ok: true, pending: 0, mode: "push", watchExpiresAt: Date.now() + 6.9 * DAY },
    "Grok Bot Admin": { service: "grokbot-admin", up: true, session: "ok" },
    grokbot22zami: { service: "grokbot22zami", up: true, polled_at: Date.now() - 20_000 },
  })[name] ?? { ok: true };

/** A Worker with one Durable Object in memory, and Slack and Paperclip's address answered here. */
function setup(overrides: Partial<Env> = {}, saved?: Record<string, unknown>) {
  const stored = new Map<string, unknown>();
  if (saved) stored.set("state", saved);
  const alarms: number[] = [];
  const state: DurableObjectState = {
    storage: {
      get: async (key) => structuredClone(stored.get(key)),
      put: async (key, value) => void stored.set(key, structuredClone(value)),
      setAlarm: async (time) => void alarms.push(time),
    },
  };
  const sent: Slack[] = [];
  const world = {
    slackError: null as string | null,
    probeStatus: 200,
    probes: 0,
    /** What a service's health check answers, by name. The others say ok. */
    services: {} as Record<string, { status: number; body: unknown }>,
    serviceChecks: 0,
    /** The Authorization header each service's health check was asked with, by name. */
    askedAs: {} as Record<string, string | null>,
  };
  const store = new BackupStore({ storage: { sql: memorySql() } });
  const env: Env = {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    MONITOR: {
      idFromName: (name) => name,
      get: (id) => {
        assert.equal(id, "paperclip");
        return { fetch: (request) => object.fetch(request) };
      },
    },
    BACKUPS: {
      idFromName: (name) => name,
      get: (id) => {
        assert.equal(id, "paperclip");
        return { fetch: (request) => store.fetch(request) };
      },
    },
    PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN: TOKEN,
    PAPERCLIP_WATCHDOG_RESTORE_TOKEN: RESTORE_TOKEN,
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
    const service = SERVICES.find((one) => one.url === url);
    if (service) {
      world.serviceChecks += 1;
      world.askedAs[service.name] = new Headers(init?.headers).get("authorization");
      const answer = world.services[service.name] ?? { status: 200, body: healthy(service.name) };
      return Response.json(answer.body, { status: answer.status });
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
  const backups = (
    method: string,
    path: string,
    token: string | null,
    init: { body?: BodyInit; headers?: Record<string, string> } = {},
  ) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        body: init.body,
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...init.headers },
      }),
      env,
    );
  const put = (name: string, data: Uint8Array<ArrayBuffer>, token: string | null = TOKEN) =>
    backups("PUT", `/backups/${SET}/${name}`, token, {
      body: data,
      headers: { "Content-Length": String(data.length), "X-Sha256": sha256(data) },
    });
  return { env, object, sent, world, alarms, report, check, health, backups, put };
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
    hostUnsent: 0,
    hostCheckFails: false,
    addressAnswers: true,
    servicesChecked: 0,
    servicesFailing: [],
    lastBackup: null,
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
  assert.match(
    sent[2]?.text ?? "",
    /reports again, after 18 min of silence\. The agent reads back the Slack messages/,
  );
  assert.equal((await health()).reporting, true);
});

test("state saved by the deploy before this one reads as nothing held and nothing failing", async () => {
  // What that deploy kept: no `mute`, no `failing`, and a last report without `unsent` or `failed`.
  const now = Date.now();
  const { report, check, sent, health } = setup(
    {},
    {
      armedAt: now - 60 * 60_000,
      lastBeatAt: now - 60_000,
      lastBeat: { problems: ["usage_high"], paused: false },
      lastTickAt: now - 2 * 60_000,
      silence: null,
      probe: { failures: 0, since: null, detail: "", reportedAt: null },
      paused: null,
      services: {},
      servicesCheckedAt: null,
      backup: null,
      backupsExpectedSince: now - 60 * 60_000,
      backupLateReportedAt: null,
      outbox: [],
      slackError: null,
    },
  );
  const before = await health();
  assert.deepEqual([before.hostUnsent, before.hostCheckFails, before.reporting], [0, false, true]);
  // A host of that deploy goes on reporting, and nothing is said.
  for (let minute = 0; minute < 14; minute++) {
    mock.timers.tick(60_000);
    await report({ problems: ["usage_high"], paused: false });
    if (minute % 2 === 1) await check();
  }
  assert.equal(sent.length, 0);
  // The new host then says what it holds, and that is counted from there.
  for (let minute = 0; minute < 12; minute++) {
    mock.timers.tick(60_000);
    await report({ problems: [], paused: false, unsent: 1 });
    if (minute % 2 === 1) await check();
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.text ?? "", /has held a message for you for 11 min/);
});

test("a host that holds its messages, or whose check fails, is reported from here", async () => {
  const { report, check, sent, health } = setup();
  await report();
  assert.deepEqual([(await health()).hostUnsent, (await health()).hostCheckFails], [0, false]);

  for (let minute = 0; minute < 12; minute++) {
    mock.timers.tick(60_000);
    await report({ problems: ["slack_auth"], paused: false, unsent: 2 });
    if (minute % 2 === 1) await check();
  }
  assert.equal(sent.length, 2);
  assert.match(sent[1]?.text ?? "", /has held 2 messages for you for 11 min/);
  assert.match(sent[1]?.text ?? "", /What it sees on the server now: `slack_auth`\./);
  assert.equal((await health()).hostUnsent, 2);

  mock.timers.tick(60_000);
  await report({ problems: [], paused: false, unsent: 0 });
  assert.equal(sent.length, 3);
  assert.match(sent[2]?.text ?? "", /can write to you in Slack again/);
  assert.equal((await health()).hostUnsent, 0);

  for (let minute = 0; minute < 6; minute++) {
    mock.timers.tick(60_000);
    await report({ failed: "KeyError: 'units'" });
    if (minute % 2 === 1) await check();
  }
  assert.equal(sent.length, 4);
  assert.match(sent[3]?.text ?? "", /check has kept failing for 5 min \(`KeyError: 'units'`\)/);
  assert.equal((await health()).hostCheckFails, true);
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

test("the services are asked every other check, and one that keeps failing is reported", async () => {
  const { report, check, sent, world, health } = setup();
  await report();
  await check();
  assert.equal(world.serviceChecks, SERVICES.length);
  assert.equal((await health()).servicesChecked, SERVICES.length);
  mock.timers.tick(2 * 60_000);
  await report();
  await check();
  assert.equal(world.serviceChecks, SERVICES.length);

  world.services["Slack Puppet"] = { status: 503, body: { up: true, session: "invalid" } };
  world.services["Grok Bot Admin"] = { status: 200, body: { up: false } };
  for (let round = 0; round < 3; round++) {
    assert.equal(sent.length, 1);
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  }
  assert.equal(sent.length, 3);
  assert.match(
    sent[1]?.text ?? "",
    /:warning: Slack Puppet has not passed its health check for 8 min \(HTTP 503, session: invalid\)\. Without it the agent cannot post as you/,
  );
  assert.match(sent[2]?.text ?? "", /Grok Bot Admin .* \(its health check does not say ok\)/);
  assert.deepEqual((await health()).servicesFailing, ["Slack Puppet", "Grok Bot Admin"]);

  world.services = {};
  mock.timers.tick(4 * 60_000);
  await report();
  await check();
  assert.equal(sent.length, 5);
  assert.match(sent[3]?.text ?? "", /Slack Puppet passes its health check again, after 12 min/);
  assert.deepEqual((await health()).servicesFailing, []);
});

test("Linear's webhook to the sync turned off is reported with the way to turn it on", async () => {
  // Linear turns a webhook off when its deliveries keep failing, and nothing turns it on again.
  // AutoLinear's health check asks Linear, and fails on it with what to do.
  const { report, check, sent, world } = setup();
  await report();
  await check();
  world.services["AutoLinear"] = {
    status: 503,
    body: {
      ok: false,
      token: "ok",
      events: "ok",
      session: "ok",
      linear: "ok",
      statuses: "ok",
      webhook: "turned off in Linear: turn it on again under Settings, API, Webhooks",
    },
  };
  for (let round = 0; round < 3; round++) {
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  }
  assert.equal(sent.length, 2);
  assert.match(
    sent[1]?.text ?? "",
    /:warning: AutoLinear has not passed its health check for 8 min \(HTTP 503, webhook: turned off in Linear: turn it on again under Settings, API, Webhooks\)\. Without it your Slack messages get no Linear issue and no channel\./,
  );
});

test("an answer of 200 that proves too little does not pass", async () => {
  const { report, check, sent, world, health } = setup();
  await report();
  await check();
  assert.deepEqual((await health()).servicesFailing, []);

  // Each of these answered 200 and passed until 2026-12-07.
  world.services["Slack Puppet"] = { status: 200, body: { up: true, session: "unknown" } };
  world.services["Grok Bot Admin"] = { status: 200, body: { up: true } };
  world.services.grokbot22zami = {
    status: 200,
    body: { up: true, polled_at: Date.now() - 25 * 60_000 },
  };
  world.services.Gmail2Slack = {
    status: 200,
    body: { ok: true, mode: "push", watchExpiresAt: Date.now() + 3 * DAY },
  };
  world.services["The Linear–Slack sync"] = { status: 200, body: { ok: true } };
  for (let round = 0; round < 3; round++) {
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  }
  assert.deepEqual((await health()).servicesFailing, [
    "Slack Puppet",
    "The Linear–Slack sync",
    "Gmail2Slack",
    "Grok Bot Admin",
    "grokbot22zami",
  ]);
  const said = sent.slice(1).map((message) => message.text);
  assert.equal(said.length, 5);
  assert.match(
    said[0] ?? "",
    /Slack Puppet .* \(its health check says its Slack session is "unknown"\)/,
  );
  assert.match(
    said[1] ?? "",
    /The Linear–Slack sync .* \(its health check no longer reports its jobs that failed for good\)/,
  );
  assert.match(
    said[2] ?? "",
    /Gmail2Slack .* \(its Gmail watch runs out in 3 days and is not being renewed\)/,
  );
  assert.match(
    said[3] ?? "",
    /Grok Bot Admin .* \(its health check no longer reports its Grok sign-in\)/,
  );
  assert.match(said[4] ?? "", /grokbot22zami .* \(it last read Grok Bot 3\d min ago\)/);
});

test("Gmail pushes that stopped arriving are reported, and their return too", async () => {
  const { report, check, sent, world, health } = setup();
  await report();
  await check();
  const answer = (push: string | undefined) => ({
    status: 200,
    body: { ok: true, mode: "push", watchExpiresAt: Date.now() + 6 * DAY, screener: "ok", push },
  });
  // A deploy from before the field passes.
  world.services.Gmail2Slack = answer(undefined);
  for (let round = 0; round < 3; round++) {
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  }
  assert.deepEqual((await health()).servicesFailing, []);

  world.services.Gmail2Slack = answer("missed");
  for (let round = 0; round < 3; round++) {
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  }
  assert.deepEqual((await health()).servicesFailing, ["Gmail2Slack"]);
  assert.equal(sent.length, 2);
  assert.match(
    sent[1]?.text ?? "",
    /Gmail2Slack .* \(Gmail's push notices no longer arrive, so new email reaches Slack up to an hour late/,
  );
  // It still mirrors the mail, so the message does not go on to say that it does not.
  assert.doesNotMatch(sent[1]?.text ?? "", /is not mirrored/);
  assert.match(sent[1]?.text ?? "", /at the next push\)\)\.$/);

  world.services.Gmail2Slack = answer("ok");
  mock.timers.tick(4 * 60_000);
  await report();
  await check();
  assert.equal(sent.length, 3);
  assert.match(sent[2]?.text ?? "", /Gmail2Slack/);
  assert.deepEqual((await health()).servicesFailing, []);
});

test("the health token goes to the services that shorten their answer for anyone else, and to no other", async () => {
  const HEALTH_TOKEN = "h".repeat(64);
  const { check, world } = setup({ PAPERCLIP_WATCHDOG_HEALTH_TOKEN: HEALTH_TOKEN });
  await check();
  const withToken = Object.keys(world.askedAs).filter((name) => world.askedAs[name] !== null);
  assert.deepEqual(withToken.sort(), ["Grok Bot Admin", "Slack Puppet", "The Linear–Slack sync"]);
  for (const name of withToken) assert.equal(world.askedAs[name], `Bearer ${HEALTH_TOKEN}`);
  assert.equal(Object.keys(world.askedAs).length, SERVICES.length);

  const none = setup();
  await none.check();
  assert.deepEqual(
    Object.values(none.world.askedAs).filter((asked) => asked !== null),
    [],
  );
});

test("more dead jobs in the Linear sync are reported, and the number first seen is not", async () => {
  const { report, check, sent, world } = setup();
  const name = "The Linear–Slack sync";
  await report();
  world.services[name] = { status: 200, body: { ok: true, queued: 6, dead: 7 } };
  await check();
  mock.timers.tick(4 * 60_000);
  await report();
  await check();
  assert.equal(sent.length, 1);

  world.services[name] = { status: 200, body: { ok: true, queued: 6, dead: 9 } };
  mock.timers.tick(4 * 60_000);
  await report();
  await check();
  assert.equal(sent.length, 2);
  assert.match(sent[1]?.text ?? "", /reports 2 more jobs that failed for good \(9 in all\)/);
});

test("the Linear sync's count of dead jobs is said to be full when the build that runs can count no further", async () => {
  const { report, check, sent, world } = setup();
  const name = "The Linear–Slack sync";
  const round = async () => {
    mock.timers.tick(4 * 60_000);
    await report();
    await check();
  };
  await report();
  world.services[name] = { status: 200, body: { ok: true, session: "ok", queued: 6, dead: 19 } };
  await check();
  await round();
  assert.equal(sent.length, 1, "one short of the limit is a number like any other");

  // The build that runs reports no `statuses`: its count is the length of a list of 20.
  world.services[name] = { status: 200, body: { ok: true, session: "ok", queued: 6, dead: 20 } };
  await round();
  await round();
  assert.equal(sent.length, 1, "told after three checks, like any failing check");
  await round();
  assert.equal(sent.length, 2);
  assert.match(
    sent[1]?.text ?? "",
    /The Linear–Slack sync has not passed its health check for \d+ min \(it counts 20 jobs that failed for good, and the build that runs cannot count past 20: the next one will not be reported\)\.$/,
  );

  // The build behind the gate counts every death and says so by reporting `statuses`.
  world.services[name] = {
    status: 200,
    body: { ok: true, session: "ok", statuses: "ok", webhook: "ok", queued: 6, dead: 20 },
  };
  await round();
  assert.equal(sent.length, 4);
  assert.match(sent[2]?.text ?? "", /The Linear–Slack sync passes its health check again/);
  // The rise that filled the list was not counted while the check failed. It is now.
  assert.match(sent[3]?.text ?? "", /reports 1 more jobs that failed for good \(20 in all\)/);
  world.services[name] = {
    status: 200,
    body: { ok: true, session: "ok", statuses: "ok", webhook: "ok", queued: 6, dead: 23 },
  };
  await round();
  assert.equal(sent.length, 5);
  assert.match(sent[4]?.text ?? "", /reports 3 more jobs that failed for good \(23 in all\)/);
});

test("the host stores a set of backup files and cannot read it back", async () => {
  const { backups, put, health } = setup();
  const db = bytes(1_300_000, 1);
  const volume = bytes(200_000, 2);
  assert.equal((await put("db.sql.gz.000", db, null)).status, 401);
  assert.equal((await put("db.sql.gz.000", db, "b".repeat(64))).status, 401);
  assert.equal((await put("db.sql.gz.000", db, RESTORE_TOKEN)).status, 401);
  assert.equal((await put("db.sql.gz.000", db)).status, 200);
  assert.equal((await put("volume.tar.gz.000", volume)).status, 200);
  assert.equal((await health()).lastBackup, null);

  const manifest = {
    files: [
      { name: "db.sql.gz.000", bytes: db.length, sha256: sha256(db) },
      { name: "volume.tar.gz.000", bytes: volume.length, sha256: sha256(volume) },
    ],
  };
  const complete = (token: string | null) =>
    backups("POST", `/backups/${SET}/complete`, token, { body: JSON.stringify(manifest) });
  assert.equal((await complete(RESTORE_TOKEN)).status, 401);
  assert.equal((await complete(TOKEN)).status, 200);
  assert.deepEqual((await health()).lastBackup, { id: SET, megabytes: 1, hoursAgo: 0 });

  for (const token of [TOKEN, RESTORE_TOKEN]) {
    const listed = (await (await backups("GET", "/backups", token)).json()) as { sets: unknown };
    assert.deepEqual(listed.sets, [{ id: SET, bytes: 1_500_000, files: 2, complete: true }]);
  }
  assert.equal((await backups("GET", "/backups", null)).status, 401);
  // Reading back takes the restore token, which the host does not have.
  assert.equal((await backups("GET", `/backups/${SET}`, TOKEN)).status, 401);
  assert.equal((await backups("GET", `/backups/${SET}/db.sql.gz.000`, TOKEN)).status, 401);
  assert.equal((await backups("GET", `/backups/${SET}/db.sql.gz.000`, null)).status, 401);
  const back = await backups("GET", `/backups/${SET}/db.sql.gz.000`, RESTORE_TOKEN);
  assert.equal(back.status, 200);
  assert.equal(sha256(new Uint8Array(await back.arrayBuffer())), sha256(db));
  assert.equal((await backups("GET", `/backups/${SET}`, RESTORE_TOKEN)).status, 200);
});

test("without a restore token nothing is read back, and without a store nothing is taken", async () => {
  const none = setup({ PAPERCLIP_WATCHDOG_RESTORE_TOKEN: undefined });
  await none.put("a.000", bytes(10));
  assert.equal((await none.backups("GET", `/backups/${SET}/a.000`, "")).status, 401);
  assert.equal((await none.backups("GET", `/backups/${SET}/a.000`, TOKEN)).status, 401);
  const unbound = setup({ BACKUPS: undefined });
  assert.equal((await unbound.put("a.000", bytes(10))).status, 503);
});

test("backups that stop coming are reported, and their return too", async () => {
  const { report, check, sent, backups } = setup();
  await report();
  await check();
  mock.timers.tick(BACKUP_LATE_AFTER_MS);
  await report();
  await check();
  assert.equal(sent.length, 2);
  assert.match(
    sent[1]?.text ?? "",
    /No backup of Paperclip has reached the offsite store for 36 h/,
  );

  const data = bytes(10);
  const set = "2026-12-08T2120Z";
  await backups("PUT", `/backups/${set}/a.000`, TOKEN, {
    body: data,
    headers: { "Content-Length": "10", "X-Sha256": sha256(data) },
  });
  const done = await backups("POST", `/backups/${set}/complete`, TOKEN, {
    body: JSON.stringify({ files: [{ name: "a.000", bytes: 10, sha256: sha256(data) }] }),
  });
  assert.equal(done.status, 200);
  assert.equal(sent.length, 3);
  assert.match(sent[2]?.text ?? "", /Backups of Paperclip reach the offsite store again/);
});
