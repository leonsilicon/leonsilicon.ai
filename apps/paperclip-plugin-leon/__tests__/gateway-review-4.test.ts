/**
 * Sequences a fourth outside review of 2026-12-09 found in which the gateway did not do what the
 * README's "Reliability" section says, and the ones that came of fixing them. Each numbered
 * section states the sequence and what went wrong in it. A test marked "control" shows the same
 * sequence without the fault's cause. The other's title states what holds.
 *
 * The harness (`world`, `worker`, `gate`, ...) is a copy of the one in gateway-doubts.test.ts, with
 * these additions: Slack keeps the reactions on each message (`w.reactions`), an update of a
 * message changes what Slack shows of it (`w.shown`), and each post gets a `ts` of its own.
 *
 * Sections 1 to 11 are numbered in the order the review found them, not by what they cost the
 * owner: 1, 1b and 2 gave the agent a conversation's messages out of order; 3, 4, 5 and 11 lost
 * an answer or a notice; 7 and 9 posted something twice; 6 and 8 left a card or a reaction for
 * good; 10 was a write to a closed database. Sections 12 and on are about the mechanisms the
 * fixes brought: whose each post is, the limit on a wait for a run to stop, messages taken in one
 * at a time, marks that are owed, and a build without the markers running in between.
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
import { SlackGateway, type SlackGatewayHooks, type SlackGatewayTiming } from "#slack-gateway";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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
    unreadable: (_method: string): boolean => false,
    /** What Slack says to a read it does not answer. */
    unreadableAs: "internal_error",
    /** A request Paperclip's REST API does not answer (it answers 503). */
    apiDown: (_what: string): boolean => false,
    /** Slack does not say who the bot is. */
    anonymous: false,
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
      if (state.anonymous) return Response.json({ ok: false, error: "internal_error" });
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

/** Change what is on record between two workers, as time or another build would have. */
function rewrite(dataDir: string, sql: string, ...values: number[]): void {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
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
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-review-4-"));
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

/** The cards' service on the gateway's Slack client, as the plugin wires it. */
function withCards(t: TestContext, dataDir: string) {
  let muse: MuseService | undefined;
  t.after(() => muse?.stop());
  return (gateway: () => SlackGateway): SlackGatewayHooks => {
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
  };
}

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

// ── 1. A third message while the next worker waits for a redirected run to stop ───────────────
// The owner's newer message stops the running turn's run (a redirect). The worker ends while
// Paperclip is stopping the run. The next worker puts the newer message back among the waiting
// and leaves it there until the run has stopped (`redirectPending`), so that one turn answers the
// stopped message and the newer one, oldest first. A third message that arrives in that time is
// started at once (`runWaitingTurn` does not look at `redirectPending`) and takes the waiting one
// with it: the agent is given the two newer messages first, and the stopped one alone after them,
// as if it were the later word. In one worker the same three messages are answered in one turn.

async function thirdMessageDuringARedirect(
  t: TestContext,
  how: { workerEnds: boolean; beforeFirstTick?: boolean; byAnEarlierBuild?: boolean },
) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  const third = ts(NOW - 8 * MINUTE);
  w.add("CISSUE", { name: "leon-711" });
  // Paperclip takes the request to stop the run, and the run's process ends a moment later.
  w.state.cancel = (runId) => ({ ...w.runs.get(runId), id: runId, status: "running" });
  let started = 0;
  const send: Send = async ({ emit, context }) => {
    const n = ++started;
    if (n === 1) {
      // The first message's run, which goes on until it is stopped.
      w.runs.set(RUN.one, { id: RUN.one, status: "running", contextSnapshot: context });
      return { runId: RUN.one };
    }
    const runId = `11111111-1111-4111-8111-0000000007${String(n).padStart(2, "0")}`;
    w.runs.set(runId, {
      id: runId,
      status: "succeeded",
      contextSnapshot: context,
      resultJson: { summary: `Answer ${n}.` },
    });
    setImmediate(() => emit({ runId, eventType: "done", message: `Answer ${n}.` }));
    return { runId };
  };
  const stopTheRun = (): void => {
    w.runs.set(RUN.one, {
      ...w.runs.get(RUN.one),
      id: RUN.one,
      status: "cancelled",
      error: "Cancelled by a board operator",
      finishedAt: new Date().toISOString(),
    });
  };

  const before = worker(t, { dataDir, apiKey: "board-key", send });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", first, OLDER), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, NEWER), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");

  let last = before;
  if (how.workerEnds) {
    before.kill();
    assert.deepEqual(
      before.turns().map((turn) => [turn.status, turn.run_id]),
      [["running", RUN.one]],
    );
    assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);
    // An earlier build wrote 1 for a stop that was asked for, not when.
    if (how.byAnEarlierBuild) rewrite(dataDir, "UPDATE active_turns SET redirect_asked = 1");
    last = worker(t, {
      dataDir,
      apiKey: "board-key",
      send,
      // The test makes the follower's ticks itself.
      timing: { followTickMs: 3_600_000 },
    });
    last.gateway.start();
    if (!how.beforeFirstTick) {
      // The next worker's first tick: the newer message is put back, and the run is still stopping.
      await last.gateway.followDueTurns({ all: true });
      assert.deepEqual(
        last.turns().map((turn) => [turn.status, turn.run_id]),
        [["following", RUN.one]],
      );
      assert.equal(last.sent.length, 0, "nothing is started while the run is being stopped");
    }
  }
  // The owner's third message arrives while the run is still stopping.
  void last.gateway.handleSlackMessage(inChannel("CISSUE", third, NEWEST), "TTEST").catch(() => {});
  await delay(40);
  stopTheRun();
  for (let look = 0; look < 5; look++) {
    await last.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await until(
    () =>
      last.turns().every((turn) => !["running", "queued", "following"].includes(turn.status)) &&
      last.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await last.gateway.settled();
  // What the agent was given after the first run, in order.
  return given(how.workerEnds ? last.sent : last.sent.slice(1));
}

test("1 control: a third message that arrives while a run is being stopped is answered with the two before it, oldest first", async (t) => {
  assert.deepEqual(await thirdMessageDuringARedirect(t, { workerEnds: false }), [
    "older+newer+newest",
  ]);
});

test("1: after a worker ended during a redirect, a third message does not reach the agent before the stopped turn's message", async (t) => {
  const prompts = await thirdMessageDuringARedirect(t, { workerEnds: true });
  assert.ok(
    prompts[0]?.startsWith("older"),
    `the agent was given, in this order: ${JSON.stringify(prompts)}`,
  );
});

// The same cause, earlier still: the next worker puts back what the last one held at its first
// tick, a second after it starts, and its socket takes messages before that.
test("1b: nor when the third message arrives in the next worker's first second, before the held one is put back", async (t) => {
  const prompts = await thirdMessageDuringARedirect(t, { workerEnds: true, beforeFirstTick: true });
  assert.ok(
    prompts[0]?.startsWith("older"),
    `the agent was given, in this order: ${JSON.stringify(prompts)}`,
  );
});

test("1c: nor when the worker that ended was an earlier build, which did not record when it asked", async (t) => {
  const prompts = await thirdMessageDuringARedirect(t, {
    workerEnds: true,
    byAnEarlierBuild: true,
  });
  assert.deepEqual(prompts, ["older+newer+newest"]);
});

// ── 2. A message held because Slack did not say who the bot is, and a newer one after it ──────
// A message that arrives while `auth.test` is not answered stays held and is handled again after
// a minute (`recallSoon`). Nothing keeps the later messages of its conversation waiting for it:
// one that arrives once Slack answers again is started at once, and the held one a minute later.
// The agent is given the newer message first and the older one after it, the order the README
// rules out for a turn that is on record without a run ("as if it were the later word").

async function olderMessageHeldForIdentity(t: TestContext, slackSaysWhoTheBotIs: boolean) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  w.state.anonymous = !slackSaysWhoTheBotIs;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, (n) => `Answer ${n}.`),
    // A minute, shortened.
    timing: { recallAfterMs: [250], clock: () => NOW },
  });
  only.gateway.start();
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 2 * MINUTE), OLDER), "TTEST")
    .catch(() => {});
  // Slack answers again, and the owner's next message arrives before the minute is over.
  w.state.anonymous = false;
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST")
    .catch(() => {});
  await until(
    () =>
      only.sent.some((prompt) => prompt.includes(OLDER)) &&
      only.sent.some((prompt) => prompt.includes(NEWER)) &&
      only.turns().every((turn) => turn.status === "done") &&
      only.unsettled().length === 0,
    "both messages were answered",
  );
  await only.gateway.settled();
  return given(only.sent);
}

test("2 control: two messages of a conversation reach the agent in the order they were sent", async (t) => {
  assert.deepEqual(await olderMessageHeldForIdentity(t, true), ["older", "newer"]);
});

test("2: a message held because Slack did not say who the bot is reaches the agent before a newer one of its conversation", async (t) => {
  const prompts = await olderMessageHeldForIdentity(t, false);
  assert.ok(
    prompts[0]?.startsWith("older"),
    `the agent was given, in this order: ${JSON.stringify(prompts)}`,
  );
});

// ── 3. A reply whose post never reached Slack, after another reply that reads the same ────────
// A post that got no answer is looked for by its text among what the bot posted since 30 seconds
// before it (`post`, `POST_CLOCK_SECONDS`). The reply of the turn before, when it reads the same
// and is less than 30 seconds old, is taken for it: the second reply counts as posted, its turn
// as done and its message gets the check mark, and Slack never had it. The README says a reply
// is never taken for another one that reads the same.

async function secondReplyNeverReachedSlack(t: TestContext, replies: [string, string]) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answering(w.runs, (n) => replies[n - 1] ?? ""),
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "archive the old report"),
    "TTEST",
  );
  assert.deepEqual(w.texts(), [replies[0]]);
  // The connection drops under the second reply's post, once: Slack has nothing of it.
  let drops = 0;
  w.state.dropped = (method, body) =>
    method === "chat.postMessage" && body.text === replies[1] && drops++ === 0;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 9 * MINUTE), "and the one from last year"),
    "TTEST",
  );
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  return { statuses: only.turns().map((turn) => turn.status), slackHas: w.shown("CISSUE") };
}

test("3 control: a reply whose post never reached Slack is posted at the next try", async (t) => {
  assert.deepEqual(await secondReplyNeverReachedSlack(t, ["Done.", "Done, that one too."]), {
    statuses: ["done", "done"],
    slackHas: ["Done.", "Done, that one too."],
  });
});

test("3: a reply whose post never reached Slack is posted at the next try, also when the reply before it reads the same", async (t) => {
  assert.deepEqual(await secondReplyNeverReachedSlack(t, ["Done.", "Done."]), {
    statuses: ["done", "done"],
    slackHas: ["Done.", "Done."],
  });
});

// ── 4. A follow-up whose start Paperclip did not answer in time ───────────────────────────────
// Whether a turn is a top-level follow-up in a channel that has a Task Progress card is worked
// out when the turn starts (`onStartTaskThread`), after the turn went on record, and is written
// to the record only once Paperclip has said which run it started (`onRunStarted`). A run that is
// found later, because Paperclip did not answer the start in time or the worker ended first, is
// delivered from the record without it. The follow-up's answer is then written over the card's
// answer instead of being posted: the owner gets no message, and the task's answer is gone.

async function followUpInAChannelWithACard(t: TestContext, how: { startAnswered: boolean }) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  let started = 0;
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    timing: { followTickMs: 3_600_000 },
    hooks: withCards(t, dataDir),
    send: async ({ emit, context }) => {
      const n = ++started;
      const runId = `11111111-1111-4111-8111-0000000007${String(n).padStart(2, "0")}`;
      const text = n === 1 ? "It is due Sunday." : "Ana grades it.";
      w.runs.set(runId, {
        id: runId,
        status: "succeeded",
        createdAt: new Date().toISOString(),
        contextSnapshot: context,
        resultJson: { summary: text },
      });
      // Paperclip starts the follow-up's run, and its answer comes too late for the SDK.
      if (n === 2 && !how.startAnswered) throw new Error(START_TIMED_OUT);
      setImmediate(() => emit({ runId, eventType: "done", message: text }));
      return { runId };
    },
  });
  // The issue's first message: its answer goes on the Task Progress card.
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  const cardBefore = w.shown("CISSUE");
  // A top-level follow-up: its answer is a message of its own, by the owner's rule.
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 5 * MINUTE), "and who grades it?"),
    "TTEST",
  );
  for (let look = 0; look < 5; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await only.gateway.settled();
  const [card = "", ...messages] = w.shown("CISSUE");
  return {
    statuses: only.turns().map((turn) => turn.status),
    cardHadTheFirstAnswer: cardBefore.length === 1 && cardBefore[0]?.includes("It is due Sunday."),
    cardStillHasTheFirstAnswer: card.includes("It is due Sunday."),
    followUpPostedAsAMessage: messages.some((text) => text.includes("Ana grades it.")),
  };
}

test("4 control: a top-level follow-up's answer is posted as a message, and the card keeps the task's answer", async (t) => {
  assert.deepEqual(await followUpInAChannelWithACard(t, { startAnswered: true }), {
    statuses: ["done", "done"],
    cardHadTheFirstAnswer: true,
    cardStillHasTheFirstAnswer: true,
    followUpPostedAsAMessage: true,
  });
});

test("4: a top-level follow-up whose start Paperclip answered too late has its answer posted as a message, not written over the card", async (t) => {
  assert.deepEqual(await followUpInAChannelWithACard(t, { startAnswered: false }), {
    statuses: ["done", "done"],
    cardHadTheFirstAnswer: true,
    cardStillHasTheFirstAnswer: true,
    followUpPostedAsAMessage: true,
  });
});

// ── 5. A failure notice Slack takes neither where it belongs nor in the owner's DM ────────────
// A reply nobody could be given stays on record (`undeliverable`), and the status says so. A
// failure notice does not: when Slack will never take it where it belongs, or has refused it for
// six hours, it goes to the owner's DM, and whatever the DM answers, the notice is struck from the
// record (`postOwed` does not look at what `tellOwner` returns). One refusal of that one post, and
// the owner is never told that the turn failed; the status says nothing either.

async function failureNoticeAfterTheBotLeftTheChannel(t: TestContext, how: { dmBusy: boolean }) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  let busy = how.dmBusy ? 1 : 0;
  w.state.refuse = (method, body) => {
    if (method !== "chat.postMessage") return null;
    // The bot was taken out of the channel while the run went on.
    if (body.channel === "CISSUE") return { ok: false, error: "not_in_channel" };
    // Slack is busy for the one moment the notice goes to the owner's DM instead.
    if (body.channel === "DOWNER" && busy-- > 0) return { ok: false, error: "service_unavailable" };
    return null;
  };
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: runThatFails,
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"),
    "TTEST",
  );
  assert.deepEqual(w.texts(), [], "Slack took nothing in the channel");
  for (let look = 0; look < 6; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await only.gateway.settled();
  const status = only.gateway.status();
  return {
    statuses: only.turns().map((turn) => turn.status),
    ownerWasTold: w.textsIn("DOWNER").some((text) => text.includes("I couldn't complete this")),
    // Either the notice is still owed, or the status names what could not be said.
    stillOwedOrNamed:
      only.turns().some((turn) => turn.reply !== null) ||
      status.repliesNotPosted !== null ||
      status.stuck !== null,
  };
}

test("5 control: a failure notice Slack will not take in the channel reaches the owner's DM", async (t) => {
  const outcome = await failureNoticeAfterTheBotLeftTheChannel(t, { dmBusy: false });
  assert.deepEqual(outcome.statuses, ["failed"]);
  assert.equal(outcome.ownerWasTold, true);
});

test("5: a failure notice the owner's DM did not take at the first try is not dropped without a word", async (t) => {
  const outcome = await failureNoticeAfterTheBotLeftTheChannel(t, { dmBusy: true });
  assert.deepEqual(outcome.statuses, ["failed"]);
  assert.ok(
    outcome.ownerWasTold || outcome.stillOwedOrNamed,
    "the owner was never told that the turn failed, the notice is owed no more, and the status says nothing",
  );
});

// ── 6. A Task Progress card Slack took while it could say nothing ─────────────────────────────
// The card's post gets no answer, and the read that asks Slack for it right away gets none
// either: a few seconds without Slack are enough. The turn goes on without a card, its answer is
// posted as a message, and the card Slack took says "Thinking…" from then on. Only the owner's
// next top-level message in that channel has the card looked for again (`onStartTaskThread`);
// nothing does when the turn ends, and the follower does not know the card.

async function firstMessageOfAnIssue(t: TestContext, how: { slackSilentForAMoment: boolean }) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  if (how.slackSilentForAMoment) {
    // Slack takes the card, the connection drops before its answer, and the read that follows
    // at once is not answered. Slack answers again by the time Paperclip has started the run.
    let lost = 0;
    w.state.lost = (method, body) =>
      method === "chat.postMessage" && String(body.text).includes("Thinking") && lost++ === 0;
    w.state.unreadable = (method) => method === "conversations.history" && w.runs.size === 0;
  }
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    timing: { followTickMs: 3_600_000 },
    hooks: withCards(t, dataDir),
    send: answering(w.runs, () => "It is due Sunday."),
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  for (let look = 0; look < 5; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await only.gateway.settled();
  const shown = w.shown("CISSUE");
  return {
    statuses: only.turns().map((turn) => turn.status),
    answerShown: shown.some((text) => text.includes("It is due Sunday.")),
    stillThinking: shown.filter((text) => text.includes("Thinking")).length,
  };
}

test("6 control: the Task Progress card of an answered message shows the answer", async (t) => {
  assert.deepEqual(await firstMessageOfAnIssue(t, { slackSilentForAMoment: false }), {
    statuses: ["done"],
    answerShown: true,
    stillThinking: 0,
  });
});

test('6: a card Slack took without saying so is not left saying "Thinking…" once its message is answered', async (t) => {
  assert.deepEqual(await firstMessageOfAnIssue(t, { slackSilentForAMoment: true }), {
    statuses: ["done"],
    answerShown: true,
    stillThinking: 0,
  });
});

// ── 7. A reply of emoji alone whose post got no answer ────────────────────────────────────────
// A post that got no answer is posted again only when Slack says the text is not there. For a
// text without a letter or a digit Slack is not asked at all: `findOwnPost` answers "not there"
// (`null`) where it cannot know, and the text is posted on top. Slack had taken the first one.

async function replyWhoseAnswerWasLost(t: TestContext, reply: string) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  // Slack takes the reply, and the connection drops before its answer, once.
  let lost = 0;
  w.state.lost = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE" && lost++ === 0;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => reply),
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "can you take this one?"),
    "TTEST",
  );
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  await only.gateway.settled();
  return { statuses: only.turns().map((turn) => turn.status), slackHas: w.shown("CISSUE") };
}

test("7 control: a reply Slack took without saying so is not posted again", async (t) => {
  assert.deepEqual(await replyWhoseAnswerWasLost(t, "On it 👍"), {
    statuses: ["done"],
    slackHas: ["On it 👍"],
  });
});

test("7: a reply of emoji alone that Slack took without saying so is not posted again", async (t) => {
  assert.deepEqual(await replyWhoseAnswerWasLost(t, "👍"), {
    statuses: ["done"],
    slackHas: ["👍"],
  });
});

// ── 8. The hourglass on a message that was answered ───────────────────────────────────────────
// A message whose turn waits carries the hourglass. When the turn is done its row says so first,
// and the reactions are changed after that, each asked of Slack once (`markMessages`). A removal
// Slack does not take, or a worker that ends between the two, leaves the hourglass on an answered
// message for good: nothing looks at a turn that is done.

async function answeredAfterAWait(t: TestContext, how: { removalRefusedOnce: boolean }) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  const at = ts(NOW - 10 * MINUTE);
  if (how.removalRefusedOnce) {
    let refused = 0;
    w.state.refuse = (method, body) =>
      method === "reactions.remove" && body.name === "hourglass_flowing_sand" && refused++ === 0
        ? { ok: false, error: "ratelimited" }
        : null;
  }
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    timing: { followTickMs: 3_600_000 },
    send: async ({ context }) => {
      // Paperclip starts the run, and says so too late for the SDK: the turn waits for its run.
      w.runs.set(RUN.one, {
        id: RUN.one,
        status: "succeeded",
        contextSnapshot: context,
        resultJson: { summary: "Booked." },
      });
      throw new Error(START_TIMED_OUT);
    },
  });
  await only.gateway.handleSlackMessage(inChannel("CISSUE", at, "book the room"), "TTEST");
  const whileWaiting = w.reactions("CISSUE", at);
  for (let look = 0; look < 6; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await only.gateway.settled();
  return {
    statuses: only.turns().map((turn) => turn.status),
    replies: w.texts(),
    hourglassWhileWaiting: whileWaiting.includes("hourglass_flowing_sand"),
    marks: w.reactions("CISSUE", at),
  };
}

test("8 control: the hourglass comes off a message once it is answered", async (t) => {
  assert.deepEqual(await answeredAfterAWait(t, { removalRefusedOnce: false }), {
    statuses: ["done"],
    replies: ["Booked."],
    hourglassWhileWaiting: true,
    marks: ["white_check_mark"],
  });
});

test("8: the hourglass comes off an answered message, also when Slack did not take its removal at the first try", async (t) => {
  assert.deepEqual(await answeredAfterAWait(t, { removalRefusedOnce: true }), {
    statuses: ["done"],
    replies: ["Booked."],
    hourglassWhileWaiting: true,
    marks: ["white_check_mark"],
  });
});

// ── 9. The list of missed messages, when Slack took it without saying so ──────────────────────
// A missed message more than two hours old is listed for the owner once (README, and
// `reportMissed`). The list is posted with one plain request: when Slack takes it and the answer
// is lost, it counts as not posted, the messages stay unrecorded, and every later read of the
// history lists them again, half an hour apart.

async function oldMessageFoundInTheHistory(t: TestContext, how: { answerLost: boolean }) {
  const w = world(t);
  // Slack shows the owner's DM with what the bot posted there, as it does when it is asked.
  w.state.keepPosts = true;
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => "Done."),
  });
  // The history was read to its end four hours ago. A message came an hour later, while the
  // gateway was not connected.
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  if (how.answerLost) {
    let lost = 0;
    w.state.lost = (method, body) =>
      method === "chat.postMessage" &&
      String(body.text).includes("Slack messages I missed") &&
      lost++ === 0;
  }
  await only.catchUp(NOW);
  await only.catchUp(NOW + 30 * MINUTE);
  await only.catchUp(NOW + 60 * MINUTE);
  await only.gateway.settled();
  return {
    givenToTheAgent: only.sent.length,
    lists: w.texts().filter((text) => text.includes("Slack messages I missed")).length,
  };
}

test("9 control: a missed message too old to act on is listed for the owner once", async (t) => {
  assert.deepEqual(await oldMessageFoundInTheHistory(t, { answerLost: false }), {
    givenToTheAgent: 0,
    lists: 1,
  });
});

test("9: a missed message too old to act on is listed once, also when Slack took the list without saying so", async (t) => {
  assert.deepEqual(await oldMessageFoundInTheHistory(t, { answerLost: true }), {
    givenToTheAgent: 0,
    lists: 1,
  });
});

// ── 10. A gateway stopped while Paperclip opens a session ─────────────────────────────────────
// `stop()` closes the database at once when nothing it tracks is in flight. The request that
// opens a conversation's session is not tracked, and the session is written down when the answer
// comes, without a look at whether the gateway stopped (`getOrCreatePaperclipSession`): a write to
// a closed database. It throws, and the turn's handler swallows what a stopped gateway throws.

async function stoppedAroundTheOpeningOfASession(t: TestContext, how: { openedFirst: boolean }) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  let opened = (): void => {};
  const opening = new Promise<void>((resolve) => {
    opened = resolve;
  });
  let asked = false;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => "Done."),
    open: () => {
      asked = true;
      return opening;
    },
  });
  // Every statement asked of the database after it was closed.
  const afterClose: string[] = [];
  let closed = false;
  const db = (only.gateway as unknown as { db: DatabaseSync }).db;
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  const note = (sql: string): void => {
    if (closed) afterClose.push(sql.trim().split(/\s+/).slice(0, 4).join(" "));
  };
  db.prepare = ((sql: string) => {
    note(sql);
    return prepare(sql);
  }) as typeof db.prepare;
  db.exec = ((sql: string) => {
    note(sql);
    exec(sql);
  }) as typeof db.exec;

  const handling = only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  await until(() => asked, "Paperclip is asked to open the session");
  if (how.openedFirst) {
    opened();
    await handling;
  }
  await only.gateway.stop();
  closed = true;
  // Paperclip's answer comes after the gateway stopped.
  opened();
  await handling;
  await delay(50);
  return afterClose;
}

test("10 control: a gateway stopped after its turn asks nothing more of its database", async (t) => {
  assert.deepEqual(await stoppedAroundTheOpeningOfASession(t, { openedFirst: true }), []);
});

test("10: a gateway stopped while Paperclip opens a session writes nothing to the closed database", async (t) => {
  assert.deepEqual(await stoppedAroundTheOpeningOfASession(t, { openedFirst: false }), []);
});

// ── 11. A message held for the bot's identity, with `slack_lost_turns` switched off ───────────
// The README says of a message that arrives while Slack does not say who the bot is: it "stays
// held and is handled again after 1 minute and after 5". With `slack_lost_turns` switched off
// nothing handles it again: `recallSoon` returns at once, and the read of the history leaves a
// message alone that counts as seen. It is the same worker's own message, not one another worker
// left. The owner sees no reaction and no reply, and the status does not count it (`outlived`).
// The build in production judged such a message without the identity, and answered it.

async function heldForTheBotsIdentity(t: TestContext, how: { lostTurnsOff: boolean }) {
  const w = world(t);
  const at = ts(NOW - 2 * MINUTE);
  w.add("CISSUE", { name: "leon-711" }, [{ ts: at, user: OWNER, text: OLDER }]);
  const dataDir = sharedDir(t);
  const only = worker(t, {
    dataDir,
    send: answering(w.runs, () => "Done."),
    // A minute, shortened.
    timing: { recallAfterMs: [250], clock: () => NOW },
    ...(how.lostTurnsOff && {
      overrides: {
        disabledFeatures: new Set([...config(dataDir).disabledFeatures, "slack_lost_turns"]),
      },
    }),
  });
  only.gateway.start();
  await only.catchUp(NOW - HOUR);
  w.state.anonymous = true;
  await only.gateway.handleSlackMessage(inChannel("CISSUE", at, OLDER), "TTEST").catch(() => {});
  // Slack answers again.
  w.state.anonymous = false;
  await delay(600);
  // The half-hourly read of Slack's history comes round as well.
  await only.catchUp(NOW + 30 * MINUTE);
  await only.gateway.settled();
  const status = only.gateway.status();
  return {
    givenToTheAgent: only.sent.length,
    stillHeld: only.unsettled().length,
    statusNamesIt: (status.problems as string[]).length > 0 || status.stuck !== null,
  };
}

test("11 control: a message held because Slack did not say who the bot is is handled again shortly", async (t) => {
  assert.deepEqual(await heldForTheBotsIdentity(t, { lostTurnsOff: false }), {
    givenToTheAgent: 1,
    stillHeld: 0,
    statusNamesIt: false,
  });
});

test("11: the same with `slack_lost_turns` switched off: the worker handles its own held message again", async (t) => {
  assert.deepEqual(await heldForTheBotsIdentity(t, { lostTurnsOff: true }), {
    givenToTheAgent: 1,
    stillHeld: 0,
    statusNamesIt: false,
  });
});

// ── 12. A reply Slack confirmed to a worker that ended before it wrote so down ────────────────
// Every post is on record with whose it is, from the moment Slack confirms it. A worker that ends
// between Slack's answer and its own record of the reply leaves the reply on record as sent and
// not as posted. The next worker asks Slack, and finds the post under the reply's own name: it is
// not posted again. A post known to be another's would be passed over.

test("12: a reply Slack confirmed to a worker that ended before it recorded so is not posted again", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, apiKey: "board-key", send, timing });
  const { slack } = before.gateway;
  const post = slack.postMessage.bind(slack);
  slack.postMessage = async (params, opts) => {
    const res = await post(params, opts);
    if (params.text !== "Done.") return res;
    // Slack said it has the reply, and the worker ends before the turn's record says so.
    before.kill();
    return never();
  };
  void before.gateway
    .handleSlackMessage(
      inChannel("CISSUE", ts(NOW - 10 * MINUTE), "archive the old report"),
      "TTEST",
    )
    .catch(() => {});
  await until(() => w.texts().includes("Done."), "Slack took the reply");
  await delay(20);
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.delivered]),
    [["delivering", 0]],
  );

  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.delivered]),
    [["done", 1]],
  );
  assert.deepEqual(w.shown("CISSUE"), ["Done."]);
});

// ── 13. The same words, across two workers ────────────────────────────────────────────────────
// Section 3 in two workers: the first posted "Done." for one message, and ended while its post of
// "Done." for the next one was on its way and never arrived. The next worker asks Slack for that
// reply and is shown the first one, which reads the same and is seconds old. It is on record as
// the first turn's, so it is not taken for the second's, and the second reply is posted.

test("13: a reply that never reached Slack before its worker ended is posted by the next worker, also when the reply before it reads the same", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, apiKey: "board-key", send, timing });
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "archive the old report"),
    "TTEST",
  );
  assert.deepEqual(w.shown("CISSUE"), ["Done."]);
  // The connection drops under the second reply's post, and the worker ends with it.
  w.state.dropped = (method, body) => {
    if (method !== "chat.postMessage" || body.text !== "Done.") return false;
    w.state.dropped = () => false;
    before.kill();
    return true;
  };
  void before.gateway
    .handleSlackMessage(
      inChannel("CISSUE", ts(NOW - 9 * MINUTE), "and the one from last year"),
      "TTEST",
    )
    .catch(() => {});
  await until(
    () => before.turns().some((turn) => turn.status === "delivering"),
    "the second reply is on record",
  );
  await delay(20);
  assert.deepEqual(w.shown("CISSUE"), ["Done."]);

  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    after.turns().map((turn) => turn.status),
    ["done", "done"],
  );
  assert.deepEqual(w.shown("CISSUE"), ["Done.", "Done."]);
});

// ── 14. A run the last worker was stopping that does not stop ─────────────────────────────────
// What waits for a run to stop does not wait unseen for good. The run of a turn that is stopped
// ends within seconds. After two minutes it is taken for one that will not stop, and the newer
// message gets a turn of its own, held behind the run, so the owner is told what it waits for.
// Should the run end cancelled after all, that turn has not been sent: it goes back among the
// waiting with the stopped turn's message, and one turn answers both, the older first.

test("14: after two minutes a message that waited for a run the last worker was stopping is queued behind the run, and is sent and answered once when the run has ended", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-711" });
  // Paperclip takes the request to stop the run, and the run goes on.
  w.state.cancel = (runId) => ({ ...w.runs.get(runId), id: runId, status: "running" });
  let started = 0;
  const send: Send = async ({ emit, context }) => {
    const n = ++started;
    if (n === 1) {
      w.runs.set(RUN.one, { id: RUN.one, status: "running", contextSnapshot: context });
      return { runId: RUN.one };
    }
    const runId = `11111111-1111-4111-8111-0000000007${String(n).padStart(2, "0")}`;
    w.runs.set(runId, {
      id: runId,
      status: "succeeded",
      contextSnapshot: context,
      resultJson: { summary: `Answer ${n}.` },
    });
    setImmediate(() => emit({ runId, eventType: "done", message: `Answer ${n}.` }));
    return { runId };
  };
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, apiKey: "board-key", send });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", first, OLDER), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, NEWER), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  before.kill();

  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.equal(after.sent.length, 0, "the newer message waits while the run may still stop");
  assert.ok(w.cancels.length >= 2, "Paperclip is asked again to stop the run");

  // Two minutes on, the run is still going.
  rewrite(
    dataDir,
    "UPDATE active_turns SET redirect_asked = redirect_asked - 121 WHERE redirect_asked > 0",
  );
  await after.gateway.followDueTurns({ all: true });
  await until(
    () =>
      recorded<{ failure_kind: string | null }>(
        dataDir,
        "SELECT failure_kind FROM active_turns WHERE status = 'queued'",
      ).length === 1,
    "the newer message's turn started and waits",
  );
  for (let look = 0; look < 3; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  assert.equal(after.sent.length, 0, "nothing is sent while the old run is still going");
  assert.deepEqual(
    recorded<object>(
      dataDir,
      "SELECT status, failure_kind FROM active_turns WHERE status = 'queued'",
    ).map((row) => ({ ...row })),
    [{ status: "queued", failure_kind: "run_ahead" }],
  );

  // The run ends cancelled after all: its message is answered now, not lost, and not after the
  // newer one.
  w.runs.set(RUN.one, {
    ...w.runs.get(RUN.one),
    id: RUN.one,
    status: "cancelled",
    error: "Cancelled by a board operator",
    finishedAt: new Date().toISOString(),
  });
  for (let look = 0; look < 5; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await until(
    () =>
      after.turns().every((turn) => !["running", "queued", "following"].includes(turn.status)) &&
      after.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await after.gateway.settled();
  assert.deepEqual(given(after.sent), ["older+newer"]);
  assert.deepEqual(
    after.turns().map((turn) => turn.status),
    ["redirected", "redirected", "done"],
  );
});

// ── 15. Two messages of a channel, the first slower to take in ────────────────────────────────
// What the gateway finds out about a message before it waits for its turn takes as long as Slack
// and AutoLinear take to answer. A channel's messages are taken in one at a time, so a later
// message that needs less is not in its conversation first. One message waits for the one before
// it for a minute at most.

async function firstMessageSlowToTakeIn(t: TestContext, how: { hangs: boolean }) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  const first = ts(NOW - 2 * MINUTE);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, (n) => `Answer ${n}.`),
    // A minute, shortened.
    ...(how.hangs && { timing: { intakeWaitMs: 60 } }),
  });
  // Slack is slow to answer for the first message's reaction, the last thing asked for it.
  const slow = w.gate(
    (what, body) => what === "reactions.add" && body.timestamp === first && body.name === "eyes",
  );
  void only.gateway.handleSlackMessage(inChannel("CISSUE", first, OLDER), "TTEST").catch(() => {});
  await until(() => slow.waiting() === 1, "the first message is being taken in");
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST")
    .catch(() => {});
  await delay(30);
  const startedMeanwhile = only.sent.length;
  if (how.hangs) await until(() => only.sent.length === 1, "the second message started");
  const beforeTheFirst = given(only.sent);
  slow.open();
  await until(
    () =>
      only.sent.length === 2 &&
      only.turns().every((turn) => turn.status === "done") &&
      only.unsettled().length === 0,
    "both messages were answered",
  );
  await only.gateway.settled();
  return { startedMeanwhile, beforeTheFirst, inAll: given(only.sent) };
}

test("15: a message that takes longer to take in is not overtaken by the next one of its channel", async (t) => {
  assert.deepEqual(await firstMessageSlowToTakeIn(t, { hangs: false }), {
    startedMeanwhile: 0,
    beforeTheFirst: [],
    inAll: ["older", "newer"],
  });
});

test("15b: a message whose taking in hangs holds the next one of its channel for a minute at most", async (t) => {
  assert.deepEqual(await firstMessageSlowToTakeIn(t, { hangs: true }), {
    startedMeanwhile: 0,
    beforeTheFirst: ["newer"],
    inAll: ["newer", "older"],
  });
});

// ── 16. A worker that ends between a turn's end and its marks ─────────────────────────────────
// Section 8 with a worker that ends: the turn is on record as done, and the eyes are still on
// its message. How the message is to be marked is owed in the same write that ends the turn, so
// the next worker sets the marks.

test("16: a worker that ended before it marked an answered message leaves the marks owed, and the next worker sets them", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const at = ts(NOW - 10 * MINUTE);
  const send = answering(w.runs, () => "Booked.");
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, apiKey: "board-key", send, timing });
  let ended = false;
  const marking = w.gate((what) => what === "reactions.remove" && !ended);
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", at, "book the room"), "TTEST")
    .catch(() => {});
  await until(() => marking.waiting() === 1, "the turn's marks are being set");
  ended = true;
  before.kill();
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.deepEqual(w.reactions("CISSUE", at), ["eyes"]);
  const owed = (): string[] =>
    recorded<{ message_key: string; state: string }>(
      dataDir,
      "SELECT message_key, state FROM owed_marks",
    ).map((mark) => `${mark.message_key} ${mark.state}`);
  assert.deepEqual(owed(), [`CISSUE:${at} done`]);

  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.reactions("CISSUE", at), ["white_check_mark"]);
  assert.deepEqual(owed(), []);
  assert.deepEqual(w.texts(), ["Booked."]);
});

test("16b: marks Slack keeps refusing are tried a few times over some hours, then given up", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const at = ts(NOW - 10 * MINUTE);
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "Booked."),
    timing: { followTickMs: 3_600_000 },
  });
  w.state.refuse = (method) =>
    method === "reactions.add" || method === "reactions.remove"
      ? { ok: false, error: "ratelimited" }
      : null;
  await only.gateway.handleSlackMessage(inChannel("CISSUE", at, "book the room"), "TTEST");
  const tries = (): number[] =>
    recorded<{ tries: number }>(dataDir, "SELECT tries FROM owed_marks").map((mark) => mark.tries);
  assert.deepEqual(tries(), [1]);
  // Not before its time.
  await only.gateway.followDueTurns();
  assert.deepEqual(tries(), [1]);
  const seen: number[][] = [];
  for (let look = 0; look < 7; look++) {
    await only.gateway.followDueTurns({ all: true });
    seen.push(tries());
  }
  assert.deepEqual(seen, [[2], [3], [4], [5], [6], [], []]);
  assert.ok(only.logged.some((line) => line.includes("could not mark")));
  // The reply itself was posted once, whatever became of the marks.
  assert.deepEqual(w.texts(), ["Booked."]);
});

test("16c: a mark Slack will never take, on a message that is gone, is not tried again", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answering(w.runs, () => "Booked."),
    timing: { followTickMs: 3_600_000 },
  });
  w.state.refuse = (method) =>
    method === "reactions.add" || method === "reactions.remove"
      ? { ok: false, error: "message_not_found" }
      : null;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"),
    "TTEST",
  );
  assert.deepEqual(recorded(dataDir, "SELECT message_key FROM owed_marks"), []);
});

// ── 17. A build without the markers, installed in between ─────────────────────────────────────
// A turn's record says whether Paperclip was asked to start it and whether a post of it was
// begun. A build that does not keep those two markers leaves them empty. When it ran on this
// database after this build last did, after a rollback, what it left under way is taken for in
// doubt: a run is looked for before the message is sent again.

async function turnLeftWithoutARun(t: TestContext, how: { byABuildWithoutMarkers: boolean }) {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  let asked = false;
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    // Paperclip never opens the session: the worker ends before it asks for a run.
    open: () => {
      asked = true;
      return never();
    },
  });
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  await until(() => asked, "Paperclip is asked to open the session");
  before.kill();
  // This build was last seen running an hour before that turn was touched.
  if (how.byABuildWithoutMarkers) {
    rewrite(
      dataDir,
      "UPDATE gateway_state SET value = json_object('at', ?) WHERE key = 'markers_kept'",
      Math.floor(Date.now() / 1000) - 3_600,
    );
  }
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  // Where the send is expected at once it runs detached from the follower's pass, so it is waited
  // for; where it is not, a short while shows that nothing was sent.
  if (how.byABuildWithoutMarkers) await delay(30);
  else await until(() => after.sent.length === 1, "the message is sent at once");
  const sentAtOnce = after.sent.length;
  for (let look = 0; look < 6; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await until(() => after.turns().every((turn) => turn.status === "done"), "the turn ended");
  await after.gateway.settled();
  return { sentAtOnce, sentInAll: after.sent.length, replies: w.texts() };
}

test("17 control: a message whose worker ended before Paperclip was asked for a run is sent at once by the next worker", async (t) => {
  assert.deepEqual(await turnLeftWithoutARun(t, { byABuildWithoutMarkers: false }), {
    sentAtOnce: 1,
    sentInAll: 1,
    replies: ["Done."],
  });
});

test("17: left by a build that keeps no markers, its run is looked for first", async (t) => {
  assert.deepEqual(await turnLeftWithoutARun(t, { byABuildWithoutMarkers: true }), {
    sentAtOnce: 0,
    sentInAll: 1,
    replies: ["Done."],
  });
});

// ── 18. What stays on record ──────────────────────────────────────────────────────────────────

test("18: a turn that ended three months ago with nothing owed is taken off the record, and nothing else is", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  const before = worker(t, { dataDir, apiKey: "board-key", send });
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"),
    "TTEST",
  );
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 9 * MINUTE), "and the projector"),
    "TTEST",
  );
  await before.gateway.stop();
  const old = Math.floor(Date.now() / 1000) - 91 * 86_400;
  rewrite(dataDir, "UPDATE active_turns SET started_at = ?", old);
  // The second one failed back then, and its reply could be posted nowhere: that stays.
  rewrite(
    dataDir,
    "UPDATE active_turns SET status = 'failed', failure_kind = 'undeliverable', reply = 'Done.' WHERE rowid = (SELECT MAX(rowid) FROM active_turns)",
  );
  const after = worker(t, { dataDir, apiKey: "board-key", send });
  after.gateway.start();
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", "Done."]],
  );
});
