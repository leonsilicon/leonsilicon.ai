import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { API, config, OWNER } from "#fixtures";
import {
  CATCH_UP,
  findMissedMessages,
  lasting,
  MISSED_NOTICE_OPENING,
  missedNotice,
} from "#slack-catch-up";
import type { SlackApiResponse } from "#slack-client";
import { SlackGateway } from "#slack-gateway";
import { NOTICE_OPENINGS } from "#turn-failures";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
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
    /** The earliest time the last read of a history asked for, in seconds. */
    oldest: () => lastOldest,
  };
}

function gatewayFor(t: TestContext) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-catch-up-test-"));
  const prompts: string[] = [];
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
    hooks: {},
    timing: { runPollMs: 15, runEventGraceMs: 5, followTickMs: 15, startupProbesMs: [] },
  });
  t.after(() => {
    gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const seen = (): string[] => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return (
        db.prepare("SELECT message_key FROM seen_messages ORDER BY message_key").all() as {
          message_key: string;
        }[]
      ).map((row) => row.message_key);
    } finally {
      db.close();
    }
  };
  const catchUp = (now: number) => gateway.catchUp({ now, urgent: true, pause: async () => {} });
  return { gateway, prompts, seen, catchUp };
}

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
    /• <#C1>, <!date\^\d+\^\{date_short_pretty\} at \{time\}\|2026-12-07 13:00 UTC>: “one two”/,
  );
  assert.match(
    notice,
    /• <#C2>.*“\(no text\)”\n• and 3 more\nSend again any you still want me to handle\.$/,
  );
});
