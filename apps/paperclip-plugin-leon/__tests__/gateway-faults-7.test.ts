/**
 * Tests a seventh round of planted faults called for: each takes out one guard of the held
 * messages, the lists and the replies the gateway keeps on record, and shows what the guard
 * keeps from happening. The title of each test says what must hold.
 *
 * The harness (`world`, `worker`, `gate`, ...) is a copy of the one in gateway-review-5.test.ts.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID } from "#constants";
import { API, config, OWNER } from "#fixtures";
import {
  joinTurns,
  SlackGateway,
  type SlackGatewayHooks,
  type SlackGatewayTiming,
  type SlackTurnRequest,
} from "#slack-gateway";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;

const caller = new AsyncLocalStorage<{ dead: boolean }>();
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface Posted {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  /** On a thread's first message: the `ts` of its newest reply, as Slack returns it. */
  latest_reply?: string;
}

interface StoredRun {
  id: string;
  status: string;
  error?: string;
  createdAt?: string;
  finishedAt?: string;
  resultJson?: { summary?: string };
  contextSnapshot?: { taskKey: string; wakeReason: string };
}

/** Calls held back until the test lets them go. */
interface Gate {
  /** How many calls wait at the gate now. */
  waiting: () => number;
  /** Let the waiting calls go, and every later one through. */
  open: () => void;
}

/** Slack and Paperclip's REST API as every worker of one test sees them. */
function world(t: TestContext) {
  const conversations = new Map<string, { info: Record<string, unknown>; messages: Posted[] }>();
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const runs = new Map<string, StoredRun>();
  const cancels: string[] = [];
  /** The reactions on each message, by `channel:ts`. */
  const reactions = new Map<string, Set<string>>();
  const state = {
    /** Paperclip's answer to a request to stop a run; null refuses it. */
    cancel: (_runId: string): StoredRun | null => null,
    /** Slack's answer to a call it does not take, e.g. `{ ok: false, error: "is_archived" }`. */
    refuse: (_method: string, _body: Record<string, unknown>): Record<string, unknown> | null =>
      null,
    /** A call Slack takes whose answer never reaches the worker: the connection drops first. */
    lost: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** Slack shows what the bot posted in the conversation's history, at the time it took it. */
    keepPosts: false,
    /** A call that never reaches Slack: the connection drops first, and Slack has nothing. */
    dropped: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** A read of a conversation's history or of a thread that Slack does not answer. */
    unreadable: (_method: string, _channel?: string): boolean => false,
    /** What Slack says to a read it does not answer. */
    unreadableAs: "internal_error",
    /** A request Paperclip's REST API does not answer (it answers 503). */
    apiDown: (_what: string): boolean => false,
    /** Whether Slack does not say who the bot is, asked each time it is asked. */
    anonymous: (): boolean => false,
  };
  /** The messages Slack took, as `[channel, text]`. */
  const taken: [string, string][] = [];
  const gates: {
    match: (what: string, body: Record<string, unknown>) => boolean;
    opened: boolean;
    waiting: number;
    let: Promise<void>;
  }[] = [];
  const pass = async (what: string, body: Record<string, unknown>): Promise<void> => {
    for (const one of gates) {
      if (one.opened || !one.match(what, body)) continue;
      one.waiting++;
      await one.let;
      one.waiting--;
    }
  };
  // Each post gets a `ts` of its own, as in Slack, also when two are taken in one millisecond.
  let lastMicros = 0;
  const take = (body: Record<string, unknown>): string => {
    taken.push([String(body.channel), String(body.text)]);
    lastMicros = Math.max(lastMicros + 1, Math.round(Date.now() * 1000));
    const at = `${Math.floor(lastMicros / 1_000_000)}.${String(lastMicros % 1_000_000).padStart(6, "0")}`;
    if (state.keepPosts) {
      conversations.get(String(body.channel))?.messages.push({
        ts: at,
        user: "UBOT",
        text: String(body.text),
        ...(typeof body.thread_ts === "string" && { thread_ts: body.thread_ts }),
      });
    }
    return at;
  };

  const answer = async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin === API) {
      const what = `${init?.method ?? "GET"} ${url.pathname}`;
      await pass(what, {});
      if (state.apiDown(what)) return Response.json({ error: "unavailable" }, { status: 503 });
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        const run = state.cancel(cancel[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "conflict" }, { status: 409 });
      }
      // What a run was started with, among its first events. A run here is made up already
      // working, with the context it was started with, and that context is never changed.
      const events = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/events$/);
      if (events) {
        const run = runs.get(events[1] ?? "");
        if (!run) return Response.json({ error: "not found" }, { status: 404 });
        const started = run.contextSnapshot;
        return Response.json(
          started === undefined
            ? []
            : [
                {
                  seq: 15,
                  eventType: "adapter.invoke",
                  payload: {
                    context: { taskKey: started.taskKey, wakeReason: started.wakeReason },
                  },
                },
              ],
        );
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        return Response.json([...runs.values()].reverse());
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    const param = (name: string): string => {
      const sent = body[name];
      const given = typeof sent === "string" || typeof sent === "number" ? String(sent) : "";
      return url.searchParams.get(name) ?? given;
    };
    if (method === "auth.test") {
      if (state.anonymous()) return Response.json({ ok: false, error: "internal_error" });
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    calls.push({ method, body });
    await pass(method, body);
    if (method === "users.conversations") {
      return Response.json({ ok: true, channels: [...conversations.values()].map((c) => c.info) });
    }
    if (method === "conversations.info") {
      const found = conversations.get(param("channel"));
      return Response.json({ ok: true, channel: found?.info ?? { id: param("channel") } });
    }
    if (method === "conversations.history" || method === "conversations.replies") {
      if (state.unreadable(method, param("channel"))) {
        return Response.json({ ok: false, error: state.unreadableAs });
      }
    }
    if (method === "conversations.history") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      const messages = (found?.messages ?? [])
        .filter((m) => Number(m.ts) > oldest && (!m.thread_ts || m.thread_ts === m.ts))
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      // In pages, newest first, as Slack returns them.
      const limit = Number(param("limit")) || 100;
      const from = Number(param("cursor")) || 0;
      const more = from + limit < messages.length;
      return Response.json({
        ok: true,
        messages: messages.slice(from, from + limit),
        has_more: more,
        ...(more && { response_metadata: { next_cursor: String(from + limit) } }),
      });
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
    const refused = state.refuse(method, body);
    if (refused) return Response.json(refused);
    if (state.dropped(method, body)) throw new TypeError("fetch failed");
    if (method === "chat.postMessage") {
      const at = take(body);
      // Slack has the message. Whether the worker hears of it is another matter.
      if (state.lost(method, body)) throw new TypeError("fetch failed");
      return Response.json({ ok: true, ts: at });
    }
    if (method === "chat.update") {
      const message = conversations
        .get(String(body.channel))
        ?.messages.find((one) => one.ts === body.ts);
      if (message) message.text = String(body.text);
      return Response.json({ ok: true, ts: body.ts });
    }
    if (method === "reactions.add" || method === "reactions.remove") {
      const key = `${String(body.channel)}:${String(body.timestamp)}`;
      const on = reactions.get(key) ?? new Set<string>();
      reactions.set(key, on);
      if (method === "reactions.add") on.add(String(body.name));
      else on.delete(String(body.name));
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true, ts: ts(NOW, calls.length) });
  };
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const from = caller.getStore();
    if (from?.dead) return never<Response>();
    const response = await answer(input, init);
    return from?.dead ? never<Response>() : response;
  });

  return {
    add: (id: string, info: Record<string, unknown>, messages: Posted[] = []) =>
      conversations.set(id, { info: { id, ...info }, messages }),
    calls,
    runs,
    cancels,
    state,
    taken,
    /** The texts Slack took. */
    texts: (): string[] => taken.map(([, text]) => text),
    /** The texts Slack took in one conversation. */
    textsIn: (channel: string): string[] =>
      taken.filter(([where]) => where === channel).map(([, text]) => text),
    /** What Slack shows now of the bot's messages in a conversation, oldest first. */
    shown: (channel: string): string[] =>
      (conversations.get(channel)?.messages ?? [])
        .filter((message) => message.user === "UBOT")
        .toSorted((a, b) => Number(a.ts) - Number(b.ts))
        .map((message) => message.text ?? ""),
    /** The reactions a message carries now. */
    reactions: (channel: string, at: string): string[] =>
      [...(reactions.get(`${channel}:${at}`) ?? [])].toSorted(),
    /** As if `seconds` had passed since Slack took what the bot posted so far. */
    age: (seconds: number): void => {
      for (const { messages } of conversations.values()) {
        for (const message of messages) {
          if (message.user === "UBOT") message.ts = (Number(message.ts) - seconds).toFixed(6);
        }
      }
    },
    /**
     * Hold every call that matches until the gate is opened. `what` is the Slack method, or
     * `GET /api/heartbeat-runs/<id>` and the like for Paperclip's API.
     */
    gate: (match: (what: string, body: Record<string, unknown>) => boolean): Gate => {
      let open = () => {};
      const one = {
        match,
        opened: false,
        waiting: 0,
        let: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      gates.push(one);
      t.after(() => open());
      return {
        waiting: () => one.waiting,
        open: () => {
          one.opened = true;
          open();
        },
      };
    },
  };
}

type Send = (opts: {
  prompt: string;
  emit: (event: Partial<AgentSessionEvent> & { runId: string }) => void;
  context: { taskKey: string; wakeReason: string };
}) => Promise<{ runId: string }>;

/** One worker: a gateway on `dataDir`, with a scripted Paperclip host. */
function worker(
  t: TestContext,
  opts: {
    dataDir: string;
    send: Send;
    apiKey?: string;
    overrides?: Partial<LeonPluginConfig>;
    hooks?: (gateway: () => SlackGateway) => SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
    /** Resolves when Paperclip has opened a session it is asked for. At once when left out. */
    open?: () => Promise<void>;
  },
) {
  const sent: string[] = [];
  const self = { dead: false };
  const logged: string[] = [];
  const say = (message: string) => {
    logged.push(message);
    if (process.env.GATEWAY_SEQUENCE_LOG) console.log(`    [${opts.dataDir.slice(-6)}] ${message}`);
  };
  const ctx = {
    logger: { info: say, warn: say, error: say },
    agents: {
      sessions: {
        async create(_agentId: string, _companyId: string, session: { taskKey: string }) {
          if (self.dead) return never();
          await opts.open?.();
          return self.dead ? never() : { sessionId: `session of ${session.taskKey}` };
        },
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: {
            prompt: string;
            reason: string;
            onEvent?: (event: AgentSessionEvent) => void;
          },
        ) {
          if (self.dead) return never();
          sent.push(options.prompt);
          const started = await opts.send({
            prompt: options.prompt,
            context: {
              taskKey: sessionId.replace(/^session of /, ""),
              wakeReason: options.reason,
            },
            emit: (event) => {
              if (self.dead) return;
              options.onEvent?.({
                sessionId,
                seq: 0,
                eventType: "status",
                stream: "system",
                message: null,
                payload: null,
                ...event,
              } as AgentSessionEvent);
            },
          });
          return self.dead ? never() : started;
        },
      },
    },
  } as unknown as PluginContext;
  const made: { gateway?: SlackGateway } = {};
  const gateway = new SlackGateway({
    ctx,
    config: config(opts.dataDir, { paperclipApiKey: opts.apiKey ?? "", ...opts.overrides }),
    hooks: opts.hooks?.(() => made.gateway as SlackGateway) ?? {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
      clock: () => NOW,
      ...opts.timing,
    },
  });
  made.gateway = gateway;
  const entries = gateway as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["start", "stop", "handleSlackMessage", "followDueTurns", "catchUp"]) {
    const original = entries[name] as (...args: unknown[]) => unknown;
    entries[name] = (...args: unknown[]) => caller.run(self, () => original.apply(gateway, args));
  }
  t.after(() => gateway.stop());
  const read = <Row>(sql: string): Row[] => {
    const db = new DatabaseSync(path.join(opts.dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return db.prepare(sql).all() as Row[];
    } finally {
      db.close();
    }
  };
  return {
    gateway,
    sent,
    logged,
    unsettled: (): string[] =>
      read<{ message_key: string }>(
        "SELECT message_key FROM unsettled_messages ORDER BY message_key",
      ).map((row) => row.message_key),
    turns: () =>
      read<{
        status: string;
        run_id: string | null;
        ts: string;
        delivered: number;
        reply: string | null;
        channel: string;
      }>("SELECT status, run_id, ts, delivered, reply, channel FROM active_turns ORDER BY rowid"),
    catchUp: (now: number) => gateway.catchUp({ now, urgent: true, pause: async () => {} }),
    /** End the worker as a kill does: nothing of it runs again, and nothing more is written. */
    kill: () => {
      self.dead = true;
      const internals = gateway as unknown as {
        stopped: boolean;
        dbClosed: boolean;
        closing: Promise<void> | null;
        db: DatabaseSync;
        timers: Set<ReturnType<typeof setTimeout>>;
        runWaits: Set<(reason: Error, force?: boolean) => void>;
      } & Record<string, ReturnType<typeof setInterval> | null>;
      internals.stopped = true;
      for (const name of [
        "autoJoinTimer",
        "turnsHeartbeatTimer",
        "followTimer",
        "hostProbeTimer",
        "catchUpTimer",
      ]) {
        const timer = internals[name];
        if (timer) clearInterval(timer);
      }
      for (const timer of internals.timers) clearTimeout(timer);
      internals.dbClosed = true;
      internals.db.close();
      internals.closing = Promise.resolve();
      caller.run(self, () => {
        for (const abort of internals.runWaits) abort(new Error("the worker was killed"), true);
      });
    },
  };
}

function recorded<Row>(dataDir: string, sql: string): Row[] {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as Row[];
  } finally {
    db.close();
  }
}

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-review-5-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

/** A top-level message of the owner's in a channel. */
const inChannel = (channel: string, at: string, text: string, thread?: string) => ({
  type: "message",
  channel,
  ts: at,
  user: OWNER,
  text,
  ...(thread && { thread_ts: thread }),
});

/** Waits for a state the sequence must reach, however slow the machine is. */
async function until(holds: () => boolean, what: string): Promise<void> {
  for (let step = 0; step < 4_000 && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

/** A Paperclip that starts a run for each message and has it answer at once. */
const answering =
  (runs: Map<string, StoredRun>, text: (n: number) => string): Send =>
  async ({ emit, context }) => {
    const n = runs.size + 1;
    const runId = `11111111-1111-4111-8111-0000000007${String(n).padStart(2, "0")}`;
    runs.set(runId, {
      id: runId,
      status: "succeeded",
      contextSnapshot: context,
      resultJson: { summary: text(n) },
    });
    setImmediate(() => emit({ runId, eventType: "done", message: text(n) }));
    return { runId };
  };

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";
const NEWEST = "send it to Ana only";

/** Which of the three messages each prompt gave the agent, in the order the prompts were sent. */
const given = (prompts: string[]) =>
  prompts.map((prompt) =>
    [
      prompt.includes(OLDER) ? "older" : "",
      prompt.includes(NEWER) ? "newer" : "",
      prompt.includes(NEWEST) ? "newest" : "",
    ]
      .filter(Boolean)
      .join("+"),
  );

// ── joinTurns ─────────────────────────────────────────────────────────────────────────────────

const joinable = (at: string, text: string, extra: Partial<SlackTurnRequest> = {}) =>
  ({
    convKey: "CISSUE:main",
    turnContext: { message_id: at },
    event: { text },
    initialFiles: [],
    autolinearPrefix: "",
    replyFlat: false,
    reportRoute: "existing",
    trackReaction: false,
    unsettled: [`CISSUE:${at}`],
    ...extra,
  }) as unknown as SlackTurnRequest;

test("joining requests puts the messages in Slack's order, also when an earlier one only comes with the newest request", () => {
  const first = { ts: "100.000001", text: "first", trackReaction: false };
  const joined = joinTurns([
    joinable("200.000001", "newest", { earlier: [first] }),
    joinable("150.000001", "late"),
  ]);
  assert.deepEqual(
    joined.earlier?.map((message) => message.ts),
    ["100.000001", "150.000001"],
  );
});

test("joining requests keeps a message marked as interrupted when another request carries it plain", () => {
  const plain = { ts: "100.000001", text: "first", trackReaction: false };
  const joined = joinTurns([
    joinable("100.000001", "first", { interrupted: true }),
    joinable("200.000001", "newest", { earlier: [plain] }),
  ]);
  assert.equal(joined.earlier?.length, 1);
  assert.equal(joined.earlier?.[0]?.interrupted, true);
});

// ── Held messages: what a message that failed to be taken in holds back, and what it does not ──
// A message whose handling failed is held, and tried again by a timer (`recallAfterMs`). Until
// that timer's last try is past, a newer message of its channel does not go ahead of it
// (`earlierHeld`). Each test gives the timer ten minutes, so only what the gateway does at once
// can make the messages move: Slack does not say who the bot is for the first three asks, which
// fails the first message it is asked for.

type World = ReturnType<typeof world>;

const silentFor = (w: World, asks: number): void => {
  let asked = 0;
  w.state.anonymous = () => asked++ < asks;
};

const SLOW_TIMER = { recallAfterMs: [600_000], clock: () => NOW };

function heldWorker(t: TestContext, w: World, opts: Partial<Parameters<typeof worker>[1]> = {}) {
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, (n) => `Answer ${n}.`),
    timing: SLOW_TIMER,
    ...opts,
  });
  only.gateway.start();
  return only;
}

type Held = ReturnType<typeof heldWorker>;

const arrive = (only: Held, channel: string, at: number, text: string) =>
  only.gateway.handleSlackMessage(inChannel(channel, ts(at), text), "TTEST").catch(() => {});

test("an earlier message that failed to be taken in goes to the agent before a newer one that arrives, without waiting for its timer", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  silentFor(w, 3);
  const only = heldWorker(t, w);
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, OLDER);
  assert.equal(only.unsettled().length, 1, "the earlier message is held");
  await arrive(only, "CISSUE", NOW - MINUTE, NEWER);
  await until(() => only.sent.length >= 2, "both messages reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["older", "newer"]);
});

test("a later message that failed to be taken in does not hold back an earlier one that arrives after it", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  silentFor(w, 3);
  const only = heldWorker(t, w);
  await arrive(only, "CISSUE", NOW - MINUTE, NEWER);
  assert.equal(only.unsettled().length, 1, "the later message is held");
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, OLDER);
  await until(() => only.sent.length >= 1, "the earlier message reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["older"]);
  assert.deepEqual(only.unsettled(), [`CISSUE:${ts(NOW - MINUTE)}`]);
});

test("a held message of one channel does not hold back a message of another channel", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  w.add("COTHER", { name: "leon-712" });
  silentFor(w, 3);
  const only = heldWorker(t, w);
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, OLDER);
  assert.equal(only.unsettled().length, 1, "the message of the first channel is held");
  await arrive(only, "COTHER", NOW - MINUTE, NEWER);
  await until(() => only.sent.length >= 1, "the message of the other channel reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["newer"]);
});

test("a held message more than two hours old does not hold back a newer one", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  silentFor(w, 3);
  const only = heldWorker(t, w);
  await arrive(only, "CISSUE", NOW - 3 * HOUR, OLDER);
  assert.equal(only.unsettled().length, 1, "the old message is held");
  await arrive(only, "CISSUE", NOW - MINUTE, NEWER);
  await until(() => only.sent.length >= 1, "the newer message reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["newer"]);
});

test("a held message whose quick tries are all past does not hold back a newer one", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // The earlier message fails when it is first taken in, and again when it is taken up before the
  // newer one. It has no timer left to be tried by.
  silentFor(w, 6);
  const only = heldWorker(t, w, { timing: { recallAfterMs: [], clock: () => NOW } });
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, OLDER);
  await arrive(only, "CISSUE", NOW - MINUTE, NEWER);
  await until(() => only.sent.length >= 1, "the newer message reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["newer"]);
  assert.deepEqual(only.unsettled(), [`CISSUE:${ts(NOW - 2 * MINUTE)}`]);
});

test("with `slack_lost_turns` switched off a message held back behind an earlier one is still handled by the worker that held it back", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // The earlier message fails when it is taken in, and again when it is taken up before the newer
  // one, so that the newer one is held back behind it.
  silentFor(w, 6);
  const dataDir = sharedDir(t);
  const only = heldWorker(t, w, {
    dataDir,
    timing: { recallAfterMs: [2_500, 2_500], clock: () => NOW },
    overrides: {
      disabledFeatures: new Set([...config(dataDir).disabledFeatures, "slack_lost_turns"]),
    },
  });
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, OLDER);
  await arrive(only, "CISSUE", NOW - MINUTE, NEWER);
  await until(() => only.sent.length >= 2, "both messages reached the agent");
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["older", "newer"]);
});

test("a worker that has been stopped takes a message it receives without a word and records nothing", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  const dataDir = sharedDir(t);
  const only = heldWorker(t, w, { dataDir });
  // Stopping, with its database still open for what is in hand.
  const stopping = only.gateway.stop();
  await assert.doesNotReject(
    only.gateway.handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST"),
  );
  await stopping;
  assert.equal(only.sent.length, 0);
  assert.deepEqual(
    recorded(
      dataDir,
      "SELECT message_key FROM unsettled_messages UNION SELECT message_key FROM seen_messages",
    ),
    [],
  );
});

test("a message another worker handled that is delivered again is not held, and not handled a second time", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  const dataDir = sharedDir(t);
  const send = answering(w.runs, (n) => `Answer ${n}.`);
  const first = heldWorker(t, w, { dataDir, send });
  await arrive(first, "CISSUE", NOW - MINUTE, OLDER);
  await until(
    () => first.turns().every((turn) => turn.status === "done") && first.turns().length === 1,
    "the first worker answered",
  );
  await first.gateway.stop();

  // The next worker is sent the same event again, as Slack does when it saw no acknowledgement.
  const next = heldWorker(t, w, { dataDir, send });
  await arrive(next, "CISSUE", NOW - MINUTE, OLDER);
  assert.deepEqual(next.unsettled(), [], "the second delivery is not held");
  await next.catchUp(NOW);
  await next.gateway.settled();
  assert.equal(next.sent.length, 0);
});

test("held messages that arrived in reverse order are taken up oldest first when a newer message arrives", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // Two messages fail on their own, the later one first. The third finds Slack answering.
  silentFor(w, 6);
  const only = heldWorker(t, w);
  await arrive(only, "CISSUE", NOW - 2 * MINUTE, NEWER);
  await arrive(only, "CISSUE", NOW - 3 * MINUTE, OLDER);
  assert.equal(only.unsettled().length, 2, "both messages are held");
  await arrive(only, "CISSUE", NOW - MINUTE, NEWEST);
  await until(() => only.sent.length >= 1, "the messages reached the agent");
  await only.gateway.settled();
  assert.equal(given(only.sent)[0], "older");
});

// ── A reply moved to the owner's DM, when Slack cannot say whether it is there ────────────────
// A reply Slack will never take in its channel is posted in the owner's DM, part by part. A worker
// killed as Slack took it leaves `dm_began_at`, and the next one asks Slack about each part before
// it posts it. Slack's history of the DM is not readable for these tests, so Slack cannot say.

async function replyInTheDmOfAWorkerThatWasKilled(t: TestContext) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  w.add("DOWNER", { is_im: true });
  const reply = "The room is booked for Friday.";
  const send = answering(w.runs, () => reply);
  const timing = { followTickMs: 3_600_000 };
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE"
      ? { ok: false, error: "not_in_channel" }
      : null;
  const before = worker(t, { dataDir, apiKey: "board-key", send, timing });
  w.state.lost = (method, body) => {
    if (method !== "chat.postMessage" || body.channel !== "DOWNER" || body.text !== reply) {
      return false;
    }
    w.state.lost = () => false;
    before.kill();
    return true;
  };
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  await until(() => w.shown("DOWNER").includes(reply), "Slack took the reply in the owner's DM");
  await delay(40);
  w.state.unreadable = (_method, channel) => channel === "DOWNER";
  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  const inTheDm = () => w.shown("DOWNER").filter((text) => text === reply).length;
  return { w, after, inTheDm };
}

test("a reply that may be in the owner's DM is not posted there again, and its turn is not given up, while Slack cannot say", async (t) => {
  const { w, after, inTheDm } = await replyInTheDmOfAWorkerThatWasKilled(t);
  for (let look = 0; look < 3; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await after.gateway.settled();
  assert.equal(inTheDm(), 1);
  assert.notEqual(after.turns()[0]?.status, "failed");

  // Slack can say now: it has the reply, and the turn ends without a second one.
  w.state.unreadable = () => false;
  for (let look = 0; look < 2; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await after.gateway.settled();
  assert.equal(inTheDm(), 1);
  assert.equal(after.turns()[0]?.status, "failed");
});

test("a reply that may be in the owner's DM is asked about at a rising delay, not at every pass over the turns", async (t) => {
  const { w, after, inTheDm } = await replyInTheDmOfAWorkerThatWasKilled(t);
  const asks = () => w.calls.filter((call) => call.method === "conversations.history").length;
  await after.gateway.followDueTurns({ all: true });
  const first = asks();
  for (let look = 0; look < 8; look++) {
    await after.gateway.followDueTurns();
    await delay(20);
  }
  await after.gateway.settled();
  assert.equal(inTheDm(), 1);
  assert.equal(asks(), first);
});

test("the part of a reply that may be in the owner's DM is posted there all the same once Slack has not been able to say six times, and the header, on record, is not", async (t) => {
  const { w, after, inTheDm } = await replyInTheDmOfAWorkerThatWasKilled(t);
  const headers = () =>
    w.shown("DOWNER").filter((text) => text.startsWith(":x: I couldn't post my reply")).length;
  for (let look = 0; look < 5; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  assert.equal(inTheDm(), 1, "not posted again while Slack has been asked fewer than six times");
  await after.gateway.followDueTurns({ all: true });
  await after.gateway.settled();
  assert.equal(inTheDm(), 2);
  assert.equal(headers(), 1, "the header was recorded, so it is not asked about or posted again");
});

// ── The notices a conversation is told about a wait: at most one in `waitingNoticeGapMs` ───────
// A notice that is shown (posted, or put on the task's card) starts the gap. One that is put off
// because of it does not: the next one is judged by the last that was shown.

async function turnWithARunThatGoesOn(t: TestContext, how: { onCard?: () => boolean } = {}) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  const dataDir = sharedDir(t);
  const send: Send = async ({ context }) => {
    const runId = "11111111-1111-4111-8111-000000000801";
    w.runs.set(runId, { id: runId, status: "running", contextSnapshot: context });
    return { runId };
  };
  const only = worker(t, {
    dataDir,
    send,
    apiKey: "board-key",
    timing: { inTurnCapMs: 40, followTickMs: 3_600_000, waitingNoticeGapMs: 1_000 },
    hooks: () => ({ onTaskTurnNotice: async () => how.onCard?.() ?? false }),
  });
  only.gateway.start();
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "what is due this week?"),
    "TTEST",
  );
  const [row] = recorded<{ turn_id: string; payload: string }>(
    dataDir,
    "SELECT turn_id, payload FROM active_turns",
  );
  assert.ok(row?.payload, "the turn is on record with its request");
  const request = JSON.parse(row.payload) as SlackTurnRequest;
  const notice = (text: string) =>
    (
      only.gateway as unknown as {
        noticeTurn: (
          turnId: string,
          request: SlackTurnRequest,
          text: string,
          final: boolean,
        ) => Promise<void>;
      }
    ).noticeTurn(row.turn_id, request, text, false);
  const told = (text: string) => w.texts().filter((one) => one === text).length;
  return { notice, told };
}

test("a waiting notice that is put off does not put off the next one, and one that is shown does", async (t) => {
  const { notice, told } = await turnWithARunThatGoesOn(t);
  await notice("first");
  await notice("second");
  await delay(600);
  // Put off as well: 600 ms of the 1000 ms since the first one was shown have passed.
  await notice("third");
  await delay(600);
  // Shown: 1200 ms have passed since the first one, and only 600 since the third was put off.
  await notice("fourth");
  assert.deepEqual([told("first"), told("second"), told("third"), told("fourth")], [1, 0, 0, 1]);
});

test("a waiting notice shown on the task's card puts off one that would be posted in the channel", async (t) => {
  let onCard = true;
  const { notice, told } = await turnWithARunThatGoesOn(t, { onCard: () => onCard });
  await notice("first");
  onCard = false;
  await notice("second");
  assert.deepEqual([told("first"), told("second")], [0, 0]);
});

// ── The list of missed messages in doubt, and a list Slack refused ────────────────────────────

async function missedMessageOnTheHistory(t: TestContext, text: string) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, { dataDir, send: answering(w.runs, () => "Done.") });
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [{ ts: ts(NOW - 3 * HOUR), user: OWNER, text }]);
  const lists = () => w.shown("DOWNER").filter((one) => one.includes("Slack messages I missed"));
  const record = () =>
    recorded<{ value: string }>(
      dataDir,
      "SELECT value FROM gateway_state WHERE key = 'missed_list'",
    ).length;
  return { w, dataDir, only, lists, record };
}

test("the record of a list Slack refused is cleared, as nothing of it is in doubt", async (t) => {
  const { w, only, lists, record } = await missedMessageOnTheHistory(t, "cancel the order");
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && String(body.text).includes("Slack messages I missed")
      ? { ok: false, error: "is_archived" }
      : null;
  await only.catchUp(NOW);
  await only.gateway.settled();
  assert.equal(lists().length, 0);
  assert.equal(record(), 0);
});

test("a list in doubt that Slack turns out not to have is posted, and the messages on it are not counted as listed", async (t) => {
  const { dataDir, only, lists, record } = await missedMessageOnTheHistory(t, "cancel the order");
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  db.prepare(
    "INSERT OR REPLACE INTO gateway_state(key, value, updated_at) VALUES ('missed_list', ?, 0)",
  ).run(
    JSON.stringify({
      since: Math.floor(NOW / 1000) - 1_800,
      text: "a list nobody has",
      keys: [`CISSUE:${ts(NOW - 3 * HOUR)}`],
      as: "missed:1",
    }),
  );
  db.close();
  await only.catchUp(NOW);
  await only.gateway.settled();
  assert.equal(lists().filter((one) => one.includes("cancel the order")).length, 1);
  assert.equal(record(), 0);
});

// ── Turns that follow runs: the harness of gateway-review-6.test.ts ───────────────────────────
// A fake Paperclip that folds a message into a run of the same conversation that is still going.
// `state.cancel` is told how many stops were asked so far.

const FRIEND = "UFRIEND1";
const START_TIMED_OUT = 'Worker→host call "agents.sessions.sendMessage" timed out after 30000ms';
const CONV_KEY = "CISSUE:top";
const TASK_KEY = `plugin:${PLUGIN_ID}:session:slack:${CONV_KEY}`;

const idOf = (n: number): string => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;

/** Slack timestamps of now, in the order of `n`: a held message this recent is still acted on. */
const BASE_SECONDS = Math.floor(Date.now() / 1000) - 5;
const at = (n: number): string => `${BASE_SECONDS}.${String(n).padStart(6, "0")}`;

interface FakeRun {
  id: string;
  status: string;
  taskKey: string;
  wakeReason: string;
  prompt: string;
  /**
   * The reason in the stored context when the run was taken up: what Paperclip records the run
   * was started with. Set once, when a run is made up already working; a run that waits has none.
   */
  startedWith?: string;
  createdAt: string;
  finishedAt?: string;
  error?: string;
  errorCode?: string;
  retryOfRunId?: string;
  scheduledRetryAt?: string;
  reply?: string;
}

const LIVE = new Set(["queued", "scheduled_retry", "running"]);

interface Sent {
  sessionId: string;
  prompt: string;
  reason: string;
  runId: string;
  /** Whether Paperclip folded the message into a run that was already going. */
  merged: boolean;
}

/** What Paperclip's REST API says of a run. */
const runJson = (run: FakeRun) => ({
  id: run.id,
  status: run.status,
  error: run.error,
  errorCode: run.errorCode,
  retryOfRunId: run.retryOfRunId,
  scheduledRetryAt: run.scheduledRetryAt,
  createdAt: run.createdAt,
  finishedAt: run.finishedAt,
  resultJson: run.reply === undefined ? undefined : { summary: run.reply },
  contextSnapshot: { taskKey: run.taskKey, wakeReason: run.wakeReason },
});

/** Slack and Paperclip, as every worker of one test sees them. */
function runWorld(t: TestContext) {
  const runs = new Map<string, FakeRun>();
  const slack: { method: string; body: Record<string, unknown> }[] = [];
  const cancels: string[] = [];
  const sends: Sent[] = [];
  const sessionKeys = new Map<string, string>();
  const sessionOfRun = new Map<string, string>();
  const listeners = new Map<string, ((event: AgentSessionEvent) => void)[]>();
  const counter = { runs: 0 };
  const state = {
    /**
     * Paperclip's answer to the n-th request (from 1) to stop a run. By default it takes it and
     * the run goes on.
     */
    cancel: (runId: string, _n: number): Response | Promise<Response> => {
      const run = runs.get(runId);
      return run
        ? Response.json(runJson(run))
        : Response.json({ error: "no run" }, { status: 404 });
    },
    /** For the n-th message sent (from 1): the reply its new run gives a moment after it starts. */
    answer: (_n: number): string | undefined => undefined,
    /** A request Paperclip's REST API answers with a 503, e.g. `GET /api/companies/…`. */
    apiDown: (_what: string): boolean => false,
    /** Runs when Paperclip gets to the n-th message, before it looks for a run that is going. */
    beforeSend: (_n: number): void => {},
    /**
     * Whether the answer to the n-th message never reaches the worker: Paperclip starts the run,
     * and the plugin SDK stops waiting for the answer.
     */
    unanswered: (_n: number): boolean => false,
  };

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer board-key");
      if (state.apiDown(`${init?.method ?? "GET"} ${url.pathname}`)) {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        return state.cancel(cancel[1] ?? "", cancels.length);
      }
      // What a run was started with, among its first events: recorded once, when it is taken up.
      const events = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/events$/);
      if (events) {
        const run = runs.get(events[1] ?? "");
        if (!run) return Response.json({ error: "no run" }, { status: 404 });
        return Response.json(
          run.startedWith === undefined
            ? []
            : [
                {
                  seq: 15,
                  eventType: "adapter.invoke",
                  payload: { context: { taskKey: run.taskKey, wakeReason: run.startedWith } },
                },
              ],
        );
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run
          ? Response.json(runJson(run))
          : Response.json({ error: "no run" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        return Response.json([...runs.values()].toReversed().map(runJson));
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    }
    if (url.hostname === "files.slack.com") {
      return new Response(Buffer.from("not really a png"), {
        headers: { "content-type": "image/png" },
      });
    }
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    slack.push({ method, body });
    if (method === "conversations.info") {
      return Response.json({ ok: true, channel: { id: "CISSUE", name: "leon-702" } });
    }
    if (method === "conversations.open") {
      return Response.json({ ok: true, channel: { id: "DOWNER" } });
    }
    if (method === "users.conversations") return Response.json({ ok: true, channels: [] });
    if (method === "conversations.history" || method === "conversations.replies") {
      return Response.json({ ok: true, messages: [], has_more: false });
    }
    return Response.json({ ok: true, ts: `${900 + slack.length}.000001` });
  });

  const emit = (runId: string, eventType: string, message: string, payload: unknown = null) => {
    const sessionId = sessionOfRun.get(runId) ?? "";
    for (const listener of listeners.get(sessionId) ?? []) {
      listener({
        sessionId,
        seq: 0,
        eventType,
        stream: "system",
        message,
        payload,
        runId,
      } as AgentSessionEvent);
    }
  };
  /** The run succeeds with this reply, in the store and on its event stream. */
  const finish = (runId: string, reply: string) => {
    const run = runs.get(runId);
    assert.ok(run, `no run ${runId}`);
    Object.assign(run, { status: "succeeded", reply, finishedAt: new Date().toISOString() });
    setImmediate(() => emit(runId, "done", reply));
  };
  /** Paperclip stops the run. */
  const stop = (runId: string) => {
    const run = runs.get(runId);
    assert.ok(run, `no run ${runId}`);
    Object.assign(run, {
      status: "cancelled",
      error: "Cancelled by a board operator",
      finishedAt: new Date().toISOString(),
    });
  };
  /** The run fails, in the store and on its event stream. */
  const fail = (runId: string, error: string, errorCode: string) => {
    const run = runs.get(runId);
    assert.ok(run, `no run ${runId}`);
    Object.assign(run, {
      status: "failed",
      error,
      errorCode,
      finishedAt: new Date().toISOString(),
    });
    setImmediate(() => emit(runId, "error", error, { status: "failed", error, errorCode }));
  };
  const add = (run: Partial<FakeRun> & { id: string; status: string }): FakeRun => {
    const made: FakeRun = {
      taskKey: TASK_KEY,
      wakeReason: "made up by the test",
      prompt: "",
      createdAt: new Date().toISOString(),
      ...run,
    };
    // A run that works has been taken up, and was started with the reason it holds. One that
    // waits has not.
    if (made.status === "running") made.startedWith ??= made.wakeReason;
    runs.set(made.id, made);
    return made;
  };

  const makeContext = (logged: string[]): PluginContext => {
    const say = (message: string) => {
      logged.push(message);
      if (process.env.GATEWAY_SEQUENCE_LOG) console.log(`    ${message}`);
    };
    return {
      logger: { info: say, warn: say, error: say },
      agents: {
        sessions: {
          async create(_agentId: string, _companyId: string, session: { taskKey: string }) {
            const sessionId = `session:${session.taskKey}`;
            sessionKeys.set(sessionId, session.taskKey);
            return { sessionId };
          },
          async sendMessage(
            sessionId: string,
            _companyId: string,
            options: {
              prompt: string;
              reason: string;
              onEvent?: (event: AgentSessionEvent) => void;
            },
          ) {
            const sent: Sent = {
              sessionId,
              prompt: options.prompt,
              reason: options.reason,
              runId: "",
              merged: false,
            };
            sends.push(sent);
            const n = sends.length;
            if (options.onEvent)
              listeners.set(sessionId, [...(listeners.get(sessionId) ?? []), options.onEvent]);
            state.beforeSend(n);
            const taskKey = sessionKeys.get(sessionId) ?? sessionId.replace(/^session:/, "");
            // Paperclip's own rule: a run that is going takes the message, and keeps its ID. A run
            // that has not started loses its prompt to the new one, and one that has never reads it.
            const going = [...runs.values()].find(
              (run) => run.taskKey === taskKey && LIVE.has(run.status),
            );
            if (going) {
              if (going.status !== "running") going.prompt = options.prompt;
              going.wakeReason = options.reason;
              sent.runId = going.id;
              sent.merged = true;
              sessionOfRun.set(going.id, sessionId);
            } else {
              const run = add({
                id: idOf(++counter.runs),
                status: "running",
                taskKey,
                wakeReason: options.reason,
                prompt: options.prompt,
              });
              sent.runId = run.id;
              sessionOfRun.set(run.id, sessionId);
              const reply = state.answer(n);
              if (reply !== undefined) setTimeout(() => finish(run.id, reply), 10);
            }
            if (state.unanswered(n)) throw new Error(START_TIMED_OUT);
            return { runId: sent.runId };
          },
        },
      },
    } as unknown as PluginContext;
  };

  const marks = () =>
    slack
      .filter((call) => call.method.startsWith("reactions."))
      .map(
        (call) =>
          `${call.method === "reactions.add" ? "+" : "-"}${String(call.body.name)}@${String(call.body.timestamp)}`,
      );
  return {
    runs,
    slack,
    cancels,
    sends,
    state,
    emit,
    finish,
    stop,
    fail,
    add,
    makeContext,
    marks,
    posts: () =>
      slack
        .filter((call) => call.method === "chat.postMessage")
        .map((call) => String(call.body.text)),
    /** What the bot posted that is no notice of the gateway's own about a wait. */
    replies: () =>
      slack
        .filter((call) => call.method === "chat.postMessage")
        .map((call) => String(call.body.text))
        .filter((text) => !text.startsWith(":hourglass_flowing_sand:")),
  };
}

type RunWorld = ReturnType<typeof runWorld>;

interface WorkerOpts {
  dataDir?: string;
  timing?: Partial<SlackGatewayTiming>;
  overrides?: Partial<LeonPluginConfig>;
}

/** One worker: a gateway on a data directory, wired to the world. */
function runWorker(t: TestContext, w: RunWorld, opts: WorkerOpts = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(os.tmpdir(), "paperclip-review-6-test-"));
  if (!opts.dataDir) t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const logged: string[] = [];
  const gateway = new SlackGateway({
    ctx: w.makeContext(logged),
    config: config(dataDir, { paperclipApiKey: "board-key", ...opts.overrides }),
    hooks: {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
      ...opts.timing,
    },
  });
  t.after(() => gateway.stop());
  const query = <T>(sql: string): T[] => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return db
        .prepare(sql)
        .all()
        .map((row) => ({ ...row })) as T[];
    } finally {
      db.close();
    }
  };
  /** Change the record the way time or another worker would. */
  const rewrite = (sql: string) => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  const turns = () =>
    query<{
      status: string;
      ts: string;
      run_id: string | null;
      failure_kind: string | null;
      redirect_asked: number;
      started_at: number;
    }>(
      "SELECT status, ts, run_id, failure_kind, redirect_asked, started_at FROM active_turns ORDER BY rowid",
    );
  const held = () =>
    query<{ message_key: string }>("SELECT message_key FROM unsettled_messages").map(
      (row) => row.message_key,
    );
  const sayIn = (
    channel: string,
    ts: string,
    text: string,
    user = OWNER,
    extra: Record<string, unknown> = {},
  ) => gateway.handleSlackMessage({ type: "message", channel, ts, user, text, ...extra }, "TTEST");
  const say = (ts: string, text: string, user = OWNER) => sayIn("CISSUE", ts, text, user);
  /** Passes over the turns until `done`, each waiting for the turns it started. */
  const follow = async (done: () => boolean) => {
    for (let step = 0; step < 400 && !done(); step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
    assert.ok(
      done(),
      `the gateway did not reach the expected state: ${JSON.stringify(turns())}, held ${JSON.stringify(held())}`,
    );
  };
  /** Passes over the turns that do not wait for a turn in hand to end. */
  const tick = async (count = 4) => {
    for (let step = 0; step < count; step++) {
      await gateway.followDueTurns({ all: true });
      await delay(5);
    }
  };
  /** A few passes over the turns, to show that nothing more happens. */
  const passes = async (count = 4) => {
    for (let step = 0; step < count; step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
  };
  /** Every turn has ended and no message is held: nothing is left to do. */
  const ended = () =>
    turns().length > 0 &&
    turns().every((turn) => ["done", "redirected", "failed"].includes(turn.status)) &&
    held().length === 0;
  return {
    gateway,
    dataDir,
    logged,
    query,
    rewrite,
    turns,
    held,
    say,
    sayIn,
    follow,
    tick,
    passes,
    ended,
  };
}

const statuses = (h: ReturnType<typeof runWorker>) => h.turns().map((turn) => turn.status);

/** Which of the three messages each prompt gave the agent, in the order the prompts were sent. */
const givenRun = (w: RunWorld) => given(w.sends.map(({ prompt }) => prompt));
test("a message held behind a run that is then stopped goes to the agent in one turn with the stopped run's message, oldest first", async (t) => {
  const w = runWorld(t);
  // Paperclip does not take the first request to stop the run, and takes the next.
  w.state.cancel = (runId, n) => {
    if (n === 1) return Response.json({ error: "forbidden" }, { status: 403 });
    setTimeout(() => w.stop(runId), 10);
    return Response.json(runJson(w.runs.get(runId) as FakeRun));
  };
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const h = runWorker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  const second = h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await second;
  await until(() => h.turns().length === 2, "the newer message got a turn, held behind the run");
  await h.say(at(3), NEWEST);
  await until(() => w.cancels.length === 2, "Paperclip was asked again");
  await h.follow(() => h.ended());
  assert.deepEqual(givenRun(w), ["older", "older+newer+newest"]);
  assert.deepEqual(w.replies(), ["Answer 2."]);
});

test("a run is not asked to stop for the owner's newer message while someone else's message waits behind it", async (t) => {
  const w = runWorld(t);
  const h = runWorker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  // A friend's message is held behind the run: sent as it is, it would go ahead of the owner's
  // stopped message, so the run is left to finish.
  await h.say(at(2), "is the plan ready?", FRIEND);
  await until(() => h.turns().length === 2, "the friend's message got a turn, held behind the run");
  await h.say(at(3), NEWER);
  await h.passes(4);
  assert.deepEqual(w.cancels, []);
});

test("a run that waits at Paperclip with no turn that could own it is asked to stop when a message waits behind it", async (t) => {
  const w = runWorld(t);
  const orphan = w.add({
    id: idOf(50),
    status: "scheduled_retry",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    scheduledRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const h = runWorker(t, w);
  await h.say(at(1), "what is due this week?");
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  assert.deepEqual(w.cancels, [orphan.id]);
  assert.equal(w.sends.length, 0, "nothing is sent while the run is there");
});

test("a run that waits at Paperclip and began less than a minute ago is not asked to stop", async (t) => {
  const w = runWorld(t);
  w.add({
    id: idOf(50),
    status: "scheduled_retry",
    scheduledRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const h = runWorker(t, w);
  await h.say(at(1), "what is due this week?");
  await h.passes(3);
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 0, "nothing is sent while the run is there");
});

test("a message that comes while an earlier held message is taken up to be sent again is not sent to the agent before it", async (t) => {
  const w = runWorld(t);
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  // Slack is slow to take the hourglass of the friend's first message, which holds the
  // conversation's queue while that message is held behind the owner's run.
  const wanted = (init?: RequestInit): boolean =>
    typeof init?.body === "string" &&
    init.body.includes(at(2)) &&
    init.body.includes("hourglass_flowing_sand");
  const through = globalThis.fetch;
  let open = () => {};
  const slow = new Promise<void>((resolve) => {
    open = resolve;
  });
  let waiting = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    if (new URL(input).pathname === "/api/reactions.add" && wanted(init)) {
      waiting++;
      await slow;
    }
    return through(input, init);
  });
  t.after(() => open());
  const h = runWorker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), "what is due this week?");
  assert.deepEqual(statuses(h), ["following"]);
  void h.say(at(2), "is the plan ready?", FRIEND);
  await until(() => waiting === 1, "Slack is slow to take the hourglass of the friend's message");
  assert.deepEqual(statuses(h), ["following", "queued"]);
  // A later message of the friend comes, and takes its place behind the slow call in the queue.
  void h.say(at(3), "and is the budget?", FRIEND);
  await delay(100);
  // The run ends, and the follower takes up the held message to send it again.
  w.finish(idOf(1), "Three things.");
  h.rewrite("UPDATE active_turns SET next_check_at = 0 WHERE status IN ('queued', 'following')");
  await h.gateway.followDueTurns({ all: true });
  await delay(50);
  open();
  await h.follow(() => h.ended());
  const order = w.sends.map(({ prompt }) =>
    prompt.includes("is the plan ready?")
      ? "plan"
      : prompt.includes("and is the budget?")
        ? "budget"
        : "first",
  );
  assert.deepEqual(order, ["first", "plan", "budget"]);
});

// ── A reply that goes to the owner's DM part by part: what each try posts, and what it records ──
// Slack refuses the reply in its channel for good. The DM takes a header line, then the reply's
// parts (two here), and `dm_delivered` says how many of those three texts it has taken.

const PART_A = "A".repeat(3000);
const PART_B = "B".repeat(3000);
const LONG_REPLY = `${PART_A}\n${PART_B}`;
const isHeader = (text: string): boolean => text.startsWith(":x: I couldn't post my reply");
/** The three texts of the DM, as `[header, A, B]` where `header` stands for any header line. */
const dmTexts = (texts: string[]): string[] =>
  texts.map((text) => (isHeader(text) ? "header" : text));
const DM = ["header", PART_A, PART_B];

interface DmRow {
  status: string;
  failure_kind: string | null;
  reply: string | null;
  dm_delivered: number;
  dm_began_at: number | null;
}

const dmRow = (dataDir: string): DmRow | undefined =>
  recorded<DmRow>(
    dataDir,
    "SELECT status, failure_kind, reply, dm_delivered, dm_began_at FROM active_turns",
  )[0];

/**
 * A worker that gets a long reply Slack refuses in the channel. With `endsAt`, it ends (as a kill
 * does) as the DM's post of that text is made: `dropped` for one that never reaches Slack, `lost`
 * for one Slack takes whose answer never comes back.
 */
async function dmReply(
  t: TestContext,
  how: { endsAt?: { text: (text: string) => boolean; as: "dropped" | "lost" } } = {},
) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  w.add("DOWNER", { is_im: true });
  const send = answering(w.runs, () => LONG_REPLY);
  const timing = { followTickMs: 3_600_000 };
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE"
      ? { ok: false, error: "not_in_channel" }
      : null;
  const first = worker(t, { dataDir, apiKey: "board-key", send, timing });
  const { endsAt } = how;
  let ended = false;
  if (endsAt) {
    w.state[endsAt.as] = (method, body) => {
      if (method !== "chat.postMessage" || body.channel !== "DOWNER") return false;
      if (ended || !endsAt.text(String(body.text))) return false;
      ended = true;
      first.kill();
      return true;
    };
  }
  const message = first.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  if (endsAt) await until(() => ended, "the first worker ended in the DM");
  else await message;
  return { w, dataDir, send, timing };
}

/** The worker after the one that ended, on the same database; `passes` follows over the turns. */
function nextDmWorker(t: TestContext, ctx: Awaited<ReturnType<typeof dmReply>>) {
  const { dataDir, send, timing } = ctx;
  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  return {
    after,
    passes: async (count: number) => {
      for (let look = 0; look < count; look++) {
        await after.gateway.followDueTurns({ all: true });
        await delay(5);
      }
      await after.gateway.settled();
    },
  };
}

test("a reply Slack refuses in its channel for good goes to the owner's DM, the header and each part once, and the turn ends undeliverable with the reply given", async (t) => {
  const ctx = await dmReply(t);
  const { w, dataDir } = ctx;
  await until(() => dmRow(dataDir)?.status === "failed", "the turn ended");
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), DM);
  assert.deepEqual(dmTexts(w.shown("DOWNER")), DM);
  assert.match(w.textsIn("DOWNER")[0] ?? "", /not_in_channel/);
  const row = dmRow(dataDir);
  assert.equal(row?.status, "failed");
  assert.equal(row?.failure_kind, "undeliverable");
  assert.equal(row?.reply, null);
  assert.equal(row?.dm_delivered, 3);
});

test("a reply to be moved to the DM, when an earlier try had begun and Slack's history of the DM is not readable for many tries, posts each text once after six unanswered asks and ends", async (t) => {
  // The first worker ends as it is about to post the header: it began, and Slack has nothing.
  const ctx = await dmReply(t, { endsAt: { text: isHeader, as: "dropped" } });
  const { w, dataDir } = ctx;
  assert.equal(dmRow(dataDir)?.dm_delivered, 0);
  assert.notEqual(dmRow(dataDir)?.dm_began_at, null, "the earlier try had begun");
  assert.deepEqual(w.textsIn("DOWNER"), []);
  w.state.unreadable = (_method, channel) => channel === "DOWNER";
  const { after, passes } = nextDmWorker(t, ctx);
  // The worker's own start may have made a try already, so only three are made here.
  await passes(3);
  assert.deepEqual(w.textsIn("DOWNER"), [], "Slack was asked fewer than six times: nothing posted");
  assert.notEqual(dmRow(dataDir)?.status, "failed");
  // From the sixth try on: the part in doubt is posted and recorded, and the rest follow.
  for (let look = 0; look < 6 && dmRow(dataDir)?.status !== "failed"; look++) await passes(1);
  await until(() => dmRow(dataDir)?.status === "failed", "the turn ended");
  // Many more checks change nothing.
  await passes(16);
  await after.gateway.followDueTurns();
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), DM);
  assert.deepEqual(dmTexts(w.shown("DOWNER")), DM);
  const row = dmRow(dataDir);
  assert.equal(row?.status, "failed");
  assert.equal(row?.failure_kind, "undeliverable");
  assert.equal(row?.reply, null);
  assert.equal(row?.dm_delivered, 3);
});

test("a worker that ended after two of three parts of the DM were posted and recorded leaves the next worker only the third", async (t) => {
  const ctx = await dmReply(t, { endsAt: { text: (text) => text === PART_B, as: "dropped" } });
  const { w, dataDir } = ctx;
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), ["header", PART_A]);
  assert.equal(dmRow(dataDir)?.dm_delivered, 2);
  const { passes } = nextDmWorker(t, ctx);
  for (let look = 0; look < 10 && dmRow(dataDir)?.status !== "failed"; look++) await passes(1);
  assert.equal(dmRow(dataDir)?.status, "failed");
  await passes(3);
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), DM);
  assert.deepEqual(dmTexts(w.shown("DOWNER")), DM);
  const row = dmRow(dataDir);
  assert.equal(row?.failure_kind, "undeliverable");
  assert.equal(row?.reply, null);
  assert.equal(row?.dm_delivered, 3);
});

test("a worker that ended after posting a part without recording it leaves the next worker a part that Slack has, which is not posted again, and the rest, posted once", async (t) => {
  const ctx = await dmReply(t, { endsAt: { text: (text) => text === PART_A, as: "lost" } });
  const { w, dataDir } = ctx;
  assert.deepEqual(dmTexts(w.shown("DOWNER")), ["header", PART_A]);
  assert.equal(dmRow(dataDir)?.dm_delivered, 1, "the part Slack took is one ahead of the record");
  const { passes } = nextDmWorker(t, ctx);
  for (let look = 0; look < 10 && dmRow(dataDir)?.status !== "failed"; look++) await passes(1);
  assert.equal(dmRow(dataDir)?.status, "failed");
  await passes(3);
  assert.deepEqual(dmTexts(w.shown("DOWNER")), DM);
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), DM);
  const row = dmRow(dataDir);
  assert.equal(row?.failure_kind, "undeliverable");
  assert.equal(row?.reply, null);
  assert.equal(row?.dm_delivered, 3);
});

test("a database left by a build that did not count the DM's parts, with the header and the first part in the DM, posts neither again and the remaining part once", async (t) => {
  const ctx = await dmReply(t, { endsAt: { text: (text) => text === PART_B, as: "dropped" } });
  const { w, dataDir } = ctx;
  assert.deepEqual(dmTexts(w.shown("DOWNER")), ["header", PART_A]);
  // As that build kept it: it began the DM, and counted nothing.
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  try {
    db.exec("UPDATE active_turns SET dm_delivered = 0");
  } finally {
    db.close();
  }
  const { passes } = nextDmWorker(t, ctx);
  for (let look = 0; look < 10 && dmRow(dataDir)?.status !== "failed"; look++) await passes(1);
  assert.equal(dmRow(dataDir)?.status, "failed");
  await passes(3);
  assert.deepEqual(dmTexts(w.shown("DOWNER")), DM);
  assert.deepEqual(dmTexts(w.textsIn("DOWNER")), DM);
  const row = dmRow(dataDir);
  assert.equal(row?.failure_kind, "undeliverable");
  assert.equal(row?.reply, null);
  assert.equal(row?.dm_delivered, 3);
});

test("a DM that refuses a part ends the turn undeliverable, with the reply kept and a count of the parts the DM took", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  w.add("DOWNER", { is_im: true });
  w.state.refuse = (method, body) => {
    if (method !== "chat.postMessage") return null;
    if (body.channel === "CISSUE") return { ok: false, error: "not_in_channel" };
    return body.text === PART_B ? { ok: false, error: "is_archived" } : null;
  };
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => LONG_REPLY),
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"),
    "TTEST",
  );
  await until(() => dmRow(dataDir)?.status === "failed", "the turn ended");
  assert.deepEqual(dmTexts(w.shown("DOWNER")), ["header", PART_A]);
  const row = dmRow(dataDir);
  assert.equal(row?.failure_kind, "undeliverable");
  assert.ok(row?.reply?.includes("AAAA"), "the reply is kept");
  assert.equal(row?.dm_delivered, 2);
});
