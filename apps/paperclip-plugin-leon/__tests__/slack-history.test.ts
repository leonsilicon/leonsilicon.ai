import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { API, config, OWNER } from "#fixtures";
import type { SlackApiResponse } from "#slack-client";
import { SlackGateway } from "#slack-gateway";
import { HISTORY, historyBlock, historyEntry, readHistory } from "#slack-history";

const where = {
  scope: "channel" as const,
  channel: "C1",
  before: "1797289079.472599",
  ownerUserId: OWNER,
  selfUserId: "UBOT",
};

test("historyEntry names the owner, the agent and others, and leaves out joins", () => {
  assert.deepEqual(historyEntry({ ts: "1.1", user: OWNER, text: " hi " }, where), {
    ts: "1.1",
    who: `Leon <@${OWNER}>`,
    text: "hi",
  });
  assert.equal(historyEntry({ ts: "1.2", user: "UBOT", text: "x" }, where)?.who, "you (Paperclip)");
  assert.equal(
    historyEntry(
      { ts: "1.3", bot_id: "B9", subtype: "bot_message", username: "Autolinear", text: "x" },
      where,
    )?.who,
    "Autolinear",
  );
  assert.equal(
    historyEntry({ ts: "1.4", user: "U7", subtype: "channel_join", text: "joined" }, where),
    null,
  );
  assert.equal(historyEntry({ ts: "1.5", user: "U7", text: "" }, where), null);
  assert.equal(
    historyEntry({ ts: "1.6", user: "U7", text: "", files: [{}, {}] }, where)?.text,
    "[2 files attached]",
  );
  const long = historyEntry({ ts: "1.7", user: "U7", text: "a".repeat(5000) }, where);
  assert.ok(long && long.text.length < HISTORY.maxMessageChars + 20 && long.text.endsWith("[cut]"));
});

test("readHistory reads the channel before the turn's message, oldest first", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<SlackApiResponse> => {
    calls.push({ method, params });
    // Newest first, as Slack gives it, with the turn's own message and a later one mixed in.
    return {
      ok: true,
      messages: [
        { ts: "1797289080.000001", user: OWNER, text: "later" },
        { ts: "1797289079.472599", user: OWNER, text: "own" },
        { ts: "1797289079.472598", user: "UBOT", text: "Both get [ɾ], writer and rider" },
        { ts: "1797289000.000000", user: OWNER, text: "tapping?" },
      ],
    };
  };
  const got = await readHistory(call, { ...where, now: 1797289100_000 });
  assert.deepEqual(
    got.map((message) => message.text),
    ["tapping?", "Both get [ɾ], writer and rider"],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "conversations.history");
  assert.equal(calls[0]?.params.latest, where.before);
  assert.equal(calls[0]?.params.inclusive, false);
  assert.equal(
    calls[0]?.params.oldest,
    ((1797289100_000 - HISTORY.channelLookBackMs) / 1000).toFixed(6),
  );
});

test("readHistory reads a thread's replies page by page and keeps the newest", async () => {
  const replies = Array.from({ length: 30 }, (_, i) => ({
    ts: `1000.${String(i + 1).padStart(6, "0")}`,
    user: i % 2 ? "UBOT" : OWNER,
    text: `m${i + 1}`,
  }));
  const pages: string[] = [];
  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<SlackApiResponse> => {
    assert.equal(method, "conversations.replies");
    assert.equal(params.ts, "1000.000001");
    pages.push(typeof params.cursor === "string" ? params.cursor : "");
    const start = params.cursor ? 15 : 0;
    return {
      ok: true,
      messages: replies.slice(start, start + 15),
      has_more: !params.cursor,
      response_metadata: { next_cursor: params.cursor ? "" : "page2" },
    };
  };
  const got = await readHistory(call, {
    ...where,
    scope: "thread",
    thread: "1000.000001",
    before: "1000.000031",
  });
  assert.deepEqual(pages, ["", "page2"]);
  assert.equal(got.length, HISTORY.maxMessages);
  assert.equal(got[0]?.text, "m11");
  assert.equal(got.at(-1)?.text, "m30");
});

test("readHistory gives nothing when Slack refuses", async () => {
  const got = await readHistory(async () => ({ ok: false, error: "not_in_channel" }), where);
  assert.deepEqual(got, []);
});

test("historyBlock keeps the newest messages that fit and says how many are left out", () => {
  const messages = Array.from({ length: 10 }, (_, i) => ({
    ts: `1797289000.00000${i}`,
    who: "Leon",
    text: `message ${i} ${"x".repeat(80)}`,
  }));
  const all = historyBlock(messages, 100_000);
  assert.ok(all?.includes("message 0") && all.includes("message 9"));
  assert.ok(!all?.includes("left out"));
  const some = historyBlock(messages, 700);
  assert.ok(some && some.length <= 700, `block of ${some?.length}`);
  assert.ok(some.includes("message 9") && !some.includes("message 0"));
  assert.match(some, /\(\d+ older messages? left out\)/);
  assert.equal(historyBlock(messages, 50), null);
  assert.equal(historyBlock([], 10_000), null);
  // Never more than its own limit, however much room the prompt has.
  const big = Array.from({ length: 20 }, (_, i) => ({
    ts: `1.${i}`,
    who: "Leon",
    text: "y".repeat(1000),
  }));
  assert.ok((historyBlock(big, 100_000)?.length ?? 0) <= HISTORY.maxChars);
});

/**
 * A gateway whose Slack serves each channel's top-level messages (`history`) and each thread's
 * (`replies`, by thread ts); returns the prompts it sent to Paperclip and the reads Slack got.
 */
function harness(
  t: TestContext,
  opts: {
    disabled?: string[];
    history: Record<string, unknown>[];
    replies?: Record<string, Record<string, unknown>[]>;
  },
) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-history-test-"));
  const base = config(dataDir);
  const cfg = config(dataDir, {
    disabledFeatures: new Set([...base.disabledFeatures, ...(opts.disabled ?? [])]),
  });
  const sent: string[] = [];
  const reads: { method: string; params: URLSearchParams }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = new URL(input);
    if (url.origin === API) return Response.json({ error: "unexpected" }, { status: 500 });
    const method = url.pathname.replace("/api/", "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    if (method === "conversations.info") {
      const id = url.searchParams.get("channel") ?? "";
      return Response.json({
        ok: true,
        channel: id.startsWith("D") ? { id, name: "dm", is_im: true } : { id, name: "general" },
      });
    }
    if (method === "conversations.history") {
      reads.push({ method, params: url.searchParams });
      return Response.json({ ok: true, messages: opts.history });
    }
    if (method === "conversations.replies") {
      reads.push({ method, params: url.searchParams });
      const thread = url.searchParams.get("ts") ?? "";
      return Response.json({ ok: true, messages: opts.replies?.[thread] ?? [] });
    }
    return Response.json({ ok: true, ts: "900.000001" });
  });
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        create: async () => ({ sessionId: "s-1" }),
        list: async () => [],
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent?: (event: AgentSessionEvent) => void },
        ) {
          sent.push(options.prompt);
          setImmediate(() =>
            options.onEvent?.({
              sessionId,
              seq: 0,
              eventType: "done",
              stream: "system",
              message: "Done.",
              payload: null,
              runId: "11111111-1111-4111-8111-000000000301",
            }),
          );
          return { runId: "11111111-1111-4111-8111-000000000301" };
        },
      },
    },
  } as unknown as PluginContext;
  const gateway = new SlackGateway({
    ctx,
    config: cfg,
    hooks: {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
    },
  });
  t.after(() => {
    gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  /** The owner's message: in the DM unless a channel is named, in a thread when one is named. */
  const ask = async (
    ts: string,
    text: string,
    where: { channel?: string; thread?: string } = {},
  ) => {
    const channel = where.channel ?? "DOWNER";
    await gateway.handleSlackMessage(
      {
        type: "message",
        channel,
        channel_type: channel.startsWith("D") ? "im" : "channel",
        ts,
        user: OWNER,
        text,
        ...(where.thread && { thread_ts: where.thread }),
      },
      "TTEST",
    );
    for (let step = 0; step < 200 && !sent.length; step++) {
      await gateway.settled();
      await delay(5);
    }
  };
  return { sent, reads, ask };
}

const now = (): string => `${Math.floor(Date.now() / 1000)}.000100`;
const ago = (own: string, seconds: number): string =>
  `${Number(own.split(".")[0]) - seconds}.000001`;

test("a direct message's prompt carries the earlier messages and the replies in their threads", async (t) => {
  const own = now();
  const asked = ago(own, 60);
  const h = harness(t, {
    // In a direct message every answer is in the thread of the message it answers.
    history: [
      { ts: asked, thread_ts: asked, reply_count: 1, user: OWNER, text: "is tapping right?" },
    ],
    replies: {
      [asked]: [
        { ts: asked, thread_ts: asked, user: OWNER, text: "is tapping right?" },
        {
          ts: ago(own, 10),
          thread_ts: asked,
          user: "UBOT",
          text: "Tapping: writer and rider both get [ɾ].",
        },
      ],
    },
  });
  await h.ask(own, "explain why order matters (e.g. for writer)");
  assert.equal(h.sent.length, 1);
  const prompt = h.sent[0] ?? "";
  const history = prompt.indexOf("Earlier messages of this Slack conversation");
  const question = prompt.indexOf("is tapping right?");
  const answered = prompt.indexOf("↳ you (Paperclip): Tapping: writer and rider");
  const message = prompt.lastIndexOf("explain why order matters");
  assert.ok(
    history >= 0 && history < question && question < answered && answered < message,
    prompt,
  );
  assert.equal(prompt.indexOf("is tapping right?"), prompt.lastIndexOf("is tapping right?"));
  assert.ok(prompt.lastIndexOf("---") < message && prompt.lastIndexOf("---") > answered);
  assert.deepEqual(
    h.reads.map((read) => [read.method, read.params.get("latest")]),
    [
      ["conversations.history", own],
      ["conversations.replies", own],
    ],
  );
});

test("a flat channel conversation reads the channel's top-level messages only", async (t) => {
  const own = now();
  const h = harness(t, {
    history: [{ ts: ago(own, 5), user: "UBOT", text: "Both get [ɾ]." }],
  });
  await h.ask(own, "why does order matter?", { channel: "C1" });
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0]?.includes("you (Paperclip): Both get [ɾ]."), h.sent[0]);
  assert.deepEqual(
    h.reads.map((read) => read.method),
    ["conversations.history"],
  );
});

test("a message in a thread reads that thread only", async (t) => {
  const own = now();
  const root = ago(own, 100);
  const h = harness(t, {
    history: [{ ts: ago(own, 50), user: "U7", text: "another conversation" }],
    replies: {
      [root]: [
        { ts: root, thread_ts: root, user: OWNER, text: "thread start" },
        { ts: ago(own, 20), thread_ts: root, user: "UBOT", text: "thread answer" },
      ],
    },
  });
  await h.ask(own, "and then?", { channel: "C1", thread: root });
  const prompt = h.sent[0] ?? "";
  assert.ok(prompt.includes("thread start") && prompt.includes("thread answer"), prompt);
  assert.ok(!prompt.includes("another conversation"));
  assert.deepEqual(
    h.reads.map((read) => [read.method, read.params.get("ts")]),
    [["conversations.replies", root]],
  );
});

test("history takes only the room left in the prompt's budget", async (t) => {
  const own = now();
  const h = harness(t, {
    history: Array.from({ length: 20 }, (_, i) => ({
      ts: ago(own, 100 - i),
      user: OWNER,
      text: `earlier ${i} ${"z".repeat(900)}`,
    })),
  });
  const long = `the new message ${"q".repeat(8_000)} end of it`;
  await h.ask(own, long);
  const prompt = h.sent[0] ?? "";
  assert.ok(prompt.length <= 11_000, `prompt of ${prompt.length}`);
  assert.ok(prompt.includes(long));
  // The newest earlier message fits, the oldest does not.
  assert.ok(
    prompt.includes("earlier 19 ") && !prompt.includes("earlier 0 "),
    prompt.slice(0, 3000),
  );
  assert.ok(!prompt.includes("more than reaches you here"));
});

test("with slack_history off, Slack's history is not read for the prompt", async (t) => {
  const h = harness(t, {
    disabled: ["slack_history"],
    history: [{ ts: "1.000001", user: OWNER, text: "earlier" }],
  });
  await h.ask(now(), "hello");
  assert.equal(h.sent.length, 1);
  assert.ok(!h.sent[0]?.includes("Earlier messages"));
  assert.equal(h.reads.length, 0);
});
