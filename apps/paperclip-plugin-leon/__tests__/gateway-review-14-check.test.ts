/**
 * An outside review of commit 8f3e3df ("a reply is posted only for the message its run was
 * started with"), with the three smaller changes of it (U1, H1, C1).
 *
 * The harness (`world`, `worker` and their helpers) is that of `gateway-review-13.test.ts`,
 * copied as it stands, with one change: a retry Paperclip makes (`retryCopy`) is made from the
 * failed run's stored context, so it carries that run's wake reason, as Paperclip does.
 *
 * A test whose name has "control" in it passes and shows the harness is right. Every other
 * test states what should hold, and fails on 8f3e3df.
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
const RETRY = idOf(901);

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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-14c-test-"));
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

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";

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

const listOfRunsFails = (w: World) => {
  w.state.apiDown = (what) => (what.startsWith("GET /api/companies/") ? 503 : 0);
};

/**
 * Paperclip retries a run that has failed: a new run made of the failed run's stored context,
 * which holds the newest message folded into it, with a wake reason of the retry's own. It waits
 * to be tried, and has no time of a start.
 */
function retryOf(w: World, failed: string, retry: string, dueInMs = 60_000): FakeRun {
  const earlier = w.runs.get(failed);
  assert.ok(earlier, `no run ${failed}`);
  return w.add({
    id: retry,
    status: "scheduled_retry",
    taskKey: earlier.taskKey,
    retryOfRunId: failed,
    wakeReason: "retry_failed_run",
    prompt: earlier.prompt,
    scheduledRetryAt: new Date(Date.now() + dueInMs).toISOString(),
  });
}

/** Paperclip takes a run that waited up to work: it notes the start, and the run reads its message. */
function takeUp(w: World, id: string): FakeRun {
  const run = w.runs.get(id);
  assert.ok(run, `no run ${id}`);
  Object.assign(run, {
    status: "running",
    startedAt: new Date().toISOString(),
    read: run.prompt,
    startedWith: run.wakeReason,
  });
  return run;
}

const MISSED_NOTICE =
  ":warning: I lost track of this run: Paperclip put this message into a run that was already going, and that run may not read it. It may have done some of the work. Reply here and I'll check what was done before continuing.";

/** How many runs acted on the newer message: were taken up with it in their context. */
const actedOnTheNewer = (w: World) =>
  [...w.runs.values()].filter((run) => run.read?.includes(NEWER)).length;

/** Paperclip's API as the gateway asks it, so a test can hold an answer back or act before one. */
interface GatewayApi {
  getRun: (id: string) => Promise<unknown>;
  listRuns: (...args: unknown[]) => Promise<unknown>;
}
const apiOf = (h: ReturnType<typeof worker>): GatewayApi =>
  (h.gateway as unknown as { api: GatewayApi }).api;

const DB_ERROR = 'Failed query: insert into "agent_wakeup_requests" ("id") values ($1)';
const ANSWER = "The draft went to the whole team.";
const TO_THE_NEWER = "I have not sent it.";
const MAY_HAVE_ACTED = "It may have done some of the work";

/** How many runs acted on the older message: were taken up with it in their context. */
const actedOnTheOlder = (w: World) =>
  [...w.runs.values()].filter((run) => run.read?.includes(OLDER)).length;

type Send = PluginContext["agents"]["sessions"]["sendMessage"];
/** Paperclip's `sendMessage` as the gateway of `h` calls it, so a test can answer in its place. */
function sendOf(h: ReturnType<typeof worker>): { send: Send; replace: (with_: Send) => void } {
  const { sessions } = (h.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  const send = sessions.sendMessage.bind(sessions) as Send;
  return {
    send,
    replace: (with_) => {
      sessions.sendMessage = with_;
    },
  };
}

const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";

/**
 * Paperclip's retry of a failed run, as it makes it: of the failed run's stored context as it is
 * then, so it carries that run's wake reason and message.
 */
function retryCopy(w: World, failed: string, retry: string, dueInMs = 20_000): FakeRun {
  const earlier = w.runs.get(failed);
  assert.ok(earlier, `no run ${failed}`);
  return w.add({
    id: retry,
    status: "scheduled_retry",
    taskKey: earlier.taskKey,
    retryOfRunId: failed,
    wakeReason: earlier.wakeReason,
    prompt: earlier.prompt,
    scheduledRetryAt: new Date(Date.now() + dueInMs).toISOString(),
  });
}

const THE_ANSWERS = (w: World) => w.replies().filter((text) => !text.startsWith(":warning:"));
const toldTrackWasLost = (w: World) => w.posts().filter((text) => text === MISSED_NOTICE).length;

// ── Controls for the reply check with a retry that carries the failed run's wake reason ──────

test("control: a run that hits the provider's limit, is tried again by Paperclip under the same wake reason and answers: the reply is posted once, with no notice", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  await until(() => statuses(h)[0] === "following", "the turn is followed from the record");
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryCopy(w, idOf(1), RETRY);
  for (let round = 0; round < 3; round++) await h.pass(16);
  takeUp(w, RETRY);
  w.finish(RETRY, ANSWER);
  await h.live(() => h.ended());
  await delay(50);
  assert.deepEqual(
    { answers: THE_ANSWERS(w), lost: toldTrackWasLost(w), turns: statuses(h) },
    { answers: [ANSWER], lost: 0, turns: ["done"] },
  );
});

test("control: the same when the worker is replaced after Paperclip took the retry up", async (t) => {
  const w = world(t);
  const before = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await before.say(at(1), OLDER);
  await until(() => statuses(before)[0] === "following", "the turn is followed from the record");
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryCopy(w, idOf(1), RETRY);
  for (let round = 0; round < 3; round++) await before.pass(16);
  takeUp(w, RETRY);
  await before.gateway.stop(0);
  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  w.finish(RETRY, ANSWER);
  await after.live(() => after.ended());
  await delay(50);
  assert.deepEqual(
    { answers: THE_ANSWERS(w), lost: toldTrackWasLost(w), turns: statuses(after) },
    { answers: [ANSWER], lost: 0, turns: ["done"] },
  );
});

test("control: the owner writes again while Paperclip's retry waits: the retry is stopped, one turn answers both, and the answer is posted with no notice", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  w.state.cancel = (runId) => {
    const run = w.runs.get(runId);
    if (!run) return Response.json({ error: "no run" }, { status: 404 });
    if (runId === RETRY) w.stop(runId);
    return Response.json(runJson(run));
  };
  w.state.answer = (n) => (n >= 2 ? TO_THE_NEWER : undefined);
  await h.say(at(1), OLDER);
  await until(() => statuses(h)[0] === "following", "the turn is followed from the record");
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryCopy(w, idOf(1), RETRY, 3_600_000);
  await h.pass(16);
  await h.say(at(2), NEWER);
  await h.live(() => h.ended());
  await delay(50);
  assert.deepEqual(
    { answers: THE_ANSWERS(w), lost: toldTrackWasLost(w) },
    { answers: [TO_THE_NEWER], lost: 0 },
  );
});

// ── U1': the one look is the only look for the last send ─────────────────────────────────────
// Where the request of a send that is not the last is looked for and not found, the message is
// sent again, and that send reads the list of runs a second time (`runAhead`): a run that was
// not on the list at the look is found there as a run ahead, held behind, and found by the next
// look as the turn's own (C1). For the LAST send there is no such second read: the look that
// finds nothing ends in `failTurn(... gaveUp)`. A run Paperclip made for that send and that the
// list shows only from the second read on is at work on the message; its reply is never posted;
// and the owner is told ":x: I gave up … Send it again", which has the agent do it twice.

async function aRunThatTheListShowsOnlyAfterTheLook(t: TestContext, onSend: number) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const { send, replace } = sendOf(h);
  let asked = 0;
  let hide = false;
  replace((async (...args: Parameters<Send>) => {
    const n = ++asked;
    if (n < onSend) throw new Error(DB_ERROR);
    const sent = await send(...args);
    if (n === onSend) {
      // The run is made, and then the request is answered with an error. The first read of the
      // list after that does not show the run yet.
      hide = true;
      throw new Error(DB_ERROR);
    }
    return sent;
  }) as Send);
  const api = apiOf(h);
  const list = api.listRuns.bind(api);
  api.listRuns = async (...args: unknown[]) => {
    const runs = (await list(...args)) as { taskKey: string }[] | null | undefined;
    if (hide && runs) {
      hide = false;
      return runs.filter((run) => run.taskKey !== TASK_KEY);
    }
    return runs;
  };

  await h.say(at(1), OLDER);
  for (let round = 0; round < 12 && asked < onSend; round++) {
    await h.pass(301);
    await delay(10);
  }
  await h.gateway.settled();
  assert.equal(asked, onSend, `Paperclip was asked ${onSend} time(s)`);
  assert.equal(actedOnTheOlder(w), 1, "Paperclip made the run, and it acts on the message");
  for (let round = 0; round < 4; round++) {
    await h.pass(301);
    await delay(10);
  }
  w.finish(idOf(1), ANSWER);
  for (let round = 0; round < 8 && !h.ended(); round++) {
    await h.pass(301);
    await delay(10);
  }
  await h.gateway.settled();
  await delay(50);
  const said = w.posts();
  return {
    turn: statuses(h)[0],
    runsThatActedOnTheMessage: actedOnTheOlder(w),
    answered: said.includes(ANSWER),
    toldToSendItAgain: said.filter((text) => text.includes("Send it again")).length,
  };
}

test("U1' control: Paperclip makes the run on the THIRD send and answers it with an error; the list shows it from its second read on: the run is found and its reply posted", async (t) => {
  assert.deepEqual(await aRunThatTheListShowsOnlyAfterTheLook(t, 3), {
    turn: "done",
    runsThatActedOnTheMessage: 1,
    answered: true,
    toldToSendItAgain: 0,
  });
});

test("U1': the same on the FOURTH send, the last one allowed: the run is found and its reply posted, not given up with 'Send it again' while the run acts on the message", async (t) => {
  assert.deepEqual(await aRunThatTheListShowsOnlyAfterTheLook(t, 4), {
    turn: "done",
    runsThatActedOnTheMessage: 1,
    answered: true,
    toldToSendItAgain: 0,
  });
});

// ── Probes of the throw sites of the reply check ──────────────────────────────────────────────

interface ReasonsApi {
  startReasons: (runId: string) => Promise<string[] | null>;
}
const reasonsOf = (h: ReturnType<typeof worker>): ReasonsApi =>
  (h.gateway as unknown as { api: ReasonsApi }).api;

test("held (probe): a run that was started with another turn's message, which the owner's newer message could not stop, is refused for its turn, and the newer message then gets a run of its own and is answered", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  w.state.answer = (n) => (n >= 2 ? TO_THE_NEWER : undefined);
  await h.say(at(1), OLDER);
  await until(() => statuses(h)[0] === "following", "the turn is followed from the record");
  // The run was started with another turn's message, whatever its list entry says.
  const run = w.runs.get(idOf(1));
  assert.ok(run);
  run.startedWith = "Slack message in #leon-702 (turn CISSUE:top:111:222)";
  await h.say(at(2), NEWER);
  await delay(30);
  w.finish(idOf(1), ANSWER);
  await h.live(() => h.ended());
  await delay(50);
  assert.deepEqual(
    { answers: THE_ANSWERS(w), lost: toldTrackWasLost(w) },
    { answers: [TO_THE_NEWER], lost: 1 },
  );
});

test("held (probe): the gateway is stopped while Paperclip is asked what the run was started with: the next worker posts the reply once and the turn is done", async (t) => {
  const w = world(t);
  const before = worker(t, w, { timing: { inTurnCapMs: 4_000 } });
  const real = reasonsOf(before).startReasons.bind(reasonsOf(before));
  let asked = false;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  reasonsOf(before).startReasons = async (runId: string) => {
    asked = true;
    await gate;
    return real(runId);
  };
  w.state.answer = () => ANSWER;
  before.say(at(1), OLDER).catch(() => {});
  await until(() => asked, "the gateway asks what the run was started with");
  const stopping = before.gateway.stop(0);
  release();
  await stopping;
  await delay(30);
  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  await after.live(() => after.ended());
  await delay(50);
  assert.deepEqual(
    { answers: THE_ANSWERS(w), lost: toldTrackWasLost(w), turns: statuses(after) },
    { answers: [ANSWER], lost: 0, turns: ["done"] },
  );
});
