import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  BoxRepairRequest,
  BoxRepairStatus,
  BrokerHeartbeat,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  fakeGrok,
  ManualAlarm,
  ManualClock,
  dropReply,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { redactBoxEnrollment } from "#bootstrap";
import { boxEnrollmentHttp, boxRepairHttp } from "#http";
import { GrokBoxRepairCore, type BoxRepairOptions, type RepairHost } from "#repair";
import type { BoxStorage } from "#store";
import { tailscale } from "#tailscale";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
// Pinned inputs from apps/beeperd/internal/grokrelay/box_test.go.
const release = {
  commit: "7508f60af76104d31450f3b599138d0581ea8179",
  upSha256: sha("up"),
  brokerSha256: sha("broker"),
};
const origin = "https://grok-box.test";
const auth = { repairToken: "caller-test-token", heartbeatToken: "heartbeat-test-token" };
const active = { release, brokerHealthy: true, tailnet: "online" } satisfies BrokerHeartbeat;
const initial = { repairAt: null, failures: 0, result: null, detail: null };

function world(t: import("node:test").TestContext, overrides: Partial<BoxRepairOptions> = {}) {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const grok = fakeGrok();
  const sent = new Map<string, string>();
  const calls: string[] = [];
  const storage: BoxStorage = {
    sql: {
      exec(sql, ...params) {
        const statement = database.prepare(sql);
        if (/^SELECT\b/.test(sql)) return { toArray: () => statement.all(...params) };
        statement.run(...params);
        return { toArray: () => [] };
      },
    },
    transactionSync(run) {
      database.exec("BEGIN");
      try {
        const value = run();
        database.exec("COMMIT");
        return value;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    setAlarm: (at) => alarm.setAlarm(at),
    deleteAlarm: () => alarm.deleteAlarm(),
  };
  let live = true;
  let refusal: Error | undefined;
  let loseReceipt = false;
  const host: RepairHost = {
    async sendRepair({ idempotencyKey, text }) {
      calls.push(idempotencyKey);
      if (refusal) throw refusal;
      const prior = sent.get(idempotencyKey);
      if (prior !== undefined) assert.equal(text, prior);
      sent.set(idempotencyKey, text);
      if (loseReceipt) throw new Error("recorded upstream, response lost");
      return { eventId: "$accepted" };
    },
  };
  const options: BoxRepairOptions = {
    clock,
    release,
    origin,
    brokerToken: "broker-test-token",
    heartbeatToken: auth.heartbeatToken,
    enrollmentKey: "test-enrollment-signing-key-with-32-plus-characters",
    canWrite: async () => live,
    roster: {
      async wakeSandbox() {
        const response = await grok.handle(
          new Request("https://grok.test/sandbox/ensure", {
            method: "POST",
            body: "{}",
          }),
        );
        if (!response.ok) throw new Error("fake wake failed");
        return response.json() as Promise<{ runState: string }>;
      },
    },
    host,
    ...overrides,
  };
  let box = new GrokBoxRepairCore(storage, options);
  const fire = async (ms = 0) => {
    clock.advance(ms);
    return alarm.fireDue(async () => {
      await box.tick();
    });
  };
  const request = (id: string): BoxRepairRequest => ({
    id,
    requestedAt: clock.now(),
    callerProbe: "unreachable",
  });
  return {
    options,
    storage,
    clock,
    alarm,
    grok,
    fire,
    request,
    sent,
    calls,
    get box() {
      return box;
    },
    reopen() {
      box = new GrokBoxRepairCore(storage, options);
    },
    busy() {
      refusal = new Error("Grok Bot is busy: waiting for a reply");
    },
    idle() {
      refusal = undefined;
    },
    loseReceipt(value: boolean) {
      loseReceipt = value;
    },
    live(value: boolean) {
      live = value;
    },
  };
}

const tokenIn = (text: string) => /gbb-enroll-v1\.[a-f0-9-]{36}\.[a-f0-9]{64}/.exec(text)![0];

function post(path: string, body: unknown, token: string) {
  return new Request(origin + path, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("a lost sandbox wake survives restart and cannot count as a health failure", async (t) => {
  let calls = 0;
  const w = world(t, {
    roster: {
      async wakeSandbox() {
        if (++calls < 3) throw new Error("fixture lost wake before dispatch");
        return { runState: "RUNNING" };
      },
    },
  });
  await w.box.request(w.request("wake-lost"));
  await w.fire();
  w.reopen();
  await w.fire(30_000);
  assert.equal(calls, 2);
  assert.equal(w.calls.length, 0);
  assert.equal((await w.box.status()).failures, 0);
  await w.fire(30_000);
  await w.fire(30_000);
  assert.equal(w.calls.length, 1);
});

test("a copied grant expires within fifteen minutes across restart", async (t) => {
  const w = world(t);
  const token = tokenIn(await w.box.beforeSend("short-grant"));
  w.reopen();
  w.clock.advance(15 * 60_000);
  assert.equal(await w.box.redeem(token, release), null);
});

test("issuing the repair grant invalidates an older unspent upkeep grant", async (t) => {
  const w = world(t);
  const older = tokenIn(await w.box.beforeSend("unused-upkeep"));
  await w.box.request(w.request("repair"));
  await w.fire();
  await w.fire(30_000);
  const current = tokenIn([...w.sent.values()][0]);
  w.reopen();
  assert.equal(await w.box.redeem(older, release), null);
  assert.ok(await w.box.redeem(current, release));
});

test("Go repair wakes a sleeping sandbox and distinguishes a failed caller path", async (t) => {
  const w = world(t);
  const stale = w.request("before-pause");
  await w.box.heartbeat(active);
  w.clock.advance(60_000);
  await w.box.request({ ...stale, requestedAt: w.clock.now() });
  assert.equal(await w.fire(), true);
  assert.equal(w.grok.sandbox.wakes, 1);
  assert.equal(await w.fire(20_000), false);
  assert.deepEqual(await w.box.status(), initial);
  await assert.rejects(
    w.box.heartbeat({ ...active, release: { ...release, brokerSha256: sha("old") } }),
  );
  await w.box.heartbeat(active);
  assert.equal(await w.fire(), true);
  assert.equal(w.sent.size, 0);
  assert.deepEqual(await w.box.status(), {
    ...initial,
    result: "ok",
    detail: "The broker is online. The caller could not reach it over Tailscale.",
  });
});

test("Go idle parent repair stays hourly, verifies after five minutes, and reaches two failures", async (t) => {
  const w = world(t);
  const first = w.request("first");
  await w.box.request(first);
  await w.fire();
  assert.equal(w.alarm.at, w.clock.now() + 30_000);
  await w.fire(30_000);
  const repairAt = w.clock.now();
  assert.deepEqual(await w.box.status(), { ...initial, repairAt, result: "sent" });
  assert.match([...w.sent.values()][0], /^Run this in your own cloud computer's terminal/);
  await w.box.request(first);
  await w.box.request(w.request("same-time"));
  w.clock.advance(1);
  await w.box.request(w.request("follow-up"));
  assert.equal(await w.fire(299_998), false);
  w.reopen();
  await w.fire(1);
  assert.equal(w.grok.sandbox.wakes, 2);
  await w.fire(30_000);
  assert.deepEqual(await w.box.status(), {
    repairAt,
    failures: 1,
    result: "failed",
    detail: "The sandbox is awake and the broker heartbeat is missing.",
  });
  assert.equal(w.sent.size, 1);
  assert.equal(w.alarm.at, repairAt + 60 * 60_000);
  await w.fire(w.alarm.at! - w.clock.now());
  await w.fire(30_000);
  assert.equal(w.sent.size, 2);
  assert.equal(new Set(w.calls).size, 2);
  await w.fire(300_000);
  w.clock.advance(20_000);
  await w.box.heartbeat({ ...active, tailnet: "offline" });
  await w.fire(10_000);
  assert.equal((await w.box.status()).failures, 2);
  assert.equal(
    (await w.box.status()).detail,
    "The broker reports that the box is off the tailnet.",
  );
  assert.equal(w.alarm.at, null);
});

test("Go idle guard retries a known refusal after five minutes and verifies the repaired box after wake", async (t) => {
  const w = world(t);
  w.busy();
  await w.box.request(w.request("busy"));
  await w.fire();
  await w.fire(30_000);
  assert.deepEqual(await w.box.status(), {
    ...initial,
    result: "skipped",
    detail: "Grok Bot is busy: waiting for a reply",
  });
  w.idle();
  assert.equal(await w.fire(60_000), false);
  await w.fire(240_000);
  await w.fire(30_000);
  assert.equal(w.sent.size, 1);
  assert.equal(new Set(w.calls).size, 1);
  await w.fire(300_000);
  assert.equal((await w.box.status()).result, "sent");
  w.clock.advance(20_000);
  await w.box.heartbeat(active);
  await w.fire();
  assert.equal((await w.box.status()).result, "ok");
  assert.equal((await w.box.status()).failures, 0);
});

test("repair request and ambiguous receipt replay use one Matrix intent across reopens", async (t) => {
  const w = world(t);
  const input = w.request("replayed");
  assert.deepEqual(await Promise.all([w.box.request(input), w.box.request(input)]), [
    initial,
    initial,
  ]);
  await assert.rejects(w.box.request({ ...input, callerProbe: "healthy" }), /Conflicting/);
  w.grok.faults.inject(
    (request) => new URL(request.url).pathname === "/sandbox/ensure",
    dropReply,
    { phase: "after", times: 1 },
  );
  await w.fire();
  assert.equal(w.grok.sandbox.wakes, 1);
  w.loseReceipt(true);
  await w.fire(30_000);
  assert.equal(w.sent.size, 0);
  assert.equal(w.grok.sandbox.wakes, 2);
  await w.fire(30_000);
  assert.equal(w.sent.size, 1);
  assert.deepEqual(await w.box.status(), initial);
  w.reopen();
  w.loseReceipt(false);
  await w.box.request(input);
  await w.fire(300_000);
  assert.equal(w.sent.size, 1);
  assert.equal(w.calls.length, 2);
  assert.equal(new Set(w.calls).size, 1);
  assert.equal((await w.box.status()).result, "sent");
});

test("unresolvable sends park after bounded same-key reconciliation", async (t) => {
  const w = world(t);
  w.loseReceipt(true);
  await w.box.request(w.request("unknown"));
  await w.fire();
  await w.fire(30_000);
  for (let i = 0; i < 3; i++) await w.fire(300_000);
  assert.equal(w.calls.length, 3);
  assert.equal(w.sent.size, 1);
  assert.equal(w.alarm.at, null);
  assert.match((await w.box.status()).detail ?? "", /unresolved/);
  await w.box.request(w.request("new-request-while-parked"));
  assert.equal(w.alarm.at, null);
});

test("a refused alarm acknowledgement is replayed safely; a fence prevents effects", async (t) => {
  const w = world(t);
  const input = w.request("schedule-failed");
  w.alarm.failNextSet();
  await assert.rejects(w.box.request(input), /alarm scheduling failure/);
  assert.equal(w.sent.size, 0);
  w.reopen();
  await w.box.request(input);
  w.live(false);
  await w.fire();
  assert.equal(w.grok.sandbox.wakes, 0);
  assert.equal(w.alarm.at, w.clock.now() + 300_000);
  w.live(true);
  await w.fire(300_000);
  assert.equal(w.grok.sandbox.wakes, 1);
  assert.equal(w.alarm.at, w.clock.now() + 30_000);
});

test("Go upkeep attaches one pinned setup per 30 minutes with a stable replay and no persistent credential text", async (t) => {
  const w = world(t);
  await w.box.heartbeat(active);
  assert.equal(await w.box.beforeSend("healthy"), "");
  w.clock.advance(120_000);
  const setup = await w.box.beforeSend("first-down");
  assert.match(setup, /^\[Before anything else, yourself\]/);
  assert.ok(
    setup.includes("/leonsilicon/leonsilicon.ai/" + release.commit + "/apps/grok-box-browser/box"),
  );
  assert.ok(setup.includes(release.upSha256 + " " + release.brokerSha256 + " | sha256sum -c -"));
  assert.ok(setup.indexOf("sha256sum -c -") < setup.indexOf("/box/enroll"));
  assert.ok(!setup.includes(w.options.brokerToken) && !setup.includes(w.options.heartbeatToken));
  assert.ok(!redactBoxEnrollment(setup).includes(tokenIn(setup)));
  w.reopen();
  assert.equal(await w.box.beforeSend("first-down"), setup);
  assert.equal(await w.box.beforeSend("healthy"), "");
  assert.equal(await w.box.beforeSend("same-window"), "");
  w.clock.advance(31 * 60_000);
  assert.notEqual(await w.box.beforeSend("next-window"), "");
  assert.throws(
    () =>
      new GrokBoxRepairCore(w.storage, {
        ...w.options,
        release: { ...release, commit: "v1.2.3" },
      }),
    /release pin/,
  );
});

test("scoped HTTP accepts a pinned broker proof and refuses forged and wrong-scope requests", async (t) => {
  const w = world(t);
  const route = (req: Request) => boxRepairHttp(req, w.box, auth);
  assert.equal((await route(post("/repair/request", w.request("request"), "wrong"))).status, 401);
  assert.equal(
    (await route(post("/repair/request", w.request("request"), auth.heartbeatToken))).status,
    401,
  );
  assert.equal((await route(post("/box/health", active, auth.repairToken))).status, 401);
  assert.equal(
    (await route(post("/box/health", { ...active, tailnet: "broken" }, auth.heartbeatToken)))
      .status,
    400,
  );
  assert.equal((await route(post("/box/health", active, auth.heartbeatToken))).status, 204);
  assert.equal(
    (
      await route(
        post(
          "/repair/request",
          { ...w.request("body-large"), detail: "x".repeat(4096) },
          auth.repairToken,
        ),
      )
    ).status,
    400,
  );
  assert.equal(
    (await route(post("/repair/request", w.request("request"), auth.repairToken))).status,
    200,
  );
  await w.fire();
  const status = await route(
    new Request(origin + "/repair/status", {
      headers: { authorization: "Bearer " + auth.repairToken },
    }),
  );
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.equal(((await status.json()) as BoxRepairStatus).result, "ok");
});

test("enrollment is bound to the release and origin, expires, and is consumed before disclosure", async (t) => {
  const w = world(t);
  const grant = tokenIn(await w.box.beforeSend("enroll"));
  const enroll = (pin: unknown, token = grant) =>
    boxEnrollmentHttp(post("/box/enroll", pin, token), w.box);
  assert.equal((await enroll({ ...release, commit: "f".repeat(40) })).status, 403);
  assert.equal((await enroll(release, auth.heartbeatToken)).status, 403);
  const replies = await Promise.all([enroll(release), enroll(release)]);
  assert.deepEqual(
    replies.map((response) => response.status).sort((a, b) => a - b),
    [200, 403],
  );
  const success = replies.find((response) => response.ok)!;
  assert.equal(success.headers.get("cache-control"), "no-store");
  assert.deepEqual(await success.json(), {
    brokerToken: w.options.brokerToken,
    heartbeat: { url: origin + "/box/health", token: auth.heartbeatToken, release },
  });
  w.reopen();
  assert.equal((await enroll(release)).status, 403);
  w.clock.advance(31 * 60_000);
  const expiring = tokenIn(await w.box.beforeSend("expire"));
  w.clock.advance(20 * 60_000);
  assert.equal((await enroll(release, expiring)).status, 403);
});

test("the pinned bootstrap compiles and rejects a tampered file before enrollment", async (t) => {
  const w = world(t);
  const setup = (await w.box.beforeSend("compile")).split("```bash\n")[1].split("\n```")[0];
  const dir = mkdtempSync(join(tmpdir(), "gbb-bootstrap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "curl"),
    `#!/bin/bash
case "$*" in
  *raw.githubusercontent.com*up.sh*) printf up > up.sh ;;
  *raw.githubusercontent.com*broker.mjs*) printf changed > broker.mjs ;;
  *grok-box.test/box/enroll*) touch "$GBB_HOME/enrollment-called" ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o700 },
  );
  const checked = spawnSync("bash", ["-n"], { input: setup, encoding: "utf-8" });
  assert.equal(checked.status, 0, checked.stderr);
  const run = spawnSync("bash", [], {
    input: setup.replace("/workspace/paperclip-browsers", join(dir, "box-home")),
    env: { ...process.env, PATH: dir + ":" + process.env.PATH },
    encoding: "utf-8",
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /broker\.mjs: FAILED/);
  assert.equal(existsSync(join(dir, "box-home", "enrollment-called")), false);
});

test("Go Tailscale OAuth uses an hourly one-use tagged key for confirmed offline state only", async (t) => {
  const wire: { path: string; authorization: string | null; body: string }[] = [];
  const adapter = tailscale({
    hostname: "grok-box",
    mint: { clientId: "cid", clientSecret: "csecret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.tailscale.com");
      wire.push({
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      });
      return url.pathname.endsWith("/oauth/token")
        ? Response.json({ access_token: "at" })
        : Response.json({ key: "tskey-auth-1" });
    },
  });
  for (const state of ["online", "unknown", "offline"] as const) {
    const w = world(t, { tailnet: adapter });
    await w.box.heartbeat({ ...active, brokerHealthy: false, tailnet: state });
    const grant = tokenIn(await w.box.beforeSend("tailnet"));
    const enrolled = await w.box.redeem(grant, release);
    assert.equal(enrolled?.joinKey, state === "offline" ? "tskey-auth-1" : undefined);
  }
  assert.deepEqual(wire, [
    {
      path: "/api/v2/oauth/token",
      authorization: null,
      body: "client_id=cid&client_secret=csecret&grant_type=client_credentials",
    },
    {
      path: "/api/v2/tailnet/-/keys",
      authorization: "Bearer at",
      body: '{"description":"grok-box repair","expirySeconds":3600,"capabilities":{"devices":{"create":{"reusable":false,"ephemeral":false,"preauthorized":true,"tags":["tag:grok-box"]}}}}',
    },
  ]);
});

test("Tailscale's separate device reader only proves unregistered state with a complete exact-name listing", async () => {
  let listing: unknown = { devices: [{ hostname: "other", name: "other.tailnet.test" }] };
  const paths: string[] = [];
  const adapter = tailscale({
    hostname: "grok-box",
    read: { clientId: "device-reader", clientSecret: "device-reader-secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.tailscale.com");
      paths.push(url.pathname);
      if (url.pathname === "/api/v2/oauth/token") {
        assert.equal((await request.formData()).get("client_id"), "device-reader");
        return Response.json({ access_token: "read-token" });
      }
      assert.equal(url.pathname, "/api/v2/tailnet/-/devices");
      assert.equal(request.headers.get("authorization"), "Bearer read-token");
      assert.equal(request.method, "GET");
      return Response.json(listing);
    },
  });
  assert.equal(await adapter.unregistered(), true);
  listing = { devices: [{ hostname: "localhost", name: "grok-box.tailnet.test", lastSeen: 0 }] };
  assert.equal(await adapter.unregistered(), false);
  listing = { devices: [], nextPageToken: "more" };
  assert.equal(await adapter.unregistered(), false);
  listing = { devices: [{}] };
  assert.equal(await adapter.unregistered(), false);
  assert.ok(!paths.some((path) => path.endsWith("/keys")));
});

test("a rotated installation rejects copied and replayed heartbeats", async (t) => {
  const f = world(t, { scopedHeartbeat: true });
  const command = await f.box.beforeSend("first");
  const bearer = /gbb-enroll-v1\.[a-f0-9-]+\.[a-f0-9]{64}/.exec(command)?.[0];
  assert.ok(bearer);
  const credentials = await f.box.redeem(bearer, release);
  const config = credentials?.heartbeat;
  assert.ok(config?.installation);
  assert.notEqual(config.token, auth.heartbeatToken);
  const input = {
    release,
    brokerHealthy: true,
    tailnet: "online" as const,
    installation: config.installation,
    sampledAt: f.clock.now(),
  };
  assert.equal(await f.box.installationHeartbeat(config.token, input), true);
  f.reopen();
  assert.equal(await f.box.installationHeartbeat(config.token, input), false);
  assert.equal(
    await f.box.installationHeartbeat(auth.heartbeatToken, {
      ...input,
      sampledAt: input.sampledAt + 1,
    }),
    false,
  );
});
