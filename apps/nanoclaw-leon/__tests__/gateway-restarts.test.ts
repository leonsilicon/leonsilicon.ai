/**
 * What the gateway does with waiting messages (joined turns), a redirect, held messages
 * (`unsettled_messages`) and replies when its worker is stopped, ends without notice or cannot
 * reach Slack. Each test states what should hold. The first seven are the sequences in which a
 * review of 2026-12-08 found a message lost, answered twice or reported wrongly.
 *
 * Six more run random sequences and are skipped unless GATEWAY_SEQUENCES=<count> is set: one
 * worker throughout, a worker stopped at a random moment, and a worker killed at one.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import type { LeonPluginConfig } from "#config";
import { API, config, OWNER } from "#fixtures";
import { MuseService } from "#muse";
import { MISSED_NOTICE_OPENING } from "#slack-catch-up";
import { comparableText } from "#slack-client";
import { SlackGateway, type SlackGatewayHooks, type SlackGatewayTiming } from "#slack-gateway";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;
const RUN = {
  one: "11111111-1111-4111-8111-000000000001",
  two: "11111111-1111-4111-8111-000000000002",
  three: "11111111-1111-4111-8111-000000000003",
} as const;

/**
 * The worker a call comes from. One that was killed gets no answer to anything from then on, as a
 * process that is gone runs nothing more.
 */
const caller = new AsyncLocalStorage<{ dead: boolean }>();
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface Posted {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  latest_reply?: string;
  client_msg_id?: string;
}

interface StoredRun {
  id: string;
  status: string;
  error?: string;
  createdAt?: string;
  /** When Paperclip took the run up to work; absent while it waits. */
  startedAt?: string;
  finishedAt?: string;
  resultJson?: { summary?: string };
  /** What Paperclip keeps of why the run was started. */
  contextSnapshot?: { taskKey: string; wakeReason: string };
  retryOfRunId?: string;
  errorCode?: string;
  scheduledRetryAt?: string;
  /** Paperclip has the run, and its API shows it from this moment (ms). */
  shownAt?: number;
}

/** Slack and Paperclip's REST API as every worker of one test sees them. */
function world(t: TestContext) {
  const conversations = new Map<string, { info: Record<string, unknown>; messages: Posted[] }>();
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const runs = new Map<string, StoredRun>();
  /**
   * The reason each run was started with, as Paperclip records it once among the run's events:
   * the reason of the message the run reads. Empty in the tests that do not say.
   */
  const startReasons = new Map<string, string>();
  const cancels: string[] = [];
  const state = {
    /** Paperclip's answer to a request to stop a run; null refuses it. */
    cancel: (_runId: string): StoredRun | Response | null => null,
    hanging: "",
    /** AutoLinear's answer to an intake request, as the Worker gives it for 24 hours. */
    intake: null as Record<string, unknown> | null,
    /** Slack's answer to a call it does not take, e.g. `{ ok: false, error: "is_archived" }`. */
    refuse: (_method: string, _body: Record<string, unknown>): Record<string, unknown> | null =>
      null,
    /** Slack shows what the bot posted in the conversation's history, at the time it took it. */
    keepPosts: false,
    /** How many reads of Paperclip's runs fail before one answers. */
    runsUnreadable: 0,
    /** A post Slack takes whose answer never reaches the worker. */
    lost: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** A post that never reaches Slack. */
    dropped: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** A read of what was posted in the last minutes that Slack does not answer. */
    unreadable: (): boolean => false,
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
  const intakes: Record<string, unknown>[] = [];
  const hung: (() => void)[] = [];

  const answer = async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin === API) {
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        const run = state.cancel(cancel[1] ?? "");
        if (run instanceof Response) return run;
        return run ? Response.json(run) : Response.json({ error: "conflict" }, { status: 409 });
      }
      const events = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/events$/);
      if (events) {
        const reason = startReasons.get(events[1] ?? "");
        return Response.json(
          reason === undefined
            ? []
            : [
                {
                  seq: 15,
                  eventType: "adapter.invoke",
                  payload: { context: { wakeReason: reason } },
                },
              ],
        );
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run && (run.shownAt ?? 0) <= Date.now()
          ? Response.json(run)
          : Response.json({ error: "not found" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        if (state.runsUnreadable-- > 0) return Response.json({ error: "busy" }, { status: 503 });
        return Response.json(
          [...runs.values()].filter((run) => (run.shownAt ?? 0) <= Date.now()).reverse(),
        );
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.hostname === "autolinear.leonsilicon.ai" && url.pathname === "/intake") {
      intakes.push(body);
      return Response.json(state.intake ?? { ok: false, skipped: "not_project_channel" });
    }
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    const param = (name: string): string => url.searchParams.get(name) ?? String(body[name] ?? "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    calls.push({ method, body });
    if (method === state.hanging) await new Promise<void>((resolve) => hung.push(resolve));
    if (method === "users.conversations") {
      return Response.json({ ok: true, channels: [...conversations.values()].map((c) => c.info) });
    }
    if (method === "conversations.info") {
      const found = conversations.get(param("channel"));
      return Response.json({ ok: true, channel: found?.info ?? { id: param("channel") } });
    }
    if (method === "conversations.history" || method === "conversations.replies") {
      // A read since a time on the machine's own clock asks for a post made just now. The reads
      // of what the worker missed ask since the test's time, and are always answered.
      if (Number(param("oldest")) > (NOW + HOUR) / 1000 && state.unreadable()) {
        return Response.json({ ok: false, error: "internal_error" });
      }
    }
    if (method === "conversations.history") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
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
    const refused = state.refuse(method, body);
    if (refused) return Response.json(refused);
    if (state.dropped(method, body)) throw new TypeError("fetch failed");
    if (method === "chat.postMessage") {
      taken.push([String(body.channel), String(body.text)]);
      if (state.keepPosts) {
        const at = stamp();
        conversations.get(String(body.channel))?.messages.push({
          ts: at,
          user: "UBOT",
          text: String(body.text),
          ...(typeof body.thread_ts === "string" && { thread_ts: body.thread_ts }),
        });
        if (state.lost(method, body)) throw new TypeError("fetch failed");
        return Response.json({ ok: true, ts: at });
      }
    }
    return Response.json({ ok: true, ts: ts(NOW, calls.length) });
  };
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const from = caller.getStore();
    if (from?.dead) return never<Response>();
    // What Slack or Paperclip did with the call stands, whether or not the worker lives to hear.
    const response = await answer(input, init);
    return from?.dead ? never<Response>() : response;
  });

  return {
    add: (id: string, info: Record<string, unknown>, messages: Posted[] = []) =>
      conversations.set(id, { info: { id, ...info }, messages }),
    calls,
    runs,
    startReasons,
    cancels,
    intakes,
    state,
    /** What any worker asked Slack to post. */
    posts: (): string[] =>
      calls.filter((call) => call.method === "chat.postMessage").map((c) => String(c.body.text)),
    /** What Slack took, as `[channel, text]`. */
    taken,
    /** Calls of this Slack method get no answer until `letGo`. */
    hangOn: (method: string) => {
      state.hanging = method;
    },
    letGo: () => {
      state.hanging = "";
      for (const answer of hung.splice(0)) answer();
    },
  };
}

type Send = (opts: {
  prompt: string;
  emit: (event: Partial<AgentSessionEvent> & { runId: string }) => void;
  /** What Paperclip records with the run it starts. */
  context: { taskKey: string; wakeReason: string };
}) => Promise<{ runId: string }>;

/** One worker: a gateway on `dataDir`, with a scripted Paperclip host. */
function worker(
  t: TestContext,
  opts: {
    dataDir: string;
    send: Send;
    /** With it the gateway reads and stops runs through Paperclip's REST API. */
    apiKey?: string;
    overrides?: Partial<LeonPluginConfig>;
    hooks?: (gateway: () => SlackGateway) => SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
    /** The time the gateway goes by. The tests' fixed time, unless a test runs in real time. */
    now?: () => number;
    /** Every line the gateway logs. */
    onLog?: (message: string) => void;
  },
) {
  const sent: string[] = [];
  const self = { dead: false };
  // GATEWAY_SEQUENCE_LOG=1 prints what the gateway logs, to follow one sequence, each line with
  // the milliseconds of its moment.
  const printed = process.env.GATEWAY_SEQUENCE_LOG
    ? (message: string) =>
        console.log(
          `    ${String(Date.now() % 100_000).padStart(5)} [${opts.dataDir.slice(-6)}] ${message}`,
        )
    : () => {};
  const say = (message: string) => {
    opts.onLog?.(message);
    printed(message);
  };
  const ctx = {
    logger: { info: say, warn: say, error: say },
    agents: {
      sessions: {
        async create(_agentId: string, _companyId: string, session: { taskKey: string }) {
          if (self.dead) return never();
          return { sessionId: `session of ${session.taskKey}` };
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
          // Paperclip has the run either way.
          return self.dead ? never() : started;
        },
      },
    },
  } as unknown as PluginContext;
  // The hooks reach the gateway they are given to.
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
      clock: opts.now ?? (() => NOW),
      ...opts.timing,
    },
  });
  made.gateway = gateway;
  // Everything the gateway does, timers included, is known as this worker's.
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
  const keys = (table: "seen_messages" | "unsettled_messages") => (): string[] =>
    read<{ message_key: string }>(`SELECT message_key FROM ${table} ORDER BY message_key`).map(
      (row) => row.message_key,
    );
  return {
    gateway,
    sent,
    seen: keys("seen_messages"),
    unsettled: keys("unsettled_messages"),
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
        failure_kind: string | null;
      }>(
        "SELECT status, run_id, ts, delivered, reply, failure_kind FROM active_turns ORDER BY rowid",
      ),
    /** The read of Slack's history that follows a start. */
    catchUp: (now: number) => gateway.catchUp({ now, urgent: true, pause: async () => {} }),
    /** The turns that have not ended, each with what its record says of where it is. */
    openTurns: () =>
      read<Record<string, string | number | null>>(
        "SELECT status, failure_kind, run_id IS NOT NULL AS run, attempts, noticed, redirect_asked, delivered, reply IS NOT NULL AS reply, start_asked_at IS NOT NULL AS asked, post_began_at IS NOT NULL AS posting, next_check_at IS NOT NULL AS due, last_error FROM active_turns WHERE status IN ('running', 'queued', 'following', 'delivering') ORDER BY rowid",
      ).map((row) => JSON.stringify(row)),
    /**
     * End the worker as a kill does: nothing of it runs again, nothing more is written, and what
     * it was waiting for is never heard.
     */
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
      // Its waits end too, so that their timers do. What follows them writes and posts nothing.
      caller.run(self, () => {
        for (const abort of internals.runWaits) abort(new Error("the worker was killed"), true);
      });
    },
  };
}

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-restarts-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

/** A top-level message of the owner's in an issue's channel, where turns share one conversation. */
const inIssue = (at: string, text: string, thread?: string) => ({
  type: "message",
  channel: "CISSUE",
  ts: at,
  user: OWNER,
  text,
  ...(thread && { thread_ts: thread }),
});

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let step = 0; step < 600 && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

const mentioning = (prompts: string[], text: string): number =>
  prompts.filter((prompt) => prompt.includes(text)).length;

/**
 * The times Paperclip records for a run it makes for a message and takes up at once. It always
 * records when a run was made, and when it was taken up: the gateway goes by both.
 */
const madeNow = (): { createdAt: string; startedAt: string } => {
  const now = new Date().toISOString();
  return { createdAt: now, startedAt: now };
};

/** A run that never reports, as one that is still working. */
const neverAnswers =
  (runs: Map<string, StoredRun>, runId: string): Send =>
  async () => {
    runs.set(runId, { id: runId, status: "running", ...madeNow() });
    return { runId };
  };

/** A run that answers at once. */
const answers =
  (runs: Map<string, StoredRun>, runId: string, text: string): Send =>
  async ({ emit }) => {
    runs.set(runId, {
      id: runId,
      status: "succeeded",
      resultJson: { summary: text },
      ...madeNow(),
    });
    setImmediate(() => emit({ runId, eventType: "done", message: text }));
    return { runId };
  };

// ── A held reply in an old thread ─────────────────────────────────────────────────────────────
// Held messages used to come back only through the read of Slack's history. That read finds a
// thread's replies only when the thread started less than a day before
// (CATCH_UP.threadLookBackMs), so a held reply in an older thread was never found. A held message
// keeps its event now and comes back from that.

async function replyThatWaited(t: TestContext, threadStarted: number) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const root = ts(threadStarted);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: root, user: OWNER, text: "the task", thread_ts: root, latest_reply: second },
    { ts: first, user: OWNER, text: "what is on today?", thread_ts: root },
    { ts: second, user: OWNER, text: "and what about tomorrow?", thread_ts: root },
  ]);
  const before = worker(t, { dataDir, send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  void before.gateway
    .handleSlackMessage(inIssue(first, "what is on today?", root), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first reply's turn runs");
  void before.gateway
    .handleSlackMessage(inIssue(second, "and what about tomorrow?", root), "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second reply waits");
  assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);

  // The worker ends here without notice, and the next one starts in its place.
  const after = worker(t, { dataDir, send: answers(w.runs, RUN.two, "Done.") });
  after.gateway.start();
  assert.equal(after.gateway.status().unsettledMessagesAtBoot, 1);
  await after.catchUp(NOW);
  await after.gateway.settled();
  await delay(50);
  return {
    answered: mentioning(after.sent, "and what about tomorrow?"),
    listedForTheOwner: w.posts().filter((text) => text.includes(MISSED_NOTICE_OPENING)).length,
    stillSeen: after.seen().includes(`CISSUE:${second}`),
    stillHeld: after.unsettled(),
  };
}

test("a reply that waited in a thread started an hour ago is answered by the next worker", async (t) => {
  assert.deepEqual(await replyThatWaited(t, NOW - HOUR), {
    answered: 1,
    listedForTheOwner: 0,
    stillSeen: true,
    stillHeld: [],
  });
});

test("a reply that waited in a thread started two days ago is answered by the next worker", async (t) => {
  assert.deepEqual(await replyThatWaited(t, NOW - 48 * HOUR), {
    answered: 1,
    listedForTheOwner: 0,
    stillSeen: true,
    stillHeld: [],
  });
});

// ── A worker that ends during a redirect ──────────────────────────────────────────────────────
// A worker that ended after Paperclip took the request to stop a run, and before the stopped
// run's messages were held again, left the turn recorded as running. The next worker followed
// the run, found it cancelled and reported the first message as failed. The request to stop is on
// record with the turn now, so the next worker gives both messages their turn.

test("a worker that ends while a run is being stopped for a newer message leaves both to be answered", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-711" }, [
    { ts: first, user: OWNER, text: "add my classes to todoist" },
    { ts: second, user: OWNER, text: "actually only the monday ones" },
  ]);
  // Paperclip takes the request, and the run's process ends a moment later.
  w.state.cancel = (runId) => ({ id: runId, status: "running" });
  const before = worker(t, { dataDir, apiKey: "board-key", send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  void before.gateway
    .handleSlackMessage(inIssue(first, "add my classes to todoist"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inIssue(second, "actually only the monday ones"), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");

  // The worker ends here. `stop()` leaves the same rows as an end without notice.
  before.gateway.stop();
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", RUN.one]],
  );
  assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "cancelled",
    error: "Cancelled by a board operator",
    finishedAt: new Date().toISOString(),
  });

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.two, "Only Mondays, done."),
  });
  after.gateway.start();
  await after.catchUp(NOW);
  await until(() => after.sent.length >= 1, "the next worker started a turn");
  await until(
    () => after.turns().every((turn) => !["running", "following"].includes(turn.status)),
    "every turn ended",
  );
  await after.gateway.settled();

  assert.deepEqual(
    {
      promptsWithTheFirstMessage: mentioning(after.sent, "add my classes to todoist"),
      promptsWithTheSecondMessage: mentioning(after.sent, "actually only the monday ones"),
      failureNotices: w.posts().filter((text) => text.startsWith(":x:")),
      // As a redirect ends without a restart: one turn answers both, once the stopped run ended.
      turnsStarted: after.sent.length,
    },
    {
      promptsWithTheFirstMessage: 1,
      promptsWithTheSecondMessage: 1,
      failureNotices: [],
      turnsStarted: 1,
    },
  );
});

// ── A turn and its messages are one write ─────────────────────────────────────────────────────
// A turn's row and the keys of the messages it answers were written by separate statements. A
// worker that ended between them left both a turn to send again and held messages to handle
// again. They are one write now, so a worker that ends there leaves neither written.

test("a worker that ends between recording a turn and settling its message starts that message once", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-702" }, [{ ts: sentAt, user: OWNER, text: "what is on today?" }]);
  const before = worker(t, { dataDir, send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  // The worker ends after the INSERT into active_turns and before the DELETE from
  // unsettled_messages. Nothing of this worker runs after that point.
  const internals = before.gateway as unknown as { settle(keys: string[]): void };
  internals.settle = (keys) => {
    if (keys.length) throw new Error("the worker ended here");
  };
  await assert.rejects(
    before.gateway.handleSlackMessage(inIssue(sentAt, "what is on today?"), "TTEST"),
    /the worker ended here/,
  );
  assert.deepEqual(before.sent, []);
  // The write that was under way is undone as a whole: the message is held, with no turn.
  assert.deepEqual(before.turns(), []);
  assert.deepEqual(before.unsettled(), [`CISSUE:${sentAt}`]);

  let started = 0;
  const after = worker(t, {
    dataDir,
    send: async ({ emit }) => {
      const runId = `11111111-1111-4111-8111-0000000001${String(++started).padStart(2, "0")}`;
      setImmediate(() => emit({ runId, eventType: "done", message: `Answer ${started}.` }));
      return { runId };
    },
  });
  after.gateway.start();
  await after.catchUp(NOW);
  await until(() => after.sent.length >= 1, "the next worker started a turn");
  await delay(100);
  await after.gateway.settled();

  assert.equal(
    mentioning(after.sent, "what is on today?"),
    1,
    `the message got ${after.sent.length} turns, with the replies ${JSON.stringify(w.posts())}`,
  );
});

// ── A worker stopped while it posts a reply ───────────────────────────────────────────────────
// A turn is done only once its reply is posted. A worker stopped in between left the turn
// recorded as running with its run, and the next worker posted the reply again. The installer
// disables the plugin within seconds of the last run ending, which is when the gateway posts that
// run's reply. A stop now waits for the post, and the reply is on record before it is posted.

test("a worker stopped while it posts a reply does not have the next worker post it again", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "It is due Sunday."),
  });
  // Slack is slow to answer the post that carries the reply.
  w.hangOn("chat.postMessage");
  const handling = before.gateway
    .handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the run started");
  await delay(30);
  // Paperclip disables the plugin: no run is live any more.
  before.gateway.stop();
  w.letGo();
  await handling;
  assert.deepEqual(w.posts(), ["It is due Sunday."]);

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker settled the turn");
  assert.deepEqual(w.posts(), ["It is due Sunday."]);
});

// ── A worker that ends while Paperclip starts a run ───────────────────────────────────────────
// A turn with no run on record was taken as one Paperclip never started, and was sent again. A
// worker that ended after Paperclip created the run and before the run's ID was written left
// exactly that: two runs for one message. A stop now waits for Paperclip's answer.

test("a worker that ends while Paperclip answers its request starts the run once", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const started: string[] = [];
  let answer = () => {};
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      // Paperclip has created the run. Its answer is on the way to the worker.
      started.push(RUN.one);
      w.runs.set(RUN.one, { id: RUN.one, status: "running" });
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return { runId: RUN.one };
    },
  });
  const handling = before.gateway
    .handleSlackMessage(inIssue(sentAt, "add my classes to todoist"), "TTEST")
    .catch(() => {});
  await until(() => started.length === 1, "Paperclip created the run");
  const closed = before.gateway.stop();
  answer();
  await handling;
  await closed;
  // The stopping worker waited for Paperclip's answer and recorded the run with the turn.
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", RUN.one]],
  );
  // The run goes on without the worker, and ends.
  w.runs.set(RUN.one, { id: RUN.one, status: "succeeded", resultJson: { summary: "Added." } });

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      started.push(RUN.two);
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Added." }));
      return { runId: RUN.two };
    },
  });
  after.gateway.start();
  await until(
    () => after.turns().every((turn) => turn.status === "done"),
    "the next worker settled the turn",
  );
  assert.deepEqual(started, [RUN.one], "Paperclip ran the agent on the message this many times");
  assert.deepEqual(w.posts(), ["Added."]);
});

// ── The Task Progress card after a redirect ───────────────────────────────────────────────────
// The Task Progress card of an issue's channel is opened by the turn of the first message and
// filled by that turn's answer. A redirect ends that turn without an answer, and the turn that
// takes over belonged to the newer message, a follow-up, whose answer went to the channel. The
// card said "Thinking…" for good. The turn that takes over answers the card's request too now.

async function taskProgressCard(t: TestContext, redirect: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  let emitFirst: Parameters<Send>[0]["emit"] = () => {};
  w.state.cancel = (runId) => {
    setTimeout(() => {
      w.runs.set(runId, { id: runId, status: "cancelled", error: "Cancelled by a board operator" });
      emitFirst({
        runId,
        eventType: "error",
        message: "Cancelled by a board operator",
        payload: { status: "cancelled", error: "Cancelled by a board operator" },
      });
    }, 20);
    return { id: runId, status: "running" };
  };
  let muse: MuseService | undefined;
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      if (only.sent.length === 1) {
        emitFirst = emit;
        w.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Only Mondays." }));
      return { runId: RUN.two };
    },
    // As worker.ts wires them.
    hooks: (gateway) => ({
      onStartTaskThread: (turn) => {
        muse ??= new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        });
        return muse.onStartTaskThread(turn);
      },
      onTaskTurnFinished: (turn, finalText) =>
        muse?.onTaskTurnFinished(turn, finalText) ?? Promise.resolve({ handled: false }),
      onTaskTurnNotice: (turn, notice) =>
        muse?.onTaskTurnNotice(turn, notice) ?? Promise.resolve(false),
    }),
  });
  t.after(() => muse?.stop());

  const first = only.gateway.handleSlackMessage(
    inIssue("100.000001", "add my classes to todoist"),
    "TTEST",
  );
  await until(() => only.turns()[0]?.run_id === RUN.one, "the first turn runs");
  if (redirect) {
    await only.gateway.handleSlackMessage(
      inIssue("100.000002", "actually only the monday ones"),
      "TTEST",
    );
  } else {
    w.runs.set(RUN.one, { id: RUN.one, status: "succeeded" });
    emitFirst({ runId: RUN.one, eventType: "done", message: "Added all of them." });
  }
  await first;

  const card = w.calls.find(
    (call) => call.method === "chat.postMessage" && call.body.text === "Thinking…",
  );
  assert.ok(card, "the first turn opened the card");
  const updates = w.calls.filter((call) => call.method === "chat.update");
  return {
    card: String(updates.at(-1)?.body.text ?? card.body.text),
    channelMessages: w.posts().filter((text) => text !== "Thinking…"),
    turns: only.turns().map((turn) => turn.status),
  };
}

test("the answer to an issue's first message is shown on its Task Progress card", async (t) => {
  assert.deepEqual(await taskProgressCard(t, false), {
    card: "*Update from Paperclip*\nAdded all of them.",
    channelMessages: [],
    turns: ["done"],
  });
});

test("after a redirect of an issue's first turn, its Task Progress card stops saying Thinking…", async (t) => {
  const shown = await taskProgressCard(t, true);
  assert.deepEqual(shown.turns, ["redirected", "done"]);
  assert.notEqual(
    shown.card,
    "Thinking…",
    `the answer went to the channel (${JSON.stringify(shown.channelMessages)}) and the card was left as it was`,
  );
});

// ── A held message AutoLinear moved ───────────────────────────────────────────────────────────
// AutoLinear moves the owner's DM to a new issue's channel and puts the channel's link in place
// of the DM (services/autolinear/intake.ts, #link). The gateway has the owner's words only from
// the event. A held DM used to be read again from Slack's history, where its text is the link by
// then. It comes back from its kept event now.

test("a held message AutoLinear moved is given to the agent with the owner's words when it is read again", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const copyAt = ts(NOW - 10 * MINUTE, 500);
  const withAutolinear: Partial<LeonPluginConfig> = {
    disabledFeatures: new Set(["agent_threads", "paperclip22muse", "grok_box_browser"]),
    autolinearToken: "autolinear-token",
  };
  // What AutoLinear leaves in Slack: the link in place of the owner's message, and the copy in
  // the issue's channel under slack-as-leon's marker.
  w.add("DOWNER", { is_im: true }, [{ ts: sentAt, user: OWNER, text: "<#CNEW>" }]);
  w.add("CNEW", { name: "leon-712-classes" }, [
    {
      ts: copyAt,
      user: OWNER,
      text: "add my classes to todoist\n\nMoved from a DM with Paperclip | LEON-712",
      client_msg_id: "de1e6a7e-0000-4000-8000-000000000000",
    },
  ]);
  w.state.intake = {
    ok: true,
    source: "a DM with Paperclip",
    issue: { identifier: "LEON-712", url: "https://linear.app/leon/issue/LEON-712" },
    channel: { id: "CNEW", name: "leon-712-classes" },
    ts: copyAt,
  };
  const before = worker(t, {
    dataDir,
    overrides: withAutolinear,
    send: neverAnswers(w.runs, RUN.one),
  });
  await before.catchUp(NOW - HOUR);
  // The worker ends while it puts its reaction on the copy, a moment before the turn is recorded.
  w.hangOn("reactions.add");
  const handling = before.gateway
    .handleSlackMessage(
      {
        type: "message",
        channel: "DOWNER",
        channel_type: "im",
        ts: sentAt,
        user: OWNER,
        text: "add my classes to todoist",
      },
      "TTEST",
    )
    .catch(() => {});
  await until(() => w.calls.some((call) => call.method === "reactions.add"), "moved, and held");
  assert.equal(w.intakes.length, 1);
  assert.deepEqual(before.unsettled(), [`DOWNER:${sentAt}`]);
  assert.deepEqual(before.sent, []);
  w.state.hanging = "";

  const after = worker(t, {
    dataDir,
    overrides: withAutolinear,
    send: answers(w.runs, RUN.two, "Done."),
  });
  after.gateway.start();
  await after.catchUp(NOW);
  await until(() => after.sent.length >= 1, "the next worker started the turn");
  await after.gateway.settled();
  before.gateway.stop();
  w.letGo();
  await handling;

  assert.equal(after.sent.length, 1);
  const said = (after.sent[0] ?? "").split("\n---\n").at(-1)?.trim();
  assert.match(after.sent[0] ?? "", /Source: slack channel=CNEW /);
  assert.equal(said, "add my classes to todoist", "what the agent is given as the owner's message");
});

// ── A reply is the turn's own once it is recorded ─────────────────────────────────────────────
// The reply is written to the turn's row before it is posted. Slack not taking it, or the worker
// ending while it is posted, leaves it on record to be posted later, each part once.

const refusing =
  (error: string, where?: string) =>
  (method: string, body: Record<string, unknown>): Record<string, unknown> | null =>
    method === "chat.postMessage" && (!where || body.channel === where)
      ? { ok: false, error }
      : null;

test("a reply Slack does not take is posted later, once", async (t) => {
  const w = world(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "It is due Sunday."),
  });
  w.state.refuse = refusing("internal_error");
  await only.gateway.handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST");
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.run_id, turn.delivered]),
    [["delivering", RUN.one, 0]],
  );
  assert.deepEqual(w.taken, []);
  assert.equal(only.gateway.status().deliveringTurns, 1);

  // Slack still refuses: the reply stays on record, and the status says so after a few tries.
  for (let tries = 0; tries < 4; tries++) await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.taken, []);
  assert.match(
    String(only.gateway.status().repliesNotPosted),
    /^1 reply is waiting for Slack to take it \(Slack did not take the reply \(internal_error\)\)$/,
  );
  // Loading the plugin again would not help, so it is not among the gateway's own problems.
  assert.deepEqual(only.gateway.status().problems, []);

  w.state.refuse = () => null;
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.taken, [["CISSUE", "It is due Sunday."]]);
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(only.gateway.status().repliesNotPosted, null);
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.taken, [["CISSUE", "It is due Sunday."]]);
});

async function endedWhilePosting(
  t: TestContext,
  slackHasIt: boolean,
  said = { reply: "It is due Sunday.", held: "It is due Sunday." },
) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, said.reply),
  });
  w.hangOn("chat.postMessage");
  const handling = before.gateway
    .handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.status === "delivering", "the reply is on record");
  await until(() => w.posts().length === 1, "its post is under way");
  // The worker ends here without notice: its database closes with the post unanswered.
  await before.gateway.stop(0);
  w.state.hanging = "";
  if (slackHasIt) {
    // Slack had taken the post all the same.
    w.add("CISSUE", { name: "leon-702" }, [
      { ts: String(Date.now() / 1000 + 5), user: "UBOT", text: said.held },
    ]);
  }

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker settled the turn");
  const postedByTheNextWorker = w.posts().length - 1;
  w.letGo();
  await handling;
  return { postedByTheNextWorker, asked: w.calls.map((call) => call.method) };
}

test("a reply whose post was under way when the worker ended is not posted again when Slack has it", async (t) => {
  const { postedByTheNextWorker, asked } = await endedWhilePosting(t, true);
  assert.equal(postedByTheNextWorker, 0);
  assert.ok(asked.includes("conversations.history"), "the next worker asked Slack");
});

test("a reply whose post was under way when the worker ended is posted when Slack does not have it", async (t) => {
  const { postedByTheNextWorker } = await endedWhilePosting(t, false);
  assert.equal(postedByTheNextWorker, 1);
});

test("a reply with a link, which Slack keeps in brackets, is known again and not posted twice", async (t) => {
  const { postedByTheNextWorker } = await endedWhilePosting(t, true, {
    reply: "Read https://example.com/due?a=1&b=2 first.",
    held: "Read <https://example.com/due?a=1&amp;b=2> first.",
  });
  assert.equal(postedByTheNextWorker, 0);
});

test("a text reads the same once Slack has put its links in brackets and escaped its signs", () => {
  assert.equal(
    comparableText(
      "See <https://example.com/a?b=1&amp;c=2> and <https://example.com/doc|the doc>:\n2 &lt; 3",
    ),
    comparableText(
      "See https://example.com/a?b=1&c=2 and <https://example.com/doc|the doc>: 2 < 3",
    ),
  );
  assert.notEqual(
    comparableText("See <https://example.com/doc|the doc>"),
    comparableText("See https://example.com/doc"),
  );
  assert.notEqual(
    comparableText("See <https://example.com/a>"),
    comparableText("See https://example.com/b"),
  );
});

test("a reply of several parts that a stop interrupts is finished by the next worker, each part once", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const [one, two] = ["first ", "second "].map((word) => word.repeat(500).trim());
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, `${one}\n${two}`),
  });
  w.hangOn("chat.postMessage");
  const handling = before.gateway
    .handleSlackMessage(inIssue(sentAt, "write it out"), "TTEST")
    .catch(() => {});
  await until(() => w.posts().length === 1, "the first part's post is under way");
  // Stopped with the first part under way: it is recorded when Slack answers, the second is left.
  const closed = before.gateway.stop();
  w.letGo();
  await closed;
  await handling;
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.delivered]),
    [["delivering", 1]],
  );

  const after = worker(t, { dataDir, apiKey: "board-key", send: neverAnswers(w.runs, RUN.two) });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker posted the rest");
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    [one, two],
  );
  assert.deepEqual(after.sent, []);
});

test("a reply Slack will never take in its channel goes to the owner's DM", async (t) => {
  const w = world(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "It is due Sunday."),
  });
  // The issue's channel was archived while the agent worked.
  w.state.refuse = refusing("is_archived", "CISSUE");
  await only.gateway.handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST");
  assert.deepEqual(w.taken, [
    ["DOWNER", ":x: I couldn't post my reply in <#CISSUE>: Slack said `is_archived`. Here it is:"],
    ["DOWNER", "It is due Sunday."],
  ]);
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["failed"],
  );
  // The owner has it, so nothing is left to tell.
  assert.equal(only.gateway.status().repliesNotPosted, null);
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 2);
});

test("a reply that can be posted nowhere stays on record, and the status says so", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "It is due Sunday."),
  });
  w.state.refuse = refusing("is_archived");
  await only.gateway.handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST");
  assert.deepEqual(w.taken, []);
  assert.match(
    String(only.gateway.status().repliesNotPosted),
    /^1 reply or failure notice could be posted nowhere in the last day \(/,
  );
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare("SELECT status, failure_kind, reply FROM active_turns")
      .all()
      .map((row) => ({ ...row })),
    [{ status: "failed", failure_kind: "undeliverable", reply: "It is due Sunday." }],
  );
});

test("a failure notice Slack does not take is posted later, once", async (t) => {
  const w = world(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async ({ emit }) => {
      setImmediate(() =>
        emit({
          runId: RUN.one,
          eventType: "error",
          message: "adapter crashed",
          payload: { status: "failed", error: "adapter crashed" },
        }),
      );
      return { runId: RUN.one };
    },
  });
  w.state.refuse = refusing("internal_error");
  await only.gateway.handleSlackMessage(inIssue(sentAt, "when is it due?"), "TTEST");
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["failed"],
  );
  assert.equal(w.taken.length, 0);

  // Slack still refuses: the notice stays owed, and nothing goes to the owner's DM for it yet.
  for (let tries = 0; tries < 3; tries++) await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 0);
  assert.equal(w.calls.filter((call) => call.method === "conversations.open").length, 0);

  w.state.refuse = () => null;
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    w.taken.map(([channel]) => channel),
    ["CISSUE"],
  );
  assert.match(w.taken[0]?.[1] ?? "", /^:x: I couldn't complete this/);
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 1);
});

test("a failure notice Slack will never take in its channel goes to the owner's DM", async (t) => {
  const w = world(t);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async ({ emit }) => {
      setImmediate(() =>
        emit({
          runId: RUN.one,
          eventType: "error",
          message: "adapter crashed",
          payload: { status: "failed", error: "adapter crashed" },
        }),
      );
      return { runId: RUN.one };
    },
  });
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE"
      ? { ok: false, error: "is_archived" }
      : null;
  await only.gateway.handleSlackMessage(inIssue(ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST");
  await only.gateway.followDueTurns({ all: true });
  // One message there: why it is there, and the notice itself.
  assert.deepEqual(
    w.taken.map(([channel, text]) => [channel, text.split(":").slice(0, 3).join(":")]),
    [["DOWNER", ":warning: I couldn't post this in <#CISSUE>"]],
  );
  assert.match(w.taken[0]?.[1] ?? "", /\n\n:x: I couldn't complete this/);
  // Told once: nothing is owed any more.
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 1);
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", null]],
  );
});

test("a failure notice the owner's DM does not take either is tried there again, and is on record when it can be posted nowhere", async (t) => {
  const w = world(t);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async ({ emit }) => {
      setImmediate(() =>
        emit({
          runId: RUN.one,
          eventType: "error",
          message: "adapter crashed",
          payload: { status: "failed", error: "adapter crashed" },
        }),
      );
      return { runId: RUN.one };
    },
  });
  // The channel is archived, and Slack is busy whenever the DM is tried.
  w.state.refuse = (method, body) => {
    if (method !== "chat.postMessage") return null;
    return { ok: false, error: body.channel === "CISSUE" ? "is_archived" : "service_unavailable" };
  };
  await only.gateway.handleSlackMessage(inIssue(ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST");
  for (let tries = 0; tries < 3; tries++) await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 0);
  // Still owed, now in the DM, and nothing is said of it yet: Slack was only busy.
  const [owed] = only.turns();
  assert.equal(owed?.status, "failed");
  assert.match(String(owed?.reply), /"channel":"DOWNER"/);
  assert.match(String(owed?.reply), /"marksIn":"CISSUE"/);
  assert.equal(only.gateway.status().repliesNotPosted, null);

  // The DM takes it at a later try, once.
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE"
      ? { ok: false, error: "is_archived" }
      : null;
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    w.taken.map(([channel]) => channel),
    ["DOWNER"],
  );
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 1);
  assert.equal(only.turns()[0]?.reply, null);
});

test("a failure notice Slack will take neither in its channel nor in the owner's DM stays on record, and the status says so", async (t) => {
  const w = world(t);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: async ({ emit }) => {
      setImmediate(() =>
        emit({
          runId: RUN.one,
          eventType: "error",
          message: "adapter crashed",
          payload: { status: "failed", error: "adapter crashed" },
        }),
      );
      return { runId: RUN.one };
    },
  });
  w.state.refuse = (method, body) => {
    if (method !== "chat.postMessage") return null;
    return {
      ok: false,
      error: body.channel === "CISSUE" ? "is_archived" : "messages_tab_disabled",
    };
  };
  await only.gateway.handleSlackMessage(inIssue(ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST");
  for (let tries = 0; tries < 3; tries++) await only.gateway.followDueTurns({ all: true });
  assert.equal(w.taken.length, 0);
  const [lost] = only.turns();
  assert.equal(lost?.status, "failed");
  assert.equal(lost?.failure_kind, "undeliverable");
  assert.match(String(lost?.reply), /I couldn't complete this/);
  assert.match(
    String(only.gateway.status().repliesNotPosted),
    /^1 reply or failure notice could be posted nowhere in the last day \(Slack did not take the notice that the turn failed \(messages_tab_disabled\)\)/,
  );
  // Nothing is tried any more.
  const calls = w.calls.length;
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.calls.length, calls);
});

// ── A run Paperclip started that the gateway never heard of ───────────────────────────────────
// Paperclip keeps, with each run, the reason it was woken with, and the gateway's reason names the
// turn. Before a message is sent again, the gateway looks for the run of its turn.

test("a worker that ends without notice while Paperclip answers its request does not start the run again", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  const started: string[] = [];
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ context }) => {
      started.push(RUN.one);
      w.runs.set(RUN.one, { id: RUN.one, status: "running", contextSnapshot: context });
      // Paperclip's answer never reaches the worker.
      return new Promise<{ runId: string }>(() => {});
    },
  });
  void before.gateway
    .handleSlackMessage(inIssue(sentAt, "add my classes to todoist"), "TTEST")
    .catch(() => {});
  await until(() => started.length === 1, "Paperclip created the run");
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", null]],
  );
  // An earlier turn of the same message, stopped for a newer one, left a cancelled run behind.
  const context = w.runs.get(RUN.one)?.contextSnapshot;
  assert.ok(context);
  w.runs.set(RUN.two, {
    id: RUN.two,
    status: "cancelled",
    contextSnapshot: { ...context, wakeReason: context.wakeReason.replace(/\d+\)$/, "1)") },
  });
  assert.notEqual(w.runs.get(RUN.two)?.contextSnapshot?.wakeReason, context.wakeReason);
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "Added." },
    contextSnapshot: context,
  });

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      started.push("again");
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker settled the turn");
  assert.deepEqual(started, [RUN.one]);
  assert.deepEqual(
    after.turns().map((turn) => turn.run_id),
    [RUN.one],
  );
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Added."],
  );
  // The request that never got its answer is not waited for.
  await before.gateway.stop(0);
});

test("while Paperclip cannot say whether it started a run, the message is not sent again", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const started: string[] = [];
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ context }) => {
      started.push(RUN.one);
      w.runs.set(RUN.one, { id: RUN.one, status: "running", contextSnapshot: context });
      // Paperclip's answer never reaches the worker.
      return new Promise<{ runId: string }>(() => {});
    },
  });
  void before.gateway
    .handleSlackMessage(inIssue(ts(NOW - 10 * MINUTE), "add my classes to todoist"), "TTEST")
    .catch(() => {});
  await until(() => started.length === 1, "Paperclip created the run");
  before.kill();

  // Paperclip finished the run meanwhile, and for a while it cannot be asked for its runs.
  w.runs.set(RUN.one, {
    ...w.runs.get(RUN.one),
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "Added." },
  });
  w.state.runsUnreadable = 2;
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      started.push("again");
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  const whileUnreadable: unknown[] = [];
  for (let look = 0; look < 12 && after.turns()[0]?.status !== "done"; look++) {
    const unreadable = w.state.runsUnreadable > 0;
    await after.gateway.followDueTurns({ all: true });
    if (unreadable) whileUnreadable.push(after.turns().map((turn) => [turn.status, turn.run_id]));
    await delay(20);
  }
  assert.ok(w.state.runsUnreadable <= 0, "Paperclip was asked until it answered");
  // Each look that got no answer left the turn queued, with no run and nothing sent.
  assert.ok(whileUnreadable.length > 0);
  for (const turns of whileUnreadable) assert.deepEqual(turns, [["queued", null]]);
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.run_id]),
    [["done", RUN.one]],
  );
  assert.deepEqual(started, [RUN.one]);
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Added."],
  );
});

/** A worker killed with a turn on record that has no run, and whether it had asked Paperclip for one. */
async function endedWithoutARun(t: TestContext, startWasAsked: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    // The request never reaches Paperclip.
    send: async () => new Promise<{ runId: string }>(() => {}),
  });
  void before.gateway
    .handleSlackMessage(inIssue(ts(NOW - 10 * MINUTE), "add my classes to todoist"), "TTEST")
    .catch(() => {});
  await until(() => before.sent.length === 1, "the request was made");
  before.kill();
  if (!startWasAsked) {
    // As when the worker ended while the prompt was put together.
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
    db.exec("UPDATE active_turns SET start_asked_at = NULL");
    db.close();
  }
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.two, "Added."),
  });
  after.gateway.start();
  /** Follower passes until the message is sent again, `most` at most. How many it took. */
  const passes = async (most: number): Promise<number> => {
    let made = 0;
    while (made < most && after.sent.length === 0) {
      await after.gateway.followDueTurns({ all: true });
      await delay(20);
      made++;
    }
    return made;
  };
  return { w, after, passes };
}

test("a message Paperclip was never asked to start is sent again at the next worker's first look", async (t) => {
  const { w, after, passes } = await endedWithoutARun(t, false);
  // One, or two when its own first look, made as it starts, is still under way. One that was
  // asked for takes four.
  assert.ok((await passes(12)) < 4);
  await until(() => after.turns()[0]?.status === "done", "the next worker answered it");
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Added."],
  );
});

test("a message Paperclip was never asked to start, and cannot be asked about for long, is sent all the same", async (t) => {
  const { w, after, passes } = await endedWithoutARun(t, false);
  w.state.runsUnreadable = 1_000;
  await passes(12);
  await until(() => after.turns()[0]?.status === "done", "the next worker answered it");
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Added."],
  );
  assert.equal(after.sent.length, 1);
});

test("a message Paperclip was asked to start, with no run come of it, is sent again only after four looks", async (t) => {
  const { w, after, passes } = await endedWithoutARun(t, true);
  // Another conversation's run is no reason to hold this message back.
  w.runs.set(RUN.three, {
    id: RUN.three,
    status: "running",
    contextSnapshot: {
      taskKey: "plugin:leonsilicon.leon:session:slack:COTHER:top",
      wakeReason: "x",
    },
  });
  assert.equal(await passes(12), 4);
  await until(() => after.turns()[0]?.status === "done", "the next worker answered it");
  assert.equal(mentioning(after.sent, "add my classes to todoist"), 1);
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Added."],
  );
});

test("a message Paperclip was asked to start is not sent again while Paperclip cannot be asked for its runs", async (t) => {
  const { w, after, passes } = await endedWithoutARun(t, true);
  w.state.runsUnreadable = 1_000;
  assert.equal(await passes(12), 12);
  // Still waiting, and after two minutes of it the owner was told so, once.
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.run_id]),
    [["queued", null]],
  );
  assert.equal(after.sent.length, 0);
  const told = w.taken.map(([, text]) => text);
  assert.equal(told.length, 1);
  assert.match(told[0] ?? "", /^:hourglass_flowing_sand: I couldn't start on this yet/);
  // Paperclip answers again: no run came of the request, so the message is sent, once.
  w.state.runsUnreadable = 0;
  assert.equal(await passes(12), 4);
  await until(() => after.turns()[0]?.status === "done", "the next worker answered it");
  assert.equal(after.sent.length, 1);
  assert.deepEqual(w.taken.map(([, text]) => text).slice(1), ["Added."]);
});

// ── Held messages nobody has in hand ──────────────────────────────────────────────────────────

test("a message whose handling failed is handled again by the same worker's next recall", async (t) => {
  const w = world(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-702" }, [{ ts: sentAt, user: OWNER, text: "what is on today?" }]);
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answers(w.runs, RUN.one, "Two meetings."),
  });
  await only.catchUp(NOW - HOUR);
  const internals = only.gateway as unknown as { keepRequest(request: unknown): void };
  const keep = internals.keepRequest.bind(only.gateway);
  internals.keepRequest = () => {
    internals.keepRequest = keep;
    throw new Error("database is locked");
  };
  await assert.rejects(
    only.gateway.handleSlackMessage(inIssue(sentAt, "what is on today?"), "TTEST"),
    /database is locked/,
  );
  assert.deepEqual(only.sent, []);
  assert.deepEqual(only.unsettled(), [`CISSUE:${sentAt}`]);

  await only.catchUp(NOW);
  await only.gateway.settled();
  assert.equal(mentioning(only.sent, "what is on today?"), 1);
  assert.deepEqual(only.unsettled(), []);
  await only.catchUp(NOW + MINUTE);
  await only.gateway.settled();
  assert.equal(only.sent.length, 1);
});

test("a waiting message whose turn failed to start is started by the worker's next recall", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const [first, second] = [10, 9].map((minutes) => ts(NOW - minutes * MINUTE));
  assert.ok(first && second);
  const before = worker(t, { dataDir, send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  void before.gateway
    .handleSlackMessage(inIssue(first, "start the report"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage({ ...inIssue(second, "is it ready?"), user: "UFRIEND1" }, "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second message waits");
  await before.gateway.stop();

  const after = worker(t, { dataDir, send: answers(w.runs, RUN.two, "Not yet.") });
  const internals = after.gateway as unknown as {
    executePaperclipTurn(...args: unknown[]): Promise<void>;
  };
  const execute = internals.executePaperclipTurn.bind(after.gateway);
  internals.executePaperclipTurn = async () => {
    internals.executePaperclipTurn = execute;
    throw new Error("database is locked");
  };
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  assert.equal(mentioning(after.sent, "is it ready?"), 0);
  assert.deepEqual(after.unsettled(), [`CISSUE:${second}`]);

  await after.catchUp(NOW + MINUTE);
  await until(
    () => mentioning(after.sent, "is it ready?") === 1,
    "the waiting message got its turn",
  );
  await after.gateway.settled();
  assert.deepEqual(after.unsettled(), []);
  await after.catchUp(NOW + 2 * MINUTE);
  await after.gateway.settled();
  assert.equal(mentioning(after.sent, "is it ready?"), 1);
});

test("messages of the owner and of someone else that waited each get their turn from the next worker", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const [first, second, third] = [10, 9, 8].map((minutes) => ts(NOW - minutes * MINUTE));
  assert.ok(first && second && third);
  const before = worker(t, { dataDir, send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  void before.gateway
    .handleSlackMessage(inIssue(first, "start the report"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inIssue(second, "include the receipts"), "TTEST")
    .catch(() => {});
  void before.gateway
    .handleSlackMessage({ ...inIssue(third, "is it ready?"), user: "UFRIEND1" }, "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 2, "two messages wait");

  let runs = 0;
  const after = worker(t, {
    dataDir,
    send: async ({ emit }) => {
      const runId = `11111111-1111-4111-8111-0000000002${String(++runs).padStart(2, "0")}`;
      setImmediate(() => emit({ runId, eventType: "done", message: `Answer ${runs}.` }));
      return { runId };
    },
  });
  after.gateway.start();
  await after.catchUp(NOW);
  await until(() => after.sent.length === 2, "both waiting messages got a turn");
  await after.gateway.settled();
  assert.equal(mentioning(after.sent, "include the receipts"), 1);
  assert.equal(mentioning(after.sent, "is it ready?"), 1);
  assert.deepEqual(after.unsettled(), []);
});

test("a message that waited for a turn for more than two hours is listed for the owner by the next worker", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  const before = worker(t, { dataDir, send: neverAnswers(w.runs, RUN.one) });
  await before.catchUp(NOW - HOUR);
  void before.gateway
    .handleSlackMessage(inIssue(first, "start the report"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inIssue(second, "cancel the order"), "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second message waits");

  // The next worker starts three hours later.
  const after = worker(t, { dataDir, send: answers(w.runs, RUN.two, "Done.") });
  after.gateway.start();
  await after.catchUp(NOW + 3 * HOUR);
  await after.gateway.settled();
  assert.equal(mentioning(after.sent, "cancel the order"), 0);
  const notices = w.taken.filter(([, text]) => text.includes(MISSED_NOTICE_OPENING));
  assert.equal(notices.length, 1);
  assert.match(notices[0]?.[1] ?? "", /“cancel the order”/);
  assert.deepEqual(after.unsettled(), []);
  await after.catchUp(NOW + 3 * HOUR + MINUTE);
  assert.equal(w.taken.filter(([, text]) => text.includes(MISSED_NOTICE_OPENING)).length, 1);
});

// ── The Task Progress card when Slack does not take its update ────────────────────────────────

async function cardRefused(t: TestContext, error: string) {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  let muse: MuseService | undefined;
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "Added all of them."),
    hooks: (gateway) => ({
      onStartTaskThread: (turn) => {
        muse ??= new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        });
        return muse.onStartTaskThread(turn);
      },
      onTaskTurnFinished: (turn, finalText) =>
        muse?.onTaskTurnFinished(turn, finalText) ?? Promise.resolve({ handled: false }),
      onTaskTurnNotice: (turn, notice) =>
        muse?.onTaskTurnNotice(turn, notice) ?? Promise.resolve(false),
    }),
  });
  t.after(() => muse?.stop());
  w.state.refuse = (method) => (method === "chat.update" ? { ok: false, error } : null);
  await only.gateway.handleSlackMessage(
    inIssue("100.000001", "add my classes to todoist"),
    "TTEST",
  );
  const whileRefused = {
    turns: only.turns().map((turn) => turn.status),
    messages: w.taken.map(([, text]) => text).filter((text) => text !== "Thinking…"),
  };
  w.state.refuse = () => null;
  await only.gateway.followDueTurns({ all: true });
  const updates = w.calls.filter((call) => call.method === "chat.update");
  return {
    whileRefused,
    turns: only.turns().map((turn) => turn.status),
    card: String(updates.at(-1)?.body.text ?? ""),
    messages: w.taken.map(([, text]) => text).filter((text) => text !== "Thinking…"),
  };
}

test("an answer the Task Progress card did not take while Slack was busy is put on the card later", async (t) => {
  assert.deepEqual(await cardRefused(t, "internal_error"), {
    whileRefused: { turns: ["delivering"], messages: [] },
    turns: ["done"],
    card: "*Update from Paperclip*\nAdded all of them.",
    messages: [],
  });
});

test("an answer for a Task Progress card Slack will not update goes out as a message", async (t) => {
  const shown = await cardRefused(t, "message_not_found");
  assert.deepEqual(shown.whileRefused, { turns: ["done"], messages: ["Added all of them."] });
  assert.deepEqual(shown.messages, ["Added all of them."]);
});

// ── A database an older build made ────────────────────────────────────────────────────────────
// The tables as they were on the server on 2026-12-09, before a held message kept its event and a
// turn its reply. The build that follows adds its columns and takes over what it finds.

const OLDER_TABLES = `
  CREATE TABLE active_turns ( turn_id TEXT PRIMARY KEY, conv_key TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, started_at INTEGER NOT NULL, status TEXT NOT NULL , run_id TEXT, payload TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_check_at INTEGER, noticed INTEGER NOT NULL DEFAULT 0, failure_kind TEXT, last_error TEXT, updated_at INTEGER);
  CREATE INDEX active_turns_status ON active_turns(status);
  CREATE TABLE gateway_state ( key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL );
  CREATE TABLE pending_recovery_notes ( conv_key TEXT PRIMARY KEY, settled_at INTEGER NOT NULL );
  CREATE TABLE seen_messages ( message_key TEXT PRIMARY KEY, seen_at INTEGER NOT NULL );
  CREATE TABLE slack_sessions ( conv_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel TEXT NOT NULL, thread_key TEXT NOT NULL, updated_at INTEGER NOT NULL );
  CREATE TABLE unsettled_messages ( message_key TEXT PRIMARY KEY, seen_at INTEGER NOT NULL );
`;

test("a database an older build made is taken over, with the message that build held", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const held = ts(NOW - 10 * MINUTE);
  const answered = ts(NOW - 30 * MINUTE);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: answered, user: OWNER, text: "what was on yesterday?" },
    { ts: held, user: OWNER, text: "what is on today?" },
  ]);
  const seconds = Math.floor(NOW / 1000);
  const older = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  older.exec(OLDER_TABLES);
  const seen = older.prepare("INSERT INTO seen_messages(message_key, seen_at) VALUES (?, ?)");
  seen.run(`CISSUE:${answered}`, seconds);
  seen.run(`CISSUE:${held}`, seconds);
  // Received by the older build and not started when it ended: a key, and nothing else.
  older
    .prepare("INSERT INTO unsettled_messages(message_key, seen_at) VALUES (?, ?)")
    .run(`CISSUE:${held}`, seconds);
  older
    .prepare(
      "INSERT INTO active_turns(turn_id, conv_key, channel, ts, started_at, status, run_id, updated_at) VALUES (?, ?, ?, ?, ?, 'done', ?, ?)",
    )
    .run("CISSUE:top:1", "CISSUE:top", "CISSUE", answered, seconds - 1_800, RUN.one, seconds);
  older
    .prepare("INSERT INTO gateway_state(key, value, updated_at) VALUES ('catch_up', ?, ?)")
    .run(JSON.stringify({ through: NOW - MINUTE }), seconds);
  older.close();

  const next = worker(t, { dataDir, send: answers(w.runs, RUN.two, "Two meetings.") });
  next.gateway.start();
  await next.catchUp(NOW);
  await until(() => next.sent.length === 1, "the held message got its turn");
  await next.gateway.settled();
  assert.equal(mentioning(next.sent, "what is on today?"), 1);
  assert.equal(mentioning(next.sent, "what was on yesterday?"), 0);
  assert.deepEqual(next.unsettled(), []);
  assert.deepEqual(
    next.turns().map((turn) => [turn.status, turn.run_id, turn.delivered]),
    [
      ["done", RUN.one, 0],
      ["done", RUN.two, 1],
    ],
  );
  assert.deepEqual(
    w.taken.map(([, text]) => text),
    ["Two meetings."],
  );
  assert.equal(next.gateway.status().unsettledMessagesAtBoot, 1);
});

// ── A failed handling is tried again soon ─────────────────────────────────────────────────────
// A held message whose handling failed waited for the next read of Slack's history, up to half an
// hour. It is handled again after a minute and once more after five, and then waits for that read.

/** Fails the step that keeps a waiting turn's request, the first `times` times it is taken. */
function failingKeep(gateway: SlackGateway, times: number): { failed: () => number } {
  const internals = gateway as unknown as { keepRequest(request: unknown): void };
  const keep = internals.keepRequest.bind(gateway);
  let failed = 0;
  internals.keepRequest = (request) => {
    if (failed >= times) return keep(request);
    failed++;
    throw new Error("database is locked");
  };
  return { failed: () => failed };
}

test("a message whose handling failed is handled again soon, without a read of the history", async (t) => {
  const w = world(t);
  const sentAt = ts(Date.now() - MINUTE);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    now: Date.now,
    dataDir: sharedDir(t),
    send: answers(w.runs, RUN.one, "Two meetings."),
    timing: { recallAfterMs: [20, 40] },
  });
  failingKeep(only.gateway, 1);
  await assert.rejects(
    only.gateway.handleSlackMessage(inIssue(sentAt, "what is on today?"), "TTEST"),
    /database is locked/,
  );
  assert.deepEqual(only.sent, []);
  assert.deepEqual(only.unsettled(), [`CISSUE:${sentAt}`]);

  await until(() => only.turns()[0]?.status === "done", "the message was handled again");
  assert.equal(mentioning(only.sent, "what is on today?"), 1);
  assert.deepEqual(only.unsettled(), []);
  assert.deepEqual(w.taken, [["CISSUE", "Two meetings."]]);
});

test("a message whose handling keeps failing is tried twice more, then left to the read of the history", async (t) => {
  const w = world(t);
  const sentAt = ts(Date.now() - MINUTE);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    now: Date.now,
    dataDir: sharedDir(t),
    send: answers(w.runs, RUN.one, "Two meetings."),
    timing: { recallAfterMs: [10, 10] },
  });
  const keep = failingKeep(only.gateway, 3);
  await assert.rejects(
    only.gateway.handleSlackMessage(inIssue(sentAt, "what is on today?"), "TTEST"),
    /database is locked/,
  );
  await until(() => keep.failed() === 3, "it was handled twice more");
  await delay(80);
  assert.equal(keep.failed(), 3);
  assert.deepEqual(only.sent, []);
  assert.deepEqual(only.unsettled(), [`CISSUE:${sentAt}`]);

  // The half-hourly read takes it up, as it did before.
  await only.catchUp(Date.now());
  await only.gateway.settled();
  assert.equal(mentioning(only.sent, "what is on today?"), 1);
  assert.deepEqual(only.unsettled(), []);
});

test("a waiting message whose turn failed to start is started again soon", async (t) => {
  const w = world(t);
  const [first, second] = [3, 2].map((minutes) => ts(Date.now() - minutes * MINUTE));
  assert.ok(first && second);
  w.add("CISSUE", { name: "leon-702" });
  let endFirst = () => {};
  const only = worker(t, {
    now: Date.now,
    dataDir: sharedDir(t),
    send: async ({ emit }) => {
      if (only.sent.length === 1) {
        endFirst = () => emit({ runId: RUN.one, eventType: "done", message: "Started." });
        return { runId: RUN.one };
      }
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Not yet." }));
      return { runId: RUN.two };
    },
    timing: { recallAfterMs: [20, 40] },
  });
  const firstTurn = only.gateway.handleSlackMessage(inIssue(first, "start the report"), "TTEST");
  await until(() => only.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void only.gateway
    .handleSlackMessage({ ...inIssue(second, "is it ready?"), user: "UFRIEND1" }, "TTEST")
    .catch(() => {});
  await until(() => only.waiting().length === 1, "the second message waits");
  const internals = only.gateway as unknown as {
    executePaperclipTurn(...args: unknown[]): Promise<void>;
  };
  const execute = internals.executePaperclipTurn.bind(only.gateway);
  let failed = 0;
  internals.executePaperclipTurn = async () => {
    internals.executePaperclipTurn = execute;
    failed++;
    throw new Error("database is locked");
  };
  endFirst();
  await firstTurn;

  await until(
    () => mentioning(only.sent, "is it ready?") === 1,
    "the waiting message got its turn",
  );
  await until(() => only.turns().length === 2 && only.turns()[1]?.status === "done", "it ended");
  assert.equal(failed, 1);
  assert.deepEqual(only.unsettled(), []);
});

// ── What outlived the gateway's own limits ────────────────────────────────────────────────────
// Every wait of the gateway has an end, so no turn and no held message should stay past its limit.
// The status says when one does all the same: among `problems` for its first hour, so that the
// watchdog loads the plugin again, which takes up everything on record, and as `stuck` after
// that, which the watchdog only tells.

/** Change the gateway's database as if time had passed. */
function rewrite(dataDir: string, sql: string, ...values: number[]): void {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}
const secondsAgo = (minutes: number): number => Math.floor(Date.now() / 1000) - minutes * 60;
const OUTLIVED = "outlived the gateway's own time limits";

test("a turn that outlived its limit is a problem, and a worker that starts takes it up", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, {
    now: Date.now,
    dataDir,
    apiKey: "board-key",
    send: neverAnswers(w.runs, RUN.one),
  });
  void before.gateway
    .handleSlackMessage(inIssue(ts(Date.now() - MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the turn runs");
  assert.deepEqual(before.gateway.status().problems, []);
  assert.equal(before.gateway.status().stuck, null);

  // A turn holds its conversation for 45 minutes, and 30 more while Paperclip cannot be asked.
  rewrite(dataDir, "UPDATE active_turns SET updated_at = ?", secondsAgo(85));
  assert.deepEqual(before.gateway.status().problems, []);
  rewrite(dataDir, "UPDATE active_turns SET updated_at = ?", secondsAgo(95));
  assert.deepEqual(before.gateway.status().problems, [`1 turn has ${OUTLIVED}; reload the plugin`]);
  assert.equal(before.gateway.status().healthy, false);
  assert.equal(before.gateway.status().stuck, null);
  // Loading it again for an hour did not help: it is told, and the plugin is left alone.
  rewrite(dataDir, "UPDATE active_turns SET updated_at = ?", secondsAgo(200));
  assert.deepEqual(before.gateway.status().problems, []);
  assert.equal(before.gateway.status().stuck, `1 turn has ${OUTLIVED} for more than an hour`);

  rewrite(dataDir, "UPDATE active_turns SET updated_at = ?", secondsAgo(95));
  before.kill();
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "It is due Sunday." },
  });
  const after = worker(t, {
    now: Date.now,
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker delivered its reply");
  assert.deepEqual(w.taken, [["CISSUE", "It is due Sunday."]]);
  assert.deepEqual(after.gateway.status().problems, []);
  assert.equal(after.gateway.status().stuck, null);
});

test("a turn that was not looked at when its time came is a problem", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    now: Date.now,
    dataDir,
    apiKey: "board-key",
    send: answers(w.runs, RUN.one, "It is due Sunday."),
  });
  w.state.refuse = refusing("internal_error");
  await only.gateway.handleSlackMessage(inIssue(ts(Date.now() - MINUTE), "when?"), "TTEST");
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["delivering"],
  );
  // The reply is posted again when its time comes, which is no problem of the gateway's.
  assert.deepEqual(only.gateway.status().problems, []);
  // Nothing looked at it for 20 minutes after that time, which the timer that does so never allows.
  rewrite(dataDir, "UPDATE active_turns SET next_check_at = ?", secondsAgo(20));
  assert.deepEqual(only.gateway.status().problems, [`1 turn has ${OUTLIVED}; reload the plugin`]);
  // Without Paperclip's API a running turn has no limit to outlive.
  rewrite(dataDir, "UPDATE active_turns SET status = 'running', updated_at = ?", secondsAgo(300));
  assert.equal(only.gateway.status().stuck, `1 turn has ${OUTLIVED} for more than an hour`);
  const without = worker(t, { now: Date.now, dataDir, send: answers(w.runs, RUN.two, "unused") });
  assert.equal(without.gateway.status().stuck, null);
  assert.deepEqual(without.gateway.status().problems, []);
});

test("a held message that outlived its limit is a problem, and a worker that starts takes it up", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const [first, second] = [3, 2].map((minutes) => ts(Date.now() - minutes * MINUTE));
  assert.ok(first && second);
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, { now: Date.now, dataDir, send: neverAnswers(w.runs, RUN.one) });
  void before.gateway
    .handleSlackMessage(inIssue(first, "start the report"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage({ ...inIssue(second, "is it ready?"), user: "UFRIEND1" }, "TTEST")
    .catch(() => {});
  await until(() => before.waiting().length === 1, "the second message waits");

  // A message that waits for the turns ahead of it may do so for six hours.
  rewrite(dataDir, "UPDATE unsettled_messages SET seen_at = ?", secondsAgo(6 * 60 + 5));
  assert.deepEqual(before.gateway.status().problems, []);
  rewrite(dataDir, "UPDATE unsettled_messages SET seen_at = ?", secondsAgo(6 * 60 + 20));
  assert.deepEqual(before.gateway.status().problems, [
    `1 held message has ${OUTLIVED}; reload the plugin`,
  ]);
  before.kill();

  // One nobody has in hand is handled again by each read of the history, and listed for the
  // owner at two hours: past two and a half it has outlived that.
  const after = worker(t, { now: Date.now, dataDir, send: answers(w.runs, RUN.two, "Not yet.") });
  rewrite(dataDir, "UPDATE unsettled_messages SET seen_at = ?", secondsAgo(160));
  assert.deepEqual(after.gateway.status().problems, []);
  rewrite(dataDir, "UPDATE unsettled_messages SET seen_at = ?", secondsAgo(170));
  assert.deepEqual(after.gateway.status().problems, [
    `1 held message has ${OUTLIVED}; reload the plugin`,
  ]);
  rewrite(dataDir, "UPDATE unsettled_messages SET seen_at = ?", secondsAgo(300));
  assert.deepEqual(after.gateway.status().problems, []);
  assert.equal(
    after.gateway.status().stuck,
    `1 held message has ${OUTLIVED} for more than an hour`,
  );

  after.gateway.start();
  await after.catchUp(Date.now());
  await until(
    () => mentioning(after.sent, "is it ready?") === 1,
    "the next worker gave the held message its turn",
  );
  await after.gateway.settled();
  assert.deepEqual(after.unsettled(), []);
  assert.deepEqual(after.gateway.status().problems, []);
  assert.equal(after.gateway.status().stuck, null);
});

test("the status says when Slack's history has not been read for more than an hour", async (t) => {
  const w = world(t);
  const only = worker(t, {
    now: Date.now,
    dataDir: sharedDir(t),
    send: answers(w.runs, RUN.one, "unused"),
  });
  const internals = only.gateway as unknown as {
    catchUpTimer: ReturnType<typeof setInterval> | null;
    socket: Record<string, unknown> | null;
    startedAt: number;
    lastCatchUpReadAt: number;
  };
  // As with Socket Mode on: the half-hourly read is under way and the socket is connected.
  const socket = { connected: true, disconnectedSince: 0, start() {}, stop() {} };
  internals.socket = socket;
  internals.catchUpTimer = setInterval(() => {}, HOUR);
  t.after(() => clearInterval(internals.catchUpTimer ?? undefined));
  assert.equal(only.gateway.status().stuck, null);

  // Two of its half hours and a quarter have passed since the worker started without one read.
  internals.startedAt = Date.now() - 80 * MINUTE;
  assert.match(
    String(only.gateway.status().stuck),
    /^Slack's history has not been read for missed messages since \d{4}-\d\d-\d\dT[\d:.]+Z$/,
  );
  // Loading the plugin again does not make Slack answer, so it is not among the problems.
  assert.deepEqual(only.gateway.status().problems, []);

  await only.catchUp(Date.now());
  assert.equal(only.gateway.status().stuck, null);

  // A read that keeps failing says why.
  internals.lastCatchUpReadAt = Date.now() - 80 * MINUTE;
  only.gateway.slack.authTest = async () => {
    throw new Error("Slack auth.test failed: ratelimited");
  };
  await only.catchUp(Date.now());
  assert.match(
    String(only.gateway.status().stuck),
    /^Slack's history has not been read for missed messages since .+Z \(Slack auth\.test failed: ratelimited\)$/,
  );
  // While the socket is down, that is the problem, and it is said once.
  socket.connected = false;
  assert.equal(only.gateway.status().stuck, null);
});

// ── An answer that pings the owner, posted as the worker ended ────────────────────────────────
// An answer that mentions the owner goes out as a channel message from the Task Progress hook,
// not from the gateway. A worker that ended with that post under way left the next one to post
// it again, and the owner was pinged twice. The hook asks Slack first now, as the gateway does.

async function endedWhilePinging(t: TestContext, slackHasIt: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const answer = `<@${OWNER}> It is due Sunday.`;
  w.add("CISSUE", { name: "leon-711-classes" });
  const services: MuseService[] = [];
  t.after(() => {
    for (const service of services) service.stop();
  });
  // As worker.ts wires them.
  const hooks = (gateway: () => SlackGateway): SlackGatewayHooks => {
    let made: MuseService | undefined;
    const muse = (): MuseService => {
      if (!made) {
        made = new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        });
        services.push(made);
      }
      return made;
    };
    return {
      onStartTaskThread: (turn) => muse().onStartTaskThread(turn),
      onTaskTurnFinished: (turn, finalText, opts) =>
        muse().onTaskTurnFinished(turn, finalText, opts),
      onTaskTurnNotice: (turn, notice) => muse().onTaskTurnNotice(turn, notice),
    };
  };
  let finish = () => {};
  const before = worker(t, {
    now: Date.now,
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      finish = () => {
        w.runs.set(RUN.one, { id: RUN.one, status: "succeeded", resultJson: { summary: answer } });
        emit({ runId: RUN.one, eventType: "done", message: answer });
      };
      w.runs.set(RUN.one, { id: RUN.one, status: "running" });
      return { runId: RUN.one };
    },
    hooks,
  });
  void before.gateway
    .handleSlackMessage(inIssue(ts(Date.now() - MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the turn runs");
  // The card is open. The answer's own post gets no word back from Slack.
  w.hangOn("chat.postMessage");
  finish();
  await until(() => before.turns()[0]?.status === "delivering", "the reply is on record");
  await until(() => w.posts().includes(answer), "its post is under way");
  before.kill();
  w.state.hanging = "";
  if (slackHasIt) {
    // Slack had taken the post all the same.
    w.add("CISSUE", { name: "leon-711-classes" }, [
      { ts: String(Date.now() / 1000 + 5), user: "UBOT", text: answer },
    ]);
  }

  const after = worker(t, {
    now: Date.now,
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    hooks,
  });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "done", "the next worker settled the turn");
  return {
    postedByTheNextWorker: w.posts().filter((text) => text === answer).length - 1,
    card: ((text: unknown) => (typeof text === "string" ? text : ""))(
      w.calls.findLast((call) => call.method === "chat.update")?.body.text,
    ),
  };
}

test("an answer that pings the owner, posted as the worker ended, is not posted again when Slack has it", async (t) => {
  const { postedByTheNextWorker, card } = await endedWhilePinging(t, true);
  assert.equal(postedByTheNextWorker, 0);
  // The card points to the message Slack has.
  assert.ok(card && !card.includes("Thinking…"), `the card says: ${card}`);
});

test("an answer that pings the owner, posted as the worker ended, is posted when Slack does not have it", async (t) => {
  const { postedByTheNextWorker, card } = await endedWhilePinging(t, false);
  assert.equal(postedByTheNextWorker, 1);
  assert.ok(card && !card.includes("Thinking…"), `the card says: ${card}`);
});

// ── What held: random sequences ───────────────────────────────────────────────────────────────
// Messages of the owner and of someone else arrive in one issue's channel at random moments while
// Paperclip, at random, finishes a run, refuses to stop it, stops it late, loses the final event
// or skips the wakeup, and Slack, at random, does not take a reply. With "doubts", Slack also takes
// a reply without its answer arriving, or never gets it, and then for a few reads cannot say what
// it has; and Paperclip starts a run and answers too late, and then for a few reads cannot be
// asked for its runs. With "stop", the worker is stopped at a random moment, as Paperclip stops
// it for an install or a restart, and another one starts on the same database and reads Slack's
// history. With "kill" it ends there without notice, as when it is out of memory or its host goes
// down: whatever it had asked of Slack or Paperclip is done, and it never hears of it.

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Outcome {
  /** Owner's and others' messages no prompt of a run that succeeded carries, and no notice names. */
  silent: string[];
  /** Messages carried by more than one prompt whose run was not stopped for a redirect. */
  twice: string[];
  /** Replies Slack got more than once. */
  repliedTwice: string[];
  /** What is left over once everything has ended. */
  stuck: string[];
  /** Messages the agent was first given after one that was sent later. */
  outOfOrder: string[];
  notices: string[];
  /** Messages the fake Paperclip folded into a run that was already going: there must be none. */
  merged: string[];
  /** Runs that failed with no retry whose turn the owner was not told about. */
  untold: string[];
  /** What the sequence exercised. */
  exercised: Record<string, number>;
}

type WorkerEnds = "never" | "stop" | "kill";

/** What a run that hit the provider's limit says, as Paperclip records it. */
const SEQUENCE_QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";

/** What the plugin's SDK says when Paperclip did not answer a request for a run in time. */
const START_TIMED_OUT = 'Worker→host call "agents.sessions.sendMessage" timed out after 30000ms';

async function randomSequence(
  t: TestContext,
  seed: number,
  ends: WorkerEnds,
  doubts = false,
): Promise<Outcome> {
  const restart = ends !== "never";
  const next = random(seed);
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  // Long prompts go into files in the temporary directory, which is the sequence's own.
  const ownTmp = mkdtempSync(path.join(os.tmpdir(), "paperclip-sequence-tmp-"));
  const tmpBefore = process.env.TMPDIR;
  process.env.TMPDIR = ownTmp;
  t.after(() => {
    if (tmpBefore === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpBefore;
    rmSync(ownTmp, { recursive: true, force: true });
  });
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  const emitters = new Map<string, Parameters<Send>[0]["emit"]>();
  const promptOf = new Map<string, string>();
  let runCount = 0;
  // Run IDs name the sequence too: a gateway of an earlier sequence that is still ending asks
  // the one mocked fetch, which is this sequence's by then, and must not find its runs.
  const newRunId = (): string =>
    `11111111-1111-4111-8111-${String(seed).padStart(5, "0")}${String(++runCount).padStart(7, "0")}`;
  let lateStarts = 0;
  let lostPosts = 0;
  let droppedPosts = 0;
  let unansweredReads = 0;

  // As Paperclip does: a message sent into a session whose task has a run queued, scheduled for
  // retry or running starts no run. It is folded into that run, which is answered with. A run
  // that is not shown yet is as live as one that is.
  const LIVE = new Set(["queued", "scheduled_retry", "running"]);
  const statusOf = (runId: string): string => w.runs.get(runId)?.status ?? "running";
  const taskOf = new Map<string, string>();
  const merged: string[] = [];
  let heldBehind = 0;
  let pending409 = 0;
  let queuedRuns = 0;
  let failedRuns = 0;
  let retries = 0;
  let retriesThatSucceeded = 0;
  let noRetry = 0;
  const noRetryRuns = new Set<string>();
  // Paperclip passes on 12,000 characters of a prompt. The file a prompt names is the agent's to
  // read, so what it holds counts as carried by the run.
  const withFile = (prompt: string): string => {
    const file = /(\S+paperclip-slack-messages\/\S+?\.txt)(?=\.\s)/.exec(prompt)?.[1];
    if (!file) return prompt;
    try {
      return `${prompt}\n${readFileSync(file, "utf8")}`;
    } catch {
      return prompt;
    }
  };

  const retryIds = new Set<string>();
  type RunRecord = { createdAt: string; contextSnapshot: StoredRun["contextSnapshot"] };
  /** A run that is working ends: it answers, or it hits the provider's limit and may be retried. */
  const endRun = (runId: string, record: RunRecord, depth: number, loseEvent: boolean): void => {
    if (w.runs.get(runId)?.status !== "running") return;
    if (next() < (depth ? 0.15 : 0.1)) {
      failRun(runId, record, depth, loseEvent);
      return;
    }
    const text = `answer of run ${runId.slice(-3)}`;
    // A retry stays a retry of its run, as Paperclip records it.
    w.runs.set(runId, {
      ...w.runs.get(runId),
      id: runId,
      status: "succeeded",
      resultJson: { summary: text },
      ...record,
    });
    if (retryIds.has(runId)) retriesThatSucceeded++;
    if (!loseEvent) emitters.get(runId)?.({ runId, eventType: "done", message: text });
  };
  const failRun = (runId: string, record: RunRecord, depth: number, loseEvent: boolean): void => {
    failedRuns++;
    w.runs.set(runId, {
      id: runId,
      status: "failed",
      error: SEQUENCE_QUOTA_ERROR,
      errorCode: "provider_quota",
      finishedAt: new Date().toISOString(),
      ...record,
      ...(w.runs.get(runId)?.startedAt && { startedAt: w.runs.get(runId)?.startedAt }),
      ...(w.runs.get(runId)?.retryOfRunId && { retryOfRunId: w.runs.get(runId)?.retryOfRunId }),
    });
    if (!loseEvent) {
      emitters.get(runId)?.({
        runId,
        eventType: "error",
        message: "Run failed",
        payload: {
          status: "failed",
          error: SEQUENCE_QUOTA_ERROR,
          errorCode: "provider_quota",
        },
      });
    }
    // Paperclip makes a retry most of the time, up to twice; it shows in the list a moment later.
    if (depth >= 2 || next() < 0.2) {
      noRetry++;
      noRetryRuns.add(runId);
      return;
    }
    retries++;
    // Paperclip has the retry at once and its API shows it up to 60 ms later, whenever the
    // gateway asks: a timer that fires late does not keep it from the list.
    const retryId = newRunId();
    retryIds.add(retryId);
    taskOf.set(retryId, taskOf.get(runId) ?? "");
    const prompt = promptOf.get(runId);
    if (prompt !== undefined) promptOf.set(retryId, prompt);
    // The retry reads what the failed run read, and is recorded as started with the same.
    const startedWith = w.startReasons.get(runId);
    if (startedWith !== undefined) w.startReasons.set(retryId, startedWith);
    const mine = emitters.get(runId);
    if (mine) emitters.set(retryId, mine);
    const retryRecord = { ...record, createdAt: new Date().toISOString() };
    const wait = between(20, 150);
    w.runs.set(retryId, {
      id: retryId,
      status: "scheduled_retry",
      retryOfRunId: runId,
      scheduledRetryAt: new Date(Date.now() + wait).toISOString(),
      shownAt: Date.now() + between(0, 60),
      ...retryRecord,
    });
    setTimeout(() => {
      const waiting = w.runs.get(retryId);
      if (waiting?.status !== "scheduled_retry") return;
      w.runs.set(retryId, { ...waiting, status: "running", startedAt: new Date().toISOString() });
      setTimeout(() => endRun(retryId, retryRecord, depth + 1, next() < 0.2), between(10, 60));
    }, wait);
  };

  const send: Send = async ({ prompt, emit, context }) => {
    if (next() < 0.12) throw new Error("Agent wakeup was skipped by heartbeat policy");
    const ahead = [...taskOf].find(
      ([id, key]) => key === context.taskKey && LIVE.has(statusOf(id)),
    )?.[0];
    if (ahead) {
      merged.push(
        ...messages.filter((message) => prompt.includes(message.text)).map((m) => m.text),
      );
      // A run that waits runs the newer prompt, and one that works never reads it.
      if (statusOf(ahead) === "queued") {
        promptOf.set(ahead, withFile(prompt.slice(0, 12_000)));
        w.startReasons.set(ahead, context.wakeReason);
      }
      await delay(between(0, 12));
      return { runId: ahead };
    }
    // Paperclip starts the run and answers too late for the worker. A Paperclip that slow may
    // also show the run only a moment later.
    const late = doubts && next() < 0.1;
    const queuedFor = next() < 0.08 ? between(30, 120) : 0;
    if (queuedFor) queuedRuns++;
    const runId = newRunId();
    taskOf.set(runId, context.taskKey);
    const record = { createdAt: new Date().toISOString(), contextSnapshot: context };
    const appear = (): void => {
      w.runs.set(runId, {
        id: runId,
        status: queuedFor ? "queued" : "running",
        ...(queuedFor ? {} : { startedAt: record.createdAt }),
        ...record,
      });
    };
    const appearsIn = late ? between(0, 15) : 0;
    if (late) setTimeout(appear, appearsIn);
    else appear();
    if (queuedFor) {
      setTimeout(() => {
        const run = w.runs.get(runId);
        if (run?.status === "queued") {
          w.runs.set(runId, { ...run, status: "running", startedAt: new Date().toISOString() });
        }
      }, appearsIn + queuedFor);
    }
    emitters.set(runId, emit);
    promptOf.set(runId, withFile(prompt.slice(0, 12_000)));
    w.startReasons.set(runId, context.wakeReason);
    const loseEvent = next() < 0.2;
    setTimeout(() => endRun(runId, record, 0, loseEvent), appearsIn + queuedFor + between(10, 90));
    // The answer with the run's ID can take a moment.
    await delay(between(0, 12));
    if (late) {
      lateStarts++;
      if (next() < 0.5) w.state.runsUnreadable = between(1, 3);
      throw new Error(START_TIMED_OUT);
    }
    return { runId };
  };
  /** The run ends cancelled a moment after Paperclip took the request to stop it. */
  const endsCancelled = (runId: string, loseEvent: boolean): void => {
    setTimeout(
      () => {
        const run = w.runs.get(runId);
        if (!run || !LIVE.has(run.status)) return;
        w.runs.set(runId, {
          ...run,
          id: runId,
          status: "cancelled",
          error: "Cancelled by a board operator",
          finishedAt: new Date().toISOString(),
        });
        if (!loseEvent) {
          emitters.get(runId)?.({
            runId,
            eventType: "error",
            message: "Cancelled by a board operator",
            payload: { status: "cancelled", error: "Cancelled by a board operator" },
          });
        }
      },
      between(0, 25),
    );
  };
  w.state.cancel = (runId) => {
    const run = w.runs.get(runId);
    if (!run || !LIVE.has(run.status)) return null;
    const roll = next();
    if (roll < 0.2) return null;
    if (roll < 0.35) {
      // Paperclip has recorded the stop, and says the run is still stopping.
      pending409++;
      endsCancelled(runId, next() < 0.25);
      return Response.json(
        {
          error: "Run stop is pending",
          details: {
            code: next() < 0.5 ? "native_stop_pending" : "adapter_stop_pending",
            runId,
          },
        },
        { status: 409 },
      );
    }
    if (roll < 0.8) endsCancelled(runId, next() < 0.25);
    return { id: runId, status: run.status };
  };

  let refusedPosts = 0;
  w.state.refuse = (method, body) => {
    if (method !== "chat.postMessage" || !String(body.text).startsWith("answer of run"))
      return null;
    if (next() >= 0.15) return null;
    refusedPosts++;
    return { ok: false, error: "internal_error" };
  };

  if (doubts) {
    const isAnswer = (method: string, body: Record<string, unknown>): boolean =>
      method === "chat.postMessage" && String(body.text).startsWith("answer of run");
    // After a post without an answer, Slack cannot say for a few reads what it has.
    let unreadableFor = 0;
    w.state.dropped = (method, body) => {
      if (!isAnswer(method, body) || next() >= 0.08) return false;
      droppedPosts++;
      unreadableFor = between(0, 3);
      return true;
    };
    w.state.lost = (method, body) => {
      if (!isAnswer(method, body) || next() >= 0.08) return false;
      lostPosts++;
      unreadableFor = between(0, 3);
      return true;
    };
    w.state.unreadable = () => {
      if (unreadableFor <= 0) return false;
      unreadableFor--;
      unansweredReads++;
      return true;
    };
  }

  const count = between(3, 7);
  const messages = Array.from({ length: count }, (_, n) => ({
    ts: ts(NOW - 10 * MINUTE, n + 1),
    user: next() < 0.85 ? OWNER : "UFRIEND1",
    // Now and then one so long that its prompt passes what Paperclip passes on.
    text: `message-${seed}-${n + 1}.${next() < 0.08 ? " pad".repeat(2_900) : ""}`,
  }));
  const longMessages = messages.filter((message) => message.text.length > 5_000).length;
  // Slack's own list, which the bot's posts join.
  w.add("CISSUE", { name: "leon-702" }, [...messages]);

  const timing: Partial<SlackGatewayTiming> = {
    redirectCheckMs: 3,
    runPollMs: 10,
    // Paperclip shows the retry of a failed run up to 60 ms after the failure.
    retryAppearsWithinMs: 150,
  };
  const onLog = (line: string): void => {
    if (line.includes(" waits: run ")) heldBehind++;
  };
  let current = worker(t, { dataDir, apiKey: "board-key", send, timing, onLog });
  await current.catchUp(NOW - HOUR);
  const workers = [current];
  const stopAt = restart ? between(5, 160) : Number.POSITIVE_INFINITY;
  const began = Date.now();
  const restartNow = async () => {
    // As worker.ts does: the next gateway starts once this one has recorded what was in flight.
    if (ends === "kill") current.kill();
    else await current.gateway.stop();
    current = worker(t, { dataDir, apiKey: "board-key", send, timing, onLog });
    workers.push(current);
    current.gateway.start();
    await current.catchUp(NOW);
  };
  let restarted = false;
  let lastPass = 0;
  for (const message of messages) {
    await delay(between(0, 45));
    if (!restarted && Date.now() - began >= stopAt) {
      restarted = true;
      await restartNow();
    }
    // A message that arrives after the start reaches the new worker's socket.
    void current.gateway
      .handleSlackMessage({ type: "message", channel: "CISSUE", ...message }, "TTEST")
      .catch(() => {});
    // The follower's passes also come while messages arrive, so a run is looked for before
    // Paperclip shows it. At least 10 ms apart: the four looks take longer than the run does.
    if (doubts && next() < 0.5 && Date.now() - lastPass >= 10) {
      lastPass = Date.now();
      void current.gateway.followDueTurns({ all: true }).catch(() => {});
    }
  }
  if (restart && !restarted) {
    await delay(Math.max(0, stopAt - (Date.now() - began)));
    await restartNow();
  }

  const open = () =>
    current
      .turns()
      .filter((turn) => ["running", "queued", "following", "delivering"].includes(turn.status))
      .length;
  const internals = current.gateway as unknown as {
    waitingTurns: Map<string, unknown[]>;
    runningTurns: Map<string, unknown>;
    conversationChains: Map<string, unknown>;
  };
  const quiet = () =>
    open() === 0 &&
    internals.waitingTurns.size === 0 &&
    internals.runningTurns.size === 0 &&
    internals.conversationChains.size === 0 &&
    current.unsettled().length === 0;
  // A post without an answer is asked for after a second, and again after two and four.
  for (let step = 0; step < (doubts ? 3_000 : 400) && !(quiet() && step > 20); step++) {
    await current.gateway.followDueTurns({ all: true });
    await delay(10);
  }
  await delay(60);

  // What Slack took: a reply it refused and took later was posted once.
  const posts = w.taken.map(([, text]) => text);
  const notices = posts.filter((text) => /^:(x|warning|zzz|hourglass_flowing_sand):/.test(text));
  const succeeded = [...w.runs.values()].filter((run) => run.status === "succeeded");
  const carried = (text: string, runs: StoredRun[]) =>
    runs.filter((run) => (promptOf.get(run.id) ?? "").includes(text)).length;
  const answersPosted = succeeded.map((run) => run.resultJson?.summary ?? "");
  // The prompts in the order Paperclip was given them, also those of runs that were stopped.
  const prompts = [...promptOf.values()];
  const firstGiven = messages.map((message) =>
    prompts.findIndex((prompt) => prompt.includes(message.text)),
  );
  const outOfOrder = messages
    .filter((message, n) => {
      const mine = firstGiven[n] ?? -1;
      if (mine < 0) return false;
      const laterFirst = firstGiven.slice(n + 1).some((other) => other >= 0 && other < mine);
      // Within one prompt the messages stand oldest first.
      const prompt = prompts[mine] ?? "";
      const behind = messages
        .slice(n + 1)
        .some(
          (other) =>
            prompt.includes(other.text) &&
            prompt.indexOf(other.text) < prompt.indexOf(message.text),
        );
      return laterFirst || behind;
    })
    .map((message) => message.text);
  // A run that failed with no retry is told to the owner with a notice, which is not an answer.
  const failureNotices = notices.filter((text) => text.startsWith(":x: I couldn't answer this"));
  // The gateway tells the owner when a run of the owner's message failed for good; it posts no
  // notice for someone else's message (its failure shows on the message's reaction alone).
  const ownerTexts = messages.filter((message) => message.user === OWNER).map((m) => m.text);
  const toldRuns = [...noRetryRuns].filter((id) =>
    ownerTexts.some((text) => (promptOf.get(id) ?? "").includes(text)),
  );
  const toldOf = (text: string): boolean =>
    [...noRetryRuns].some((id) => (promptOf.get(id) ?? "").includes(text));
  let allowedFailureNotices = toldRuns.length;
  const unexpectedNotices = notices.filter((text) => {
    if (text.startsWith(":x: I couldn't answer this") && allowedFailureNotices > 0) {
      allowedFailureNotices--;
      return false;
    }
    return true;
  });
  const outcome: Outcome = {
    silent: messages
      .filter((message) => carried(message.text, succeeded) === 0 && !toldOf(message.text))
      .map((message) => message.text),
    untold:
      failureNotices.length < toldRuns.length
        ? [
            `${toldRuns.length} run(s) of the owner failed with no retry, ${failureNotices.length} notice(s)`,
          ]
        : [],
    twice: messages
      .filter((message) => carried(message.text, succeeded) > 1)
      .map((message) => message.text),
    repliedTwice: answersPosted.filter(
      (answer) => posts.filter((text) => text === answer).length > 1,
    ),
    stuck: [
      ...(open() ? [`${open()} turn(s) not ended: ${current.openTurns().join(" ")}`] : []),
      ...(internals.waitingTurns.size ? ["waitingTurns"] : []),
      ...(internals.runningTurns.size ? ["runningTurns"] : []),
      ...(internals.conversationChains.size ? ["conversationChains"] : []),
      ...current.unsettled().map((key) => `held ${key}`),
      ...succeeded
        .filter((run) => !posts.includes(run.resultJson?.summary ?? ""))
        .map((run) => `no reply posted for run ${run.id.slice(-3)}`),
    ],
    outOfOrder,
    notices: unexpectedNotices,
    merged,
    exercised: {
      messages: count,
      runs: w.runs.size,
      stopRequests: w.cancels.length,
      redirected: workers.flatMap((one) => one.turns()).filter((x) => x.status === "redirected")
        .length,
      joinedPrompts: [...promptOf.values()].filter((prompt) => prompt.includes("Message 1 of"))
        .length,
      queuedNotices: notices.filter((text) => text.includes("queued")).length,
      failedRuns,
      retries,
      retriesThatSucceeded,
      noRetry,
      refusedPosts,
      heldBehindRun: heldBehind,
      stop409Pending: pending409,
      queuedRuns,
      longMessages,
      ...(doubts && { lateStarts, lostPosts, droppedPosts, unansweredReads }),
    },
  };
  // GATEWAY_SEQUENCE_TRACE=1 prints what a sequence did that fails a check, and =all what every
  // sequence did. A seed does not repeat a sequence exactly: its timers fire at other moments on
  // a busy machine, so the trace of the run that failed is the one to read.
  const failed = [
    outcome.silent,
    outcome.twice,
    outcome.repliedTwice,
    outcome.stuck,
    outcome.outOfOrder,
    outcome.merged,
    outcome.untold,
    // A notice that a message is queued is no failure.
    outcome.notices.filter((text) => !text.includes("queued")),
  ].some((list) => list.length > 0);
  const trace = process.env.GATEWAY_SEQUENCE_TRACE;
  if (trace === "all" || (trace && failed)) {
    console.error(
      JSON.stringify(
        {
          seed,
          ends,
          from: messages.map((message) => (message.user === OWNER ? "owner" : "friend")),
          runs: [...promptOf.entries()].map(([id, prompt]) => ({
            run: id.slice(-3),
            status: w.runs.get(id)?.status,
            carries: messages
              .filter((message) => prompt.includes(message.text))
              .sort((a, b) => prompt.indexOf(a.text) - prompt.indexOf(b.text))
              .map((message) => message.text.split("-")[2]),
          })),
          turns: workers.map((one) =>
            one.turns().map((turn) => `${turn.status}:${String(turn.run_id ?? "").slice(-3)}`),
          ),
          posts: posts.map((text) => text.slice(0, 40)),
        },
        null,
        1,
      ),
    );
  }
  return outcome;
}

const SEEDS = Number(process.env.GATEWAY_SEQUENCES ?? 0);
/** GATEWAY_SEQUENCE_ONLY=<seed> runs that one sequence of each kind. */
const ONLY = Number(process.env.GATEWAY_SEQUENCE_ONLY ?? 0);
const seeds = (): number[] =>
  ONLY ? [ONLY] : Array.from({ length: SEEDS }, (_, index) => index + 1);
const sequences = { skip: SEEDS || ONLY ? false : "set GATEWAY_SEQUENCES=<count> to run" };

/** Every message is answered once, every reply posted once, and nothing is left waiting. */
async function answersEveryMessageOnce(
  t: TestContext,
  ends: WorkerEnds,
  firstSeed: number,
  doubts = false,
) {
  const total: Record<string, number> = {};
  t.after(() => t.diagnostic(`exercised over ${SEEDS} sequences: ${JSON.stringify(total)}`));
  for (const seed of seeds()) {
    await t.test(`seed ${seed}`, async (st) => {
      const { exercised, ...outcome } = await randomSequence(st, firstSeed + seed, ends, doubts);
      for (const [what, n] of Object.entries(exercised)) total[what] = (total[what] ?? 0) + n;
      assert.deepEqual(
        { ...outcome, notices: outcome.notices.filter((text) => !text.includes("queued")) },
        {
          silent: [],
          twice: [],
          repliedTwice: [],
          stuck: [],
          outOfOrder: [],
          notices: [],
          merged: [],
          untold: [],
        },
      );
    });
  }
}

test(
  "in one worker, random sequences answer every message once and leave nothing waiting",
  sequences,
  (t) => answersEveryMessageOnce(t, "never", 0),
);

test(
  "with the worker stopped at a random moment, random sequences answer every message once",
  sequences,
  (t) => answersEveryMessageOnce(t, "stop", 10_000),
);

test(
  "with the worker killed at a random moment, random sequences answer every message once",
  sequences,
  (t) => answersEveryMessageOnce(t, "kill", 20_000),
);

test(
  "in one worker, random sequences with posts and starts in doubt answer every message once",
  sequences,
  (t) => answersEveryMessageOnce(t, "never", 30_000, true),
);

test(
  "with the worker stopped at a random moment, random sequences with posts and starts in doubt answer every message once",
  sequences,
  (t) => answersEveryMessageOnce(t, "stop", 40_000, true),
);

test(
  "with the worker killed at a random moment, random sequences with posts and starts in doubt answer every message once",
  sequences,
  (t) => answersEveryMessageOnce(t, "kill", 50_000, true),
);
