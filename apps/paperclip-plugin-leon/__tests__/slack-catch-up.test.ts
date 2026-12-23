import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { API, config, OWNER } from "#fixtures";
import {
  CATCH_UP,
  compareTs,
  findMissedMessages,
  lasting,
  MISSED_NOTICE_OPENING,
  missedNotice,
} from "#slack-catch-up";
import type { SlackApiResponse } from "#slack-client";
import { SlackGateway, type SlackGatewayHooks } from "#slack-gateway";
import { NOTICE_OPENINGS } from "#turn-failures";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * The day before yesterday, 18:00 UTC. The gateway forgets the messages it saw more than two weeks
 * ago, and puts those of the last 24 hours in the next prompt as history, where they would count
 * as asked again.
 */
const NOW = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 30 * 3_600_000;
const NOW_DAY = new Date(NOW).toISOString().slice(0, 10);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;

interface Posted {
  ts: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  thread_ts?: string;
  latest_reply?: string;
}

/** Slack as the gateway sees it: conversations with a history, and what the gateway posted. */
function slackWorkspace(t: TestContext) {
  const conversations = new Map<string, { info: Record<string, unknown>; messages: Posted[] }>();
  const posts: { channel: string; text: string }[] = [];
  const calls: string[] = [];
  let failing = "";
  let hanging = "";
  const hung: (() => void)[] = [];
  let lastOldest = 0;
  const add = (id: string, info: Record<string, unknown>, messages: Posted[] = []) =>
    conversations.set(id, { info: { id, ...info }, messages });

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) return Response.json({ error: "not found" }, { status: 404 });
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    calls.push(method);
    if (method === failing) return Response.json({ ok: false, error: "internal_error" });
    if (method === hanging) await new Promise<void>((resolve) => hung.push(resolve));
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const param = (name: string): string => url.searchParams.get(name) ?? String(body[name] ?? "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    if (method === "users.conversations") {
      return Response.json({ ok: true, channels: [...conversations.values()].map((c) => c.info) });
    }
    if (method === "conversations.info") {
      const found = conversations.get(param("channel"));
      return Response.json({ ok: true, channel: found?.info ?? { id: param("channel") } });
    }
    if (method === "conversations.history") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      lastOldest = oldest;
      const messages = (found?.messages ?? [])
        .filter((m) => Number(m.ts) > oldest && (!m.thread_ts || m.thread_ts === m.ts))
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      return Response.json({ ok: true, messages, has_more: false });
    }
    if (method === "conversations.replies") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      const root = param("ts");
      const messages = (found?.messages ?? []).filter(
        (m) => m.ts === root || (m.thread_ts === root && Number(m.ts) > oldest),
      );
      return Response.json({ ok: true, messages });
    }
    if (method === "conversations.open") {
      return Response.json({ ok: true, channel: { id: "DOWNER" } });
    }
    if (method === "chat.postMessage") {
      posts.push({ channel: String(body.channel), text: String(body.text) });
      return Response.json({ ok: true, ts: ts(NOW, posts.length) });
    }
    return Response.json({ ok: true });
  });

  return {
    add,
    posts,
    calls,
    failOn: (method: string) => {
      failing = method;
    },
    /** Calls of this method get no answer until `letGo`. */
    hangOn: (method: string) => {
      hanging = method;
    },
    letGo: () => {
      hanging = "";
      for (const answer of hung.splice(0)) answer();
    },
    /** The earliest time the last read of a history asked for, in seconds. */
    oldest: () => lastOldest,
  };
}

function gatewayFor(
  t: TestContext,
  opts: {
    /** An earlier worker's directory, to start where that worker ended. */
    dataDir?: string;
    /** Every run waits until `release`. */
    hold?: boolean;
    hooks?: SlackGatewayHooks;
  } = {},
) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(os.tmpdir(), "paperclip-catch-up-test-"));
  const prompts: string[] = [];
  const held: (() => void)[] = [];
  let runs = 0;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        async create() {
          return { sessionId: "session-1" };
        },
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent?: (event: AgentSessionEvent) => void },
        ) {
          prompts.push(options.prompt);
          const runId = `11111111-1111-4111-8111-${String(++runs).padStart(12, "0")}`;
          if (opts.hold) await new Promise<void>((resolve) => held.push(resolve));
          setImmediate(() =>
            options.onEvent?.({
              sessionId,
              seq: 0,
              eventType: "done",
              stream: "system",
              message: "Done.",
              payload: null,
              runId,
            } as AgentSessionEvent),
          );
          return { runId };
        },
      },
    },
  } as unknown as PluginContext;
  const gateway = new SlackGateway({
    ctx,
    config: config(dataDir),
    hooks: opts.hooks ?? {},
    timing: { runPollMs: 15, runEventGraceMs: 5, followTickMs: 15, startupProbesMs: [] },
  });
  t.after(() => {
    gateway.stop();
    if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true });
  });
  const keys = (table: "seen_messages" | "unsettled_messages") => (): string[] => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return (
        db.prepare(`SELECT message_key FROM ${table} ORDER BY message_key`).all() as {
          message_key: string;
        }[]
      ).map((row) => row.message_key);
    } finally {
      db.close();
    }
  };
  const catchUp = (now: number) => gateway.catchUp({ now, urgent: true, pause: async () => {} });
  return {
    gateway,
    prompts,
    seen: keys("seen_messages"),
    /** The messages received whose turn is not on record yet. */
    unsettled: keys("unsettled_messages"),
    /** The held messages that have their turn's request kept with them: those that wait for a turn. */
    waiting: (): string[] => {
      const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
      try {
        return (
          db
            .prepare(
              "SELECT message_key FROM unsettled_messages WHERE request IS NOT NULL ORDER BY message_key",
            )
            .all() as { message_key: string }[]
        ).map((row) => row.message_key);
      } finally {
        db.close();
      }
    },
    catchUp,
    /** Let the oldest waiting run end. */
    release: () => held.shift()?.(),
  };
}

/** A directory two workers use one after the other. */
function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-catch-up-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

const dm = (at: string, text: string) => ({
  type: "message",
  channel: "DOWNER",
  channel_type: "im",
  ts: at,
  user: OWNER,
  text,
});

/** In an issue's channel, where a message waits for the turn before it. */
const inIssue = (at: string, text: string) => ({
  type: "message",
  channel: "CISSUE",
  ts: at,
  user: OWNER,
  text,
});

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let step = 0; step < 600 && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

const mentioning = (prompts: string[], text: string): number =>
  prompts.filter((prompt) => prompt.includes(text)).length;

test("the first read only notes the time, since nothing is known about what came before", async (t) => {
  const slack = slackWorkspace(t);
  slack.add("DOWNER", { is_im: true }, [{ ts: ts(NOW - HOUR), user: OWNER, text: "old news" }]);
  const g = gatewayFor(t);

  await g.catchUp(NOW);
  await g.gateway.settled();

  assert.deepEqual(g.prompts, []);
  assert.ok(!slack.calls.includes("conversations.history"));
});

test("a recent message that never arrived is handled, and an old one is listed for the owner once", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - 5 * HOUR);

  const recent = ts(NOW - 20 * MINUTE);
  const old = ts(NOW - 4 * HOUR);
  slack.add("DOWNER", { is_im: true }, [
    { ts: old, user: OWNER, text: "book the dentist for tomorrow morning" },
    { ts: recent, user: OWNER, text: "what is on my calendar today?" },
  ]);
  slack.add("CFEED", { name: "feed-news" }, [
    { ts: ts(NOW - 3 * HOUR), bot_id: "BFEED", subtype: "bot_message", text: "a headline" },
    { ts: ts(NOW - 3 * HOUR, 1), user: "USTRANGER", text: "not someone the gateway answers" },
    { ts: ts(NOW - 10 * MINUTE), user: OWNER, subtype: "channel_join", text: "joined" },
  ]);

  await g.catchUp(NOW);
  await g.gateway.settled();

  assert.equal(g.prompts.length, 1);
  assert.match(g.prompts[0] ?? "", /what is on my calendar today\?/);
  const notices = slack.posts.filter((post) => post.text.includes(MISSED_NOTICE_OPENING));
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.channel, "DOWNER");
  assert.match(notices[0]?.text ?? "", /It is more than 2 hours old, so I have not acted on it:/);
  assert.match(
    notices[0]?.text ?? "",
    /our DM, <!date\^\d+\^.*“book the dentist for tomorrow morning”/,
  );
  assert.doesNotMatch(notices[0]?.text ?? "", /headline|not someone|joined/);

  // A second read finds both recorded and does nothing more.
  const before = slack.posts.length;
  await g.catchUp(NOW + MINUTE);
  await g.gateway.settled();
  assert.equal(g.prompts.length, 1);
  assert.equal(slack.posts.length, before);
});

test("a message the gateway already received is not handled again", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - HOUR);

  const live = ts(NOW - 30 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [{ ts: live, user: OWNER, text: "remind me at five" }]);
  await g.gateway.handleSlackMessage(
    {
      type: "message",
      channel: "DOWNER",
      channel_type: "im",
      ts: live,
      user: OWNER,
      text: "remind me at five",
    },
    "TTEST",
  );
  await g.gateway.settled();
  assert.equal(g.prompts.length, 1);

  await g.catchUp(NOW);
  await g.gateway.settled();
  assert.equal(g.prompts.length, 1);
});

test("a reply in an older thread is found", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - HOUR);

  const root = ts(NOW - 6 * HOUR);
  const reply = ts(NOW - 15 * MINUTE);
  slack.add("CISSUE", { name: "leon-702" }, [
    { ts: root, user: OWNER, text: "the original request", thread_ts: root, latest_reply: reply },
    { ts: reply, user: OWNER, text: "also include the receipts", thread_ts: root },
  ]);

  await g.catchUp(NOW);
  await g.gateway.settled();

  assert.equal(g.prompts.length, 1);
  assert.match(g.prompts[0] ?? "", /also include the receipts/);
  assert.ok(g.seen().includes(`CISSUE:${reply}`));
  assert.ok(!g.seen().includes(`CISSUE:${root}`));
});

test("when Slack cannot be read, the same time is read again later", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - HOUR);
  slack.add("DOWNER", { is_im: true }, [
    { ts: ts(NOW - 30 * MINUTE), user: OWNER, text: "did the invoice go out?" },
  ]);

  slack.failOn("users.conversations");
  await g.catchUp(NOW);
  await g.gateway.settled();
  assert.deepEqual(g.prompts, []);
  assert.match(
    String(g.gateway.status().lastCatchUp && JSON.stringify(g.gateway.status().lastCatchUp)),
    /users\.conversations failed/,
  );

  slack.failOn("");
  await g.catchUp(NOW + 5 * MINUTE);
  await g.gateway.settled();
  assert.equal(g.prompts.length, 1);
});

test("a conversation Slack fails to return is read again, for six hours at most", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - HOUR);
  slack.add("DOWNER", { is_im: true }, [
    { ts: ts(NOW - 30 * MINUTE), user: OWNER, text: "book the dentist" },
  ]);

  slack.failOn("conversations.history");
  await g.catchUp(NOW);
  await g.gateway.settled();
  assert.deepEqual(g.prompts, []);
  const last = g.gateway.status().lastCatchUp as { incomplete?: string[] } | null;
  assert.deepEqual(last?.incomplete, ["DOWNER: internal_error"]);

  // Half an hour later Slack answers, and the read still reaches back to the message.
  slack.failOn("");
  await g.catchUp(NOW + 30 * MINUTE);
  await g.gateway.settled();
  assert.equal(g.prompts.length, 1);
  assert.match(g.prompts[0] ?? "", /book the dentist/);

  // A failure that never passes holds the time for six hours, then lets it go.
  slack.failOn("conversations.history");
  for (let hour = 1; hour <= 7; hour++) await g.catchUp(NOW + hour * HOUR);
  slack.failOn("");
  slack.calls.length = 0;
  slack.add("CTEAM", { is_channel: true }, [
    { ts: ts(NOW + 7 * HOUR + MINUTE), user: OWNER, text: "@bot hello" },
  ]);
  await g.catchUp(NOW + 7 * HOUR + 30 * MINUTE);
  const oldest = slack.oldest();
  assert.ok(oldest > (NOW + 5 * HOUR - CATCH_UP.threadLookBackMs) / 1000, String(oldest));
});

test("an old message stays unlisted until the notice about it is posted", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - 6 * HOUR);
  slack.add("DOWNER", { is_im: true }, [
    { ts: ts(NOW - 5 * HOUR), user: OWNER, text: "cancel the gym membership" },
  ]);

  slack.failOn("conversations.open");
  await g.catchUp(NOW);
  assert.equal(slack.posts.length, 0);

  slack.failOn("");
  await g.catchUp(NOW + 5 * MINUTE);
  assert.equal(slack.posts.length, 1);
  assert.deepEqual(g.prompts, []);
});

test("more recent messages than one read hands over wait for the next read", async (t) => {
  const slack = slackWorkspace(t);
  const g = gatewayFor(t);
  await g.catchUp(NOW - HOUR);
  const count = CATCH_UP.maxActedFromPeople + 3;
  slack.add(
    "DOWNER",
    { is_im: true },
    Array.from({ length: count }, (_, n) => ({
      ts: ts(NOW - 30 * MINUTE, n),
      user: OWNER,
      text: `request ${n}`,
    })),
  );

  await g.catchUp(NOW);
  await g.gateway.settled();
  assert.equal(g.prompts.length, CATCH_UP.maxActedFromPeople);

  await g.catchUp(NOW + MINUTE);
  await g.gateway.settled();
  assert.equal(g.prompts.length, count);
  assert.equal(slack.posts.filter((post) => post.text.includes(MISSED_NOTICE_OPENING)).length, 0);
});

test("a rate limit is waited out, and a conversation that cannot be read is named", async () => {
  const waits: number[] = [];
  let limited = 2;
  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<SlackApiResponse> => {
    if (method === "users.conversations") {
      return { ok: true, channels: [{ id: "C1" }, { id: "G2", is_private: true }] };
    }
    if (method === "conversations.history" && params.channel === "C1") {
      if (limited-- > 0) return { ok: false, error: "ratelimited", retryAfter: "3" };
      return { ok: true, messages: [{ ts: ts(NOW - MINUTE), user: OWNER, text: "hello" }] };
    }
    return { ok: false, error: "not_in_channel" };
  };
  const missed = await findMissedMessages({
    call,
    since: NOW - HOUR,
    paceMs: 7,
    pause: async (ms) => {
      waits.push(ms);
    },
  });
  assert.deepEqual(
    missed.messages.map((m) => [
      m.channel,
      m.channelType,
      m.fromPerson,
      m.event.type,
      m.event.channel_type,
    ]),
    [["C1", "channel", true, "message", "channel"]],
  );
  assert.deepEqual(missed.incomplete, ["G2: not_in_channel"]);
  assert.deepEqual(waits, [7, 3000, 3000, 7]);
});

test("missed messages come oldest first, also those of one millisecond", async () => {
  // Slack returns the newest first, and counts in microseconds.
  const history = [
    { ts: ts(NOW - MINUTE, 300), user: OWNER, text: "third" },
    { ts: ts(NOW - MINUTE, 20), user: OWNER, text: "second" },
    { ts: ts(NOW - MINUTE, 3), user: OWNER, text: "first" },
    { ts: ts(NOW - 2 * MINUTE, 900), user: OWNER, text: "before" },
  ];
  const missed = await findMissedMessages({
    call: async (method): Promise<SlackApiResponse> => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1" }] };
      if (method === "conversations.history") return { ok: true, messages: history };
      return { ok: false, error: "not_in_channel" };
    },
    since: NOW - HOUR,
    paceMs: 0,
    pause: async () => {},
  });
  assert.deepEqual(
    missed.messages.map((m) => m.event.text),
    ["before", "first", "second", "third"],
  );
  assert.ok(compareTs("1796665800.000002", "1796665800.00001") < 0);
  assert.ok(compareTs("1796665801", "1796665800.999999") > 0);
  assert.equal(compareTs("1796665800.5", "1796665800.500000"), 0);
});

test("a conversation that is gone does not hold the time, and a failure that passes does", () => {
  for (const entry of [
    "D123: channel_not_found",
    "C1: not_in_channel",
    "C1/170.1: thread_not_found",
    "C2: too many",
  ])
    assert.equal(lasting(entry), true, entry);
  for (const entry of [
    "C1: internal_error",
    "C1: ratelimited",
    "C1/170.1: fatal_error",
    "C1: unknown",
  ])
    assert.equal(lasting(entry), false, entry);
});

test("the notice about missed messages opens like a gateway notice", () => {
  const notice = missedNotice(
    [
      {
        channel: "C1",
        channelType: "channel",
        ts: ts(NOW - 5 * HOUR),
        event: { text: "one\n  two" },
        fromPerson: true,
      },
      {
        channel: "C2",
        channelType: "channel",
        ts: ts(NOW - 4 * HOUR),
        event: {},
        fromPerson: true,
      },
    ],
    3,
  );
  const opening = /^:[a-z_]+: ([^:.]+)[:.]/.exec(notice)?.[1] ?? "";
  assert.ok(
    NOTICE_OPENINGS.some((known) => opening.startsWith(known)),
    notice,
  );
  assert.match(notice, /They are more than 2 hours old, so I have not acted on them:/);
  assert.match(
    notice,
    new RegExp(
      `• <#C1>, <!date\\^\\d+\\^\\{date_short_pretty\\} at \\{time\\}\\|${NOW_DAY} 13:00 UTC>: “one two”`,
    ),
  );
  assert.match(
    notice,
    /• <#C2>.*“\(no text\)”\n• and 3 more\nSend again any you still want me to handle\.$/,
  );
});

test("a message that waited for a running turn when the worker ended is answered by the next worker, once", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  slack.add("CISSUE", { name: "leon-702" }, [
    { ts: first, user: OWNER, text: "what is on today?" },
    { ts: second, user: OWNER, text: "and what about tomorrow?" },
  ]);
  const before = gatewayFor(t, { dataDir, hold: true });
  await before.catchUp(NOW - HOUR);

  void before.gateway
    .handleSlackMessage(inIssue(first, "what is on today?"), "TTEST")
    .catch(() => {});
  await until(() => before.prompts.length === 1, "the first turn started");
  void before.gateway
    .handleSlackMessage(inIssue(second, "and what about tomorrow?"), "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second message waits");
  // The first has its turn on record, so only the second is held.
  assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);
  // A routine read while it waits covers the time it was sent in.
  await before.catchUp(NOW - 5 * MINUTE);
  assert.equal(before.prompts.length, 1);

  // The worker ends here without notice, and the next one starts in its place.
  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  assert.equal(after.gateway.status().unsettledMessagesAtBoot, 1);
  // It stays held, and seen, until its turn is on record.
  assert.deepEqual(after.unsettled(), [`CISSUE:${second}`]);
  assert.deepEqual(after.seen(), [`CISSUE:${first}`, `CISSUE:${second}`]);
  await after.catchUp(NOW);
  await until(() => after.prompts.length === 2, "the next worker sent both");
  await after.gateway.settled();
  // The first is sent again from its recorded turn, the second from the request kept with it.
  assert.equal(mentioning(after.prompts, "what is on today?"), 1);
  assert.equal(mentioning(after.prompts, "and what about tomorrow?"), 1);
  assert.deepEqual(after.unsettled(), []);

  await after.catchUp(NOW + MINUTE);
  await after.gateway.settled();
  assert.equal(after.prompts.length, 2);
  assert.equal(before.prompts.length, 1);
});

test("the messages one turn answers together are on record with it, and none is read again", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const [first, second, third] = [10, 9, 8].map((minutes) => ts(NOW - minutes * MINUTE));
  assert.ok(first && second && third);
  slack.add("CISSUE", { name: "leon-702" }, [
    { ts: first, user: OWNER, text: "start the report" },
    { ts: second, user: OWNER, text: "include the receipts" },
    { ts: third, user: OWNER, text: "and send it to the accountant" },
  ]);
  const before = gatewayFor(t, { dataDir, hold: true });
  await before.catchUp(NOW - HOUR);

  void before.gateway
    .handleSlackMessage(inIssue(first, "start the report"), "TTEST")
    .catch(() => {});
  await until(() => before.prompts.length === 1, "the first turn started");
  for (const [at, text] of [
    [second, "include the receipts"],
    [third, "and send it to the accountant"],
  ] as const) {
    void before.gateway.handleSlackMessage(inIssue(at, text), "TTEST").catch(() => {});
  }
  await until(() => before.waiting().length === 2, "two messages wait");

  // The first turn ends, and the two that waited start as one turn.
  before.release();
  await until(() => before.prompts.length === 2, "the joined turn started");
  assert.equal(mentioning(before.prompts.slice(1), "include the receipts"), 1);
  assert.equal(mentioning(before.prompts.slice(1), "and send it to the accountant"), 1);
  assert.deepEqual(before.unsettled(), []);

  // The worker ends while that turn runs. The next one sends the recorded turn again, and
  // reads neither of its messages from Slack as well.
  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  assert.equal(after.gateway.status().unsettledMessagesAtBoot, 0);
  await after.catchUp(NOW);
  await until(() => after.prompts.length === 1, "the joined turn was sent again");
  await after.gateway.settled();
  await after.catchUp(NOW + MINUTE);
  await after.gateway.settled();
  assert.equal(after.prompts.length, 1);
  assert.equal(mentioning(after.prompts, "include the receipts"), 1);
  assert.equal(mentioning(after.prompts, "and send it to the accountant"), 1);
});

test("the messages of a redirected turn are held until the turn that takes them over is on record", async (t) => {
  // A redirect stops the owner's run and puts its messages back among the waiting, for the next
  // turn of the conversation. They are held again with their request, so a worker that ends
  // before that turn is on record leaves them for the next worker, instead of seen and nowhere
  // else.
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const [first, second] = [10, 9].map((minutes) => ts(NOW - minutes * MINUTE));
  assert.ok(first && second);
  slack.add("CISSUE", { name: "leon-711" }, [
    { ts: first, user: OWNER, text: "add my classes to todoist" },
    { ts: second, user: OWNER, text: "actually only the monday ones" },
  ]);
  const before = gatewayFor(t, { dataDir });
  await before.catchUp(NOW - HOUR);
  // Both were received, and the joined turn that was stopped settled them when it started.
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  for (const at of [first, second]) {
    db.prepare("INSERT INTO seen_messages(message_key, seen_at) VALUES (?, ?)").run(
      `CISSUE:${at}`,
      Math.floor(NOW / 1000),
    );
  }
  db.close();

  const internals = before.gateway as unknown as {
    redirectTurn(turnId: string, request: Record<string, unknown>): void;
  };
  internals.redirectTurn("CISSUE:top:stopped", {
    convKey: "CISSUE:top",
    turnContext: {
      platform: "slack",
      user_id: OWNER,
      scope_id: "TTEST",
      chat_id: "CISSUE",
      channel_name: "leon-711",
      message_id: second,
      is_dm: false,
      is_issue_channel: true,
      is_agent_report: false,
    },
    event: { text: "actually only the monday ones" },
    initialFiles: [],
    autolinearPrefix: "",
    replyFlat: true,
    reportRoute: "existing",
    trackReaction: true,
    earlier: [{ ts: first, text: "add my classes to todoist", trackReaction: true }],
    received: [`CISSUE:${first}`, `CISSUE:${second}`],
  });
  assert.deepEqual(before.unsettled(), [`CISSUE:${first}`, `CISSUE:${second}`]);

  // The worker ends here, before the turn that takes them over starts.
  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  assert.equal(after.gateway.status().unsettledMessagesAtBoot, 2);
  assert.deepEqual(after.seen(), [`CISSUE:${first}`, `CISSUE:${second}`]);
  await after.catchUp(NOW);
  await until(() => after.prompts.length >= 1, "the next worker answered them");
  await after.gateway.settled();
  await after.catchUp(NOW + MINUTE);
  await after.gateway.settled();
  assert.equal(mentioning(after.prompts, "add my classes to todoist"), 1);
  assert.equal(mentioning(after.prompts, "actually only the monday ones"), 1);
  assert.deepEqual(after.unsettled(), []);
});

test("a message the worker was still working out when it ended is read again", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const sent = ts(NOW - 10 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [{ ts: sent, user: OWNER, text: "draft the reply" }]);
  const before = gatewayFor(t, { dataDir });
  await before.catchUp(NOW - HOUR);

  // Slack does not answer the gateway's own call, so the message gets no further than that.
  slack.hangOn("reactions.add");
  const handling = before.gateway
    .handleSlackMessage(dm(sent, "draft the reply"), "TTEST")
    .catch(() => {});
  await until(() => slack.calls.includes("reactions.add"), "the handler reached Slack");
  assert.deepEqual(before.unsettled(), [`DOWNER:${sent}`]);
  assert.deepEqual(before.prompts, []);
  slack.hangOn("");

  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.equal(after.prompts.length, 1);
  assert.match(after.prompts[0] ?? "", /draft the reply/);
  assert.deepEqual(after.unsettled(), []);

  before.gateway.stop();
  slack.letGo();
  await handling;
  assert.deepEqual(before.prompts, []);
});

test("a held message more than two hours old is listed for the owner, not acted on", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const sent = ts(NOW - 3 * HOUR);
  slack.add("DOWNER", { is_im: true }, [{ ts: sent, user: OWNER, text: "cancel the order" }]);
  const before = gatewayFor(t, { dataDir });
  await before.catchUp(NOW - 5 * HOUR);
  slack.hangOn("reactions.add");
  const handling = before.gateway
    .handleSlackMessage(dm(sent, "cancel the order"), "TTEST")
    .catch(() => {});
  await until(() => slack.calls.includes("reactions.add"), "the handler reached Slack");
  slack.hangOn("");
  // Reads went on for hours while it was stuck.
  await before.catchUp(NOW - HOUR);

  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.deepEqual(after.prompts, []);
  const notices = slack.posts.filter((post) => post.text.includes(MISSED_NOTICE_OPENING));
  assert.equal(notices.length, 1);
  assert.match(notices[0]?.text ?? "", /“cancel the order”/);
  // Listed once: it is recorded again, and a later read leaves it alone.
  assert.deepEqual(after.seen(), [`DOWNER:${sent}`]);
  await after.catchUp(NOW + MINUTE);
  assert.equal(slack.posts.filter((post) => post.text.includes(MISSED_NOTICE_OPENING)).length, 1);

  before.gateway.stop();
  slack.letGo();
  await handling;
});

test("a worker that is stopping starts no turn, and the next worker reads what waited", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  slack.add("CISSUE", { name: "leon-702" }, [
    { ts: first, user: OWNER, text: "what is on today?" },
    { ts: second, user: OWNER, text: "and what about tomorrow?" },
  ]);
  const before = gatewayFor(t, { dataDir, hold: true });
  await before.catchUp(NOW - HOUR);
  const one = before.gateway
    .handleSlackMessage(inIssue(first, "what is on today?"), "TTEST")
    .catch(() => {});
  await until(() => before.prompts.length === 1, "the first turn started");
  let failure: unknown;
  const two = before.gateway
    .handleSlackMessage(inIssue(second, "and what about tomorrow?"), "TTEST")
    .catch((err: unknown) => {
      failure = err;
    });
  await until(() => before.waiting().length === 1, "the second message waits");

  before.gateway.stop();
  before.release();
  await Promise.race([Promise.all([one, two]), delay(2_000)]);
  assert.equal(failure, undefined);
  assert.equal(before.prompts.length, 1);

  const after = gatewayFor(t, { dataDir });
  assert.deepEqual(after.unsettled(), [`CISSUE:${second}`]);
  after.gateway.start();
  await after.catchUp(NOW);
  await until(() => mentioning(after.prompts, "and what about tomorrow?") === 1, "it was read");
  await after.gateway.settled();
  await after.catchUp(NOW + MINUTE);
  await after.gateway.settled();
  assert.equal(mentioning(after.prompts, "and what about tomorrow?"), 1);
});

test("a message whose handling failed before its turn started is left for the next worker", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const sent = ts(NOW - 10 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [{ ts: sent, user: OWNER, text: "!orca status" }]);
  const before = gatewayFor(t, {
    dataDir,
    hooks: {
      onOrcaCommand: async () => {
        throw new Error("the bridge is down");
      },
    },
  });
  await before.catchUp(NOW - HOUR);
  await assert.rejects(
    before.gateway.handleSlackMessage(dm(sent, "!orca status"), "TTEST"),
    /the bridge is down/,
  );
  assert.deepEqual(before.unsettled(), [`DOWNER:${sent}`]);

  const asked: string[] = [];
  const after = gatewayFor(t, {
    dataDir,
    hooks: {
      onOrcaCommand: async ({ rawArgs }) => {
        asked.push(rawArgs);
        return "all quiet";
      },
    },
  });
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.deepEqual(asked, ["status"]);
  assert.ok(slack.posts.some((post) => post.text === "all quiet"));
  assert.deepEqual(after.unsettled(), []);
});

test("a second delivery of a message that waits does not let it go", async (t) => {
  slackWorkspace(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  const g = gatewayFor(t, { hold: true });
  void g.gateway.handleSlackMessage(inIssue(first, "what is on today?"), "TTEST").catch(() => {});
  await until(() => g.prompts.length === 1, "the first turn started");
  void g.gateway
    .handleSlackMessage(inIssue(second, "and what about tomorrow?"), "TTEST")
    .catch(() => {});
  await until(() => g.waiting().length === 1, "the second message waits");

  // Slack delivers it again, later than the gateway remembers a delivery in memory.
  const clock = Date.now;
  t.mock.method(Date, "now", () => clock() + 3 * MINUTE);
  await g.gateway.handleSlackMessage(inIssue(second, "and what about tomorrow?"), "TTEST");
  assert.deepEqual(g.unsettled(), [`CISSUE:${second}`]);
  assert.equal(g.prompts.length, 1);
});

test("a message the gateway let go, and one whose turn has ended, are not read again", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const ignored = ts(NOW - 12 * MINUTE);
  const answered = ts(NOW - 10 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [
    { ts: ignored, user: "USTRANGER", text: "not someone the gateway answers" },
    { ts: answered, user: OWNER, text: "remind me at five" },
  ]);
  const before = gatewayFor(t, { dataDir });
  await before.catchUp(NOW - HOUR);
  await before.gateway.handleSlackMessage(
    { ...dm(ignored, "not someone the gateway answers"), user: "USTRANGER" },
    "TTEST",
  );
  await before.gateway.handleSlackMessage(dm(answered, "remind me at five"), "TTEST");
  await before.gateway.settled();
  assert.equal(before.prompts.length, 1);
  assert.deepEqual(before.unsettled(), []);
  before.gateway.stop();

  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  assert.equal(after.gateway.status().unsettledMessagesAtBoot, 0);
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.deepEqual(after.prompts, []);
});

test("a message that arrives as the worker stops is on record with its event, and the next worker answers it once", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const sent = ts(NOW - 10 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [{ ts: sent, user: OWNER, text: "draft the reply" }]);
  const before = gatewayFor(t, { dataDir });
  await before.catchUp(NOW - HOUR);

  slack.hangOn("auth.test");
  let failure: unknown;
  const handling = before.gateway
    .handleSlackMessage(dm(sent, "draft the reply"), "TTEST")
    .catch((err: unknown) => {
      failure = err;
    });
  await until(() => slack.calls.includes("auth.test"), "the handler reached Slack");
  before.gateway.stop();
  slack.letGo();
  await handling;
  assert.equal(failure, undefined);

  // The message was received before the handler asked Slack anything: seen, and held with the
  // event Slack sent.
  assert.deepEqual(before.seen(), [`DOWNER:${sent}`]);
  assert.deepEqual(before.unsettled(), [`DOWNER:${sent}`]);
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
  const held = db.prepare("SELECT event FROM unsettled_messages").all() as { event: string }[];
  db.close();
  assert.equal((JSON.parse(held[0]?.event ?? "null") as { text?: string }).text, "draft the reply");

  // The next worker handles it from that record, and the read of the history that returns it as
  // well finds it seen.
  const after = gatewayFor(t, { dataDir });
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  await after.catchUp(NOW + 30 * MINUTE);
  await after.gateway.settled();
  assert.equal(mentioning(after.prompts, "draft the reply"), 1);
  assert.deepEqual(after.unsettled(), []);
});

test("a message let go after the worker stopped stays held, and nothing fails on the closed database", async (t) => {
  const slack = slackWorkspace(t);
  const dataDir = sharedDir(t);
  const sent = ts(NOW - 10 * MINUTE);
  slack.add("DOWNER", { is_im: true }, [{ ts: sent, user: OWNER, text: "!orca status" }]);
  let answer = () => {};
  const before = gatewayFor(t, {
    dataDir,
    hooks: {
      // The command is still running when the worker stops, and says nothing in the end.
      onOrcaCommand: () =>
        new Promise<null>((resolve) => {
          answer = () => resolve(null);
        }),
    },
  });
  await before.catchUp(NOW - HOUR);
  let failure: unknown;
  const handling = before.gateway
    .handleSlackMessage(dm(sent, "!orca status"), "TTEST")
    .catch((err: unknown) => {
      failure = err;
    });
  await until(() => before.unsettled().length === 1, "the command was received");
  before.gateway.stop();
  answer();
  await handling;
  assert.equal(failure, undefined);

  const asked: string[] = [];
  const after = gatewayFor(t, {
    dataDir,
    hooks: {
      onOrcaCommand: async ({ rawArgs }) => {
        asked.push(rawArgs);
        return "all quiet";
      },
    },
  });
  assert.deepEqual(after.unsettled(), [`DOWNER:${sent}`]);
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.deepEqual(asked, ["status"]);
});
