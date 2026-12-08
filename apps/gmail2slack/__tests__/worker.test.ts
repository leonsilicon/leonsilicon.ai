import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { FeedObject } from "../worker.ts";

const NOW = Date.parse("2026-12-01T00:00:30Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAILBOX = "leon@example.test";

const PUSH = {
  GMAIL_FEED_PUBSUB_TOPIC: "projects/example/topics/gmail",
  GMAIL_FEED_PUBSUB_SERVICE_ACCOUNT: "pubsub@example.test",
};

/**
 * The real FeedObject with its real store, feed and push state, against a pretend Gmail and a
 * pretend Durable Object alarm. The clock is moved by hand.
 */
function setup(t: TestContext, env: Record<string, string> = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, () => {});
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const alarm = { at: null as number | null };
  const state = {
    storage: {
      sql: {
        exec: (query: string, ...bindings: (string | number | null)[]) => ({
          toArray: () => db.prepare(query).all(...bindings) as never,
        }),
      },
      getAlarm: async () => alarm.at,
      setAlarm: async (time: number) => void (alarm.at = time),
    },
  };

  const gmail = { history: 1000n, mail: [] as bigint[], reads: 0, watches: 0 };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "oauth2.googleapis.com")
      return Response.json({ access_token: "token", expires_in: 3600 });
    if (url.pathname.endsWith("/profile"))
      return Response.json({ emailAddress: MAILBOX, historyId: String(gmail.history) });
    if (url.pathname.endsWith("/watch")) {
      gmail.watches++;
      return Response.json({
        historyId: String(gmail.history),
        expiration: String(Date.now() + 7 * 24 * HOUR),
      });
    }
    if (url.pathname.endsWith("/history")) {
      gmail.reads++;
      const start = BigInt(url.searchParams.get("startHistoryId") ?? "0");
      return Response.json({
        historyId: String(gmail.history),
        history: gmail.mail
          .filter((id) => id > start)
          .map((id) => ({ messagesAdded: [{ message: { id: `m${id}` } }] })),
      });
    }
    // A draft: read, and mirrored nowhere, so neither Slack nor the screener is asked.
    if (/\/messages\/m\d+$/.test(url.pathname))
      return Response.json({
        id: url.pathname.split("/").at(-1),
        threadId: "t",
        labelIds: ["DRAFT"],
      });
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: [] });
    throw new Error(`unexpected request to ${url.href}`);
  });

  const object = new FeedObject(
    state as never,
    {
      FEED: null,
      ASSETS: null,
      GMAIL_FEED_GOOGLE_CLIENT_ID: "id",
      GMAIL_FEED_GOOGLE_CLIENT_SECRET: "secret",
      GMAIL_FEED_GOOGLE_REFRESH_TOKEN: "refresh",
      SLACK_BOT_TOKEN: "xoxb-test",
      OPENAI_API_KEY: "sk-test",
      PAPERCLIP_SLACK_USER_ID: "U1",
      ...env,
    } as never,
  );
  const post = (path: string, body?: unknown) =>
    object.fetch(
      new Request(`https://feed${path}`, {
        method: "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  /** Runs the alarm as Cloudflare does once its time has come. */
  const ring = async () => {
    assert.ok(alarm.at !== null && alarm.at <= Date.now(), "the alarm is not due");
    alarm.at = null;
    await object.alarm();
  };
  const status = async () =>
    (await (await object.fetch(new Request("https://feed/status"))).json()) as {
      ok: boolean;
      mode: string;
      push: string;
    };
  const arrives = () => {
    gmail.history += 1n;
    gmail.mail.push(gmail.history);
    return String(gmail.history);
  };
  return {
    object,
    alarm,
    gmail,
    post,
    ring,
    status,
    arrives,
    pass: (ms: number) => t.mock.timers.tick(ms),
  };
}

test("the hourly cron reads the mailbox though no push came and the alarm is a day away", async (t) => {
  const { alarm, gmail, post, ring, status, arrives, pass } = setup(t, PUSH);
  // The first cron starts everything: the watch, the mailbox, the cursor.
  await post("/ensure-alarm");
  assert.equal(alarm.at, NOW);
  await ring();
  assert.equal(gmail.watches, 1);
  // Gmail's first push arrives and is read: from here the Worker waits for pushes.
  pass(MINUTE);
  assert.equal((await post("/push", { emailAddress: MAILBOX, historyId: arrives() })).status, 204);
  await ring();
  assert.deepEqual(await status().then(({ mode, push }) => ({ mode, push })), {
    mode: "push",
    push: "ok",
  });
  const idle = alarm.at;
  assert.ok(
    idle !== null && idle >= Date.now() + 23 * HOUR,
    "nothing is due before the watch's renewal",
  );

  // An email arrives and Gmail's push for it never does.
  pass(30 * MINUTE);
  arrives();
  const reads = gmail.reads;
  pass(30 * MINUTE);
  await post("/ensure-alarm");
  assert.equal(alarm.at, Date.now(), "the hourly cron brings the alarm forward");
  await ring();
  assert.equal(gmail.reads, reads + 1, "and the mailbox is read without a push");
  assert.equal((await status()).push, "ok", "Gmail may drop one push");

  // A second email in a row that only the hourly read finds: the pushes have stopped.
  pass(30 * MINUTE);
  arrives();
  pass(30 * MINUTE);
  await post("/ensure-alarm");
  await ring();
  assert.deepEqual(await status().then(({ ok, push }) => ({ ok, push })), {
    ok: true,
    push: "missed",
  });

  // An hour in which nothing arrived is read as well, and says nothing new.
  pass(HOUR);
  await post("/ensure-alarm");
  await ring();
  assert.equal(gmail.reads, reads + 3);
  assert.equal((await status()).push, "missed");
});

test("the hourly cron leaves the alarm of a polling mailbox alone, and sets one that is missing", async (t) => {
  const { alarm, post, status } = setup(t);
  await post("/ensure-alarm");
  assert.equal(alarm.at, NOW);
  alarm.at = NOW + 40_000;
  await post("/ensure-alarm");
  assert.equal(alarm.at, NOW + 40_000);
  assert.equal((await status()).mode, "polling");
});
