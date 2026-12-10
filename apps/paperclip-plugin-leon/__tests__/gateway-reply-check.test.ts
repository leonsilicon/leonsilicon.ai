/**
 * The check before a succeeded run's reply is posted for a turn: Paperclip's own record of what
 * the run was STARTED with (the `adapter.invoke` event of the run) must not name only other
 * turns. A run started with another turn's message never read this turn's message; its reply
 * answers that other message, so it is not posted here, and the turn fails with the notice that
 * the message was put into a run that was already going. In every other case (the record names
 * this turn, cannot be read, is not an array, holds no `adapter.invoke`, holds a reason that
 * names no turn, or the kill switch `slack_reply_check` is on) the reply is posted as before.
 *
 * The harness (the fake Paperclip and Slack, `world`, `worker` and their helpers) is that of
 * `gateway-review-13.test.ts`, trimmed to what is used here, with a hook for the events endpoint
 * (`state.events`) and a count of the requests made to it.
 */
import assert from "node:assert/strict";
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
import { SlackGateway, type SlackGatewayTiming } from "#slack-gateway";

const BASE_TMP = os.tmpdir();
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
  /** The message in the run's stored context: the newest one that was folded into it. */
  prompt: string;
  /** The message the run's process acts on: what the context held when the run was taken up. */
  read?: string;
  /** The reason in that context then: what Paperclip records the run was started with. */
  startedWith?: string;
  createdAt: string;
  /** Set when Paperclip takes the run up to work; absent while it waits. */
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  errorCode?: string;
  retryOfRunId?: string;
  scheduledRetryAt?: string;
  reply?: string;
}

interface Sent {
  prompt: string;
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
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  resultJson: run.reply === undefined ? undefined : { summary: run.reply },
  contextSnapshot: { taskKey: run.taskKey, wakeReason: run.wakeReason },
});

/** Slack and Paperclip, as every worker of one test sees them. */
function world(t: TestContext) {
  const runs = new Map<string, FakeRun>();
  const slack: { method: string; body: Record<string, unknown> }[] = [];
  const cancels: string[] = [];
  const sends: Sent[] = [];
  /** The run of each request for events, in order. */
  const eventRequests: string[] = [];
  /** The paths at files.slack.com that were asked for, in order. */
  const downloads: string[] = [];
  const sessionKeys = new Map<string, string>();
  const sessionOfRun = new Map<string, string>();
  const listeners = new Map<string, ((event: AgentSessionEvent) => void)[]>();
  const counter = { runs: 0, tries: 0, listReads: 0 };
  const state = {
    /** Paperclip's answer to the n-th request (from 1) to stop a run. By default it takes it. */
    cancel: (runId: string, _n: number): Response | Promise<Response> => {
      const run = runs.get(runId);
      return run
        ? Response.json(runJson(run))
        : Response.json({ error: "no run" }, { status: 404 });
    },
    /** For the n-th message sent (from 1): the reply its new run gives a moment after it starts. */
    answer: (_n: number): string | undefined => undefined,
    /** The status Paperclip's REST API answers a request with instead of doing it, or 0. */
    apiDown: (_what: string): number => 0,
    /** A Slack request that is answered only when the promise resolves. */
    slackHold: (_method: string, _body: Record<string, unknown>): Promise<void> | undefined =>
      undefined,
    /** The same for the download of an image. */
    imageHold: (): Promise<void> | undefined => undefined,
    /** What Slack answers a download with. By default something that says it is a PNG. */
    download: (_url: URL): Response | undefined => undefined,
    /** For the n-th message Paperclip is given (from 1): the error it refuses it with, if any. */
    refuse: (_n: number): string | undefined => undefined,
    /**
     * Paperclip's answer to a request for a run's events, in place of the fake's own (what the run
     * was started with, as one `adapter.invoke` event). `signal` is that of the request.
     */
    events: (
      _run: FakeRun,
      _signal: AbortSignal | null | undefined,
    ): Response | Promise<Response> | undefined => undefined,
    /** The error Slack refuses a request with, if any. */
    slackRefuses: (_method: string, _body: Record<string, unknown>): string | undefined =>
      undefined,
  };

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer board-key");
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") counter.listReads++;
      const down = state.apiDown(`${init?.method ?? "GET"} ${url.pathname}`);
      if (down) return Response.json({ error: "not now" }, { status: down });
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
        eventRequests.push(run.id);
        const answered = await state.events(run, init?.signal);
        if (answered) return answered;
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
      downloads.push(url.pathname);
      await state.imageHold();
      return (
        state.download(url) ??
        new Response(Buffer.from("not really a png"), {
          headers: { "content-type": "image/png" },
        })
      );
    }
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const refusal = state.slackRefuses(method, body);
    if (refusal) return Response.json({ ok: false, error: refusal });
    slack.push({ method, body });
    await state.slackHold(method, body);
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
    // A run that works has been taken up: it carries the time, and has read its message. One
    // that waits has neither.
    if (made.status === "running" && !made.startedAt) made.startedAt = made.createdAt;
    if (made.status === "running") made.read ??= made.prompt;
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
            // A message Paperclip refuses starts nothing, and is not among `sends`.
            const refused = state.refuse(++counter.tries);
            if (refused) throw new Error(refused);
            const sent: Sent = { prompt: options.prompt, runId: "", merged: false };
            sends.push(sent);
            const n = sends.length;
            if (options.onEvent)
              listeners.set(sessionId, [...(listeners.get(sessionId) ?? []), options.onEvent]);
            const taskKey = sessionKeys.get(sessionId) ?? sessionId.replace(/^session:/, "");
            // Paperclip's own rule: a run that is going takes the message, and keeps its ID: the
            // queued one first, else the one to be tried again, else the one at work. The message
            // is merged over the run's stored context whatever the run does. A run that has not
            // started acts on it when it is taken up, and one at work never reads it.
            const inScope = [...runs.values()].filter((run) => run.taskKey === taskKey);
            const going =
              inScope.find((run) => run.status === "queued") ??
              inScope.find((run) => run.status === "scheduled_retry") ??
              inScope.find((run) => run.status === "running");
            if (going) {
              going.prompt = options.prompt;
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
            return { runId: sent.runId };
          },
        },
      },
    } as unknown as PluginContext;
  };

  const posts = () =>
    slack
      .filter((call) => call.method === "chat.postMessage")
      .map((call) => String(call.body.text));
  return {
    runs,
    slack,
    cancels,
    sends,
    eventRequests,
    downloads,
    state,
    finish,
    stop,
    fail,
    add,
    makeContext,
    posts,
    /** How often Paperclip was asked for its list of runs, answered or not. */
    listReads: () => counter.listReads,
    /** What the bot posted that is no notice of the gateway's own. */
    replies: () =>
      posts().filter(
        (text) => !text.startsWith(":hourglass_flowing_sand:") && !text.startsWith(":x:"),
      ),
    /** The marks each message carries in the end, by its Slack time. */
    marks: () => {
      const on = new Map<string, Set<string>>();
      for (const call of slack) {
        if (!call.method.startsWith("reactions.")) continue;
        const names = on.get(String(call.body.timestamp)) ?? new Set<string>();
        if (call.method === "reactions.add") names.add(String(call.body.name));
        else names.delete(String(call.body.name));
        on.set(String(call.body.timestamp), names);
      }
      return on;
    },
  };
}

type World = ReturnType<typeof world>;

interface WorkerOpts {
  dataDir?: string;
  timing?: Partial<SlackGatewayTiming>;
  overrides?: Partial<LeonPluginConfig>;
}

/** One worker: a gateway on a data directory, wired to the world. */
function worker(t: TestContext, w: World, opts: WorkerOpts = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-reply-check-test-"));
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
  const seen = watchForSpin(gateway);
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
    }>("SELECT status, ts, run_id, failure_kind, redirect_asked FROM active_turns ORDER BY rowid");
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
      `the gateway did not reach the expected state${seen.most >= SPIN ? " (its queue spun)" : ""}: ${JSON.stringify(turns())}, held ${JSON.stringify(held())}`,
    );
  };
  /** Passes over the turns that do not wait for a turn in hand to end. */
  const tick = async (count = 4) => {
    for (let step = 0; step < count; step++) {
      await gateway.followDueTurns({ all: true });
      await delay(5);
    }
  };
  /**
   * Time goes by, and the follower makes its round as it does in production: over the turns that
   * are due, and no others. Waits for the turns that round started.
   */
  const pass = async (seconds = 20) => {
    rewrite(
      `UPDATE active_turns SET next_check_at = next_check_at - ${seconds} WHERE next_check_at IS NOT NULL`,
    );
    await gateway.followDueTurns();
    await gateway.settled();
  };
  /** Such rounds until `done`. Nothing but the follower's own timer is needed in production. */
  const live = async (done: () => boolean, seconds = 20) => {
    for (let step = 0; step < 400 && !done(); step++) {
      await pass(seconds);
      await delay(5);
    }
    assert.ok(
      done(),
      `the gateway did not reach the expected state${seen.most >= SPIN ? " (its queue spun)" : ""}: ${JSON.stringify(turns())}, held ${JSON.stringify(held())}`,
    );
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
    seen,
    query,
    rewrite,
    turns,
    held,
    say,
    sayIn,
    follow,
    tick,
    pass,
    live,
    ended,
  };
}

async function until(holds: () => boolean, what: string, steps = 2_000): Promise<void> {
  for (let step = 0; step < steps && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

const statuses = (h: ReturnType<typeof worker>) => h.turns().map((turn) => turn.status);

/**
 * Counts how often a conversation's queue asks for its next turn without anything else getting
 * to run in between (no timer, no answer from Slack or Paperclip). A queue that does so without
 * end holds the whole worker: this stops the gateway at 2,000, so the test ends. Every worker of
 * this file is watched, so that a spin fails a test and does not hold the file.
 *
 * In gateway-review-7.test.ts this wrapper returns nothing. Since 2ed9a0b the loop in
 * `startWaiting` goes by what `runWaitingTurn` returns, so under that wrapper every loop ends
 * after one pass, whatever the pass did. This one returns what the gateway returned.
 */
const SPIN = 2_000;

function watchForSpin(gateway: SlackGateway) {
  const inner = gateway as unknown as { runWaitingTurn: (convKey: string) => Promise<boolean> };
  const original = inner.runWaitingTurn.bind(gateway);
  const seen = { inOneGo: 0, most: 0 };
  let clearing = false;
  inner.runWaitingTurn = async (convKey: string) => {
    seen.inOneGo++;
    seen.most = Math.max(seen.most, seen.inOneGo);
    if (!clearing) {
      clearing = true;
      setImmediate(() => {
        clearing = false;
        seen.inOneGo = 0;
      });
    }
    if (seen.inOneGo >= SPIN) {
      void gateway.stop(0);
      return false;
    }
    // The answer is passed on: the loop that starts the waiting turns goes by it.
    return original(convKey);
  };
  return seen;
}

// ── What is under test ────────────────────────────────────────────────────────────────────────

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";
const REPLY = "The draft went to the whole team.";
const LATER_REPLY = "It has not been sent.";
/** What Paperclip records of a run that was started with the message of some other turn. */
const OTHER_TURN = "Slack message in #leon-702 (turn some-other-turn)";

const MISSED_NOTICE =
  ":warning: I lost track of this run: Paperclip put this message into a run that was already going, and that run may not read it. It may have done some of the work. Reply here and I'll check what was done before continuing.";

/** The ID of the turn a run was sent for: the end of the wake reason the gateway made. */
const turnOf = (run: FakeRun): string => {
  const turn = run.wakeReason.match(/\(turn ([^()\s]+)\)$/)?.[1];
  assert.ok(turn, `the wake reason names a turn: ${run.wakeReason}`);
  return turn;
};

/** One `adapter.invoke` event, as Paperclip records it when it hands a run to the agent. */
const invoked = (wakeReason: unknown) => ({
  seq: 15,
  eventType: "adapter.invoke",
  payload: { context: { wakeReason } },
});

const eventsAre =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

type EventsAnswer = (run: FakeRun) => Response | undefined;

interface Scenario {
  /** Where the reply is looked at: in the turn that sent the message, by the follower, or by a worker started after the run ended. */
  path: "in the turn" | "by the follower" | "after a restart";
  /** What Paperclip records the run was started with, given the run, if not what the gateway sent. */
  startedWith?: (run: FakeRun) => string | undefined;
  /** Paperclip's answer to the request for the run's events, in place of the fake's own. */
  events?: EventsAnswer;
  /** The kill switch of the check. */
  off?: boolean;
}

const STOP_CHECK: Partial<LeonPluginConfig> = {
  disabledFeatures: new Set([...config("").disabledFeatures, "slack_reply_check"]),
};

/** The owner sends a message; its run succeeds; the gateway looks at the reply by `path`. */
async function theRunSucceeds(t: TestContext, how: Scenario) {
  const w = world(t);
  const timing = how.path === "in the turn" ? {} : { inTurnCapMs: 40 };
  const overrides = how.off ? STOP_CHECK : {};
  const h = worker(t, w, { timing, overrides });
  if (how.events) {
    const answer = how.events;
    w.state.events = (run) => answer(run);
  }
  const said = h.say(at(1), OLDER);
  said.catch(() => {});
  await until(() => w.sends.length === 1, "the message is sent to Paperclip");
  const run = [...w.runs.values()][0];
  assert.ok(run);
  if (how.startedWith) run.startedWith = how.startedWith(run);

  let last = h;
  if (how.path === "in the turn") {
    w.finish(run.id, REPLY);
    await said;
  } else {
    // The turn lets go of the run after its cap: the follower (or the next worker) has it.
    await said;
    await until(() => statuses(h)[0] === "following", "the turn is handed to the follower");
    if (how.path === "after a restart") {
      await h.gateway.stop(0);
      w.finish(run.id, REPLY);
      last = worker(t, w, { dataDir: h.dataDir, timing, overrides });
    } else {
      w.finish(run.id, REPLY);
    }
  }
  await last.follow(() => last.ended());
  await last.gateway.settled();
  return { w, h: last, run };
}

const noticesIn = (w: World) => w.posts().filter((text) => text === MISSED_NOTICE);
const repliesIn = (w: World, reply = REPLY) => w.posts().filter((text) => text === reply);

/** The reply is posted, once, the turn is done, and the owner is told nothing is lost. */
function assertPosted(s: Awaited<ReturnType<typeof theRunSucceeds>>) {
  assert.deepEqual(repliesIn(s.w), [REPLY]);
  assert.deepEqual(noticesIn(s.w), []);
  assert.deepEqual(statuses(s.h), ["done"]);
}

/** The reply is not posted, the owner is told once that the run may not have read the message. */
function assertNotPosted(s: Awaited<ReturnType<typeof theRunSucceeds>>) {
  assert.deepEqual(repliesIn(s.w), []);
  assert.deepEqual(noticesIn(s.w), [MISSED_NOTICE]);
  assert.deepEqual(statuses(s.h), ["failed"]);
}

const PATHS = ["in the turn", "by the follower", "after a restart"] as const;

// ── 1, 2, 3, 4. The record names this turn, or another ─────────────────────────────────────────

for (const path of PATHS) {
  test(`control: ${path}, a run whose record says it was started with this turn's message has its reply posted for the turn, which is done, with no notice`, async (t) => {
    const s = await theRunSucceeds(t, { path });
    assertPosted(s);
  });

  test(`${path}, a run whose record says it was started with another turn's message does not have its reply posted for this turn: the turn fails with the one notice that the run may not have read the message`, async (t) => {
    const s = await theRunSucceeds(t, { path, startedWith: () => OTHER_TURN });
    assertNotPosted(s);
  });

  test(`${path}, with the check switched off by the kill switch, a run started with another turn's message has its reply posted as before and Paperclip is not asked what the run was started with`, async (t) => {
    const s = await theRunSucceeds(t, { path, startedWith: () => OTHER_TURN, off: true });
    assertPosted(s);
    assert.deepEqual(s.w.eventRequests, []);
  });
}

// ── 5. Whatever cannot be read leaves the reply to be posted as before ────────────────────────

const UNREADABLE: [string, EventsAnswer][] = [
  ["the endpoint answers 500", eventsAre({ error: "not now" }, 500)],
  ["the endpoint answers 404", eventsAre({ error: "no run" }, 404)],
  ["the answer is an object and not an array", eventsAre({})],
  ["the answer is an empty array", eventsAre([])],
  ["the answer is a string", eventsAre("events")],
  [
    "the events are of other types only",
    eventsAre([
      { seq: 1, eventType: "lifecycle", payload: { context: { wakeReason: OTHER_TURN } } },
      { seq: 2, eventType: "adapter.result", payload: { context: { wakeReason: OTHER_TURN } } },
    ]),
  ],
  [
    "the adapter.invoke event has a null payload",
    eventsAre([{ seq: 1, eventType: "adapter.invoke", payload: null }]),
  ],
  [
    "the adapter.invoke event has an empty payload",
    eventsAre([{ seq: 1, eventType: "adapter.invoke", payload: {} }]),
  ],
  [
    "the adapter.invoke event has no payload at all",
    eventsAre([{ seq: 1, eventType: "adapter.invoke" }]),
  ],
  [
    "the adapter.invoke event has a context that is not an object",
    eventsAre([{ seq: 1, eventType: "adapter.invoke", payload: { context: "wake" } }]),
  ],
  ["the events hold a null and a number", eventsAre([null, 7])],
  [
    "the wake reason is that of a retry, which names no turn",
    eventsAre([invoked("retry_failed_run")]),
  ],
  ["the wake reason is a number", eventsAre([invoked(42)])],
  ["the wake reason is empty", eventsAre([invoked("")])],
  [
    "the wake reason has a turn in the middle and does not end with it",
    eventsAre([invoked("Slack message in #leon-702 (turn x) and then some")]),
  ],
];

for (const [what, events] of UNREADABLE) {
  test(`fail open: when ${what}, the reply of a succeeded run is posted for the turn as before, with no notice`, async (t) => {
    const s = await theRunSucceeds(t, { path: "in the turn", events });
    assertPosted(s);
    assert.equal(s.w.eventRequests.length, 1);
  });
}

test("fail open: the same by the follower when the endpoint answers 500, so that both places that look fail open", async (t) => {
  const s = await theRunSucceeds(t, {
    path: "by the follower",
    events: eventsAre({ error: "not now" }, 500),
  });
  assertPosted(s);
});

// ── 6. One record of another turn is not enough when another names this one ──────────────────

for (const order of ["another turn's first", "this turn's first"]) {
  test(`a record with two adapter.invoke events, one naming this turn and one naming another (${order}), has the reply posted for the turn`, async (t) => {
    const s = await theRunSucceeds(t, {
      path: "in the turn",
      events: (run) => {
        const both = [invoked(OTHER_TURN), invoked(run.wakeReason)];
        return Response.json(order === "this turn's first" ? both.toReversed() : both);
      },
    });
    assertPosted(s);
  });
}

test("a record with an event of another turn first, then one of a retry that names no turn, has the reply not posted", async (t) => {
  const s = await theRunSucceeds(t, {
    path: "in the turn",
    events: () => Response.json([invoked(OTHER_TURN), invoked("retry_failed_run")]),
  });
  assertNotPosted(s);
});

// ── 8. The list does not override the record ───────────────────────────────────────────────────

test("what the list of runs shows does not override the record: a run listed with this turn's reason in its context but started with another turn's message has its reply not posted, and the turn fails with the notice", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const said = h.say(at(1), OLDER);
  said.catch(() => {});
  await until(() => w.sends.length === 1, "the message is sent to Paperclip");
  const run = [...w.runs.values()][0];
  assert.ok(run);
  run.startedWith = OTHER_TURN;
  // What Paperclip's API says of the run, one by one and in the list, names this turn.
  const turn = turnOf(run);
  const headers = { authorization: "Bearer board-key" };
  const one = (await (await fetch(`${API}/api/heartbeat-runs/${run.id}`, { headers })).json()) as {
    contextSnapshot: { wakeReason: string };
  };
  const list = (await (
    await fetch(`${API}/api/companies/company-1/heartbeat-runs`, { headers })
  ).json()) as { contextSnapshot: { wakeReason: string } }[];
  assert.ok(one.contextSnapshot.wakeReason.endsWith(`(turn ${turn})`));
  assert.ok(list[0]?.contextSnapshot.wakeReason.endsWith(`(turn ${turn})`));
  w.finish(run.id, REPLY);
  await said;
  await h.follow(() => h.ended());
  await h.gateway.settled();
  assert.deepEqual(repliesIn(w), []);
  assert.deepEqual(noticesIn(w), [MISSED_NOTICE]);
  assert.deepEqual(statuses(h), ["failed"]);
});

// ── 9. The conversation is not stuck ───────────────────────────────────────────────────────────

test("after a reply was not posted for a run that started with another turn's message, the owner's next message gets a run of its own, and that run's reply is posted", async (t) => {
  const s = await theRunSucceeds(t, { path: "in the turn", startedWith: () => OTHER_TURN });
  assertNotPosted(s);
  const { w, h } = s;
  const said = h.say(at(2), NEWER);
  said.catch(() => {});
  await until(() => w.sends.length === 2, "the next message is sent to Paperclip");
  const second = [...w.runs.values()][1];
  assert.ok(second);
  assert.notEqual(second.id, [...w.runs.values()][0]?.id);
  assert.equal(w.sends[1]?.merged, false);
  w.finish(second.id, LATER_REPLY);
  await said;
  await h.follow(() => h.turns().length === 2 && h.ended());
  await h.gateway.settled();
  assert.deepEqual(repliesIn(w, LATER_REPLY), [LATER_REPLY]);
  assert.deepEqual(repliesIn(w), []);
  assert.deepEqual(statuses(h), ["failed", "done"]);
  assert.deepEqual(noticesIn(w), [MISSED_NOTICE]);
});

// ── 10. A reply on record is not checked again ─────────────────────────────────────────────────

test("a reply already on record is posted from the record by the next worker without asking Paperclip again what the run was started with, even when the record has since come to name another turn", async (t) => {
  const w = world(t);
  const before = worker(t, w);
  // Slack does not take the reply: it stays on record, to be posted again.
  w.state.slackRefuses = (method, body) =>
    method === "chat.postMessage" && !String(body.text).startsWith(":")
      ? "service_unavailable"
      : undefined;
  const said = before.say(at(1), OLDER);
  said.catch(() => {});
  await until(() => w.sends.length === 1, "the message is sent to Paperclip");
  const run = [...w.runs.values()][0];
  assert.ok(run);
  w.finish(run.id, REPLY);
  await until(() => statuses(before)[0] === "delivering", "the reply is on record, not yet posted");
  assert.equal(w.eventRequests.length, 1);
  assert.deepEqual(repliesIn(w), []);
  await before.gateway.stop(0);
  // Were the record looked at again, it would now say that the run read another turn's message.
  run.startedWith = OTHER_TURN;
  w.state.slackRefuses = () => undefined;
  const after = worker(t, w, { dataDir: before.dataDir });
  await after.follow(() => after.ended());
  await after.gateway.settled();
  assert.deepEqual(repliesIn(w), [REPLY]);
  assert.deepEqual(noticesIn(w), []);
  assert.deepEqual(statuses(after), ["done"]);
  assert.equal(w.eventRequests.length, 1, "Paperclip was not asked again");
});

// ── 11. A request that gets no answer ──────────────────────────────────────────────────────────

test("when Paperclip does not answer the request for what the run was started with within its five seconds, the reply is posted as before, with no notice (this is the one slow test)", async (t) => {
  let hung = 0;
  // The request is held until the gateway gives up on it.
  const w = world(t);
  const h = worker(t, w);
  w.state.events = (_run, signal) => {
    hung++;
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  };
  const said = h.say(at(1), OLDER);
  said.catch(() => {});
  await until(() => w.sends.length === 1, "the message is sent to Paperclip");
  const run = [...w.runs.values()][0];
  assert.ok(run);
  run.startedWith = OTHER_TURN;
  const finished = Date.now();
  w.finish(run.id, REPLY);
  await until(() => repliesIn(w).length === 1, "the reply is posted", 3_000);
  await said;
  assert.ok(Date.now() - finished >= 4_500, "the gateway waited for Paperclip's answer");
  await h.follow(() => h.ended());
  assert.equal(hung, 1);
  assert.deepEqual(noticesIn(w), []);
  assert.deepEqual(statuses(h), ["done"]);
});

// ── 12. One question per delivery ──────────────────────────────────────────────────────────────

for (const path of ["in the turn", "by the follower"] as const) {
  test(`in the plain case Paperclip is asked once, ${path}, for the run the turn is waiting on, for what it was started with`, async (t) => {
    const s = await theRunSucceeds(t, { path });
    assertPosted(s);
    assert.deepEqual(s.w.eventRequests, [s.run.id]);
  });
}
