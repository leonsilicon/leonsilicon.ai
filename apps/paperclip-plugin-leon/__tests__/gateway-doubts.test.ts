/**
 * What the gateway does when it does not know whether something happened: a start Paperclip did
 * not answer, a post Slack may have taken, a turn the last worker left on record without a run.
 * Each sequence was found by an outside review as one the code then got wrong, and its test's
 * title states what holds. A test marked "control" shows the same sequence without the doubt.
 *
 * The harness (`world`, `worker`, `gate`, ...) is a copy of the one in gateway-races.test.ts, with
 * these additions: `state.unreadable` is a read of Slack's history that Slack does not answer,
 * `state.apiDown` is a request Paperclip's REST API does not answer, and `w.age` moves what Slack
 * holds back in time, as `rewrite` does for the gateway's own record, so that a test can let time
 * pass without waiting for it.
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
import { API, config, OWNER } from "#fixtures";
import { MuseService } from "#muse";
import { comparableText } from "#slack-client";
import { SlackGateway, type SlackGatewayHooks, type SlackGatewayTiming } from "#slack-gateway";
import { HOST_DISPOSED_MESSAGE } from "#turn-failures";

const MINUTE = 60_000;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;
const RUN = { one: "11111111-1111-4111-8111-000000000001" } as const;
const START_TIMED_OUT = 'Worker→host call "agents.sessions.sendMessage" timed out after 30000ms';

const caller = new AsyncLocalStorage<{ dead: boolean }>();
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface Posted {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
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
    /** A call Slack takes and then answers with an error, e.g. `{ ok: false, error: "fatal_error" }`. */
    tookAndSaid: (
      _method: string,
      _body: Record<string, unknown>,
    ): Record<string, unknown> | null => null,
    /** A read of a conversation's history or of a thread that Slack does not answer. */
    unreadable: (_method: string): boolean => false,
    /** What Slack says to a read it does not answer. */
    unreadableAs: "internal_error",
    /** A request Paperclip's REST API does not answer (it answers 503). */
    apiDown: (_what: string): boolean => false,
    /** Slack does not say who the bot is. */
    anonymous: false,
    /** How many of the next requests for who the bot is Slack does not answer. */
    anonymousFor: 0,
  };
  /** The messages Slack took, as `[channel, text]`. */
  const taken: [string, string][] = [];
  // Each post gets a `ts` of its own, as in Slack, also when two are taken in one millisecond:
  // the gateway knows a post by its channel and `ts`.
  let lastMicros = 0;
  const stamp = (): string => {
    lastMicros = Math.max(lastMicros + 1, Math.round(Date.now() * 1000));
    return `${Math.floor(lastMicros / 1_000_000)}.${String(lastMicros % 1_000_000).padStart(6, "0")}`;
  };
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
      if (state.anonymous || state.anonymousFor-- > 0) {
        return Response.json({ ok: false, error: "internal_error" });
      }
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
      if (state.unreadable(method)) return Response.json({ ok: false, error: state.unreadableAs });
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
      taken.push([String(body.channel), String(body.text)]);
      const at = stamp();
      if (state.keepPosts) {
        conversations.get(String(body.channel))?.messages.push({
          ts: at,
          user: "UBOT",
          text: String(body.text),
          ...(typeof body.thread_ts === "string" && { thread_ts: body.thread_ts }),
        });
      }
      // Slack has the message. Whether the worker hears of it is another matter.
      if (state.lost(method, body)) throw new TypeError("fetch failed");
      const said = state.tookAndSaid(method, body);
      if (said) return Response.json(said);
      return Response.json({ ok: true, ts: at });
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
    /** The held messages that have their turn's request kept with them: those that wait for a turn. */
    waiting: (): string[] =>
      read<{ message_key: string }>(
        "SELECT message_key FROM unsettled_messages WHERE request IS NOT NULL ORDER BY message_key",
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

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-doubts-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

/** Change the gateway's record as if time had passed. */
function rewrite(dataDir: string, sql: string, ...values: number[]): void {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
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

const refusing =
  (error: string, where?: string) =>
  (method: string, body: Record<string, unknown>): Record<string, unknown> | null =>
    method === "chat.postMessage" && (!where || body.channel === where)
      ? { ok: false, error }
      : null;

const isNotice = (text: string): boolean => /^:(x|warning):/.test(text);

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

// ── 1. A message that waited behind a turn the last worker had not started ────────────────────
// A turn the last worker left on record without a run is queued by the next one
// (`settleTurnsAtBoot`), and enters its conversation's chain only once its run has been looked
// for (`resendQueuedTurn`). What the last worker held for the same conversation is put back among
// the waiting before that. It stays there until the queued turn is sent, found or given up
// (`queuedAhead`): started at once, the agent would be given the newer message first and the
// older one after it, which it then reads as the later word. Paperclip was asked to start the
// older one here, so its run is looked for four times before it is sent again.

async function waitedBehindATurnNeverStarted(
  t: TestContext,
  how: { ended: "killed" | "stopped"; order: "recall first" | "follower first" },
) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-711" });
  // Paperclip is slow to answer the start of the first turn.
  const before = worker(t, { dataDir, apiKey: "board-key", send: () => never() });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", first, "email the draft to the whole team"), "TTEST")
    .catch(() => {});
  await until(() => before.sent.length === 1, "the first turn's start is under way");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, "stop, do not send it yet"), "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second message waits for the first turn");
  // The worker ends here. Paperclip never got to the request: there is no run.
  if (how.ended === "killed") before.kill();
  else await before.gateway.stop(20);
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", null]],
  );
  assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, (n) => `Answer ${n}.`),
    // The test makes the follower's ticks itself.
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  if (how.order === "follower first") {
    // The follower's first tick, then the recall with the first read of Slack's history.
    (after.gateway as unknown as { recalledOnce: boolean }).recalledOnce = true;
    await after.gateway.followDueTurns({ all: true });
    await delay(50);
    await after.catchUp(NOW);
  }
  // The looks for the older message's run, each of which finds none.
  for (let look = 0; look < 6 && after.sent.length === 0; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await until(
    () =>
      after.sent.length >= 1 &&
      after.turns().every((turn) => !["running", "queued", "following"].includes(turn.status)) &&
      after.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await after.gateway.settled();
  return after.sent.map((prompt) => ({
    older: prompt.includes("email the draft to the whole team"),
    newer: prompt.includes("stop, do not send it yet"),
  }));
}

test("control: with the recall after the follower's first tick, the older message is given to the agent first", async (t) => {
  const prompts = await waitedBehindATurnNeverStarted(t, {
    ended: "killed",
    order: "follower first",
  });
  assert.deepEqual(prompts[0], { older: true, newer: false });
  assert.equal(prompts.filter((prompt) => prompt.newer).length, 1);
});

for (const ended of ["killed", "stopped"] as const) {
  test(`a message that waited behind a turn the ${ended} worker had not started is not given to the agent before that turn's message`, async (t) => {
    const prompts = await waitedBehindATurnNeverStarted(t, { ended, order: "recall first" });
    assert.deepEqual(
      prompts[0],
      { older: true, newer: false },
      `the agent was given, in this order: ${JSON.stringify(prompts)}`,
    );
    assert.equal(prompts.filter((prompt) => prompt.newer).length, 1);
  });
}

// ── 2. A look for a run that Paperclip does not answer ────────────────────────────────────────
// A turn whose start Paperclip did not answer in time is looked for among Paperclip's runs four
// times (`START_LOOK_SECONDS`) and then called failed. A look Paperclip does not answer is not one
// of the four: "could not be asked" is not "no such run", and a Paperclip too busy to answer the
// start within 30 s is the one most likely not to answer its REST API within 15 s either. Called
// failed then, the owner would be asked to send the message again while the run Paperclip started
// does the work, and that run's reply would never be posted.

async function startUnansweredThenLooks(t: TestContext, paperclipAnswersTheLooks: boolean) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ context }) => {
      // Paperclip starts the run, and its answer comes too late for the SDK.
      w.runs.set(RUN.one, {
        id: RUN.one,
        status: "running",
        createdAt: new Date().toISOString(),
        contextSnapshot: context,
      });
      throw new Error(START_TIMED_OUT);
    },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "add my classes to todoist"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.run_id]),
    [["queued", null]],
  );
  // Paperclip is as slow to list its runs as it was to answer the start.
  if (!paperclipAnswersTheLooks) {
    w.state.apiDown = (what) => what === "GET /api/companies/company-1/heartbeat-runs";
  }
  for (let look = 0; look < 5; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  const saidMeanwhile = w.texts().filter(isNotice);
  // Paperclip answers again, and the run ends.
  w.state.apiDown = () => false;
  w.runs.set(RUN.one, {
    ...w.runs.get(RUN.one),
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "Added all of them." },
  });
  for (let look = 0; look < 5; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  return {
    saidMeanwhile,
    turns: only.turns().map((turn) => [turn.status, turn.run_id]),
    replies: w.texts().filter((text) => !isNotice(text)),
    sent: only.sent.length,
  };
}

test("control: a start Paperclip answered too late is found when Paperclip answers the looks for its run", async (t) => {
  assert.deepEqual(await startUnansweredThenLooks(t, true), {
    saidMeanwhile: [],
    turns: [["done", RUN.one]],
    replies: ["Added all of them."],
    sent: 1,
  });
});

test("a turn whose start Paperclip answered too late is not called failed while Paperclip cannot be asked for its runs", async (t) => {
  assert.deepEqual(await startUnansweredThenLooks(t, false), {
    saidMeanwhile: [],
    turns: [["done", RUN.one]],
    replies: ["Added all of them."],
    sent: 1,
  });
});

// ── 3. A start that times out while the worker is being stopped ────────────────────────────────
// `stop()` waits up to 7 s for Paperclip's answer to a start. When the SDK's 30 s run out in that
// time, the turn's handler is told so and records nothing, because the gateway is stopped. What
// the next worker goes by was on record before the request was made (`start_asked_at`): Paperclip
// was asked, and no answer came. So the run is looked for, as for a start that timed out in a
// worker that went on, before the message is sent again: Paperclip gets to a request whenever it
// can, and a second one would have the work done twice.

async function startTimesOut(t: TestContext, whileBeingStopped: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  let context: { taskKey: string; wakeReason: string } | undefined;
  let timeOut = () => {};
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: (sent) => {
      context = sent.context;
      return new Promise<{ runId: string }>((_resolve, reject) => {
        timeOut = () => reject(new Error(START_TIMED_OUT));
      });
    },
  });
  const handling = before.gateway
    .handleSlackMessage(
      inChannel("CISSUE", ts(NOW - 10 * MINUTE), "add my classes to todoist"),
      "TTEST",
    )
    .catch(() => {});
  await until(() => before.sent.length === 1, "the start is under way");
  if (whileBeingStopped) {
    // The stop waits for Paperclip's answer. The SDK gives up first.
    const closed = before.gateway.stop();
    timeOut();
    await closed;
    await handling;
  } else {
    timeOut();
    await handling;
    await before.gateway.stop();
  }

  let sentAgain = 0;
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      sentAgain++;
      throw new Error("the message was sent a second time");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  // The next worker's first look: Paperclip has not got to the request yet.
  await after.gateway.followDueTurns({ all: true });
  await delay(30);
  // Now it has, and the run ends.
  assert.ok(context);
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "succeeded",
    createdAt: new Date().toISOString(),
    contextSnapshot: context,
    resultJson: { summary: "Added all of them." },
  });
  for (let look = 0; look < 5; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await after.gateway.settled();
  return {
    sentAgain,
    turns: after.turns().map((turn) => [turn.status, turn.run_id]),
    texts: w.texts(),
  };
}

test("control: a start that times out in a worker that goes on is looked for by the next worker, and not sent again", async (t) => {
  assert.deepEqual(await startTimesOut(t, false), {
    sentAgain: 0,
    turns: [["done", RUN.one]],
    texts: ["Added all of them."],
  });
});

test("a start that times out while the worker is being stopped is looked for by the next worker, and not sent again", async (t) => {
  assert.deepEqual(await startTimesOut(t, true), {
    sentAgain: 0,
    turns: [["done", RUN.one]],
    texts: ["Added all of them."],
  });
});

// ── 4. A reply that reads the same as another one ──────────────────────────────────────────────
// Slack is asked whether it already has a part of a reply only when that part is on record as
// sent without a known outcome (`post_began_at`). A reply Slack refused outright has no such
// record, stays on record for 15 s to six hours, and its conversation is free meanwhile. When the
// next turn's reply there reads the same ("Done."), that one is not taken for this one: `findOwnPost`
// knows a post by its text alone, so it is asked only where a post may really be there.

async function twoRepliesInOneConversation(t: TestContext, replies: [string, string]) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answering(w.runs, (n) => replies[n - 1] ?? ""),
  });
  // Slack is busy when the first reply is posted: it stays on record, to be posted again.
  w.state.refuse = refusing("service_unavailable");
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "archive the old report"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["delivering"],
  );
  assert.deepEqual(w.texts(), []);
  w.state.refuse = () => null;
  // The owner's next message in the conversation is answered meanwhile.
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 9 * MINUTE), "and the one from last year"),
    "TTEST",
  );
  assert.deepEqual(w.texts(), [replies[1]]);
  // The first reply's time comes.
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  return { statuses: only.turns().map((turn) => turn.status), posted: w.texts().toSorted() };
}

test("control: a reply Slack refused at first is posted later, after the next turn's reply", async (t) => {
  assert.deepEqual(await twoRepliesInOneConversation(t, ["Done.", "Done, that one too."]), {
    statuses: ["done", "done"],
    posted: ["Done, that one too.", "Done."],
  });
});

test("a reply Slack refused at first is posted later, also when the next turn's reply reads the same", async (t) => {
  assert.deepEqual(await twoRepliesInOneConversation(t, ["Done.", "Done."]), {
    statuses: ["done", "done"],
    posted: ["Done.", "Done."],
  });
});

// ── 5. A failure notice Slack took, whose answer was lost ──────────────────────────────────────
// A notice is owed from the moment its turn is called failed, and on record as sent from before
// its post. When the post's answer is lost and Slack cannot say a second later whether it has the
// notice, nothing is posted on top, and the notice stays owed with that record. The follower then
// asks Slack before it posts, as for a reply in the same state.

const runThatFails: Send = async ({ emit }) => {
  setImmediate(() =>
    emit({
      runId: RUN.one,
      eventType: "error",
      message: "adapter crashed",
      payload: { status: "failed", error: "adapter crashed" },
    }),
  );
  return { runId: RUN.one };
};

async function noticeWhoseAnswerWasLost(t: TestContext, slackCanSayAtOnce: boolean) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, { dataDir: sharedDir(t), send: runThatFails });
  // Slack takes the notice and the connection drops before its answer. For the next seconds
  // Slack answers no read of the history and refuses the post.
  let troubled = false;
  let posts = 0;
  w.state.lost = (method, body) => {
    if (method !== "chat.postMessage" || !isNotice(String(body.text)) || posts++ > 0) return false;
    troubled = !slackCanSayAtOnce;
    return true;
  };
  w.state.unreadable = () => troubled;
  w.state.refuse = (method, body) =>
    troubled && method === "chat.postMessage" && isNotice(String(body.text))
      ? { ok: false, error: "internal_error" }
      : null;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.equal(w.texts().filter(isNotice).length, 1, "Slack took the notice once");
  const owedAfterTheTurn = only.turns().map((turn) => turn.reply !== null);
  // Slack is well again when the owed notice's time comes.
  troubled = false;
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  return {
    owedAfterTheTurn,
    notices: w.texts().filter(isNotice).length,
    owed: only.turns().map((turn) => turn.reply),
  };
}

test("control: a failure notice Slack took without its answer arriving is posted once when Slack can say so at once", async (t) => {
  assert.deepEqual(await noticeWhoseAnswerWasLost(t, true), {
    owedAfterTheTurn: [false],
    notices: 1,
    owed: [null],
  });
});

test("a failure notice Slack took without its answer arriving is posted once, also when Slack could not say so at once", async (t) => {
  assert.deepEqual(await noticeWhoseAnswerWasLost(t, false), {
    owedAfterTheTurn: [true],
    notices: 1,
    owed: [null],
  });
});

// ── 6. How far back Slack is asked for a post that may have been made ──────────────────────────
// Slack is asked for what was posted since the part was first sent (`post_began_at`), not since
// the turn's last record. Two things move that last record past the post:
// (a) the worker's own record of the failed try: a post Slack took without answering is followed
//     by more tries, seconds apart, and only then is the refusal recorded;
// (b) the next worker's first try, when Slack could not say then either.
// Asked from either of those, Slack would not show the post, and the part would be posted twice.

async function replyTheLastWorkerMayHavePosted(
  t: TestContext,
  how: "asked at once" | "record after the tries" | "asked at the second try",
) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  const reply = "It is due Sunday.";
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, { dataDir, apiKey: "board-key", send: answering(w.runs, () => reply) });
  const message = inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?");
  let troubled = false;
  w.state.unreadable = () => troubled;
  w.state.refuse = (method, body) =>
    troubled && method === "chat.postMessage" && body.text === reply
      ? { ok: false, error: "internal_error" }
      : null;
  if (how === "record after the tries") {
    // Slack takes the reply and its answer is lost. The worker's further tries fail, and it
    // records that Slack did not take the reply.
    let posts = 0;
    w.state.lost = (method, body) => {
      if (method !== "chat.postMessage" || body.text !== reply || posts++ > 0) return false;
      troubled = true;
      return true;
    };
    await before.gateway.handleSlackMessage(message, "TTEST");
    assert.deepEqual(
      before.turns().map((turn) => [turn.status, turn.delivered]),
      [["delivering", 0]],
    );
    // In this test the answer is lost at once. In life the worker waits for it first: ten seconds
    // stand for that wait here, so Slack has had the reply for that long when the record is made.
    w.age(10);
    before.kill();
    troubled = false;
  } else {
    // The worker is killed with the reply's post under way, and Slack takes it.
    const post = w.gate((what, body) => what === "chat.postMessage" && body.text === reply);
    void before.gateway.handleSlackMessage(message, "TTEST").catch(() => {});
    await until(() => post.waiting() === 1, "the reply's post is under way");
    before.kill();
    post.open();
    await until(() => w.texts().includes(reply), "Slack took the reply");
    // The next worker is up a minute later.
    w.age(60);
    rewrite(
      dataDir,
      "UPDATE active_turns SET updated_at = updated_at - 60, post_began_at = post_began_at - 60",
    );
  }
  assert.deepEqual(w.texts(), [reply]);

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  if (how === "asked at the second try") {
    // At the next worker's first try Slack answers neither the question nor the post.
    troubled = true;
    await after.gateway.followDueTurns({ all: true });
    troubled = false;
  }
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  return {
    statuses: after.turns().map((turn) => turn.status),
    posted: w.texts().filter((text) => text === reply).length,
  };
}

test("control: a reply whose post was under way when the worker ended is not posted again when Slack says at once that it has it", async (t) => {
  assert.deepEqual(await replyTheLastWorkerMayHavePosted(t, "asked at once"), {
    statuses: ["done"],
    posted: 1,
  });
});

test("a reply Slack took without answering is not posted again by the next worker, also when the last one recorded the failed tries after it", async (t) => {
  assert.deepEqual(await replyTheLastWorkerMayHavePosted(t, "record after the tries"), {
    statuses: ["done"],
    posted: 1,
  });
});

test("a worker stopped while it waits to post a reply again posts nothing once its database is closed", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  const reply = "It is due Sunday.";
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, { dataDir, apiKey: "board-key", send: answering(w.runs, () => reply) });
  // Slack does not take the reply's first post and does not answer it.
  let dropped = 0;
  w.state.dropped = (method, body) =>
    method === "chat.postMessage" && body.text === reply && dropped++ === 0;
  const posts = (): number =>
    w.calls.filter((call) => call.method === "chat.postMessage" && call.body.text === reply).length;
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => dropped === 1, "the reply's first post got no answer");
  // The worker waits a second before it asks Slack and posts again. It is stopped meanwhile, and
  // its time to finish runs out before that wait does.
  await before.gateway.stop(20);
  await delay(1_300);
  // It could not put a post on record now, and the next worker posts from the record.
  assert.equal(posts(), 1, "the stopped worker did not post again");

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    after.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(w.texts().filter((text) => text === reply).length, 1);
});

test("a reply whose post was under way when the worker ended is not posted again, also when Slack could not say at the next worker's first try", async (t) => {
  assert.deepEqual(await replyTheLastWorkerMayHavePosted(t, "asked at the second try"), {
    statuses: ["done"],
    posted: 1,
  });
});

// ── 7. The self-check names only what loading the plugin again takes up ───────────────────────
// `problems` holds only what a reload repairs, because the watchdog reloads the plugin every ten
// minutes while it is not empty. A turn 90 minutes past its last record is there on the ground
// that a worker that starts takes up every turn and held message on record. With
// `slack_lost_turns` switched off no worker does, by choice, so what a worker left running is not
// named: an hour of reloads would change nothing, and each would leave the turns running at that
// moment on record the same way.

const secondsAgo = (minutes: number): number => Math.floor(Date.now() / 1000) - minutes * 60;

async function turnLeftRunning(t: TestContext, lostTurns: "on" | "off") {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const overrides: Partial<LeonPluginConfig> =
    lostTurns === "off"
      ? {
          disabledFeatures: new Set([...config(dataDir).disabledFeatures, "slack_lost_turns"]),
        }
      : {};
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    overrides,
    send: async () => {
      w.runs.set(RUN.one, { id: RUN.one, status: "running" });
      return { runId: RUN.one };
    },
  });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(Date.now() - MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the turn runs");
  before.kill();

  // The plugin is loaded again, as the watchdog does.
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    overrides,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  const status = after.turns().map((turn) => turn.status);
  // 95 minutes after the turn's last record.
  rewrite(dataDir, "UPDATE active_turns SET updated_at = ?", secondsAgo(95));
  return { status, problems: after.gateway.status().problems };
}

test("control: with slack_lost_turns on, a turn the last worker left running is taken up and is no problem", async (t) => {
  assert.deepEqual(await turnLeftRunning(t, "on"), { status: ["following"], problems: [] });
});

test("with slack_lost_turns off, a turn the last worker left running is not among the problems a reload repairs", async (t) => {
  assert.deepEqual(await turnLeftRunning(t, "off"), { status: ["running"], problems: [] });
});

// ── 8. A Task Progress card Slack may hold, and nobody recorded ───────────────────────────────
// A card is on record as being opened from before its post until it is recorded
// (`task_progress_opening`). Whichever turn comes next in the channel asks Slack for a card
// posted since, also the turn of a later message, which would otherwise open a second card and
// leave the first saying "Thinking…" for good. While Slack cannot say, no card is opened on top.

const CARD = "Thinking…";

/** A turn of the owner's in an issue channel, as the gateway hands it to the cards' service. */
const issueTurn = (at: string) => ({
  platform: "slack" as const,
  user_id: OWNER,
  scope_id: "TTEST",
  chat_id: "CISSUE",
  channel_name: "leon-711-classes",
  message_id: at,
  is_dm: false,
  is_issue_channel: true,
  is_agent_report: false,
});

function cards(t: TestContext) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  const only = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing is sent in this test");
    },
  });
  const muse = new MuseService({
    config: config(dataDir),
    slack: only.gateway.slack,
    getActiveTurn: () => undefined,
    log: () => undefined,
  });
  t.after(() => muse.stop());
  const opening = (): number => {
    const db = new DatabaseSync(path.join(dataDir, "paperclip22muse", "relay.db"), {
      readOnly: true,
    });
    try {
      return (db.prepare("SELECT COUNT(*) AS n FROM task_progress_opening").get() as { n: number })
        .n;
    } finally {
      db.close();
    }
  };
  return { w, muse, opening, opened: () => w.texts().filter((text) => text === CARD).length };
}

test("control: a card Slack takes is recorded, and nothing stays on record as being opened", async (t) => {
  const { w, muse, opening, opened } = cards(t);
  const first = await muse.onStartTaskThread(issueTurn(ts(NOW - 10 * MINUTE)));
  assert.ok(first.progressTs);
  assert.equal(opened(), 1);
  assert.equal(opening(), 0);
  // Slack was not asked for anything: there was no card to look for.
  assert.deepEqual(
    w.calls.map((call) => call.method).filter((method) => method.startsWith("conversations.")),
    [],
  );
});

test("a card Slack took without its answer arriving, while it cannot say so, is taken up by the turn of a later message", async (t) => {
  const { w, muse, opening, opened } = cards(t);
  let troubled = false;
  let posts = 0;
  w.state.lost = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== CARD || posts++ > 0) return false;
    troubled = true;
    return true;
  };
  w.state.unreadable = () => troubled;
  // The first message's turn gets no card: Slack may have one, and cannot say.
  const first = await muse.onStartTaskThread(issueTurn(ts(NOW - 10 * MINUTE)));
  assert.equal(first.progressTs, undefined);
  assert.equal(opened(), 1);
  assert.equal(opening(), 1);

  // Still no answer when the next message comes: no card is opened on top.
  const second = await muse.onStartTaskThread(issueTurn(ts(NOW - 9 * MINUTE)));
  assert.equal(second.progressTs, undefined);
  assert.equal(opened(), 1);

  // Slack is well again. The card it took is the channel's card, and no second one is opened.
  troubled = false;
  const third = await muse.onStartTaskThread(issueTurn(ts(NOW - 8 * MINUTE)));
  assert.ok(third.progressTs);
  assert.equal(opened(), 1);
  assert.equal(opening(), 0);
});

test("a card Slack refused outright leaves nothing to look for, and the next turn opens one", async (t) => {
  const { w, muse, opening, opened } = cards(t);
  w.state.refuse = refusing("service_unavailable");
  const first = await muse.onStartTaskThread(issueTurn(ts(NOW - 10 * MINUTE)));
  assert.equal(first.progressTs, undefined);
  assert.equal(opening(), 0);
  w.state.refuse = () => null;
  const second = await muse.onStartTaskThread(issueTurn(ts(NOW - 9 * MINUTE)));
  assert.ok(second.progressTs);
  assert.equal(opened(), 1);
  assert.equal(
    w.calls.filter((call) => call.method.startsWith("conversations.")).length,
    0,
    "Slack was not asked for a card nobody had sent",
  );
});

// ── 9. A turn called failed by a worker that ends before its notice is posted ─────────────────
// The notice is owed in the same write that calls the turn failed. A worker that ends between the
// two, while the task's card is being updated for one, leaves the notice to the next worker, with
// the messages that show the failure: the owner is told, and the hourglass does not stay.

test("a turn called failed as the worker is killed has its notice posted, and its message marked, by the next worker", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const sentAt = ts(NOW - 10 * MINUTE);
  let cardCalls = 0;
  const before = worker(t, {
    dataDir,
    send: runThatFails,
    // The card's update for the notice never comes back.
    hooks: () => ({
      onTaskTurnNotice: () => {
        cardCalls++;
        return never<boolean>();
      },
    }),
  });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", sentAt, "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => cardCalls === 1, "the notice is on its way to the card");
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.reply !== null]),
    [["failed", true]],
  );
  before.kill();
  assert.deepEqual(w.texts().filter(isNotice), []);

  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.equal(w.texts().filter(isNotice).length, 1);
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", null]],
  );
  // Posted without asking Slack first: nothing was on record as sent.
  assert.equal(w.calls.filter((call) => call.method.startsWith("conversations.re")).length, 0);
  // The message shows the failure, which the worker that was killed never got to.
  const marks = w.calls
    .filter((call) => call.method.startsWith("reactions.") && call.body.timestamp === sentAt)
    .map((call) => `${call.method.replace("reactions.", "")} ${String(call.body.name)}`);
  assert.deepEqual(marks.slice(-2), ["remove eyes", "add x"]);
});

// ── 10. A text as it was posted, and as Slack returns it ───────────────────────────────────────
// A post whose outcome is unknown is looked for by its text. Slack returns an emoji by its name,
// a bare address or domain as a link with a label, and a channel with its name added.

test("a text is known again as Slack returns it: emoji by name, addresses as links, channels with their names", () => {
  const same = (posted: string, returned: string): void =>
    assert.equal(comparableText(posted), comparableText(returned), posted);
  same("✅ Done, 3 added 👍🏽", ":white_check_mark: Done, 3 added :+1::skin-tone-4:");
  same("1️⃣ first\n2️⃣ second", ":one: first\n:two: second");
  same("ℹ️ see example.com", ":information_source: see <http://example.com|example.com>");
  same("Write to a@example.com", "Write to <mailto:a@example.com|a@example.com>");
  same("Moved to <#C123>, ask <@U123>", "Moved to <#C123|leon-702>, ask <@U123>");
  same("2 < 3 & 4 > 1", "2 &lt; 3 &amp; 4 &gt; 1");
  same(":x: I couldn't complete this", ":x: I couldn't complete this");
  assert.notEqual(comparableText("Done."), comparableText("Done, that one too."));
  assert.notEqual(comparableText("Due at 10:30"), comparableText("Due at 10:45"));
  // Nothing to know it by.
  assert.equal(comparableText("👍"), "");
});

test("a post is found also behind more than one page of newer messages, and past ten pages Slack counts as unable to say", async (t) => {
  const w = world(t);
  const since = Math.floor(NOW / 1000);
  const filler = (n: number, from: number) =>
    Array.from({ length: n }, (_, i) => ({
      ts: ts(NOW + (from + i) * 1000),
      user: OWNER,
      text: `note ${from + i}`,
    }));
  w.add("CBUSY", { name: "busy" }, [
    { ts: ts(NOW + 1000), user: "UBOT", text: "It is due Sunday." },
    // A post of the bot's with nothing to know it by, as Slack returns an emoji.
    { ts: ts(NOW + 1000, 5), user: "UBOT", text: ":white_check_mark:" },
    ...filler(450, 2),
  ]);
  w.add("CFULL", { name: "full" }, [
    { ts: ts(NOW + 1000), user: "UBOT", text: "It is due Sunday." },
    ...filler(2_100, 2),
  ]);
  w.add("CNONE", { name: "none" }, filler(450, 2));
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async () => {
      throw new Error("nothing is sent in this test");
    },
  });
  const find = (channel: string, as = "reply:one") =>
    only.gateway.slack.findOwnPost({ channel, since, text: "It is due Sunday.", as });
  assert.equal(await find("CBUSY"), ts(NOW + 1000));
  assert.equal(await find("CNONE"), null);
  assert.equal(await find("CFULL"), undefined);
  // The post that was found is that owner's from then on: found again under the same name, and
  // never taken for another's that reads the same.
  assert.equal(await find("CBUSY"), ts(NOW + 1000));
  assert.equal(await find("CBUSY", "reply:two"), null);
  // An emoji alone has no letters to know it by. It is taken for a post of the bot's that has
  // none either, which is as much as Slack can say, and only while that post is nobody else's.
  const emoji = (channel: string, as: string) =>
    only.gateway.slack.findOwnPost({ channel, since, text: "👍", as });
  assert.equal(await emoji("CNONE", "reply:three"), null);
  assert.equal(await emoji("CBUSY", "reply:three"), ts(NOW + 1000, 5));
  assert.equal(await emoji("CBUSY", "reply:four"), null);
});

// ── 11. A message that arrives while Slack does not say who the bot is ────────────────────────
// Which posts are the bot's own, and which messages address it, is judged by the bot's identity.
// Without it a message that names the bot would be let go as not meant for it. It stays held
// instead, and is handled again shortly.

async function namesTheBot(t: TestContext, slackSaysWhoTheBotIs: boolean) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CGENERAL", { name: "general" });
  w.state.anonymous = !slackSaysWhoTheBotIs;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => "It is due Sunday."),
    timing: { recallAfterMs: [40], clock: () => NOW },
  });
  only.gateway.start();
  const sentAt = ts(NOW - MINUTE);
  await only.gateway
    .handleSlackMessage(inChannel("CGENERAL", sentAt, "<@UBOT> when is it due?"), "TTEST")
    .catch(() => {});
  const meanwhile = { sent: only.sent.length, held: only.unsettled() };
  w.state.anonymous = false;
  await until(() => only.sent.length === 1, "the message was given to the agent");
  await until(() => only.turns()[0]?.status === "done", "the message was answered");
  await only.gateway.settled();
  return { meanwhile, sent: only.sent.length, held: only.unsettled(), key: `CGENERAL:${sentAt}` };
}

test("control: a message that names the bot is answered", async (t) => {
  const outcome = await namesTheBot(t, true);
  assert.deepEqual(outcome.meanwhile, { sent: 1, held: [] });
  assert.deepEqual([outcome.sent, outcome.held], [1, []]);
});

test("a message that names the bot while Slack does not say who the bot is stays held, and is answered once Slack does", async (t) => {
  const outcome = await namesTheBot(t, false);
  assert.deepEqual(outcome.meanwhile, { sent: 0, held: [outcome.key] });
  assert.deepEqual([outcome.sent, outcome.held], [1, []]);
});

test("a message is not held over one request for who the bot is that Slack did not answer", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CGENERAL", { name: "general" });
  w.state.anonymousFor = 2;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => "It is due Sunday."),
    // No recall in this test's time: the message is answered by the handler that took it.
    timing: { recallAfterMs: [3_600_000], clock: () => NOW },
  });
  only.gateway.start();
  await only.gateway.handleSlackMessage(
    inChannel("CGENERAL", ts(NOW - MINUTE), "<@UBOT> when is it due?"),
    "TTEST",
  );
  await until(() => only.turns()[0]?.status === "done", "the message was answered");
  assert.equal(only.sent.length, 1);
  assert.deepEqual(only.unsettled(), []);
});

// ── 12. A worker stopped while Paperclip opens the session ────────────────────────────────────

test("a worker stopped while Paperclip opens the session asks for no run, and the next worker sends the message once", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  let opened = () => {};
  let asked = 0;
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "It is due Sunday."),
    open: () =>
      new Promise<void>((resolve) => {
        asked++;
        opened = resolve;
      }),
  });
  const handling = before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => asked === 1, "the session is being opened");
  const closed = before.gateway.stop(20);
  opened();
  await closed;
  await handling;
  assert.equal(before.sent.length, 0);

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "It is due Sunday."),
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  // Paperclip was never asked for a run, so the first look is enough.
  await after.gateway.followDueTurns({ all: true });
  await until(() => after.turns()[0]?.status === "done", "the next worker answered it");
  assert.equal(after.sent.length, 1);
  assert.deepEqual(w.texts(), ["It is due Sunday."]);
});

test("a worker stopped while Paperclip opens the session asks for no run, also while it waits for another conversation's reply to be recorded", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  w.add("COTHER", { name: "leon-703" });
  const reply = "It is due Sunday.";
  let opened = () => {};
  let asked = 0;
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => reply),
    // The first conversation's session opens at once. The second one's is still being opened.
    open: () =>
      ++asked === 1
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            opened = resolve;
          }),
  });
  // The first conversation's reply is being posted, which a stopping worker waits for.
  const post = w.gate((what, body) => what === "chat.postMessage" && body.text === reply);
  const first = before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the first reply's post is under way");
  const second = before.gateway
    .handleSlackMessage(inChannel("COTHER", ts(NOW - 9 * MINUTE), "and the other one?"), "TTEST")
    .catch(() => {});
  await until(() => asked === 2, "the second session is being opened");
  const closed = before.gateway.stop(2_000);
  // The session opens while the worker, stopped, still has its database open.
  opened();
  await second;
  assert.equal(before.sent.length, 1, "the stopped worker asked for no run");
  post.open();
  await closed;
  await first;

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "The other one is due Monday."),
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  await until(
    () => after.turns().every((turn) => turn.status === "done"),
    "the next worker answered the second message",
  );
  assert.equal(after.sent.length, 1);
  assert.deepEqual(w.texts(), [reply, "The other one is due Monday."]);
});

// ── 13. What a build without these records left under way ─────────────────────────────────────
// The two records (`start_asked_at`, `post_began_at`) are new columns. What an earlier build left
// under way has neither, and is taken for in doubt once, when the columns are added.

test("a reply an earlier build left being posted is asked for before it is posted by the first build that keeps the record", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  const reply = "It is due Sunday.";
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, { dataDir, apiKey: "board-key", send: answering(w.runs, () => reply) });
  // Killed with the reply's post under way, which Slack takes.
  const post = w.gate((what, body) => what === "chat.postMessage" && body.text === reply);
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the reply's post is under way");
  before.kill();
  post.open();
  await until(() => w.texts().includes(reply), "Slack took the reply");
  // As the earlier build left it: without the columns.
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  db.exec("ALTER TABLE active_turns DROP COLUMN post_began_at");
  db.exec("ALTER TABLE active_turns DROP COLUMN start_asked_at");
  db.close();

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    after.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(w.texts().filter((text) => text === reply).length, 1);
});

// ── 14. A message that arrives while an earlier one's run is being looked for ─────────────────
// For the time of the look, the queued turn is on record as running, and not yet in its
// conversation's chain. A message that arrives just then waits like one that arrives while the
// turn is queued, and is started behind it.

test("a message that arrives while the run of an earlier one is being looked for is not started before it", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  let refused = true;
  const answer = answering(w.runs, (n) => `Answer ${n}.`);
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async (sent) => {
      if (refused) throw new Error(HOST_DISPOSED_MESSAGE);
      return answer(sent);
    },
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "email the draft to the whole team"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["queued"],
  );
  refused = false;
  const look = w.gate((what) => what === "GET /api/companies/company-1/heartbeat-runs");
  const following = only.gateway.followDueTurns({ all: true });
  await until(() => look.waiting() === 1, "the look for a run is under way");
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 9 * MINUTE), "stop, do not send it yet"),
    "TTEST",
  );
  await delay(30);
  assert.equal(only.sent.length, 1, "nothing is sent while the look is under way");
  look.open();
  await following;
  await until(
    () => only.turns().length === 2 && only.turns().every((turn) => turn.status === "done"),
    "both messages were answered",
  );
  await only.gateway.settled();
  assert.deepEqual(
    only.sent.slice(1).map((prompt) => ({
      older: prompt.includes("email the draft to the whole team"),
      newer: prompt.includes("stop, do not send it yet"),
    })),
    [
      { older: true, newer: false },
      { older: false, newer: true },
    ],
  );
  assert.deepEqual(only.unsettled(), []);
});

// ── 15. A post Slack took without answering, while it takes posts and cannot be read ──────────
// While Slack cannot say whether it has a text, the text is not posted again, also when Slack
// would take it: the reading and the posting of a conversation do not fail together.

test("a reply Slack took without answering is not posted on top while Slack cannot say whether it has it", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const reply = "It is due Sunday.";
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answering(w.runs, () => reply),
    timing: { followTickMs: 3_600_000 },
  });
  let troubled = false;
  let posts = 0;
  w.state.lost = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== reply || posts++ > 0) return false;
    troubled = true;
    return true;
  };
  w.state.unreadable = () => troubled;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.delivered]),
    [["delivering", 0]],
  );
  // The follower's tries while Slack still cannot say.
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  assert.equal(w.texts().filter((text) => text === reply).length, 1);
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["delivering"],
  );
  troubled = false;
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(w.texts().filter((text) => text === reply).length, 1);
});

test("an answer that pings the owner, taken by Slack without answering, is not posted on top while Slack cannot say", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  const answer = `<@${OWNER}> It is due Sunday.`;
  let muse: MuseService | undefined;
  t.after(() => muse?.stop());
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => answer),
    timing: { followTickMs: 3_600_000 },
    hooks: (gateway) => {
      const service = (): MuseService =>
        (muse ??= new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        }));
      return {
        onStartTaskThread: (turn) => service().onStartTaskThread(turn),
        onTaskTurnFinished: (turn, finalText, opts) =>
          service().onTaskTurnFinished(turn, finalText, opts),
        onTaskTurnNotice: (turn, notice) => service().onTaskTurnNotice(turn, notice),
      };
    },
  });
  let troubled = false;
  let posts = 0;
  w.state.lost = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== answer || posts++ > 0) return false;
    troubled = true;
    return true;
  };
  w.state.unreadable = () => troubled;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  assert.equal(w.texts().filter((text) => text === answer).length, 1);
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["delivering"],
  );
  troubled = false;
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(w.texts().filter((text) => text === answer).length, 1);
});

// ── 16. How long a post stays in doubt ─────────────────────────────────────────────────────────
// While Slack cannot say whether it has a text, the text is not posted on top. That has an end:
// after six tries in a row without an answer the text is posted all the same, since one posted
// twice is better than one never posted. A place Slack says the bot cannot read at all is not
// asked about again. And an error after which Slack may have taken the post all the same is no
// refusal: Slack is asked before the text is posted again.

async function replyThatNeverReachedSlack(t: TestContext, readsAnswer: string | null) {
  const w = world(t);
  w.state.keepPosts = true;
  const reply = "It is due Sunday.";
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answering(w.runs, () => reply),
    timing: { followTickMs: 3_600_000 },
  });
  // The connection drops under the reply's post, once, and Slack has nothing.
  let posts = 0;
  w.state.dropped = (method, body) =>
    method === "chat.postMessage" && body.text === reply && posts++ === 0;
  w.state.unreadable = () => readsAnswer !== null;
  if (readsAnswer) w.state.unreadableAs = readsAnswer;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  const posted = (): number => w.texts().filter((text) => text === reply).length;
  const atOnce = { posted: posted(), statuses: only.turns().map((turn) => turn.status) };
  const tries: number[] = [];
  for (let look = 0; look < 6; look++) {
    await only.gateway.followDueTurns({ all: true });
    tries.push(posted());
  }
  return { atOnce, tries, statuses: only.turns().map((turn) => turn.status) };
}

test("control: a reply that never reached Slack is posted at once when Slack says it does not have it", async (t) => {
  assert.deepEqual(await replyThatNeverReachedSlack(t, null), {
    atOnce: { posted: 1, statuses: ["done"] },
    tries: [1, 1, 1, 1, 1, 1],
    statuses: ["done"],
  });
});

test("a reply that never reached Slack is posted after six tries at which Slack could not say whether it has it", async (t) => {
  assert.deepEqual(await replyThatNeverReachedSlack(t, "internal_error"), {
    atOnce: { posted: 0, statuses: ["delivering"] },
    tries: [0, 0, 0, 0, 0, 1],
    statuses: ["done"],
  });
});

for (const refusal of [
  "missing_scope",
  "not_in_channel",
  "thread_not_found",
  "channel_not_found",
]) {
  test(`a reply that never reached Slack is posted at once where Slack will not let the bot read (${refusal})`, async (t) => {
    assert.deepEqual(await replyThatNeverReachedSlack(t, refusal), {
      atOnce: { posted: 1, statuses: ["done"] },
      tries: [1, 1, 1, 1, 1, 1],
      statuses: ["done"],
    });
  });
}

for (const error of ["internal_error", "fatal_error"]) {
  test(`a reply Slack took and answered with ${error} is not posted again`, async (t) => {
    const w = world(t);
    w.state.keepPosts = true;
    const reply = "It is due Sunday.";
    w.add("CISSUE", { name: "leon-702" });
    const only = worker(t, {
      dataDir: sharedDir(t),
      apiKey: "board-key",
      send: answering(w.runs, () => reply),
      timing: { followTickMs: 3_600_000 },
    });
    let posts = 0;
    w.state.tookAndSaid = (method, body) =>
      method === "chat.postMessage" && body.text === reply && posts++ === 0
        ? { ok: false, error }
        : null;
    await only.gateway.handleSlackMessage(
      inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
      "TTEST",
    );
    for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
    assert.deepEqual(
      only.turns().map((turn) => turn.status),
      ["done"],
    );
    assert.equal(w.texts().filter((text) => text === reply).length, 1);
  });
}

test("a failure notice that never reached Slack is posted after six tries at which Slack could not say whether it has it", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: runThatFails,
    timing: { followTickMs: 3_600_000 },
  });
  let posts = 0;
  w.state.dropped = (method, body) =>
    method === "chat.postMessage" && isNotice(String(body.text)) && posts++ === 0;
  w.state.unreadable = () => true;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  const notices = (): number => w.texts().filter(isNotice).length;
  assert.equal(notices(), 0);
  const tries: number[] = [];
  for (let look = 0; look < 7; look++) {
    await only.gateway.followDueTurns({ all: true });
    tries.push(notices());
  }
  assert.deepEqual(tries, [0, 0, 0, 0, 0, 1, 1]);
  assert.deepEqual(
    only.turns().map((turn) => turn.reply),
    [null],
  );
});

test("the tries at which Slack could not say whether it has a failure notice count in a row: an answer in between starts the count again", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: runThatFails,
    timing: { followTickMs: 3_600_000 },
  });
  // Slack answers every post of the notice with an error that says nothing of whether it took
  // it, and it took none of them.
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && isNotice(String(body.text))
      ? { ok: false, error: "internal_error" }
      : null;
  // Which reads of the channel Slack answers, in order. It answers none that is not listed.
  const answered: boolean[] = [];
  w.state.unreadable = () => !(answered.shift() ?? false);
  const posts = (): number =>
    w.calls.filter((call) => call.method === "chat.postMessage" && isNotice(String(call.body.text)))
      .length;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.equal(posts(), 1);
  // Five tries at which Slack cannot say: nothing is posted on top.
  for (let look = 0; look < 5; look++) await only.gateway.followDueTurns({ all: true });
  assert.equal(posts(), 1);
  // Slack answers once, that it has no such post: posted again, and in doubt again.
  answered.push(true);
  await only.gateway.followDueTurns({ all: true });
  assert.equal(posts(), 2);
  // The next try Slack cannot answer is the first of six, not the sixth.
  for (let look = 0; look < 5; look++) await only.gateway.followDueTurns({ all: true });
  assert.equal(posts(), 2);
  await only.gateway.followDueTurns({ all: true });
  assert.equal(posts(), 3);
});

test("an answer that pings the owner, which never reached Slack, is posted after six tries at which Slack could not say", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  const answer = `<@${OWNER}> It is due Sunday.`;
  let muse: MuseService | undefined;
  t.after(() => muse?.stop());
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => answer),
    timing: { followTickMs: 3_600_000 },
    hooks: (gateway) => {
      const service = (): MuseService =>
        (muse ??= new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        }));
      return {
        onStartTaskThread: (turn) => service().onStartTaskThread(turn),
        onTaskTurnFinished: (turn, finalText, opts) =>
          service().onTaskTurnFinished(turn, finalText, opts),
        onTaskTurnNotice: (turn, notice) => service().onTaskTurnNotice(turn, notice),
      };
    },
  });
  let troubled = false;
  let posts = 0;
  w.state.dropped = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== answer || posts++ > 0) return false;
    troubled = true;
    return true;
  };
  w.state.unreadable = () => troubled;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  const posted = (): number => w.texts().filter((text) => text === answer).length;
  const tries: number[] = [];
  for (let look = 0; look < 6; look++) {
    await only.gateway.followDueTurns({ all: true });
    tries.push(posted());
  }
  assert.deepEqual(tries, [0, 0, 0, 0, 0, 1]);
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
});

test("a card Slack cannot say anything about for three turns in a row is opened all the same", async (t) => {
  const { w, muse, opening, opened } = cards(t);
  // The first card never reached Slack, and Slack answers no read of the channel from then on.
  let troubled = false;
  let posts = 0;
  w.state.dropped = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== CARD || posts++ > 0) return false;
    troubled = true;
    return true;
  };
  w.state.unreadable = () => troubled;
  const got: (string | undefined)[] = [];
  for (let turn = 0; turn < 4; turn++) {
    got.push((await muse.onStartTaskThread(issueTurn(ts(NOW - (10 - turn) * MINUTE)))).progressTs);
  }
  assert.deepEqual(
    got.map((progressTs) => progressTs !== undefined),
    [false, false, false, true],
  );
  assert.equal(opened(), 1);
  assert.equal(opening(), 0);
});

test("a card Slack took and answered with an error is taken up, and none is opened on top", async (t) => {
  const { w, muse, opening, opened } = cards(t);
  let posts = 0;
  w.state.tookAndSaid = (method, body) =>
    method === "chat.postMessage" && body.text === CARD && posts++ === 0
      ? { ok: false, error: "fatal_error" }
      : null;
  const first = await muse.onStartTaskThread(issueTurn(ts(NOW - 10 * MINUTE)));
  assert.ok(first.progressTs);
  const second = await muse.onStartTaskThread(issueTurn(ts(NOW - 9 * MINUTE)));
  assert.equal(second.progressTs, first.progressTs);
  assert.equal(opened(), 1);
  assert.equal(opening(), 0);
});

test("Slack's answer that the bot cannot read a place is told from no answer", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async () => {
      throw new Error("nothing is sent in this test");
    },
  });
  const since = Math.floor(NOW / 1000);
  w.state.unreadable = () => true;
  const answers: Record<string, string | null | undefined> = {};
  for (const error of ["missing_scope", "thread_not_found", "internal_error", "ratelimited"]) {
    w.state.unreadableAs = error;
    answers[error] = await only.gateway.slack.findOwnPost({
      channel: "CISSUE",
      thread: ts(NOW),
      since,
      text: "It is due Sunday.",
      as: "reply:one",
    });
  }
  assert.deepEqual(answers, {
    missing_scope: null,
    thread_not_found: null,
    internal_error: undefined,
    ratelimited: undefined,
  });
});

// ── 17. A stopped turn's messages, between the stop and the turn that takes them ──────────────
// A turn whose run was stopped for the owner's newer message hands its messages to the turn of
// the newer one. Between the two they would be in this worker's memory only, so they are held
// again in the same write that ends the turn. A worker that ends just then, while it takes the
// hourglass off the stopped turn's message, leaves both messages to the next worker.

test("a worker killed just after a run was stopped for a newer message leaves both messages held, and the next worker answers them in one turn", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  let starts = 0;
  let emitFirst: Parameters<Send>[0]["emit"] = () => {};
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      // Paperclip skips the first wakeup: the message waits with an hourglass and is sent again.
      if (++starts === 1) throw new Error("Agent wakeup was skipped by heartbeat policy");
      emitFirst = emit;
      w.runs.set(RUN.one, { id: RUN.one, status: "running" });
      return { runId: RUN.one };
    },
    timing: { followTickMs: 3_600_000, redirectCheckMs: 3 },
  });
  w.state.cancel = (runId) => {
    setTimeout(() => {
      w.runs.set(runId, {
        id: runId,
        status: "cancelled",
        error: "Cancelled by a board operator",
        finishedAt: new Date().toISOString(),
      });
      emitFirst({
        runId,
        eventType: "error",
        message: "Cancelled by a board operator",
        payload: { status: "cancelled", error: "Cancelled by a board operator" },
      });
    }, 10);
    return { id: runId, status: "running" };
  };
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", first, "email the draft to the whole team"),
    "TTEST",
  );
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["queued"],
  );
  void before.gateway.followDueTurns({ all: true }).catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the message was sent again and runs");

  const hourglassOff = w.gate((what) => what === "reactions.remove");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, "stop, do not send it yet"), "TTEST")
    .catch(() => {});
  await until(() => hourglassOff.waiting() === 1, "the stopped turn's hourglass is coming off");
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["redirected"],
  );
  assert.deepEqual(before.unsettled(), [`CISSUE:${first}`, `CISSUE:${second}`]);
  before.kill();
  hourglassOff.open();

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "Understood."),
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  await until(
    () => after.sent.length === 1 && after.unsettled().length === 0,
    "the next worker gave both messages to the agent",
  );
  await until(
    () => after.turns().every((turn) => ["redirected", "done"].includes(turn.status)),
    "the turn that took both ended",
  );
  const prompt = after.sent[0] ?? "";
  assert.ok(prompt.includes("email the draft to the whole team"), "the stopped message is in it");
  assert.ok(prompt.includes("stop, do not send it yet"), "the newer message is in it");
  assert.equal(w.texts().filter((text) => text === "Understood.").length, 1);
});
