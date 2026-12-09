/**
 * Sequences a sixth outside review of 2026-12-09 found in which the gateway (commit 04fc340) does
 * not do what the README's "Reliability" section says. Each numbered section states the sequence
 * and what goes wrong in it. A test marked "control" shows the same sequence without the fault's
 * cause, and passes. The other's title states what should hold, and fails on this code.
 *
 * The harness is the one of gateway-one-run.test.ts (a fake Paperclip that folds a message into a
 * run of the same conversation that is still going), with these additions: `state.apiDown` has
 * Paperclip's REST API answer a request with a 503, `state.beforeSend` runs when Paperclip gets to
 * a message, `state.unanswered` has the answer to a message never reach the worker although
 * Paperclip started its run, and `state.cancel` is told how many stops were asked so far.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

const FRIEND = "UFRIEND1";
const BASE_TMP = os.tmpdir();
const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";
const START_TIMED_OUT = 'Worker→host call "agents.sessions.sendMessage" timed out after 30000ms';
const RUN_AHEAD_NOTICE =
  ":hourglass_flowing_sand: I couldn't start on this yet: the run before it in this conversation is still going. Your message is queued and I'll run it as soon as that run has ended.";
const CONV_KEY = "CISSUE:top";
const TASK_KEY = `plugin:${PLUGIN_ID}:session:slack:${CONV_KEY}`;

const idOf = (n: number): string => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const RETRY = idOf(901);

/** Slack timestamps of now, in the order of `n`: a held message this recent is still acted on. */
const BASE_SECONDS = Math.floor(Date.now() / 1000) - 5;
const at = (n: number): string => `${BASE_SECONDS}.${String(n).padStart(6, "0")}`;

interface FakeRun {
  id: string;
  status: string;
  taskKey: string;
  wakeReason: string;
  prompt: string;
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
function world(t: TestContext) {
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

type World = ReturnType<typeof world>;

interface WorkerOpts {
  dataDir?: string;
  timing?: Partial<SlackGatewayTiming>;
  overrides?: Partial<LeonPluginConfig>;
}

/** One worker: a gateway on a data directory, wired to the world. */
function worker(t: TestContext, w: World, opts: WorkerOpts = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-6-test-"));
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

async function until(holds: () => boolean, what: string, steps = 2_000): Promise<void> {
  for (let step = 0; step < steps && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

/** Waits for `holds` without requiring it: for what one build does and a corrected one may not. */
async function awhile(holds: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!holds() && Date.now() < end) await delay(5);
  return holds();
}

const statuses = (h: ReturnType<typeof worker>) => h.turns().map((turn) => turn.status);

/** The run fails on a usage limit, and Paperclip schedules its retry, with the same prompt. */
function providerLimit(w: World, failed: string): FakeRun {
  const earlier = w.runs.get(failed);
  assert.ok(earlier);
  Object.assign(earlier, {
    status: "failed",
    error: QUOTA_ERROR,
    errorCode: "provider_quota",
    finishedAt: new Date().toISOString(),
  });
  return w.add({
    id: RETRY,
    status: "scheduled_retry",
    retryOfRunId: failed,
    scheduledRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
    wakeReason: earlier.wakeReason,
    prompt: earlier.prompt,
  });
}

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";
const NEWEST = "send it to Ana only";

/** Which of the three messages each prompt gave the agent, in the order the prompts were sent. */
const given = (w: World) =>
  w.sends.map(({ prompt }) =>
    [
      prompt.includes(OLDER) ? "older" : "",
      prompt.includes(NEWER) ? "newer" : "",
      prompt.includes(NEWEST) ? "newest" : "",
    ]
      .filter(Boolean)
      .join("+"),
  );

// ── 1. A message is sent into a waiting run when Paperclip does not return its runs ──────────
// Before a turn sends, it asks Paperclip for the agent's runs and sends nothing while one of its
// conversation is still going (`runAhead`). When that request fails (a 5xx, a timeout),
// `runAhead` answers as if there were no such run, and the message is sent. Paperclip folds it
// into the run: one that waits (a retry scheduled while a provider's limit lasts) now has the
// newer message for its prompt, and the earlier message is gone from it. `runOfAnotherTurn` then
// keeps the turn from taking the run, but the message has been sent, and is sent again when the
// run has ended. So the owner's message is never answered, its turn is given the answer to the
// other message, and that message is answered twice. A held message asks every 15 seconds, for up
// to two hours: one failed request among those is enough.

async function listFailsOnce(t: TestContext, fails: boolean) {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say(at(1), "what is due this week?");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  providerLimit(w, idOf(1));
  await first;
  await h.follow(() => h.turns()[0]?.run_id === RETRY);
  assert.match(w.runs.get(RETRY)?.prompt ?? "", /what is due this week\?$/);

  // Paperclip does not answer the next request for the agent's runs.
  let failing = fails;
  w.state.apiDown = (what) => {
    if (!failing || !what.startsWith("GET /api/companies/")) return false;
    failing = false;
    return true;
  };
  await h.say(at(2), "is the plan ready?", FRIEND);
  const sentIntoTheRun = w.sends.filter((sent) => sent.merged).length;
  const retryAsks = (w.runs.get(RETRY)?.prompt ?? "").endsWith("is the plan ready?")
    ? "the friend's question"
    : "the owner's question";

  // Paperclip runs its retry with the prompt it has by then, and the rest follows.
  w.state.answer = (n) => (n >= 2 ? "An answer to the friend's question." : undefined);
  w.finish(RETRY, `An answer to ${retryAsks}.`);
  await h.follow(() => h.ended());
  return { sentIntoTheRun, replies: w.replies() };
}

test("1 control: a message that comes while a retry waits at Paperclip is held behind it, and each message gets its own answer", async (t) => {
  const outcome = await listFailsOnce(t, false);
  assert.deepEqual(outcome, {
    sentIntoTheRun: 0,
    replies: ["An answer to the owner's question.", "An answer to the friend's question."],
  });
});

test("1: when Paperclip fails one request for its runs, nothing is sent into a run that waits, and each message still gets its own answer", async (t) => {
  const outcome = await listFailsOnce(t, true);
  assert.deepEqual(outcome, {
    sentIntoTheRun: 0,
    replies: ["An answer to the owner's question.", "An answer to the friend's question."],
  });
});

// ── 2. A stopped turn's message is answered after a newer one ────────────────────────────────
// The owner's newer message has a followed run stopped, and the stopped turn's messages go to
// the turn that answers the newer one (`redirectTurn` puts them first among the waiting). That
// holds only while the newer message still waits in memory. Once it has a turn of its own on
// record, held behind the run (`holdBehindRun`, status `queued`), the stopped turn's messages
// are put back behind that turn (`turnAhead`), which is sent first and alone. The agent is given
// the later word first and the earlier one after it, as if it were the later word: for "email
// the draft to the whole team" and then "stop, do not send it yet", it gets them the other way
// round. The newer message has a turn of its own while the run is still going
//   a. when Paperclip did not take the first request to stop the run, and a later message's
//      request is taken,
//   b. when the run takes more than two minutes to stop (`REDIRECT_PENDING_SECONDS`), and
//   c. when the worker that asked ended, and the next one starts more than two minutes later.

test("2a control: a followed run stopped at the first request hands its message to the newer one's turn", async (t) => {
  const w = world(t);
  w.state.cancel = (runId) => {
    setTimeout(() => w.stop(runId), 10);
    return Response.json(runJson(w.runs.get(runId) as FakeRun));
  };
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.say(at(2), NEWER);
  await h.follow(() => h.ended());
  assert.deepEqual(given(w), ["older", "older+newer"]);
});

test("2a: a run Paperclip stops at the second request does not have its message answered after the newer one that was held behind it", async (t) => {
  const w = world(t);
  // Paperclip does not take the first request to stop the run, and takes the next.
  w.state.cancel = (runId, n) => {
    if (n === 1) return Response.json({ error: "forbidden" }, { status: 403 });
    setTimeout(() => w.stop(runId), 10);
    return Response.json(runJson(w.runs.get(runId) as FakeRun));
  };
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);

  const second = h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await second;
  // Its turn is on record before its prompt is put together and the run ahead is seen.
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.failure_kind]),
    [
      ["following", null],
      ["queued", "run_ahead"],
    ],
  );

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  await h.say(at(3), NEWEST);
  await until(() => w.cancels.length === 2, "Paperclip was asked again");
  await h.follow(() => h.ended());

  const order = given(w);
  assert.ok(
    order[1]?.includes("older"),
    `the agent was given ${JSON.stringify(order)}: the message whose run was stopped came after a newer one`,
  );
});

async function stopTakesLong(t: TestContext, secondsToStop: number) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  // Paperclip takes the request to stop the run, and the run goes on for a while.
  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  assert.ok((h.turns()[0]?.redirect_asked ?? 0) > 0);
  h.rewrite(
    `UPDATE active_turns SET redirect_asked = redirect_asked - ${secondsToStop} WHERE status = 'following'`,
  );
  await h.passes(4);

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.stop(running);
  await h.follow(() => h.ended());
  return given(w);
}

test("2b control: a followed run that stops a minute after it was asked to hands its message to the newer one's turn", async (t) => {
  assert.deepEqual(await stopTakesLong(t, 60), ["older", "older+newer"]);
});

test("2b: a followed run that stops more than two minutes after it was asked to does not have its message answered after the newer one", async (t) => {
  const order = await stopTakesLong(t, 130);
  assert.ok(
    order[1]?.includes("older"),
    `the agent was given ${JSON.stringify(order)}: the message whose run was stopped came after the newer one`,
  );
});

async function nextWorkerStartsLate(
  t: TestContext,
  how: { secondsLater: number; record: "this build's" | "production's" },
) {
  const w = world(t);
  const before = worker(t, w);
  void before.say(at(1), OLDER).catch(() => {});
  await until(() => before.turns()[0]?.run_id === idOf(1), "the first run started");
  void before.say(at(2), NEWER).catch(() => {});
  await until(
    () => w.cancels.length === 1 && (before.turns()[0]?.redirect_asked ?? 0) > 0,
    "the run was asked to stop",
  );
  // The worker ends before the run does. The run stops as asked, while no worker runs.
  await before.gateway.stop(0);
  assert.deepEqual(statuses(before), ["running"]);
  assert.deepEqual(before.held(), [`CISSUE:${at(2)}`]);
  w.stop(idOf(1));
  if (how.record === "production's") {
    // As the build in production (3401e72) keeps it: 1 for "asked", the time in `updated_at`,
    // and none of the markers, marks and posts this build has added since.
    before.rewrite(`
      UPDATE active_turns SET redirect_asked = 1, updated_at = updated_at - ${how.secondsLater};
      ALTER TABLE active_turns DROP COLUMN start_asked_at;
      ALTER TABLE active_turns DROP COLUMN post_began_at;
      ALTER TABLE active_turns DROP COLUMN dm_began_at;
      ALTER TABLE active_turns DROP COLUMN dm_delivered;
      ALTER TABLE active_turns DROP COLUMN start_failed_at;
      DROP TABLE owed_marks;
      DROP TABLE own_posts;
      DELETE FROM gateway_state WHERE key = 'markers_kept';
    `);
  } else {
    before.rewrite(`UPDATE active_turns SET redirect_asked = redirect_asked - ${how.secondsLater}`);
  }

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.ended(), "every message was answered");
  return given(w);
}

test("2c control: a worker that starts half a minute after the last one asked a run to stop gives the stopped message and the newer one to one turn", async (t) => {
  assert.deepEqual(await nextWorkerStartsLate(t, { secondsLater: 30, record: "this build's" }), [
    "older",
    "older+newer",
  ]);
});

test("2c: a worker that starts more than two minutes after the last one asked a run to stop does not answer the stopped message after the newer one", async (t) => {
  const order = await nextWorkerStartsLate(t, { secondsLater: 130, record: "this build's" });
  assert.ok(
    order[1]?.includes("older"),
    `the agent was given ${JSON.stringify(order)}: the message whose run was stopped came after the newer one`,
  );
});

test("2c control, on the record as the build in production keeps it: started half a minute later, one turn takes both", async (t) => {
  assert.deepEqual(await nextWorkerStartsLate(t, { secondsLater: 30, record: "production's" }), [
    "older",
    "older+newer",
  ]);
});

test("2c, on the record as the build in production keeps it: started more than two minutes later, the stopped message is not answered after the newer one", async (t) => {
  const order = await nextWorkerStartsLate(t, { secondsLater: 130, record: "production's" });
  assert.ok(
    order[1]?.includes("older"),
    `the agent was given ${JSON.stringify(order)}: the message whose run was stopped came after the newer one`,
  );
});

// ── 3. A request to stop that fails takes back one that was taken ────────────────────────────
// Every newer message of the owner asks Paperclip again to stop a followed run
// (`redirectFollowedTurn`). `stopFollowedRun` takes any answer that is not a success or a pending
// stop for a refusal, and sets `redirect_asked` back to 0: "the run goes on". When an earlier
// request was taken, the run does not go on. It ends cancelled with no request on record, so the
// follower calls the turn failed ("the run was cancelled … Reply here to have me try again"), and
// its message goes to no turn. Two messages in quick succession and one failed request are enough.

async function secondStopFails(t: TestContext, fails: boolean) {
  const w = world(t);
  w.state.cancel = (runId, n) => {
    if (n > 1 && fails) return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json(runJson(w.runs.get(runId) as FakeRun));
  };
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run, and took it");
  await h.say(at(3), NEWEST);
  // A worker asks once for a run it is already stopping: a second request cannot stop it sooner,
  // and its answer could only be mistaken for news of the first. Were it asked all the same, it
  // would fail here, and must take nothing back.
  await delay(60);
  assert.equal(w.cancels.length, 1, "the run was asked to stop once");

  // The run stops, as the first request asked.
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.stop(running);
  await h.follow(() => h.ended());
  return {
    given: given(w),
    failures: w.posts().filter((text) => text.startsWith(":x:")),
    turns: statuses(h),
  };
}

test("3 control: two newer messages while a followed run is being stopped are answered with the stopped one, in one turn", async (t) => {
  assert.deepEqual(await secondStopFails(t, false), {
    given: ["older", "older+newer+newest"],
    failures: [],
    turns: ["redirected", "done"],
  });
});

test("3: a second request to stop that Paperclip fails does not have the run the first one stopped reported as a failure, and its message is still answered", async (t) => {
  assert.deepEqual(await secondStopFails(t, true), {
    given: ["older", "older+newer+newest"],
    failures: [],
    turns: ["redirected", "done"],
  });
});

// ── 4. A message is sent in the moment Paperclip makes its retry of the run before it ────────
// When a run fails, its turn is handed to the follower at once and the conversation is free. The
// follower itself allows Paperclip `retryAppearsWithinMs` (45 s) to make its retry, and the
// turn's row names the failed run until the follower has found the retry. What waited in the
// conversation is sent in that time: `runAhead` sees no run going, because the retry is not there
// yet. When Paperclip makes the retry between that look and the message's arrival, it folds the
// message into the retry, and `runOfAnotherTurn` does not know the retry for another turn's,
// since no row names it yet. Both turns then follow one run: its reply is posted twice, and one
// of the two messages is never answered. This needs the retry to appear in the moment between
// the gateway's look and its message, so it is rare.

async function retryIsMade(t: TestContext, when: "with the failure" | "a moment after it") {
  const w = world(t);
  // The time the follower allows for a retry to appear, as in production.
  const h = worker(t, w, { timing: { retryAppearsWithinMs: 45_000 } });
  const first = h.say(at(1), "what is due this week?");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  const second = h.say(at(2), "is the plan ready?", FRIEND);
  second.catch(() => {});
  await delay(30);
  assert.equal(h.turns().length, 1, "the friend's message waits for the turn in hand");

  const makeRetry = () => {
    if (w.runs.has(RETRY)) return;
    const failed = w.runs.get(idOf(1)) as FakeRun;
    w.add({
      id: RETRY,
      status: "scheduled_retry",
      retryOfRunId: failed.id,
      scheduledRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
      wakeReason: failed.wakeReason,
      prompt: failed.prompt,
    });
  };
  // "A moment after it": just before Paperclip gets to the next message, or when the test sees
  // that none was sent.
  if (when === "with the failure") makeRetry();
  w.state.beforeSend = (n) => {
    if (n === 2) makeRetry();
  };
  w.state.answer = (n) => (n >= 2 ? "The plan is ready." : undefined);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  await first;
  if (when === "a moment after it") await awhile(() => w.sends.length === 2, 3_000);
  makeRetry();
  await h.tick(6);
  const foldedIntoTheRetry = w.sends.filter((sent) => sent.merged).length;
  const sharedRuns = h
    .turns()
    .map((turn) => turn.run_id)
    .filter((runId, i, all) => runId && all.indexOf(runId) !== i).length;

  w.finish(RETRY, "Nothing is due this week.");
  await second;
  await h.follow(() => h.ended());
  return { foldedIntoTheRetry, sharedRuns, replies: w.replies().toSorted() };
}

test("4 control: a message that waited while a run failed is held behind Paperclip's retry when the retry is there as the run fails", async (t) => {
  assert.deepEqual(await retryIsMade(t, "with the failure"), {
    foldedIntoTheRetry: 0,
    sharedRuns: 0,
    replies: ["Nothing is due this week.", "The plan is ready."],
  });
});

test("4: a message that waited while a run failed is not folded into Paperclip's retry of that run, and each message is answered once", async (t) => {
  assert.deepEqual(await retryIsMade(t, "a moment after it"), {
    foldedIntoTheRetry: 0,
    sharedRuns: 0,
    replies: ["Nothing is due this week.", "The plan is ready."],
  });
});

// ── 5. The images of a run that goes on are removed ──────────────────────────────────────────
// The README: "The image files a prompt names are removed when the turn ends, except when its
// run goes on or Paperclip tries it again." They are kept only when the turn's own handler hands
// the run to the follower. They are removed although the run goes on
//   a. when Paperclip did not say in time that it started the run: the run is found afterwards
//      and followed, and it starts without the files its prompt names, and
//   b. when the worker is stopped while the run is working, as at every install: the next worker
//      follows the run, and Paperclip's retries of it name files that are gone.

const imageFile = {
  id: "FIMAGE",
  mimetype: "image/png",
  url_private_download: "https://files.slack.com/files-pri/TTEST-FIMAGE/download/image.png",
};
const imagePathIn = (prompt: string) =>
  /^\/.*\/image-1(?:\.F[A-Z0-9]+)?\.png$/m.exec(prompt)?.[0] ?? "";

function ownTmpdir(t: TestContext): string {
  const dir = mkdtempSync(path.join(BASE_TMP, "paperclip-review-6-tmp-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("5 control: the image of a run its own turn hands to the follower is still there while the run goes on", async (t) => {
  ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.sayIn("CISSUE", at(1), "what is this?", OWNER, {
    subtype: "file_share",
    files: [imageFile],
  });
  assert.deepEqual(statuses(h), ["following"]);
  await h.passes(3);
  assert.equal(w.runs.get(idOf(1))?.status, "running");
  const file = imagePathIn(w.runs.get(idOf(1))?.prompt ?? "");
  assert.ok(file, "the run's prompt names the image");
  assert.ok(existsSync(file), `the run is going and its prompt names ${file}, which is gone`);
});

test("5a: the image of a run that Paperclip started without saying so in time is still there when the run is found", async (t) => {
  ownTmpdir(t);
  const w = world(t);
  w.state.unanswered = (n) => n === 1;
  const h = worker(t, w);
  await h.sayIn("CISSUE", at(1), "what is this?", OWNER, {
    subtype: "file_share",
    files: [imageFile],
  });
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.failure_kind]),
    [["queued", "host_timeout"]],
  );
  await h.follow(() => h.turns()[0]?.status === "following");
  assert.equal(h.turns()[0]?.run_id, idOf(1), "the run Paperclip started is found and followed");
  assert.equal(w.runs.get(idOf(1))?.status, "running");

  const file = imagePathIn(w.runs.get(idOf(1))?.prompt ?? "");
  assert.ok(file, "the run's prompt names the image");
  assert.ok(existsSync(file), `the run is going and its prompt names ${file}, which is gone`);
});

test("5b: the image of a run that is working when the worker is stopped is still there for the run", async (t) => {
  ownTmpdir(t);
  const w = world(t);
  const before = worker(t, w);
  void before
    .sayIn("CISSUE", at(1), "what is this?", OWNER, { subtype: "file_share", files: [imageFile] })
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === idOf(1), "the run started");
  const file = imagePathIn(w.sends[0]?.prompt ?? "");
  assert.ok(file, "the prompt names the image");
  assert.ok(existsSync(file), "the file is there while the turn is in hand");

  await before.gateway.stop();
  await delay(30);
  // The next worker follows the run, which is still working.
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "following", "the next worker follows the run");
  assert.equal(w.runs.get(idOf(1))?.status, "running");
  assert.ok(existsSync(file), `the run is going and its prompt names ${file}, which is gone`);
});

// ── 6. The owner is not told what a held message waits for ───────────────────────────────────
// The README: a message whose run does not stop "waits: the hourglass at once, a notice to the
// owner after a minute". The notice is left out when the conversation got a waiting notice in the
// last half hour (`waitingNoticeGapMs`), and `showNotice` then notes the time as if it had posted
// one. `holdBehindRun` asks every 15 seconds, so the half hour never ends. The run that is ahead
// is most often one that waits out a provider's limit, and that is the run whose waiting notice
// was posted: the owner sees an hourglass, and nothing says why, for up to two hours.

async function heldBehindARetry(t: TestContext, how: { waitingNoticeBefore: boolean }) {
  const w = world(t);
  // Paperclip refuses to stop the run, so the owner's newer message is held behind it.
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const h = worker(t, w, { timing: how.waitingNoticeBefore ? {} : { inTurnCapMs: 40 } });
  if (how.waitingNoticeBefore) {
    const first = h.say(at(1), "what is due this week?");
    await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
    providerLimit(w, idOf(1));
    await first;
    await h.follow(() => h.turns()[0]?.run_id === RETRY && w.posts().length === 1);
    assert.match(w.posts()[0] ?? "", /^:hourglass_flowing_sand: I can't answer yet/);
  } else {
    await h.say(at(1), "what is due this week?");
    assert.deepEqual(statuses(h), ["following"]);
  }

  await h.say(at(2), "and what about Friday?");
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await until(
    () => h.turns()[1]?.failure_kind === "run_ahead",
    "the message is held behind the run",
  );
  // More than a minute passes, and the run is still there.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 70 WHERE status = 'queued'");
  await h.passes(6);
  assert.equal(w.sends.length, 1, "nothing is sent while the run goes on");
  return w.posts().filter((text) => text === RUN_AHEAD_NOTICE).length;
}

test("6 control: the owner is told after a minute what a message held behind a run waits for", async (t) => {
  assert.equal(await heldBehindARetry(t, { waitingNoticeBefore: false }), 1);
});

test("6: the owner is told after a minute what a message held behind a run waits for, also when the run's own waiting notice was posted shortly before", async (t) => {
  assert.equal(await heldBehindARetry(t, { waitingNoticeBefore: true }), 1);
});
