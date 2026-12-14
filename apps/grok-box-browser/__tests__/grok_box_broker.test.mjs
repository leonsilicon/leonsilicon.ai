import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  boxWitness,
  checkAction,
  chromeLauncher,
  CLICK_REPEATED,
  clickMissing,
  cookieOfSite,
  cookieParam,
  createBroker,
  forwardProxy,
  rewriteDiscovery,
  runAction,
  seedCookies,
  settings,
  snapshotSum,
  tunnelWorks,
  upstreamHeaders,
} from "../box/broker.mjs";

const TOKEN = "t".repeat(32);

/** A stand-in for one Chrome: /json/version, /json/list, and a WebSocket endpoint that echoes. */
function fakeChrome() {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ path: request.url, host: request.headers.host, origin: request.headers.origin });
    const { port } = server.address();
    const body =
      request.url === "/json/list"
        ? [{ id: "p1", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p1` }]
        : {
            Browser: "Chrome/156",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc`,
          };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  server.on("upgrade", (request, socket) => {
    seen.push({ upgrade: request.url, host: request.headers.host, origin: request.headers.origin });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
    socket.on("data", (data) => socket.write(data));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })),
  );
}

let home;
let clock;
let chromes;
let seeds;
let broker;
let base;
/** What the broker does for a browser action, and the waits its callers asked the keeper for. */
let act;
let holds;
/** Grok Bot's seed file as `logins` reads it, and the cookies `logins` gave a Chrome. */
let seedText;
let applied;
/** How many cookies the Chrome takes, when not all of them. */
let takes;

async function start(overrides = {}) {
  const config = { ...settings({ GBB_HOME: home }), max: 2, ...overrides };
  broker = createBroker(config, {
    token: TOKEN,
    now: () => clock,
    log: () => {},
    act: (...args) => act(...args),
    hold: (forMs) => {
      holds.push(forMs);
      return 10_000;
    },
    seed: async (wsUrl) => {
      seeds.push(wsUrl);
      return 3;
    },
    readSeed: () => seedText,
    applyCookies: async (wsUrl, cookies) => {
      applied.push({ wsUrl, cookies });
      return takes ?? cookies.length;
    },
    witness: () => ({ memAvailableMb: 512 }),
    launch: async ({ task, slot, profile }) => {
      const chrome = await fakeChrome();
      const ended = Promise.withResolvers();
      const handle = {
        task,
        slot,
        profile,
        port: chrome.port,
        stopped: false,
        stop() {
          handle.stopped = true;
          chrome.server.close();
          chrome.server.closeAllConnections?.();
        },
        exited: ended.promise,
        /** Chrome ends without the broker having stopped it. */
        end: ended.resolve,
        displayExit: () => null,
        chrome,
      };
      chromes.push(handle);
      return handle;
    },
  });
  await new Promise((resolve) => broker.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${broker.server.address().port}`;
}

async function api(method, pathname, body, token = TOKEN) {
  const response = await fetch(base + pathname, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "gbb-"));
  clock = 1_800_000_000_000;
  chromes = [];
  seeds = [];
  act = async () => ({});
  holds = [];
  seedText = JSON.stringify({ cookies: [] });
  applied = [];
  takes = null;
});

afterEach(async () => {
  await broker?.stopAll();
  const closed = new Promise((resolve) => (broker ? broker.server.close(resolve) : resolve()));
  broker?.server.closeAllConnections();
  await closed;
  fs.rmSync(home, { recursive: true, force: true });
});

async function upgradeStatus(endpoint) {
  const socket = net.connect(broker.server.address().port, "127.0.0.1");
  try {
    socket.setTimeout(2000, () => socket.destroy(new Error("CDP upgrade timed out")));
    socket.write(
      `GET ${endpoint} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    let reply = "";
    for await (const chunk of socket) {
      reply += chunk;
      if (reply.includes("\r\n")) return Number(reply.split(" ")[1]);
    }
    throw new Error("No CDP upgrade response");
  } finally {
    socket.destroy();
  }
}

test("Grok Bot's seed cookies become setCookies params", () => {
  const now = 1_800_000_000;
  const seed = JSON.stringify({
    cookies: [
      {
        name: "a",
        value: "1",
        domain: ".x.com",
        path: "/",
        expires: now + 60,
        session: false,
        size: 2,
        httpOnly: true,
        secure: true,
        priority: "Medium",
        sourceScheme: "Secure",
        sourcePort: 443,
      },
      { name: "gone", value: "1", domain: "x.com", path: "/", expires: now - 60, session: false },
      {
        name: "s",
        value: "2",
        domain: "y.com",
        path: "/",
        expires: -1,
        session: true,
        sameSite: "Lax",
      },
      { value: "no name", domain: "z.com" },
    ],
  });
  assert.deepEqual(seedCookies(seed, now), [
    {
      name: "a",
      value: "1",
      domain: ".x.com",
      path: "/",
      secure: true,
      httpOnly: true,
      expires: now + 60,
      priority: "Medium",
      sourceScheme: "Secure",
      sourcePort: 443,
    },
    {
      name: "s",
      value: "2",
      domain: "y.com",
      path: "/",
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
    },
  ]);
  assert.equal(cookieParam(null), null);
});

test("a cookie is a site's when the browser sends it there", () => {
  const of = (domain) => cookieOfSite({ domain }, "outlook.office.com");
  assert.equal(of("outlook.office.com"), true);
  assert.equal(of(".outlook.office.com"), true);
  assert.equal(of("a.outlook.office.com"), true);
  assert.equal(of(".office.com"), true);
  assert.equal(of(".Office.com"), true);
  // A host-only cookie of a domain above the site is not sent to the site.
  assert.equal(of("office.com"), false);
  assert.equal(of("office365.com"), false);
  assert.equal(of("evil-outlook.office.com.example"), false);
  assert.equal(of("xoffice.com"), false);
});

test("discovery answers and headers are rewritten for the tunnel", () => {
  const body =
    '{"webSocketDebuggerUrl":"ws://127.0.0.1:9401/devtools/browser/abc","devtoolsFrontendUrl":"/devtools/inspector.html?ws=127.0.0.1:9401/devtools/page/p1"}';
  assert.equal(
    rewriteDiscovery(body, 9401, "127.0.0.1:19400", "/s/SECRET"),
    '{"webSocketDebuggerUrl":"ws://127.0.0.1:19400/s/SECRET/devtools/browser/abc","devtoolsFrontendUrl":"/devtools/inspector.html?ws=127.0.0.1:19400/s/SECRET/devtools/page/p1"}',
  );
  assert.deepEqual(
    upstreamHeaders(
      [
        "Host",
        "grok-box:9400",
        "Origin",
        "http://evil",
        "Authorization",
        "Bearer x",
        "Upgrade",
        "websocket",
      ],
      9401,
    ),
    [
      ["Host", "127.0.0.1:9401"],
      ["Upgrade", "websocket"],
    ],
  );
});

test("each task gets one Chrome, seeded once, behind a secret path", async () => {
  await start();
  assert.equal((await api("POST", "/v1/sessions", { task: "leon-532" }, "wrong")).status, 401);
  assert.equal((await api("POST", "/v1/sessions", { task: "Bad Task" })).status, 400);

  const first = await api("POST", "/v1/sessions", { task: "leon-532" });
  assert.equal(first.status, 200);
  assert.match(first.body.ws, /^\/s\/[A-Za-z0-9_-]{24}\/devtools\/browser\/abc$/);
  assert.equal(first.body.seeded, 3);
  assert.equal(seeds.length, 1);
  // The same task gets the same browser while it runs.
  const again = await api("POST", "/v1/sessions", { task: "leon-532" });
  assert.equal(again.body.ws, first.body.ws);
  assert.equal(chromes.length, 1);

  // Discovery through the broker points back at the broker, with Chrome's own Host and no Origin.
  const version = await fetch(`${base}${first.body.http}/json/version`, {
    headers: { origin: "http://x" },
  });
  const discovered = await version.json();
  assert.equal(
    discovered.webSocketDebuggerUrl,
    `ws://127.0.0.1:${broker.server.address().port}${first.body.ws}`,
  );
  const request = chromes[0].chrome.seen.at(-1);
  assert.equal(request.host, `127.0.0.1:${chromes[0].port}`);
  assert.equal(request.origin, undefined);
  assert.equal((await fetch(`${base}/s/${"x".repeat(24)}/json/version`)).status, 404);

  // A stopped Chrome restarts on the same profile without seeding it again.
  assert.equal((await api("DELETE", "/v1/sessions/leon-532")).body.stopped, true);
  const restarted = await api("POST", "/v1/sessions", { task: "leon-532" });
  assert.notEqual(restarted.body.ws, first.body.ws);
  assert.equal(restarted.body.seeded, 0);
  assert.equal(seeds.length, 1);
  assert.equal(chromes[1].profile, path.join(home, "profiles", "leon-532"));
});

test("the DevTools websocket passes through the broker", async () => {
  await start();
  const { body } = await api("POST", "/v1/sessions", { task: "leon-1" });
  const socket = net.connect(broker.server.address().port, "127.0.0.1");
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(
    `GET ${body.ws} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: http://x\r\nSec-WebSocket-Key: a\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  let received = "";
  socket.on("data", (data) => (received += data));
  await new Promise((resolve) => {
    const check = () => (received.includes("101") ? resolve() : setTimeout(check, 10));
    check();
  });
  socket.write("ping");
  await new Promise((resolve) => {
    const check = () => (received.endsWith("ping") ? resolve() : setTimeout(check, 10));
    check();
  });
  const upgrade = chromes[0].chrome.seen.find((entry) => entry.upgrade);
  assert.equal(upgrade.upgrade, "/devtools/browser/abc");
  assert.equal(upgrade.origin, undefined);
  socket.destroy();
});

test("concurrent tasks reserve different Chrome slots during startup", async () => {
  await start();
  const [first, duplicate, other] = await Promise.all([
    broker.open("leon-1"),
    broker.open("leon-1"),
    broker.open("leon-2"),
  ]);
  assert.equal(first.ws, duplicate.ws);
  assert.equal(chromes.length, 2);
  assert.equal(new Set(chromes.map(({ slot }) => slot)).size, 2);
  assert.notEqual(first.ws, other.ws);
});

test("the agent can reconnect after an idle Chrome and the broker restart", async () => {
  await start();
  const { body } = await api("POST", "/v1/sessions", { task: "leon-1", reconnect: true });
  assert.match(body.reconnect_ws, /^\/r\/[A-Za-z0-9_-]{24}\/devtools\/browser\/current$/);
  assert.equal(await upgradeStatus(body.reconnect_ws), 101);
  clock += 31 * 60_000;
  broker.sweep();
  assert.equal(await upgradeStatus(body.reconnect_ws), 101);
  assert.equal(chromes.length, 2);

  await broker.stopAll();
  await new Promise((resolve) => broker.server.close(resolve));
  await start();
  assert.equal(await upgradeStatus(body.reconnect_ws), 101);
  assert.equal(await upgradeStatus(body.ws), 404);
  assert.equal(chromes.length, 3);
  assert.equal(seeds.length, 1);
  assert.ok(chromes.every(({ profile }) => profile === chromes[0].profile));

  assert.equal((await api("POST", "/v1/sessions/leon-1/retire")).body.retired, true);
  assert.equal(await upgradeStatus(body.reconnect_ws), 404);
  assert.equal(chromes.length, 3);
});

/** Waits until a file the broker deletes in the background is gone, for at most five seconds. */
async function gone(file) {
  for (let i = 0; i < 250 && fs.existsSync(file); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
}

test("idle browsers stop, the oldest idle one makes room, and retired profiles go after a week", async () => {
  await start();
  await api("POST", "/v1/sessions", { task: "leon-1" });
  clock += 5 * 60_000;
  await api("POST", "/v1/sessions", { task: "leon-2" });
  // Both slots are taken; leon-1 has been idle longest, so leon-3 takes its slot.
  clock += 5 * 60_000;
  await api("POST", "/v1/sessions", { task: "leon-3" });
  assert.equal(chromes[0].stopped, true);
  assert.equal(chromes[2].slot, chromes[0].slot);
  let listed = (await api("GET", "/v1/sessions")).body.sessions;
  assert.deepEqual(
    listed
      .filter((entry) => entry.running)
      .map((entry) => entry.task)
      .sort(),
    ["leon-2", "leon-3"],
  );

  // No idle browser to evict: a fourth task is refused rather than killing work in progress.
  await api("POST", "/v1/sessions", { task: "leon-2" });
  await api("POST", "/v1/sessions", { task: "leon-3" });
  assert.equal((await api("POST", "/v1/sessions", { task: "leon-4" })).status, 503);

  clock += 31 * 60_000;
  broker.sweep();
  assert.equal(chromes[1].stopped && chromes[2].stopped, true);

  assert.equal((await api("POST", "/v1/sessions/leon-2/retire")).body.retired, true);
  fs.writeFileSync(path.join(home, "profiles", "leon-2", "Cookies"), "x");
  clock += 6 * 86_400_000;
  broker.sweep();
  assert.equal(fs.existsSync(path.join(home, "profiles", "leon-2")), true);
  clock += 2 * 86_400_000;
  broker.sweep();
  // The files go without this program waiting for them, and a new profile of that name waits.
  const again = api("POST", "/v1/sessions", { task: "leon-2" });
  await gone(path.join(home, "profiles", "leon-2", "Cookies"));
  assert.equal(fs.existsSync(path.join(home, "profiles", "leon-2", "Cookies")), false);
  assert.equal((await again).status, 200);
  await api("POST", "/v1/sessions/leon-2/retire");
  clock += 8 * 86_400_000;
  broker.sweep();
  await gone(path.join(home, "profiles", "leon-2"));
  assert.equal(fs.existsSync(path.join(home, "profiles", "leon-2")), false);
  listed = (await api("GET", "/v1/sessions")).body.sessions;
  assert.deepEqual(listed.map((entry) => entry.task).sort(), ["leon-1", "leon-3"]);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("an action runs once however often it is sent, and its result waits to be collected", async () => {
  await start();
  const ran = [];
  const finish = Promise.withResolvers();
  act = async (wsUrl, input) => {
    ran.push({ wsUrl, input });
    await finish.promise;
    return { tab_id: "tab-1", requested_url: input.url };
  };
  const action = { action: "navigate", url: "https://example.com/" };
  const send = (body) => api("POST", "/v1/sessions/leon-7/actions", body);

  assert.equal(
    (await api("POST", "/v1/sessions/leon-7/actions", { id: "action-0001", action }, "wrong"))
      .status,
    401,
  );
  assert.equal((await send({ id: "short", action })).status, 400);
  assert.equal(
    (await send({ id: "action-0002", action: { action: "navigate", url: "file:///etc/hosts" } }))
      .status,
    400,
  );
  assert.equal(
    (await api("POST", "/v1/sessions/Bad%20Task/actions", { id: "action-0003", action })).status,
    400,
  );

  // Sent twice while it runs (the first answer was lost in a freeze): still one run.
  const [first, second] = await Promise.all([
    send({ id: "action-0001", action, wait_ms: 30 }),
    send({ id: "action-0001", action, wait_ms: 30 }),
  ]);
  const { epoch } = first.body;
  assert.match(epoch, /^[0-9a-f]{12}$/);
  assert.deepEqual(first.body, { state: "running", epoch });
  assert.deepEqual(second.body, { state: "running", epoch });
  assert.equal(ran.length, 1);
  assert.equal(chromes.length, 1);
  assert.equal(ran[0].wsUrl, `ws://127.0.0.1:${chromes[0].port}/devtools/browser/abc`);

  // A waiting request is answered the moment the action finishes.
  const waiting = send({ id: "action-0001", action, wait_ms: 20_000 });
  finish.resolve();
  const done = {
    state: "done",
    outcome: { ok: true, tab_id: "tab-1", requested_url: action.url },
    epoch,
  };
  assert.deepEqual((await waiting).body, done);
  // The caller never got that answer either: it asks again and the result is still there.
  assert.deepEqual((await send({ id: "action-0001", action })).body, done);
  assert.equal(ran.length, 1);

  // Ten minutes after it finished, the result is forgotten: the id starts a new action.
  clock += 11 * 60_000;
  broker.sweep();
  await send({ id: "action-0001", action, wait_ms: 1_000 });
  assert.equal(ran.length, 2);
});

const SAME = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const STALE =
  /The snapshot this ref is from did not survive a pause of the cloud computer\. Take a fresh snapshot, then go on\./;

/**
 * A broker whose actions are written down as they run, and the way to send it one. `shows` says
 * what each snapshot shows, as its sum.
 */
async function recording(fail = () => null, shows = () => SAME) {
  await start();
  const ran = [];
  act = async (_wsUrl, input) => {
    ran.push(input.action + (input.selector ?? input.url ?? input.ref ?? ""));
    const failure = fail(input);
    if (failure) throw new Error(failure);
    return input.action === "snapshot"
      ? { tab_id: "tab-1", snapshot: [], next_offset: null, sum: shows() }
      : { tab_id: "tab-1" };
  };
  const send = async (body) =>
    (await api("POST", "/v1/sessions/leon-7/actions", { wait_ms: 5_000, ...body })).body;
  return { ran, send };
}

test("logins copies Grok Bot's sign-ins for a site into the task's open Chrome, and says no value", async () => {
  await start();
  const ran = [];
  act = async (_wsUrl, input) => {
    ran.push(input.action);
    return { tab_id: "tab-1" };
  };
  const send = async (body) =>
    (await api("POST", "/v1/sessions/leon-7/actions", { wait_ms: 5_000, ...body })).body;
  // The task's Chrome is open and was seeded before Grok Bot signed in anywhere.
  assert.equal((await send({ id: "action-0001", action: { action: "tabs" } })).outcome.ok, true);
  const empty = await send({
    id: "action-0002",
    action: { action: "logins", site: "utoronto.ca" },
  });
  assert.equal(empty.outcome.ok, false);
  assert.match(empty.outcome.error, /holds no sign-in for utoronto\.ca yet\. Ask Grok Bot/);
  assert.equal(applied.length, 0);

  // Grok Bot signs in: its browser saves the cookies to the seed file.
  const now = clock / 1000;
  seedText = JSON.stringify({
    cookies: [
      { name: "sso", value: "secret-1", domain: ".utoronto.ca", path: "/", expires: now + 3600 },
      {
        name: "idp",
        value: "secret-2",
        domain: "idpz.utorauth.utoronto.ca",
        path: "/",
        session: true,
      },
      { name: "old", value: "secret-3", domain: "utoronto.ca", path: "/", expires: now - 1 },
      { name: "x", value: "secret-4", domain: ".x.com", path: "/", expires: now + 3600 },
    ],
  });
  const site = await send({ id: "action-0003", action: { action: "logins", site: "UToronto.ca" } });
  assert.deepEqual(site.outcome, {
    ok: true,
    logins: 2,
    sites: ["idpz.utorauth.utoronto.ca", "utoronto.ca"],
  });
  assert.doesNotMatch(JSON.stringify(site), /secret/);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].wsUrl, `ws://127.0.0.1:${chromes[0].port}/devtools/browser/abc`);
  assert.deepEqual(
    applied[0].cookies.map((cookie) => cookie.name),
    ["sso", "idp"],
  );
  // The same Chrome, its tabs kept: no new profile, no second seeding.
  assert.equal(chromes.length, 1);
  assert.equal(seeds.length, 1);

  // Without a site, every sign-in Grok Bot's browser holds.
  const all = await send({ id: "action-0004", action: { action: "logins" } });
  assert.deepEqual(all.outcome, {
    ok: true,
    logins: 3,
    sites: ["idpz.utorauth.utoronto.ca", "utoronto.ca", "x.com"],
  });
  assert.deepEqual(ran, ["tabs"]);

  // A cookie file caught half written is not quoted back, and a Chrome that took nothing fails.
  const good = seedText;
  seedText = '{"cookies": [{"name": "sso", "value": "secret-5';
  const torn = await send({ id: "action-0006", action: { action: "logins" } });
  assert.match(torn.outcome.error, /^Grok Bot's cookie file could not be read/);
  assert.doesNotMatch(JSON.stringify(torn), /secret/);
  seedText = good;
  takes = 0;
  const refused = await send({ id: "action-0007", action: { action: "logins", site: "x.com" } });
  assert.match(refused.outcome.error, /^Chrome took none of Grok Bot's sign-in cookies/);
  takes = null;

  // It sends nothing to a site, so the computer going back carries it out again.
  const again = await send({
    id: "action-0005",
    action: { action: "snapshot" },
    after: [{ id: "action-0099", action: { action: "logins", site: "x.com" } }],
    epoch: all.epoch,
  });
  assert.match(
    again.outcome.notice,
    /before your last action \(logins\)\. It has been carried out again/,
  );
  assert.deepEqual(
    applied.at(-1).cookies.map((cookie) => cookie.name),
    ["x"],
  );
});

test("an action answered before the computer went back is carried out again before the next one", async () => {
  const { ran, send } = await recording();
  const navigate = { action: "navigate", url: "https://a.example/" };
  const click = { action: "click", tab_id: "tab-1", selector: "#go" };
  const look = { action: "snapshot" };
  const first = await send({ id: "action-0001", action: navigate });
  // The caller has answers for a click and a snapshot this process never heard of: the computer
  // came back from a freeze in the state it had before them.
  const after = [
    { id: "action-0001", action: navigate },
    { id: "action-0002", action: click },
    { id: "action-0003", action: look },
  ];
  const next = await send({
    id: "action-0004",
    action: { action: "press", key: "Enter" },
    after,
    epoch: first.epoch,
  });
  // The click runs again and the snapshot is taken again, each in its place, then the new action.
  assert.deepEqual(ran, ["navigatehttps://a.example/", "click#go", "snapshot", "press"]);
  assert.equal(next.outcome.ok, true);
  assert.match(
    next.outcome.notice,
    /^The cloud computer came back from a pause as it was a few seconds earlier, before your last action \(click\)\. It has been carried out again\. If one sent something/,
  );
  // The click is known again under its id, so nothing is carried out twice.
  const later = await send({
    id: "action-0005",
    action: look,
    after: [...after, { id: "action-0004", action: { action: "press", key: "Enter" } }],
    epoch: first.epoch,
  });
  assert.equal(later.outcome.notice, undefined);
  assert.deepEqual(ran.slice(4), ["snapshot"]);
  assert.equal((await send({ id: "action-0002", action: click })).outcome.ok, true);
  assert.equal(ran.length, 5);
});

test("a ref whose snapshot the computer went back over is used once the snapshot shows the same again", async () => {
  const { ran, send } = await recording();
  const navigate = { action: "navigate", url: "https://a.example/" };
  const look = { action: "snapshot" };
  const add = { action: "click", tab_id: "tab-1", ref: 7 };
  const { epoch } = await send({ id: "action-0001", action: navigate });
  // The caller has a snapshot and a click on one of its refs that this process never heard of.
  // Chrome came back without having handed out the snapshot's refs: taken again, it hands them out.
  const after = [
    { id: "action-0001", action: navigate },
    { id: "action-0002", action: look, sum: SAME },
    { id: "action-0003", action: add, from: "action-0002" },
  ];
  const next = await send({
    id: "action-0004",
    action: { action: "type", tab_id: "tab-1", ref: 9, text: "x" },
    after,
    epoch,
    from: "action-0002",
  });
  assert.deepEqual(ran, ["navigatehttps://a.example/", "snapshot", "click7", "type9"]);
  assert.equal(next.outcome.ok, true);
  assert.match(
    next.outcome.notice,
    /before your last action \(click\)\. It has been carried out again\./,
  );
  // From then on the snapshot is one this process knows.
  const later = await send({
    id: "action-0005",
    action: add,
    after: [...after, { id: "action-0004", action: { action: "press", key: "Enter" } }],
    epoch,
    from: "action-0002",
  });
  assert.deepEqual(later.outcome, { ok: true, tab_id: "tab-1" });
  assert.equal(ran.length, 5);
});

test("a ref is not used when its snapshot shows another page, is unknown, or is not named after the computer went back", async () => {
  const { ran, send } = await recording(
    () => null,
    () => OTHER,
  );
  const navigate = { action: "navigate", url: "https://a.example/" };
  const look = { action: "snapshot" };
  const add = { action: "click", tab_id: "tab-1", ref: 7 };
  const { epoch } = await send({ id: "action-0001", action: navigate });
  await send({ id: "action-0002", action: look });
  // A ref from a snapshot this process knows is used after another action was carried out again.
  const known = await send({
    id: "action-0004",
    action: add,
    after: [{ id: "action-0003", action: { action: "press", key: "Enter" } }],
    epoch,
    from: "action-0002",
  });
  assert.equal(known.outcome.ok, true);
  assert.match(known.outcome.notice, /before your last action \(press\)/);
  assert.deepEqual(ran, ["navigatehttps://a.example/", "snapshot", "press", "click7"]);

  // The snapshot taken again shows another page than the caller's: the click on its ref is not
  // carried out again, and that is said.
  const after = [
    { id: "action-0005", action: look, sum: SAME },
    { id: "action-0006", action: add, from: "action-0005" },
  ];
  const moved = await send({ id: "action-0007", action: { action: "tabs" }, after, epoch });
  assert.equal(moved.outcome.ok, false);
  assert.match(
    moved.outcome.error,
    /^The cloud computer came back from a pause as it was a few seconds earlier\. An earlier click could not be carried out again \(The snapshot this ref is from did not survive .*\) Take a snapshot to see where the page is\.$/,
  );
  assert.deepEqual(ran.slice(4), ["snapshot"]);
  // Nor is any later action on one of that snapshot's refs, with nothing more to carry out again.
  const stale = await send({ id: "action-0008", action: add, after, epoch, from: "action-0005" });
  assert.equal(stale.outcome.ok, false);
  assert.match(stale.outcome.error, new RegExp(`^${STALE.source}$`));
  // A snapshot this process never heard of, and that the caller does not name among the last ones.
  const unknown = await send({ id: "action-0009", action: add, after, epoch, from: "action-0042" });
  assert.match(unknown.outcome.error, new RegExp(`^${STALE.source}$`));
  assert.equal(ran.length, 5);
  // A caller that does not say where a ref is from is believed while nothing went back...
  assert.equal((await send({ id: "action-0010", action: add, after, epoch })).outcome.ok, true);
  assert.equal((await send({ id: "action-0011", action: add })).outcome.ok, true);
  // ...and not after something did.
  const unnamed = await send({
    id: "action-0013",
    action: add,
    after: [{ id: "action-0012", action: navigate }],
    epoch,
  });
  // The page it opened again is waited for, then the ref is refused.
  assert.deepEqual(ran.slice(5), ["click7", "click7", "navigatehttps://a.example/", "settle"]);
  assert.match(
    unnamed.outcome.error,
    /before your last action \(navigate\)\. It has been carried out again\..* This action was not carried out: The snapshot this ref is from did not survive a pause of the cloud computer\. Take a fresh snapshot, then go on\.$/,
  );
});

test("an action that had sent something to a site is not carried out again, nor is what followed it", async () => {
  const { ran, send } = await recording();
  const navigate = { action: "navigate", url: "https://a.example/" };
  const fill = { action: "type", tab_id: "tab-1", selector: "#note", text: "x" };
  const submit = { action: "click", tab_id: "tab-1", selector: "#send" };
  const { epoch } = await send({ id: "action-0001", action: navigate });
  // Typing, a click that sent a form, and a key after it: all answered, none known here.
  const after = [
    { id: "action-0002", action: fill },
    { id: "action-0003", action: submit, sent: ["POST a.example", "<script>"] },
    { id: "action-0004", action: { action: "press", key: "Enter" } },
    { id: "action-0005", action: { action: "snapshot" }, sum: SAME },
  ];
  // The agent's next action would change the page: it is not carried out either.
  const next = await send({ id: "action-0006", action: submit, after, epoch });
  assert.deepEqual(ran, ["navigatehttps://a.example/", "type#note"]);
  assert.equal(next.outcome.ok, false);
  assert.equal(
    next.outcome.error,
    "The cloud computer came back from a pause as it was a few seconds earlier. Of your last actions, the first 1 (type) was carried out again. Your click before the pause had sent data to a site (POST a.example), so it was not carried out again, nor was what followed it (press): the page is as it was before that click, and the site may already have what it sent. Take a snapshot and check whether it went through. Repeat it only if it did not. This action was not carried out.",
  );
  // Said once: the agent looks, and goes on from what it sees.
  const look = await send({ id: "action-0007", action: { action: "snapshot" }, after, epoch });
  assert.equal(look.outcome.ok, true);
  assert.equal(look.outcome.notice, undefined);
  assert.equal((await send({ id: "action-0003", action: submit })).outcome.ok, false);
  // The snapshot taken after the click showed a page that is not there: its refs are not used.
  const stale = await send({
    id: "action-0010",
    action: { action: "click", tab_id: "tab-1", ref: 7 },
    after,
    epoch,
    from: "action-0005",
  });
  assert.match(stale.outcome.error, new RegExp(`^${STALE.source}$`));
  assert.deepEqual(ran.slice(2), ["snapshot"]);

  // When the next action only looks, it is carried out and its answer says the same.
  const again = await send({
    id: "action-0009",
    action: { action: "snapshot" },
    after: [
      { id: "action-0008", action: { action: "press", key: "Enter" }, sent: ["POST a.example"] },
    ],
    epoch,
  });
  assert.equal(again.outcome.ok, true);
  assert.match(
    again.outcome.notice,
    /^The cloud computer came back from a pause as it was a few seconds earlier\. Your press before the pause had sent data to a site \(POST a\.example\), so it was not carried out again: the page is as it was before that press, and the site may already have what it sent\. Take a snapshot and check whether it went through\. Repeat it only if it did not\.$/,
  );
  assert.deepEqual(ran.slice(3), ["snapshot"]);
});

test("a caller that only asks leaves what is not carried out again for the agent's next action", async () => {
  const { ran, send } = await recording((input) =>
    input.selector === "#gone" ? "The element cannot be clicked. Take a fresh snapshot." : null,
  );
  const fill = { action: "type", tab_id: "tab-1", selector: "#note", text: "x" };
  const submit = { action: "click", tab_id: "tab-1", selector: "#send" };
  const enter = { action: "press", key: "Enter" };
  const { epoch } = await send({ id: "action-0001", action: { action: "tabs" } });
  const after = [
    { id: "action-0002", action: fill },
    { id: "action-0003", action: submit, sent: ["POST a.example"] },
    { id: "action-0004", action: enter },
  ];
  // The plugin asks by itself, some seconds after the agent's last action. What can be carried
  // out again is, and the answer says so.
  const question = { action: { action: "tabs" }, after, epoch, ask: true };
  const asked = await send({ id: "action-0005", ...question });
  assert.deepEqual(ran, ["tabs", "type#note", "tabs"]);
  assert.equal(asked.outcome.ok, true);
  assert.match(
    asked.outcome.notice,
    /before your last action \(type\)\. It has been carried out again\./,
  );
  // The click that had sent a form is still not known here, however often the plugin asks...
  const twice = await send({ id: "action-0006", ...question });
  assert.equal(twice.outcome.notice, undefined);
  // ...so the agent's next action finds it, is kept back and is told, whenever it comes.
  const next = await send({ id: "action-0007", action: enter, after, epoch });
  assert.equal(next.outcome.ok, false);
  assert.match(
    next.outcome.error,
    /^The cloud computer came back from a pause as it was a few seconds earlier\. Your click before the pause had sent data to a site \(POST a\.example\), so it was not carried out again, nor was what followed it \(press\): .* This action was not carried out\.$/,
  );
  assert.deepEqual(ran.slice(3), ["tabs"]);

  // The same for an action that cannot be carried out again: the agent's action is the one told.
  const gone = [
    { id: "action-0008", action: { action: "click", tab_id: "tab-1", selector: "#gone" } },
    { id: "action-0009", action: fill },
  ];
  const quiet = await send({
    id: "action-0010",
    action: { action: "tabs" },
    after: gone,
    epoch,
    ask: true,
  });
  assert.deepEqual(quiet.outcome, { ok: true, tab_id: "tab-1" });
  const told = await send({
    id: "action-0011",
    action: { action: "snapshot" },
    after: gone,
    epoch,
  });
  assert.match(
    told.outcome.error,
    /An earlier click could not be carried out again \(The element cannot be clicked\. Take a fresh snapshot\.\) Nor was what followed it \(type\)\. Take a snapshot to see where the page is\.$/,
  );
  assert.deepEqual(ran.slice(4), ["click#gone", "tabs", "click#gone"]);

  // Only a question may leave something: an action that changes the page does not ask.
  const acting = await send({
    id: "action-0013",
    action: enter,
    after: [{ id: "action-0012", action: submit, sent: ["POST a.example"] }],
    epoch,
    ask: true,
  });
  assert.equal(acting.outcome.ok, false);
  assert.equal((await send({ id: "action-0014", action: enter, after, epoch })).outcome.ok, true);
});

test("an action that cannot be carried out again is said, and the next one waits for the agent", async () => {
  const { ran, send } = await recording((input) =>
    input.action === "click" ? "The element cannot be clicked. Take a fresh snapshot." : null,
  );
  const { epoch } = await send({ id: "action-0001", action: { action: "tabs" } });
  const next = await send({
    id: "action-0004",
    action: { action: "press", key: "Enter" },
    after: [
      { id: "action-0002", action: { action: "navigate", url: "https://a.example/" } },
      { id: "action-0003", action: { action: "click", tab_id: "tab-1", selector: "#go" } },
    ],
    epoch,
  });
  assert.deepEqual(ran, ["tabs", "navigatehttps://a.example/", "settle", "click#go"]);
  assert.equal(next.outcome.ok, false);
  assert.match(
    next.outcome.error,
    /^The cloud computer came back from a pause .*\(navigate\)\. It has been carried out again\..* An earlier click could not be carried out again \(The element cannot be clicked\. Take a fresh snapshot\.\) Take a snapshot to see where the page is\.$/,
  );

  // What followed the action that failed is not carried out either, then or with a later action:
  // it was meant for a page that is not there.
  const after = [
    { id: "action-0005", action: { action: "click", tab_id: "tab-1", selector: "#go" } },
    { id: "action-0006", action: { action: "type", tab_id: "tab-1", selector: "#q", text: "x" } },
    { id: "action-0007", action: { action: "snapshot" }, sum: SAME },
    { id: "action-0008", action: { action: "press", key: "Enter" } },
  ];
  const stopped = await send({ id: "action-0009", action: { action: "tabs" }, after, epoch });
  assert.match(
    stopped.outcome.error,
    /^The cloud computer came back from a pause as it was a few seconds earlier\. An earlier click could not be carried out again \(The element cannot be clicked\. Take a fresh snapshot\.\) Nor was what followed it \(type, press\)\. Take a snapshot to see where the page is\.$/,
  );
  assert.deepEqual(ran.slice(4), ["click#go"]);
  const look = await send({ id: "action-0010", action: { action: "snapshot" }, after, epoch });
  assert.deepEqual(look.outcome.notice, undefined);
  assert.deepEqual(ran.slice(5), ["snapshot"]);
  // Nor are the refs of the snapshot that followed it used.
  const stale = await send({
    id: "action-0011",
    action: { action: "type", tab_id: "tab-1", ref: 7, text: "x" },
    after,
    epoch,
    from: "action-0007",
  });
  assert.match(stale.outcome.error, new RegExp(`^${STALE.source}$`));
});

test("only what this process answered and no longer knows is carried out again", async () => {
  const { ran, send } = await recording();
  const navigate = { action: "navigate", url: "https://a.example/" };
  const { epoch } = await send({ id: "action-0001", action: navigate });
  const unknown = [{ id: "action-0002", action: { action: "press", key: "Enter" } }];
  // Another process answered it (a broker since replaced): its Chrome and its tabs are gone.
  await send({
    id: "action-0003",
    action: { action: "tabs" },
    after: unknown,
    epoch: "0a0b0c0d0e0f",
  });
  // A caller that names nothing, or says what cannot be an action, has nothing carried out.
  await send({ id: "action-0004", action: { action: "tabs" }, after: unknown });
  await send({
    id: "action-0005",
    action: { action: "tabs" },
    after: [
      { id: "x", action: navigate },
      { id: "action-0009", action: { action: "evaluate" } },
    ],
    epoch,
  });
  assert.deepEqual(ran, ["navigatehttps://a.example/", "tabs", "tabs", "tabs"]);
  // An answer is forgotten after ten minutes, and its id is not: it is not taken for undone.
  clock += 11 * 60_000;
  broker.sweep();
  const calm = await send({
    id: "action-0006",
    action: { action: "tabs" },
    after: [{ id: "action-0001", action: navigate }],
    epoch,
  });
  assert.equal(calm.outcome.notice, undefined);
  assert.equal(ran.length, 5);
  // A Chrome that stopped in between has no tabs to carry anything out on: that is what is said.
  clock += 31 * 60_000;
  broker.sweep();
  const stopped = await send({
    id: "action-0007",
    action: { action: "tabs" },
    after: unknown,
    epoch,
  });
  assert.match(stopped.outcome.notice, /Its tabs are gone/);
  assert.equal(ran.length, 6);
});

test("a task's actions run one at a time in the order sent, and a failure is an answer too", async () => {
  await start();
  const order = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  act = async (_wsUrl, input) => {
    order.push(`start ${input.action}`);
    await gates[order.length === 1 ? 0 : 1].promise;
    order.push(`end ${input.action}`);
    if (input.action === "click")
      throw new Error("The element cannot be clicked. Take a fresh snapshot.");
    return {};
  };
  const click = api("POST", "/v1/sessions/leon-8/actions", {
    id: "click-00001",
    action: { action: "click", tab_id: "t", ref: 4 },
    wait_ms: 5_000,
  });
  // However busy this machine is: the click has begun before the snapshot is sent.
  for (let waited = 0; waited < 200 && order.length === 0; waited++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const snapshot = api("POST", "/v1/sessions/leon-8/actions", {
    id: "snapshot-01",
    action: { action: "snapshot" },
    wait_ms: 5_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(order, ["start click"]);
  gates[0].resolve();
  gates[1].resolve();
  assert.deepEqual((await click).body.outcome, {
    ok: false,
    error: "The element cannot be clicked. Take a fresh snapshot.",
  });
  assert.deepEqual((await snapshot).body.outcome, { ok: true });
  assert.deepEqual(order, ["start click", "end click", "start snapshot", "end snapshot"]);
});

test("only a caller that knows the token can say its next call is due, and so prove the way in", async () => {
  await start();
  assert.equal((await api("POST", "/v1/hold", { for_ms: 10_000 }, "wrong")).status, 401);
  assert.deepEqual(holds, []);
  assert.deepEqual((await api("POST", "/v1/hold", { for_ms: 10_000 })).body, { held_ms: 10_000 });
  await api("POST", "/v1/hold", { for_ms: 0 });
  await api("POST", "/v1/hold");
  assert.deepEqual(holds, [10_000, 0, undefined]);
});

test("the action after a Chrome that stopped without the agent asking says that its tabs are gone, once", async () => {
  await start();
  act = async (_ws, input) => {
    if (input.tab_id === "old-tab")
      throw new Error("The tab is unavailable. List tabs or open one with new_tab.");
    return { tab_id: "new-tab" };
  };
  const send = (id, action) =>
    api("POST", "/v1/sessions/leon-9/actions", { id, action, wait_ms: 2_000 });
  assert.deepEqual((await send("job-0001", { action: "tabs" })).body.outcome, {
    ok: true,
    tab_id: "new-tab",
  });

  // Something else in the box ends Chrome. The next action starts a new one and is told.
  chromes[0].end({ code: null, signal: "SIGTERM" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await api("GET", "/v1/sessions")).body.sessions[0].running, false);
  const next = (await send("job-0002", { action: "click", tab_id: "old-tab", ref: 7 })).body;
  assert.equal(chromes.length, 2);
  assert.equal(next.outcome.ok, false);
  assert.match(
    next.outcome.error,
    /^Chrome in the cloud computer stopped and has been started again since this task's last browser action\. .*take a fresh snapshot\. This action was not carried out: The tab is unavailable/,
  );
  assert.deepEqual((await send("job-0003", { action: "tabs" })).body.outcome, {
    ok: true,
    tab_id: "new-tab",
  });

  // One whose action can still be carried out gets the same news beside its result.
  chromes[1].end({ code: 1, signal: null });
  await new Promise((resolve) => setImmediate(resolve));
  const after = (await send("job-0004", { action: "navigate", url: "https://example.com" })).body;
  assert.equal(after.outcome.ok, true);
  assert.match(after.outcome.notice, /stopped and has been started again.*Logins are kept/);
  assert.equal((await send("job-0005", { action: "tabs" })).body.outcome.notice, undefined);

  // A Chrome stopped because its caller asked is no news.
  await api("DELETE", "/v1/sessions/leon-9");
  assert.equal((await send("job-0006", { action: "tabs" })).body.outcome.notice, undefined);

  // One the broker stopped after 30 idle minutes is: the agent comes back to an empty browser.
  clock += 31 * 60_000;
  broker.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chromes[2].stopped, true);
  assert.match(
    (await send("job-0007", { action: "tabs" })).body.outcome.notice,
    /Its tabs are gone/,
  );
  assert.equal((await send("job-0008", { action: "tabs" })).body.outcome.notice, undefined);
});

test("a task the broker before this one was using when it stopped is told as well", () => {
  const state = {
    tasks: {
      "leon-9": { created: 1, lastUsed: clock - 5_000 },
      "leon-10": { created: 1, lastUsed: clock - 3_600_000 },
      "leon-11": { created: 1, lastUsed: clock - 5_000, retiredAt: clock - 5_000 },
    },
  };
  broker = createBroker(
    { ...settings({ GBB_HOME: home }), max: 2 },
    { token: TOKEN, state, now: () => clock, log() {} },
  );
  assert.deepEqual(
    Object.entries(state.tasks).map(([task, entry]) => [task, entry.lostAt ?? null]),
    [
      ["leon-9", clock],
      ["leon-10", null],
      ["leon-11", null],
    ],
  );
});

test("what Chrome wrote as it ended is kept, each run's apart", async () => {
  // Node stands in for Chrome: it refuses Chrome's first argument, says so and ends.
  const launch = chromeLauncher(
    { home, chrome: process.execPath, headless: true, displayBase: 100, cdpBase: 9400 },
    () => {},
  );
  const refused = (words) => words.some((line) => /bad option: --user-data-dir=/.test(line));
  const first = await launch({ task: "leon-1", slot: 0, profile: path.join(home, "p1") });
  assert.deepEqual(await first.exited, { code: 9, signal: null });
  assert.equal(refused(first.lastWords()), true);
  fs.appendFileSync(path.join(home, "logs", "chrome-0.log"), `token ${"k".repeat(40)}\n`);
  assert.equal(first.lastWords().at(-1), "token <redacted>");

  const second = await launch({ task: "leon-2", slot: 0, profile: path.join(home, "p2") });
  await second.exited;
  assert.equal(refused(second.lastWords()), true);
  assert.equal(second.lastWords().includes("token <redacted>"), false);
  assert.equal(second.lastWords().length <= 12, true);
  assert.match(
    fs.readFileSync(path.join(home, "logs", "chrome-0.log"), "utf8"),
    /=== \S+ leon-1\n[^]*=== \S+ leon-2\n/,
  );
});

/** The proxy listening on a free loopback port, closed with the test. */
async function proxying(t, deps) {
  const proxy = forwardProxy(deps);
  await new Promise((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    proxy.drop();
    proxy.server.close();
  });
  return { proxy, port: proxy.server.address().port };
}

/** Asks the proxy for a tunnel and gives the socket and the proxy's answer. */
function tunnel(port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let answer = "";
    socket.on("error", reject);
    socket.on("data", function head(chunk) {
      answer += chunk;
      if (!answer.includes("\r\n\r\n")) return;
      socket.off("data", head);
      resolve({ socket, status: Number(answer.split(" ")[1]) });
    });
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
}

test("the proxy tries a host's addresses one after another, IPv4 first", async (t) => {
  const site = net.createServer((socket) => {
    socket.on("data", (data) => socket.write(String(data).toUpperCase()));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => site.close());
  const tried = [];
  const { port } = await proxying(t, {
    attemptMs: 300,
    // The resolver names an IPv6 address first, then an IPv4 one nothing answers at, then the site.
    lookup: async (host, options) => {
      assert.equal(host, "site.example");
      assert.equal(options.all, true);
      return [
        { address: "2001:db8::1", family: 6 },
        { address: "192.0.2.1", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ];
    },
    connect: (options) => {
      tried.push(options.host);
      // 192.0.2.1 never answers: a socket that stays unconnected until the proxy gives up on it.
      if (options.host !== "127.0.0.1") return new net.Socket();
      return net.connect(options);
    },
  });

  const { socket, status } = await tunnel(port, `site.example:${site.address().port}`);
  assert.equal(status, 200);
  socket.write("hello");
  assert.equal(String(await new Promise((resolve) => socket.once("data", resolve))), "HELLO");
  assert.deepEqual(tried, ["192.0.2.1", "127.0.0.1"]);
  socket.destroy();
});

test("the proxy answers 502 when no address of a host connects or its name is unknown", async (t) => {
  const { port } = await proxying(t, {
    attemptMs: 200,
    lookup: async (host) => {
      if (host === "nowhere.example") throw new Error("ENOTFOUND");
      return [{ address: "192.0.2.1", family: 4 }];
    },
    connect: () => new net.Socket(),
  });
  const silent = await tunnel(port, "silent.example:443");
  assert.equal(silent.status, 502);
  const unknown = await tunnel(port, "nowhere.example:443");
  assert.equal(unknown.status, 502);
});

test("the proxy tunnels to the site Chrome names, and after a thaw closes both ends", async (t) => {
  const there = [];
  const site = net.createServer((socket) => {
    there.push(socket);
    socket.on("data", (data) => socket.write(String(data).toUpperCase()));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => site.close());
  const { proxy, port } = await proxying(t);

  const { socket, status } = await tunnel(port, `127.0.0.1:${site.address().port}`);
  assert.equal(status, 200);
  socket.write("hello");
  assert.equal(String(await new Promise((resolve) => socket.once("data", resolve))), "HELLO");
  assert.equal(proxy.connections(), 2);

  // Chrome's end and the site's end both close, so Chrome's next request opens a new connection.
  const closed = Promise.all([
    new Promise((resolve) => socket.once("close", resolve)),
    new Promise((resolve) => there[0].once("close", resolve)),
  ]);
  assert.equal(proxy.drop(), 2);
  await closed;
  assert.equal(proxy.connections(), 0);
  const next = await tunnel(port, `127.0.0.1:${site.address().port}`);
  assert.equal(next.status, 200);
  next.socket.destroy();
});

test("a proxy is used only once it has carried a tunnel here", async (t) => {
  const { port } = await proxying(t);
  assert.equal(await tunnelWorks(port), true);

  // One that answers every tunnel with a refusal, and one that says nothing at all.
  const refusing = http.createServer();
  refusing.on("connect", (_request, socket) =>
    socket.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n"),
  );
  const silent = net.createServer((socket) => socket.resume());
  for (const server of [refusing, silent]) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      server.closeAllConnections?.();
    });
  }
  assert.equal(await tunnelWorks(refusing.address().port), false);
  assert.equal(await tunnelWorks(silent.address().port, 100), false);
  const free = silent.address().port;
  await new Promise((resolve) => silent.close(resolve));
  assert.equal(await tunnelWorks(free), false);
});

test("a page load cut when the proxy closed its connections is made once more", async (t) => {
  const { proxy } = await proxying(t);
  const commands = [];
  let cut = true;
  const Socket = fakeDevtools(
    {
      "Target.getTargets": {
        targetInfos: [{ targetId: "tab-id", type: "page", title: "", url: "" }],
      },
      "Target.attachToTarget": { sessionId: "page-session" },
      "Page.navigate": () => {
        if (!cut) return {};
        cut = false;
        proxy.drop();
        return { errorText: "net::ERR_CONNECTION_CLOSED" };
      },
    },
    commands,
  );
  const run = (url) =>
    runAction("ws://127.0.0.1:9401/devtools/browser/abc", { action: "navigate", url }, Socket);
  assert.deepEqual(await run("https://example.com/a"), {
    tab_id: "tab-id",
    requested_url: "https://example.com/a",
  });
  assert.equal(commands.filter(({ method }) => method === "Page.navigate").length, 2);
});

test("the proxy answers for a site it cannot reach and for a name it cannot read", async (t) => {
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(0, "127.0.0.1", resolve));
  const free = taken.address().port;
  await new Promise((resolve) => taken.close(resolve));
  const { proxy, port } = await proxying(t);
  for (const [target, status] of [
    [`127.0.0.1:${free}`, 502],
    ["no-port", 400],
    ["host:port:more", 400],
  ]) {
    const refused = await tunnel(port, target);
    assert.equal(refused.status, status, target);
    await new Promise((resolve) => refused.socket.once("close", resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(proxy.connections(), 0);
});

test("the proxy makes a request to a site without TLS again from here", async (t) => {
  const seen = [];
  const site = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(request.url === "/missing" ? 404 : 200, {
        "content-type": "text/plain",
        "set-cookie": ["a=1", "b=2"],
      });
      response.end(`you sent ${body || "nothing"}`);
    });
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    site.close();
    site.closeAllConnections();
  });
  const { port } = await proxying(t);
  const origin = `http://127.0.0.1:${site.address().port}`;
  /** One request the way Chrome sends it to a proxy: the whole address on the request line. */
  const through = (method, target, body) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: target,
          agent: false,
          headers: { host: new URL(origin).host, "proxy-connection": "keep-alive" },
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode, headers: response.headers, text }),
          );
        },
      );
      request.on("error", reject);
      request.end(body);
    });

  const page = await through("GET", `${origin}/page?q=1`);
  assert.deepEqual([page.status, page.text], [200, "you sent nothing"]);
  assert.deepEqual(page.headers["set-cookie"], ["a=1", "b=2"]);
  assert.deepEqual(
    [seen[0].method, seen[0].url, seen[0].headers["proxy-connection"]],
    ["GET", "/page?q=1", undefined],
  );
  const posted = await through("POST", `${origin}/form`, "name=leon");
  assert.equal(posted.text, "you sent name=leon");
  assert.equal((await through("GET", `${origin}/missing`)).status, 404);
  assert.equal((await through("GET", "/no-site")).status, 400);
  assert.equal((await through("GET", "http://127.0.0.1:1/")).status, 502);
});

test("a Chrome is started with no D-Bus bus to connect to, whatever this program has", async (t) => {
  // Chrome aborts when a bus it is connected to goes away, and the one here is the sandbox's.
  const chrome = path.join(home, "chrome.sh");
  fs.writeFileSync(
    chrome,
    '#!/bin/sh\necho "session $DBUS_SESSION_BUS_ADDRESS" >&2\necho "system $DBUS_SYSTEM_BUS_ADDRESS" >&2\n',
    { mode: 0o755 },
  );
  const before = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  t.after(() => {
    if (before === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = before;
  });
  const launch = chromeLauncher(
    { home, chrome, headless: true, displayBase: 100, cdpBase: 9400 },
    () => {},
  );
  const started = await launch({ task: "leon-1", slot: 0, profile: path.join(home, "p1") });
  await started.exited;
  assert.deepEqual(started.lastWords(), ["session disabled:", "system disabled:"]);
});

test("a Chrome is started behind the proxy once there is one", async () => {
  // A script stands in for Chrome and writes down what it was started with.
  const chrome = path.join(home, "chrome.sh");
  fs.writeFileSync(
    chrome,
    '#!/bin/sh\nfor a in "$@"; do case "$a" in --proxy-server=*) echo "$a" >&2 ;; esac; last=$a; done\necho "last $last" >&2\n',
    { mode: 0o755 },
  );
  const config = { home, chrome, headless: true, displayBase: 100, cdpBase: 9400 };
  const launch = chromeLauncher(config, () => {});
  const before = await launch({ task: "leon-1", slot: 0, profile: path.join(home, "p1") });
  await before.exited;
  assert.deepEqual(before.lastWords(), ["last about:blank"]);
  config.proxyServer = "http://127.0.0.1:9399";
  const after = await launch({ task: "leon-1", slot: 0, profile: path.join(home, "p1") });
  await after.exited;
  assert.deepEqual(after.lastWords(), ["--proxy-server=http://127.0.0.1:9399", "last about:blank"]);
});

test("what is written down when a Chrome ends: the memory left and the programs just started", () => {
  const files = {
    "/proc/meminfo": "MemTotal:        8000000 kB\nMemAvailable:    1048576 kB\n",
    "/proc/uptime": "1000.00 900.00\n",
    // Started 10 seconds ago, by a name with a space and a bracket in it.
    "/proc/41/stat": `41 (sh (x) y) S ${"0 ".repeat(18)}99000 0`,
    "/proc/41/cmdline": `sh\0-c\0pkill chrome --key=${"k".repeat(40)}\0`,
    // Started long ago, a Chrome helper, and a call of the broker's own.
    "/proc/7/stat": `7 (node) S ${"0 ".repeat(18)}500 0`,
    "/proc/7/cmdline": "node\0broker.mjs\0",
    "/proc/42/stat": `42 (chrome) S ${"0 ".repeat(18)}99500 0`,
    "/proc/42/cmdline": "/usr/bin/google-chrome\0--type=renderer\0",
    "/proc/43/stat": `43 (tailscale) S ${"0 ".repeat(18)}99500 0`,
    "/proc/43/cmdline": "/workspace/x/tailscale/bin/tailscale\0status\0",
  };
  const read = (file) => {
    if (!Object.hasOwn(files, file)) throw new Error("ENOENT");
    return files[file];
  };
  assert.deepEqual(
    boxWitness(read, () => ["1", "7", "41", "42", "43", "self", "meminfo"]),
    { memAvailableMb: 1024, recent: ["10s sh -c pkill chrome <redacted>"] },
  );
  // A box that shows none of it is written down as that.
  assert.deepEqual(
    boxWitness(
      () => {
        throw new Error("EACCES");
      },
      () => [],
    ),
    {},
  );
});

/** A Chrome DevTools socket that answers each command from `responses`. */
function fakeDevtools(responses, commands) {
  return class {
    constructor(url) {
      this.url = url;
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      const command = JSON.parse(data);
      commands.push(command);
      let answer = responses[command.method];
      if (typeof answer === "function") answer = answer(command);
      // A Chrome answers this one, unless the test says it does not.
      if (command.method === "Network.enable" && !Object.hasOwn(responses, command.method))
        answer = {};
      if (answer === undefined) return;
      const message =
        answer instanceof Error
          ? { id: command.id, error: { message: answer.message } }
          : { id: command.id, result: answer };
      // What Chrome reports by itself while it carries the command out, before it answers.
      const events = responses.events?.(command) ?? [];
      queueMicrotask(() => {
        for (const event of events) this.onmessage?.({ data: JSON.stringify(event) });
        this.onmessage?.({ data: JSON.stringify(message) });
      });
    }
    close() {
      queueMicrotask(() => this.onclose?.());
    }
  };
}

test("a screenshot is a JPEG of the tab as it is shown", async () => {
  const commands = [];
  const responses = {
    "Target.getTargets": {
      targetInfos: [
        { targetId: "tab-id", type: "page", title: "Inbox", url: "https://mail.example/" },
      ],
    },
    "Target.attachToTarget": { sessionId: "page-session" },
    "Page.bringToFront": {},
    "Page.captureScreenshot": { data: "/9j/4AAQ" },
  };
  const run = (input) =>
    runAction("ws://127.0.0.1:9401/devtools/browser/abc", input, fakeDevtools(responses, commands));
  assert.deepEqual(await run({ action: "screenshot" }), {
    tab_id: "tab-id",
    title: "Inbox",
    url: "https://mail.example/",
    image: "/9j/4AAQ",
    format: "jpeg",
  });
  const capture = commands.find((command) => command.method === "Page.captureScreenshot");
  assert.deepEqual(capture.params, { format: "jpeg", quality: 60 });
  assert.equal(capture.sessionId, "page-session");
  // A Chrome that will not bring the tab forward is pictured all the same.
  responses["Page.bringToFront"] = new Error("not supported");
  assert.equal((await run({ action: "screenshot" })).image, "/9j/4AAQ");
  responses["Page.captureScreenshot"] = {};
  await assert.rejects(run({ action: "screenshot" }), /no picture of the tab/);
  checkAction({ action: "screenshot" });
  checkAction({ action: "screenshot", tab_id: "tab-id" });
});

test("an action drives Chrome through its DevTools socket and leaves the tab open", async () => {
  const commands = [];
  const responses = {
    "Target.getTargets": {
      targetInfos: [
        { targetId: "tab-id", type: "page", title: "Help", url: "https://example.com" },
        { targetId: "worker", type: "service_worker", title: "", url: "" },
      ],
    },
    "Target.attachToTarget": { sessionId: "page-session" },
    "Target.createTarget": { targetId: "new-tab" },
    "Page.navigate": {},
    "Accessibility.getFullAXTree": {
      nodes: [
        { role: { value: "textbox" }, name: { value: "Subject" }, backendDOMNodeId: 42 },
        { role: { value: "generic" }, backendDOMNodeId: 43 },
        { ignored: true, role: { value: "button" }, name: { value: "Hidden" } },
      ],
    },
    "DOM.focus": {},
    "Input.insertText": {},
    "DOM.scrollIntoViewIfNeeded": {},
    "DOM.resolveNode": { object: { objectId: "subject" } },
    "Runtime.callFunctionOn": { result: { value: { x: 10, y: 20 } } },
    "Input.dispatchMouseEvent": {},
    "Input.dispatchKeyEvent": {},
  };
  const Socket = fakeDevtools(responses, commands);
  const run = (input) => runAction("ws://127.0.0.1:9401/devtools/browser/abc", input, Socket);

  assert.deepEqual(await run({ action: "tabs" }), {
    tabs: [{ tab_id: "tab-id", title: "Help", url: "https://example.com" }],
  });
  assert.deepEqual(await run({ action: "new_tab" }), { tab_id: "new-tab" });
  assert.deepEqual(await run({ action: "navigate", url: "https://example.com/a" }), {
    tab_id: "tab-id",
    requested_url: "https://example.com/a",
  });
  assert.deepEqual(await run({ action: "snapshot" }), {
    tab_id: "tab-id",
    title: "Help",
    url: "https://example.com",
    snapshot: [{ role: "textbox", name: "Subject", ref: 42 }],
    next_offset: null,
    sum: snapshotSum([{ role: "textbox", name: "Subject", ref: 42 }]),
  });
  // The sum says which elements got which refs: another ref or another name is another sum.
  assert.match(snapshotSum([]), /^[0-9a-f]{16}$/);
  assert.notEqual(
    snapshotSum([{ role: "textbox", name: "Subject", ref: 42 }]),
    snapshotSum([{ role: "textbox", name: "Subject", ref: 43 }]),
  );
  assert.notEqual(
    snapshotSum([{ role: "textbox", name: "Subject", ref: 42 }]),
    snapshotSum([{ role: "textbox", ref: 42 }]),
  );
  // After this program opened a page again, it waits until the page has loaded. No agent can
  // ask for that.
  const states = ["loading", "interactive"];
  responses["Runtime.evaluate"] = () => ({ result: { value: states.shift() ?? "complete" } });
  commands.length = 0;
  await run({ action: "settle", tab_id: "tab-id" });
  assert.equal(commands.filter(({ method }) => method === "Runtime.evaluate").length, 3);
  assert.throws(() => checkAction({ action: "settle" }), /supported browser action/);
  commands.length = 0;
  await run({ action: "click", tab_id: "tab-id", ref: 42 });
  await run({ action: "type", tab_id: "tab-id", ref: 42, text: "Correction" });
  await run({ action: "press", key: "Enter" });
  assert.deepEqual(
    commands
      .filter(({ method }) => method.startsWith("Input."))
      .map(({ method, params }) => [method, params.type ?? params.text]),
    [
      ["Input.dispatchMouseEvent", "mousePressed"],
      ["Input.dispatchMouseEvent", "mouseReleased"],
      ["Input.insertText", "Correction"],
      ["Input.dispatchKeyEvent", "keyDown"],
      ["Input.dispatchKeyEvent", "keyUp"],
    ],
  );
  assert.deepEqual(
    commands.find(({ method }) => method === "DOM.focus"),
    { id: 3, method: "DOM.focus", params: { backendNodeId: 42 }, sessionId: "page-session" },
  );
  await assert.rejects(run({ action: "click", tab_id: "gone", ref: 1 }), /tab is unavailable/);
  // An element Chrome no longer has, as after a page that loaded again: one plain answer.
  responses["DOM.scrollIntoViewIfNeeded"] = new Error("No node found for given backend id");
  await assert.rejects(
    run({ action: "click", tab_id: "tab-id", ref: 42 }),
    /^Error: The element is no longer on the page or is not shown\. Take a fresh snapshot\.$/,
  );
  responses["DOM.scrollIntoViewIfNeeded"] = {};

  // What Chrome refuses is the action's answer, and one it never answers ends at the time limit.
  responses["Page.navigate"] = { errorText: "net::ERR_NAME_NOT_RESOLVED" };
  await assert.rejects(
    run({ action: "navigate", url: "https://nowhere.invalid/" }),
    /ERR_NAME_NOT_RESOLVED/,
  );
  delete responses["Accessibility.getFullAXTree"];
  await assert.rejects(
    runAction("ws://127.0.0.1:9401/devtools/browser/abc", { action: "snapshot" }, Socket, 40),
    /did not finish the action in 0 seconds\. Take a snapshot/,
  );
});

/** A Chrome whose page answers the click watcher with what the test says it saw, read by read. */
function clickingChrome(reads) {
  const commands = [];
  const responses = {
    "Target.getTargets": {
      targetInfos: [{ targetId: "tab-id", type: "page", title: "Help", url: "https://a.example" }],
    },
    "Target.attachToTarget": { sessionId: "page-session" },
    "DOM.scrollIntoViewIfNeeded": {},
    "DOM.resolveNode": { object: { objectId: "button" } },
    "Runtime.callFunctionOn": ({ params }) => {
      if (params.objectId === "button")
        return params.returnByValue
          ? { result: { value: { x: 10, y: 20 } } }
          : { result: { objectId: "watcher" } };
      if (params.functionDeclaration.includes("stop")) return { result: { value: true } };
      const seen = reads.shift();
      return seen instanceof Error ? seen : { result: { value: seen } };
    },
    "Runtime.releaseObject": {},
    "Input.dispatchMouseEvent": {},
  };
  const run = () =>
    runAction(
      "ws://127.0.0.1:9401/devtools/browser/abc",
      { action: "click", tab_id: "tab-id", ref: 42 },
      fakeDevtools(responses, commands),
    );
  const mouse = () =>
    commands.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params.type);
  return { run, mouse, responses, commands };
}

test("a click or a key that made the page send something other than a read says so", async () => {
  const request = (method, url, type) => ({
    method: "Network.requestWillBeSent",
    params: { request: { method, url }, type },
    sessionId: "page-session",
  });
  const arrived = { mousedown: 1, mouseup: 1, click: 1, disabled: false, active: true };
  const { run, responses, commands } = clickingChrome([arrived, arrived, arrived]);
  responses["Input.dispatchKeyEvent"] = {};
  let reported = [];
  responses.events = ({ method, params }) =>
    (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") ||
    (method === "Input.dispatchKeyEvent" && params.type === "keyDown")
      ? reported
      : [];
  // A page that only reads, or reports to its statistics, sent nothing worth saying.
  reported = [
    request("GET", "https://a.example/next", "Document"),
    request("POST", "https://stats.example/collect", "Ping"),
    request("OPTIONS", "https://api.example/save", "Preflight"),
  ];
  const read = await run();
  assert.equal(read.sent, undefined);
  // The Network events are asked for before the click, so none is missed.
  const order = commands.map((c) => c.method);
  assert.ok(order.indexOf("Network.enable") < order.indexOf("Input.dispatchMouseEvent"));
  // A form, a save and a message are said, each once, by method and host only.
  reported = [
    request("POST", "https://a.example/submit?token=secret", "Document"),
    request("post", "https://a.example/submit", "Fetch"),
    request("PUT", "https://api.example:8443/save", "XHR"),
    { method: "Network.webSocketFrameSent", params: {}, sessionId: "page-session" },
  ];
  assert.deepEqual((await run()).sent, [
    "POST a.example",
    "PUT api.example:8443",
    "a WebSocket message",
  ]);
  const key = await runAction(
    "ws://127.0.0.1:9401/devtools/browser/abc",
    { action: "press", key: "Enter" },
    fakeDevtools(responses, commands),
  );
  assert.deepEqual(key.sent, ["POST a.example", "PUT api.example:8443", "a WebSocket message"]);
  // A Chrome that says nothing about its network is clicked all the same.
  responses["Network.enable"] = undefined;
  commands.length = 0;
  const quiet = await run();
  assert.equal(quiet.sent, undefined);
  assert.equal(commands.filter((c) => c.method === "Input.dispatchMouseEvent").length, 2);
});

test("a click the page received is sent once", async () => {
  const arrived = { mousedown: 1, mouseup: 1, click: 1, disabled: false, active: true };
  const { run, mouse } = clickingChrome([arrived]);
  const result = await run();
  assert.deepEqual(mouse(), ["mousePressed", "mouseReleased"]);
  assert.equal(result[CLICK_REPEATED], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    tab_id: "tab-id",
    title: "Help",
    url: "https://a.example",
  });
});

test("a click Chrome accepted and the page never got is sent once more", async () => {
  const nothing = { mousedown: 0, mouseup: 0, click: 0, disabled: false, active: false };
  const arrived = { mousedown: 1, mouseup: 1, click: 1, disabled: false, active: true };
  const { run, mouse } = clickingChrome([nothing, nothing, arrived]);
  const result = await run();
  assert.deepEqual(mouse(), ["mousePressed", "mouseReleased", "mousePressed", "mouseReleased"]);
  assert.deepEqual(result[CLICK_REPEATED], { first: nothing, second: arrived });
  // The agent's answer does not show it.
  assert.equal(JSON.stringify(result).includes("mousedown"), false);
});

test("a click that arrived a moment late is not sent again", async () => {
  const nothing = { mousedown: 0, mouseup: 0, click: 0, disabled: false, active: false };
  const arrived = { mousedown: 1, mouseup: 1, click: 1, disabled: false, active: true };
  const { run, mouse } = clickingChrome([nothing, arrived]);
  await run();
  assert.deepEqual(mouse(), ["mousePressed", "mouseReleased"]);
});

test("only the release is sent again when the page got the press alone", async () => {
  const pressed = { mousedown: 1, mouseup: 0, click: 0, disabled: false, active: true };
  const arrived = { mousedown: 1, mouseup: 1, click: 1, disabled: false, active: true };
  const { run, mouse } = clickingChrome([pressed, pressed, arrived]);
  const result = await run();
  assert.deepEqual(mouse(), ["mousePressed", "mouseReleased", "mouseReleased"]);
  assert.deepEqual(result[CLICK_REPEATED], { first: pressed, second: arrived });
});

test("a click is never sent twice where the page may have had it", async () => {
  const cases = {
    "a disabled control": { mousedown: 0, mouseup: 0, click: 0, disabled: true, active: false },
    // The page stopped the events before the watcher, but Chrome recorded the input.
    "events the page hid": { mousedown: 0, mouseup: 0, click: 0, disabled: false, active: true },
    // An element that went away at the press has no click event, and needs none.
    "no click event": { mousedown: 1, mouseup: 1, click: 0, disabled: false, active: true },
    // The click opened another page: the watcher is gone with the old one.
    "a page that left": new Error("Cannot find context with specified id"),
  };
  for (const [name, seen] of Object.entries(cases)) {
    const { run, mouse } = clickingChrome([seen, seen]);
    const result = await run();
    assert.deepEqual(mouse(), ["mousePressed", "mouseReleased"], name);
    // What the page saw is kept for the log when it had no click event, and nothing is sent again.
    const logged = !(seen instanceof Error) && !seen.disabled;
    assert.deepEqual(result[CLICK_REPEATED], logged ? { first: seen } : undefined, name);
  }
  assert.equal(clickMissing(null), false);
});

test("an action Chrome must not be given is refused before it reaches one", () => {
  const refused = (input, pattern) =>
    assert.throws(
      () => checkAction(input),
      (error) => error.status === 400 && pattern.test(error.message),
    );
  refused(undefined, /supported browser action/);
  refused({ action: "evaluate" }, /supported browser action/);
  refused({ action: "navigate", url: "file:///etc/hosts" }, /HTTP or HTTPS URL/);
  refused(
    { action: "new_tab", url: "https://user:pw@example.com/" },
    /without embedded credentials/,
  );
  refused({ action: "click", ref: 4 }, /tab_id/);
  refused(
    { action: "click", tab_id: "t", ref: 4, selector: "a" },
    /either a snapshot ref or a CSS selector/,
  );
  refused({ action: "type", tab_id: "t", ref: 4 }, /text to type/);
  refused({ action: "type", tab_id: "t", ref: 4, text: 7 }, /text as text/);
  refused({ action: "press", key: "F13" }, /Choose a key/);
  refused({ action: "close_tab" }, /tab_id to close/);
  refused({ action: "logins", site: "localhost" }, /site as a host name/);
  refused({ action: "logins", site: "https://x.com/" }, /site as a host name/);
  refused({ action: "logins", site: 7 }, /site as text/);
  for (const input of [
    { action: "tabs" },
    { action: "new_tab" },
    { action: "navigate", url: "https://example.com/" },
    { action: "click", tab_id: "t", selector: "#go" },
    { action: "press", key: "Enter" },
    { action: "logins" },
    { action: "logins", site: "Outlook.Office.com" },
  ])
    checkAction(input);
});
