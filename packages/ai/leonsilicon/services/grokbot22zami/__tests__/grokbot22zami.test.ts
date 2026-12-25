import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "#config";
import { createHandler } from "#handler";
import { MatrixVerifier } from "#matrix";
import { isExpoPushToken, sendPush, type PushMessage } from "#push";
import {
  isAccessRequestLink,
  notification,
  onePasswordRequest,
  webApprovalLink,
  type AdminCard,
} from "#requests";
import { httpAdmin, Watcher, type Admin } from "#watcher";

const NOW = Date.UTC(2026, 10, 30, 15);
const MINUTE = 60_000;
const LEON = "@leon:beeper.test";
const REFERENCE = "r".repeat(40);
const APP_LINK = `onepassword://grant-brokered-access?access_request_reference=${REFERENCE}`;
const PHONE = "ExponentPushToken[phone000000000000000000]";
const TABLET = "ExponentPushToken[tablet00000000000000000]";

const request = (key = "agent-1/t0s1", extra: Partial<AdminCard> = {}): AdminCard => ({
  key,
  bot: "Task slack:C0TASK00001/1796010676.617399",
  type: "credential-request",
  title: "Sign in to Google Cloud Billing",
  state: "pending",
  asked_at: NOW - MINUTE,
  expires_at: NOW + 9 * MINUTE,
  onepassword: {
    access_request_id: "request-1",
    app_link: APP_LINK,
    logins: [{ website: "https://accounts.google.com", reason: "Billing" }],
  },
  ...extra,
});
const question: AdminCard = {
  key: "agent-1/t0s0",
  bot: "Grok Bot",
  type: "widget",
  title: "Pick a letter",
  state: "pending",
};

function memory() {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async <T>(key: string) => structuredClone(map.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      map.set(key, structuredClone(value));
    },
  };
}

function setup(cards: AdminCard[] = [], options: { gone?: string[]; hot?: boolean } = {}) {
  const storage = memory();
  const state = { cards, gone: options.gone ?? [], hot: options.hot ?? false };
  const tracked: string[][] = [];
  const rechecked: string[] = [];
  const pushes: { tokens: string[]; message: PushMessage }[] = [];
  const logs: Record<string, unknown>[] = [];
  let now = NOW;
  const admin: Admin = {
    cards: async (track) => {
      tracked.push(track);
      return { cards: state.cards, gone: state.gone, hot: state.hot };
    },
    recheck: async (key) => {
      rechecked.push(key);
    },
  };
  const deadTokens = new Set<string>();
  const watcher = new Watcher(storage, admin, {
    now: () => now,
    log: (event, fields) => logs.push({ event, ...fields }),
    push: async (tokens, message) => {
      pushes.push({ tokens, message });
      return {
        sent: tokens.filter((token) => !deadTokens.has(token)).length,
        dead: tokens.filter((token) => deadTokens.has(token)),
        errors: [],
      };
    },
  });
  return {
    watcher,
    storage,
    state,
    tracked,
    rechecked,
    pushes,
    logs,
    deadTokens,
    advance: (ms: number) => (now += ms),
  };
}

test("a 1Password request becomes what Zami opens, and only an access request is opened", () => {
  const found = onePasswordRequest(request())!;
  assert.equal(found.app_link, APP_LINK);
  assert.deepEqual(found.logins, [{ website: "https://accounts.google.com", reason: "Billing" }]);
  const web = new URL(found.web_link!);
  assert.equal(`${web.origin}${web.pathname}`, "https://cursor.com/bot/1password/approve");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(web.hash.slice(1))), {
    access_request_reference: REFERENCE,
    access_request_id: "request-1",
  });
  assert.equal(onePasswordRequest(question), null);
  const unsafe = (app_link: string) =>
    onePasswordRequest(
      request("k", { onepassword: { access_request_id: "x", app_link, logins: [] } }),
    );
  assert.equal(unsafe("onepassword://view-item?v=1"), null);
  assert.equal(unsafe("https://evil.test/"), null);
  assert.equal(unsafe(`${APP_LINK}${"x".repeat(2600)}`), null);
  assert.equal(isAccessRequestLink(APP_LINK), true);
  assert.equal(webApprovalLink("https://evil.test/?access_request_reference=x", "r"), null);
  assert.deepEqual(notification(found), {
    title: "A Grok task bot asks 1Password for a login",
    body: "Sign in to Google Cloud Billing · accounts.google.com",
  });
});

test("a new request notifies every Zami device once, with its key and how long it lasts", async () => {
  const { watcher, pushes, logs } = setup([request(), question], { hot: false });
  await watcher.register([
    { token: PHONE, app_id: "com.leonsilicon.zami", name: "iOS (phone)" },
    { token: TABLET, app_id: "com.leonsilicon.zami.staging", name: "iOS (tablet)" },
    { token: "not-a-token", app_id: "com.leonsilicon.zami", name: "x" },
    { token: "ExponentPushToken[other0000000000000000000]", app_id: "com.example", name: "x" },
  ]);
  assert.deepEqual(await watcher.poll(), { hot: true });
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]!.tokens.sort(), [PHONE, TABLET].sort());
  assert.deepEqual(pushes[0]!.message.data, { grokbot22zami: { key: "agent-1/t0s1" } });
  assert.equal(pushes[0]!.message.ttl, 9 * 60);
  await watcher.poll();
  assert.equal(pushes.length, 1);
  assert.deepEqual((await watcher.status()).last_push, { at: NOW, sent: 2, dead: 0, errors: [] });
  // Logs carry the request's key and counts, never a token.
  assert.doesNotMatch(JSON.stringify(logs), /ExponentPushToken/);
});

test("Zami lists waiting requests, and sees how one it showed ended", async () => {
  const { watcher, state, tracked, advance } = setup([request()]);
  const [waiting] = await watcher.requests();
  assert.equal(waiting!.state, "pending");
  advance(10_000);
  state.cards = [request("agent-1/t0s1", { state: "done", outcome: "Approved" })];
  const [ended] = await watcher.requests();
  assert.deepEqual([ended!.state, ended!.outcome], ["done", "Approved"]);
  // The waiting request was tracked, so grokbot-admin said how it ended.
  assert.deepEqual(tracked.at(-1), ["agent-1/t0s1"]);
  // A fresh read only when the last one is old: Zami opening twice reads Grok Bot once.
  const reads = tracked.length;
  await watcher.requests();
  assert.equal(tracked.length, reads);
  advance(11 * MINUTE);
  await watcher.poll();
  assert.deepEqual(await watcher.requests(), []);
});

test("a request that drops out of Grok Bot's list ends when its bot is gone or its time is up", async () => {
  const deleted = setup([request()]);
  await deleted.watcher.poll();
  deleted.state.cards = [];
  deleted.state.gone = ["agent-1/t0s1"];
  await deleted.watcher.poll();
  assert.equal((await deleted.watcher.requests())[0]!.outcome, "The bot was deleted");

  const lapsed = setup([request()]);
  await lapsed.watcher.poll();
  lapsed.state.cards = [];
  lapsed.advance(9 * MINUTE);
  await lapsed.watcher.poll();
  assert.equal((await lapsed.watcher.requests())[0]!.state, "pending");
  lapsed.advance(2 * MINUTE);
  await lapsed.watcher.poll();
  assert.equal((await lapsed.watcher.requests())[0]!.outcome, "Expired");
});

test("old requests and requests seen with no device notify no one", async () => {
  const old = setup([request("agent-1/old", { asked_at: NOW - 13 * 3_600_000 })]);
  await old.watcher.register([{ token: PHONE, app_id: "com.leonsilicon.zami", name: "p" }]);
  await old.watcher.poll();
  assert.equal(old.pushes.length, 0);
  const lonely = setup([request()]);
  await lonely.watcher.poll();
  assert.equal(lonely.pushes.length, 0);
  assert.deepEqual(
    lonely.logs.map((entry) => [entry.event, entry.devices]),
    [["onepassword_request", 0]],
  );
});

test("a dead device is forgotten, and unseen ones go after 60 days", async () => {
  const { watcher, deadTokens, advance } = setup([request()]);
  await watcher.register([
    { token: PHONE, app_id: "com.leonsilicon.zami", name: "p" },
    { token: TABLET, app_id: "com.leonsilicon.zami", name: "t" },
  ]);
  deadTokens.add(TABLET);
  await watcher.poll();
  assert.deepEqual(await watcher.status().then((status) => status.devices), 1);
  advance(61 * 86_400_000);
  assert.equal(await watcher.register([]), 0);
});

test("a recheck asks Grok Bot once every few seconds, then reads again", async () => {
  const { watcher, state, rechecked, advance } = setup([request()]);
  await watcher.poll();
  state.cards = [request("agent-1/t0s1", { state: "done", outcome: "Approved" })];
  const [after] = await watcher.recheck("agent-1/t0s1");
  assert.deepEqual(rechecked, ["agent-1/t0s1"]);
  assert.equal(after!.outcome, "Approved");
  // Ended: nothing more to ask.
  await watcher.recheck("agent-1/t0s1");
  assert.deepEqual(rechecked, ["agent-1/t0s1"]);
  const second = setup([request()]);
  await second.watcher.poll();
  await second.watcher.recheck("agent-1/t0s1");
  await second.watcher.recheck("agent-1/t0s1");
  assert.equal(second.rechecked.length, 1);
  second.advance(3000);
  await second.watcher.recheck("agent-1/t0s1");
  assert.equal(second.rechecked.length, 2);
  // An unknown key asks nothing.
  await second.watcher.recheck("agent-9/nope");
  assert.equal(second.rechecked.length, 2);
  advance(0);
});

test("only Leon's Matrix OpenID token is let in, checked with his homeserver", async () => {
  const asked: string[] = [];
  let now = NOW;
  const verifier = new MatrixVerifier({
    federation: "https://matrix.beeper.test/",
    user: LEON,
    now: () => now,
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      asked.push(url.pathname);
      const token = url.searchParams.get("access_token");
      if (token === "leon-token-123") return Response.json({ sub: LEON });
      if (token === "other-token-123") return Response.json({ sub: "@someone:beeper.test" });
      return Response.json({ errcode: "M_UNKNOWN_TOKEN" }, { status: 401 });
    }) as typeof fetch,
  });
  assert.equal(await verifier.allows("leon-token-123"), true);
  assert.equal(await verifier.allows("leon-token-123"), true);
  assert.deepEqual(asked, ["/_matrix/federation/v1/openid/userinfo"]);
  assert.equal(await verifier.allows("other-token-123"), false);
  assert.equal(await verifier.allows("expired-token-1"), false);
  assert.equal(await verifier.allows(""), false);
  assert.equal(await verifier.allows("has spaces in it"), false);
  now += 11 * MINUTE;
  assert.equal(await verifier.allows("leon-token-123"), true);
  assert.equal(asked.length, 4);
});

test("the API: CORS for Zami, OpenID in front of everything but the health check", async () => {
  const { watcher } = setup([request()]);
  const handler = createHandler(watcher, { allows: async (token) => token === "good-token" });
  const post = (path: string, body: unknown, token = "good-token") =>
    handler(
      new Request(`https://grokbot22zami.test${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin: "zami://localhost" },
        body: JSON.stringify(body),
      }),
    );
  const preflight = await handler(
    new Request("https://grokbot22zami.test/zami/requests", { method: "OPTIONS" }),
  );
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);

  assert.equal((await post("/zami/requests", {}, "bad")).status, 401);
  const listed = await post("/zami/requests", {});
  assert.equal(listed.headers.get("access-control-allow-origin"), "*");
  const body = (await listed.json()) as { requests: { key: string; app_link: string }[] };
  assert.deepEqual(
    body.requests.map((found) => [found.key, found.app_link]),
    [["agent-1/t0s1", APP_LINK]],
  );
  assert.deepEqual(
    await (
      await post("/zami/devices", {
        devices: [{ token: PHONE, app_id: "com.leonsilicon.zami", name: "iOS (phone)" }],
      })
    ).json(),
    { ok: true, devices: 1 },
  );
  assert.equal((await post("/zami/recheck", { key: "agent-1/t0s1" })).status, 200);
  const health = (await (
    await handler(new Request("https://grokbot22zami.test/healthz"))
  ).json()) as Record<string, unknown>;
  assert.deepEqual([health.service, health.waiting, health.devices], ["grokbot22zami", 1, 1]);
  assert.doesNotMatch(JSON.stringify(health), /ExponentPushToken|agent-1/);
  assert.equal((await post("/other", {})).status, 404);
});

test("pushes go to Expo, and Expo's dead tokens come back", async () => {
  const sent: unknown[] = [];
  const result = await sendPush(
    [PHONE, TABLET],
    { title: "T", body: "B", data: { grokbot22zami: { key: "k" } }, ttl: 120.6 },
    {
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        sent.push(...(JSON.parse(init?.body as string) as unknown[]));
        return Response.json({
          data: [
            { status: "ok", id: "1" },
            { status: "error", details: { error: "DeviceNotRegistered" } },
          ],
        });
      }) as typeof fetch,
    },
  );
  assert.deepEqual(result, { sent: 1, dead: [TABLET], errors: [] });
  assert.deepEqual(sent[0], {
    to: PHONE,
    title: "T",
    body: "B",
    data: { grokbot22zami: { key: "k" } },
    sound: "default",
    priority: "high",
    ttl: 120,
  });
  assert.equal(isExpoPushToken(PHONE), true);
  assert.equal(isExpoPushToken("nope"), false);
});

test("grokbot-admin is asked for the tracked cards, and for a recheck", async () => {
  const calls: { path: string; body: unknown; auth: string | null }[] = [];
  const admin = httpAdmin("https://admin.test/", "t".repeat(48), (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      path: new URL(input instanceof Request ? input.url : input).pathname,
      body: JSON.parse(init?.body as string) as unknown,
      auth: new Headers(init?.headers).get("authorization"),
    });
    return calls.length === 1
      ? Response.json({ ok: true, cards: [request()], gone: [], hot: true })
      : Response.json({ ok: false, error: "That card is over (Approved)." });
  }) as typeof fetch);
  const read = await admin.cards(["agent-1/t0s1"]);
  assert.deepEqual([read.cards.length, read.hot], [1, true]);
  await assert.rejects(admin.recheck("agent-1/t0s1"), /That card is over/);
  assert.deepEqual(
    calls.map((call) => [call.path, call.body]),
    [
      ["/cards", { track: ["agent-1/t0s1"] }],
      ["/cards/answer", { key: "agent-1/t0s1", option: "recheck" }],
    ],
  );
  assert.equal(calls[0]!.auth, `Bearer ${"t".repeat(48)}`);
});

test("the config needs grokbot-admin's token and Leon's Matrix ID", () => {
  assert.throws(() => loadConfig({ GROKBOT22ZAMI_MATRIX_USER: LEON }), /GROK_BOT_ROSTER_MCP_TOKEN/);
  assert.throws(
    () =>
      loadConfig({ GROK_BOT_ROSTER_MCP_TOKEN: "t".repeat(48), GROKBOT22ZAMI_MATRIX_USER: "leon" }),
    /Matrix user ID/,
  );
  assert.deepEqual(
    loadConfig({ GROK_BOT_ROSTER_MCP_TOKEN: "t".repeat(48), GROKBOT22ZAMI_MATRIX_USER: LEON }),
    {
      adminOrigin: "https://grokbot-admin.leonsilicon.ai",
      adminToken: "t".repeat(48),
      matrixUser: LEON,
      matrixFederation: "https://matrix.beeper.com",
    },
  );
});

function fakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realAbortTimeout = AbortSignal.timeout;
  let nextId = 1;
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const leakedSignals: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;
  AbortSignal.timeout = ((ms: number) => {
    leakedSignals.push(ms);
    return realAbortTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  return {
    pending: () => timers.size + leakedSignals.length,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers)
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      AbortSignal.timeout = realAbortTimeout;
    },
  };
}

function hangingFetch(): typeof fetch {
  return ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })) as typeof fetch;
}

test("httpAdmin clears its request timeout on every exit path and times out with TimeoutError at 25 s", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());

  const ok = httpAdmin("https://admin.test", "t".repeat(48), (async () =>
    Response.json({ ok: true, cards: [], gone: [], hot: false })) as typeof fetch);
  await ok.cards([]);
  assert.equal(timers.pending(), 0);

  const httpErr = httpAdmin("https://admin.test", "t".repeat(48), (async () =>
    Response.json({ ok: false, error: "bad" }, { status: 500 })) as typeof fetch);
  await assert.rejects(httpErr.cards([]), /bad/);
  assert.equal(timers.pending(), 0);

  const thrown = httpAdmin("https://admin.test", "t".repeat(48), (async () => {
    throw new Error("network down");
  }) as typeof fetch);
  await assert.rejects(thrown.cards([]), /network down/);
  assert.equal(timers.pending(), 0);

  const badBody = httpAdmin(
    "https://admin.test",
    "t".repeat(48),
    (async () => new Response("not-json", { status: 200 })) as typeof fetch,
  );
  await badBody.cards([]);
  assert.equal(timers.pending(), 0);

  const hung = httpAdmin("https://admin.test", "t".repeat(48), hangingFetch());
  let settled = false;
  const pending = hung.cards([]).finally(() => {
    settled = true;
  });
  timers.advance(24_999);
  await Promise.resolve();
  assert.equal(settled, false);
  timers.advance(1);
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof DOMException);
    assert.equal(error.name, "TimeoutError");
    return true;
  });
  assert.equal(timers.pending(), 0);
});
