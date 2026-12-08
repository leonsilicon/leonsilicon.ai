import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { authorizePubSub, parseGmailNotification } from "#pubsub";
import { GmailPush } from "#push";
import { Store, type Row } from "#store";

const NOW = Date.parse("2026-11-24T17:00:00Z");
const TOPIC = "projects/example/topics/gmail";
const DAY = 24 * 60 * 60_000;
const quiet = () => {};

function setup(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new Store({
    exec: (sql, ...bindings) => db.prepare(sql).all(...bindings) as Row[],
  });
  store.set("history_id", "90071992547409930");
  return { store, push: new GmailPush(store, TOPIC) };
}

test("keeps the cursor until history is read and goes idle once Gmail has caught up", async (t) => {
  const { store, push } = setup(t);
  let watches = 0;
  const gmail = {
    async watch(topic: string) {
      assert.equal(topic, TOPIC);
      watches++;
      return { historyId: "90071992547409931", expiration: NOW + 7 * DAY };
    },
  };
  assert.equal(push.watchAt(), 0);
  await push.renew(gmail, quiet, NOW);
  assert.equal(push.active, false, "the initial push must reach the webhook");
  assert.equal(push.watchAt(), NOW + DAY);
  await push.renew(gmail, quiet, NOW + 60_000);
  assert.equal(watches, 1);
  push.notify("90071992547409931", NOW + 1);
  assert.equal(push.active, true);
  push.notify("90071992547409925", NOW + 2);
  assert.equal(store.get("push_history_id"), "90071992547409931");
  assert.equal(store.get("history_id"), "90071992547409930");
  assert.equal(push.syncAt(), 0);

  await push.sync(
    {
      async poll() {
        store.set("history_id", "90071992547409931");
        return { queued: 1 };
      },
    },
    NOW + 3,
  );
  push.notify("90071992547409931", NOW + 4);
  assert.equal(push.syncAt(), null, "duplicate or covered pushes require no Gmail read");
});

test("schedules catch-up for a dropped notification and retains work on failure or overlapping pushes", async (t) => {
  const { store, push } = setup(t);
  const renewal = {
    async watch() {
      return { historyId: "90071992547409932", expiration: NOW + 7 * DAY };
    },
  };
  await push.renew(renewal, quiet, NOW);
  assert.equal(push.syncAt(), 0, "renewal sees an advance without an incoming push");
  await push.sync(
    {
      async poll() {
        throw new Error("temporary Gmail error");
      },
    },
    NOW,
  );
  assert.equal(new GmailPush(store, TOPIC).syncAt(), NOW + 60_000);

  await push.sync(
    {
      async poll() {
        push.notify("90071992547409933", NOW + 60_001);
        store.set("history_id", "90071992547409932");
        return { queued: 1 };
      },
    },
    NOW + 60_000,
  );
  assert.equal(push.syncAt(), 0);

  await push.sync(
    {
      async poll() {
        store.set("history_id", "90071992547409933");
        return { queued: 1 };
      },
    },
    NOW + 60_002,
  );
  assert.equal(push.syncAt(), null);
});

/** An active watch at history 30: the first push has reached the webhook and been read. */
async function watching(t: TestContext) {
  const { store, push } = setup(t);
  await push.renew(
    { watch: async () => ({ historyId: "90071992547409930", expiration: NOW + 7 * DAY }) },
    quiet,
    NOW,
  );
  push.notify("90071992547409930", NOW);
  assert.equal(push.active, true);
  /** An email arrives: Gmail's history moves on, and a read of it finds one new message. */
  let history = 90071992547409930n;
  let unread = 0;
  const arrives = () => {
    history += 1n;
    unread += 1;
    return String(history);
  };
  const feed = {
    async poll() {
      const queued = unread;
      unread = 0;
      store.set("history_id", String(history));
      return { queued };
    },
  };
  const status = (now: number) =>
    push.status(
      {
        ok: true,
        started: true,
        lastPollOkAgoMs: 0,
        pollError: null,
        screener: "ok",
        pending: 0,
        oldestPendingMs: null,
        postedLastDay: {},
        skippedLastDay: 0,
        deadLastDay: 0,
        dead: [],
      },
      now,
    );
  /** The hourly read: asked for whether or not Gmail pushed. */
  const hourly = async (now: number) => {
    push.requestSync(now);
    assert.equal(push.syncAt(), 0);
    await push.sync(feed, now);
    assert.equal(push.syncAt(), null);
  };
  return { store, push, feed, arrives, status, hourly };
}

test("the hourly read finds mail no push told of, and twice in a row means the pushes stopped", async (t) => {
  const { push, arrives, status, hourly } = await watching(t);
  const HOUR = 60 * 60_000;
  await hourly(NOW + HOUR);
  assert.equal(status(NOW + HOUR).push, "ok", "a read that finds nothing says nothing");

  arrives();
  await hourly(NOW + 2 * HOUR);
  assert.equal(status(NOW + 2 * HOUR).push, "ok", "Gmail may drop one push");
  await hourly(NOW + 3 * HOUR);
  assert.equal(status(NOW + 3 * HOUR).push, "ok", "and a read that finds nothing is not a second");

  arrives();
  await hourly(NOW + 4 * HOUR);
  assert.equal(status(NOW + 4 * HOUR).push, "missed");
  // The mail still arrives, an hour late at most, so the feed itself is not unhealthy.
  assert.equal(status(NOW + 4 * HOUR).ok, true);

  push.notify(arrives(), NOW + 5 * HOUR);
  assert.equal(status(NOW + 5 * HOUR).push, "ok", "a push that arrives ends it");
});

test("mail that a push told of is not counted as missed, nor is mail a push tells of meanwhile", async (t) => {
  const { store, push, feed, arrives, status, hourly } = await watching(t);
  for (let hour = 1; hour <= 3; hour++) {
    const now = NOW + hour * 60 * 60_000;
    push.notify(arrives(), now - 1000);
    await hourly(now);
    assert.equal(store.get("push_missed"), null);
  }

  // The watch's renewal tells of new mail too. Mail read because of it is not a missed push.
  const renewed = arrives();
  store.set("watch_renew_at", 0);
  await push.renew(
    { watch: async () => ({ historyId: renewed, expiration: NOW + 8 * DAY }) },
    quiet,
    NOW + DAY,
  );
  await push.sync(feed, NOW + DAY);
  assert.equal(store.get("push_missed"), null);

  // The hourly read and Gmail's push for the same email cross: the push lands while Gmail is read.
  for (let hour = 1; hour <= 3; hour++) {
    const now = NOW + DAY + hour * 60 * 60_000;
    const id = arrives();
    push.requestSync(now);
    await push.sync(
      {
        async poll() {
          const result = await feed.poll();
          push.notify(id, now);
          return result;
        },
      },
      now,
    );
    assert.equal(status(now).push, "ok");
  }
  assert.equal(store.get("push_missed"), null);
});

test("a watch whose first push never came is not said to miss pushes", async (t) => {
  const { store, push } = setup(t);
  await push.renew(
    { watch: async () => ({ historyId: "90071992547409930", expiration: NOW + 7 * DAY }) },
    quiet,
    NOW,
  );
  assert.equal(push.active, false);
  for (let hour = 1; hour <= 3; hour++) {
    push.requestSync(NOW + hour);
    await push.sync({ poll: async () => ({ queued: 2 }) }, NOW + hour);
  }
  assert.equal(store.get("push_missed"), null);
});

test("a read of Gmail that fails says nothing of the pushes, however often it fails", async (t) => {
  const { store, push, feed, arrives, status } = await watching(t);
  const HOUR = 60 * 60_000;
  const down = {
    async poll(): Promise<{ queued: number }> {
      throw new Error("Gmail is down");
    },
  };
  arrives();
  for (let hour = 1; hour <= 4; hour++) {
    push.requestSync(NOW + hour * HOUR);
    await push.sync(down, NOW + hour * HOUR);
    assert.equal(store.get("push_missed"), null);
    assert.equal(status(NOW + hour * HOUR).push, "ok");
    // It is read again a minute later, and the hourly request still stands.
    assert.equal(push.syncAt(), NOW + hour * HOUR + 60_000);
  }
  // Gmail answers again: the one email that waited is one missed push, not one for each try.
  await push.sync(feed, NOW + 4 * HOUR + 60_000);
  assert.equal(store.get("push_missed"), "1");
  assert.equal(status(NOW + 5 * HOUR).push, "ok");
  assert.equal(push.syncAt(), null);
});

test("parses wrapped Pub/Sub pushes and keeps Gmail history IDs as exact strings", () => {
  const info = { emailAddress: "person@example.test", historyId: "90071992547409931" };
  const event = (data: string) => ({
    message: { data: Buffer.from(data).toString("base64url") },
  });
  assert.deepEqual(parseGmailNotification(event(JSON.stringify(info))), info);
  const numericEvent = event(
    `{"emailAddress":"${info.emailAddress}","historyId":${info.historyId}}`,
  );
  assert.deepEqual(parseGmailNotification(numericEvent), info);
  assert.equal(parseGmailNotification(event(JSON.stringify({ ...info, historyId: 1.5 }))), null);
  assert.equal(parseGmailNotification(event("null")), null);
  assert.equal(parseGmailNotification({ message: { data: "&" } }), null);
});

test("requires a Google signature, this endpoint's audience, and the verified push identity", async () => {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    false,
    ["sign", "verify"],
  );
  const audience = "https://example.test/webhooks/gmail";
  const account = "pubsub@example.test";
  const now = Math.floor(Date.now() / 1000);
  const make = async (claims: Record<string, unknown> = {}) => {
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
    const header = encode({ alg: "RS256" });
    const payload = encode({
      iss: "https://accounts.google.com",
      aud: audience,
      iat: now,
      exp: now + 60,
      email: account,
      email_verified: true,
      ...claims,
    });
    const value = `${header}.${payload}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privateKey,
      new TextEncoder().encode(value),
    );
    return `Bearer ${value}.${Buffer.from(signature).toString("base64url")}`;
  };
  const verify = (authorization: string | null) =>
    authorizePubSub(authorization, account, audience, async () => publicKey);
  assert.equal(await verify(await make()), true);
  assert.equal(await verify(await make({ email: "other@example.test" })), false);
  assert.equal(await verify(await make({ email_verified: false })), false);
  assert.equal(
    await verify(await make({ aud: "https://other.example.test/webhooks/gmail" })),
    false,
  );
  assert.equal(await verify(await make({ iss: "https://other.example.test" })), false);
  assert.equal(await verify(await make({ exp: now - 1 })), false);
  const valid = await make();
  assert.equal(await verify(valid.replace(/\.[^.]+$/, ".broken")), false);
});
