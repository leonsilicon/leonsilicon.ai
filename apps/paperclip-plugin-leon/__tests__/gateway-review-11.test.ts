/**
 * An outside review of commit c2d4fc9 ("Fix what a tenth review of the Slack gateway found").
 *
 * The harness (the fake Paperclip and Slack, `world`, `worker` and their helpers) is that of
 * `gateway-review-10.test.ts`, copied as it stands.
 *
 * The tests whose names begin with M (the send path), A (attachments), S (the store) and N (notices) are
 * sequences that go wrong; each "control" beside them is the same sequence without the one step that
 * breaks it, and passes. The tests whose names begin with T are sequences that were tried and held.
 *
 * Against the code before the commit (c2d4fc9^): M1, A1 and the second N1 pass (the commit introduced
 * them); M2, M3, A2 and the first N1 fail there too; S1 fails there in about one run of three and here
 * in every run.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
import { safeFileName, SlackImages } from "#slack-images";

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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-11-test-"));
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
const NEWEST = "send it to Ana only";
const ASIDE = "is the plan ready?";

/** Which of the messages each prompt gave the agent, in the order the prompts were sent. */
const given = (w: World) =>
  w.sends.map(({ prompt }) =>
    [
      prompt.includes(OLDER) ? "older" : "",
      prompt.includes(NEWER) ? "newer" : "",
      prompt.includes(NEWEST) ? "newest" : "",
      prompt.includes(ASIDE) ? "aside" : "",
    ]
      .filter(Boolean)
      .join("+"),
  );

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

const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";

const listOfRunsFails = (w: World) => {
  w.state.apiDown = (what) => (what.startsWith("GET /api/companies/") ? 503 : 0);
};

/** The run's process is lost. */
function lost(w: World, id: string): FakeRun {
  const run = w.runs.get(id);
  assert.ok(run, `no run ${id}`);
  Object.assign(run, {
    status: "failed",
    error: "the adapter process was lost",
    errorCode: "process_lost",
    finishedAt: new Date().toISOString(),
  });
  return run;
}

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

/** What the plugin SDK throws when Paperclip has not said within 30 s which run it started. */
const START_UNANSWERED = 'Worker→host call "agents.sessions.sendMessage" timed out after 30000ms';

// ── M1. A message is taken for answered by the late run of another, given-up message ──────────
// `missedBy` now lets a turn keep a run "made since the turn began that no other turn has ever
// had on record", as the turn's own earlier send whose answer never arrived. A run made since
// the turn began need not come of this turn's send. Paperclip starts a run "whenever it gets to
// the request" (README): the start of an older message that it did not answer in time is looked
// for four times, its turn is called failed with no run on record, and the owner is asked to
// reply. The reply's turn begins, Paperclip's list of runs does not answer (15 s in production),
// and meanwhile Paperclip gets to the older request, makes its run and takes it up. The reply is
// sent without the list and folded into that run, which is at work on the OLDER message and
// never reads the reply. Before c2d4fc9 the reply's turn was given up and the owner told that
// track was lost. Now the run is taken for the reply's own: its answer to the older message is
// posted as the answer to the reply, the turn is done, and nothing ever reads the reply.

const LATE = idOf(700);

async function aReplyIsFoldedIntoTheLateRunOfTheMessageBeforeIt(
  t: TestContext,
  theLateRunIsMade:
    | "half a minute before the reply's turn begins"
    | "after the reply's turn has begun, while Paperclip's list of runs does not answer",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  // Paperclip does not say in time whether it started the older message, and has made no run.
  w.state.refuse = (n) => (n === 1 ? START_UNANSWERED : undefined);
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(h.turns()[0]?.failure_kind, "host_timeout");
  // Four looks at Paperclip's runs find none: the turn is called failed, with no run on record.
  for (let look = 0; look < 8 && statuses(h)[0] !== "failed"; look++) await h.tick(1);
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(h.turns()[0]?.run_id, null);
  assert.equal(w.runs.size, 0, "Paperclip has made no run yet");

  // Paperclip gets to the older request: it makes the run, which goes to work on that message.
  const paperclipMakesTheLateRun = (agoMs: number) => {
    const made = new Date(Date.now() - agoMs).toISOString();
    w.add({
      id: LATE,
      status: "running",
      wakeReason: "Slack message in #leon-702 (the older message's turn)",
      prompt: `Source: slack channel=CISSUE\n\n---\n\n${OLDER}`,
      createdAt: made,
      startedAt: made,
    });
  };
  // The list of runs does not answer the reply's turn, and then fails.
  const api = apiOf(h);
  let asked = false;
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  api.listRuns = async () => {
    asked = true;
    await answered;
    return null;
  };
  if (theLateRunIsMade === "half a minute before the reply's turn begins") {
    paperclipMakesTheLateRun(30_000);
    answer();
  }
  h.say(at(2), NEWER).catch(() => {});
  await until(() => asked, "the reply's turn asks Paperclip which runs it has going");
  assert.equal(h.turns().length, 2, "the reply's turn has begun");
  if (theLateRunIsMade !== "half a minute before the reply's turn begins") {
    paperclipMakesTheLateRun(0);
    // More than the second within which a run counts as made by the send itself.
    await delay(1_300);
    answer();
  }
  await until(() => w.sends.length >= 1, "the reply is sent");
  await delay(80);
  assert.equal(w.sends[0]?.runId, LATE, "Paperclip folded the reply into the late run");
  assert.ok(!w.runs.get(LATE)?.read?.includes(NEWER), "the late run never reads the reply");
  w.finish(LATE, "The draft went to the whole team.");
  await h.follow(() => h.ended());
  await delay(50);
  return {
    turnOfTheReply: statuses(h)[1],
    timesTheReplyWasSent: w.sends.length,
    runsThatReadTheReply: actedOnTheNewer(w),
    toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    postedAsAnAnswer: w.replies().filter((text) => !text.startsWith(":warning:")),
  };
}

const THE_REPLY_IS_GIVEN_UP_AND_THE_OWNER_TOLD = {
  turnOfTheReply: "failed",
  timesTheReplyWasSent: 1,
  runsThatReadTheReply: 0,
  toldItLostTrack: 1,
  postedAsAnAnswer: [],
};

test("M1 control: a reply sent without the list into the run of the given-up message before it, made half a minute before the reply's turn began and at work, is given up, and the owner is told that track of it was lost", async (t) => {
  assert.deepEqual(
    await aReplyIsFoldedIntoTheLateRunOfTheMessageBeforeIt(
      t,
      "half a minute before the reply's turn begins",
    ),
    THE_REPLY_IS_GIVEN_UP_AND_THE_OWNER_TOLD,
  );
});

test("M1: the same when Paperclip makes that run just after the reply's turn has begun: the run's answer to the older message is not posted as the answer to the reply", async (t) => {
  assert.deepEqual(
    await aReplyIsFoldedIntoTheLateRunOfTheMessageBeforeIt(
      t,
      "after the reply's turn has begun, while Paperclip's list of runs does not answer",
    ),
    THE_REPLY_IS_GIVEN_UP_AND_THE_OWNER_TOLD,
  );
});

// ── M2. A waiting run that is taken up between Paperclip's answer and the gateway's look ──────
// at it is still held to have been at work, and its message is sent a second time ─────────────
// The new `waitsToStart` asks how the run stands NOW, one request after Paperclip answered the
// send. A retry that was waiting when it took the message, and is taken up before that request
// is served, reads the message (it was folded in before the start) and reports `running`. The
// gateway holds the message as behind another turn's run, exactly as before c2d4fc9, and sends
// it again when the retry has ended: the agent acts on it twice, and the first reply reaches no
// one. `missedBy` already tells this case apart, by the run's `startedAt` being later than the
// send; `waitsToStart` does not look at it.

/**
 * R1 of the tenth review: the older message's turn was given up after its day with Paperclip's
 * waiting retry on its record, the owner writes again, and the message is sent without the list.
 * The limit then ends and Paperclip takes the retry up: either well after the gateway has looked
 * at the run, or just before that look is served.
 */
async function aMessageIsSentIntoTheRetryOfAGivenUpTurn(
  t: TestContext,
  paperclipTakesTheRetryUp:
    | "after the gateway has looked at it"
    | "just before that look is served",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryOf(w, idOf(1), RETRY, 3 * 86_400_000);
  await h.tick(3);
  // A day and an hour on, the older message's turn is given up, with the retry on its record.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(h.turns()[0]?.run_id, RETRY);

  listOfRunsFails(w);
  const api = apiOf(h);
  const read = api.getRun.bind(api);
  let looks = 0;
  api.getRun = async (id: string) => {
    const folded = w.sends.some((sent) => sent.merged);
    if (id === RETRY && folded && looks++ === 0) {
      if (paperclipTakesTheRetryUp === "just before that look is served") takeUp(w, RETRY);
    }
    return read(id);
  };
  w.state.answer = (n) => (n >= 2 ? "I have not sent it, said a second run." : undefined);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  await delay(80);
  assert.ok(w.sends[1]?.merged, "Paperclip folded the newer message into the retry");
  assert.ok(w.runs.get(RETRY)?.prompt.includes(NEWER), "the retry holds the newer message");
  const tookTheRetryForItsOwn = h.turns()[1]?.run_id === RETRY;

  if (paperclipTakesTheRetryUp === "after the gateway has looked at it") takeUp(w, RETRY);
  assert.ok(w.runs.get(RETRY)?.read?.includes(NEWER), "the retry acts on the newer message");
  w.finish(RETRY, "I have not sent it.");
  for (let look = 0; look < 12; look++) await h.tick(1);
  await h.follow(() => h.ended());
  await delay(50);
  return {
    tookTheRetryForItsOwn,
    askedToStop: w.cancels,
    runsThatActedOnTheNewerMessage: actedOnTheNewer(w),
    answers: w.replies().filter((text) => text.startsWith("I have not sent it")),
  };
}

const THE_RETRY_ANSWERS_THE_MESSAGE_ONCE = {
  tookTheRetryForItsOwn: true,
  askedToStop: [],
  runsThatActedOnTheNewerMessage: 1,
  answers: ["I have not sent it."],
};

test("M2 control: a message folded into the waiting retry of a given-up turn is the retry's, the agent acts on it once, and the retry's reply is posted (R1 of the tenth review)", async (t) => {
  assert.deepEqual(
    await aMessageIsSentIntoTheRetryOfAGivenUpTurn(t, "after the gateway has looked at it"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

test("M2: the same when Paperclip takes the retry up after it took the message and before the gateway's look at it is served", async (t) => {
  assert.deepEqual(
    await aMessageIsSentIntoTheRetryOfAGivenUpTurn(t, "just before that look is served"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

// ── M3. A turn whose first send made a run and then failed waits for the list of runs ─────────
// R2 of the tenth review, one step on. The first send made a run and then failed with an error
// nobody has classified. While the list of runs cannot be read the message is NOT sent again (a
// second send would fold it into the run the first one made): the turn waits, queued, and looks
// again every 15 seconds. When the list can be read the run the first send made is found and
// followed, and its reply is posted once. When that run's process was lost meanwhile and
// Paperclip's retry of it is at work, the retry carries this very message: the failed run is
// found, its retry is followed, and the retry's reply is posted once.

const listOfRunsAnswers = (w: World) => {
  w.state.apiDown = () => 0;
};

async function aSendFailsAfterItsRunWasMade(
  t: TestContext,
  atTheLookTheRunAtWorkIs: "the first run" | "Paperclip's retry of the first run",
  list: "can be read" | "cannot be read at first",
) {
  const w = world(t);
  if (list !== "can be read") listOfRunsFails(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const { sessions } = (h.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  const send = sessions.sendMessage.bind(sessions);
  let asked = 0;
  sessions.sendMessage = (async (...args: Parameters<typeof send>) => {
    const sent = await send(...args);
    if (++asked === 1) {
      throw new Error('Failed query: insert into "agent_wakeup_requests" ("id") values ($1)');
    }
    return sent;
  }) as typeof send;

  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(w.runs.size, 1, "Paperclip made the run");
  // A minute on: the run has been at work since, and the turn began then.
  const first = w.runs.get(idOf(1));
  assert.ok(first);
  first.createdAt = new Date(Date.now() - 60_000).toISOString();
  first.startedAt = first.createdAt;
  h.rewrite("UPDATE active_turns SET started_at = started_at - 60");
  let atWork = idOf(1);
  if (atTheLookTheRunAtWorkIs !== "the first run") {
    // Its process was lost half a minute ago, and Paperclip's retry has been at work since.
    lost(w, idOf(1));
    const retry = retryOf(w, idOf(1), RETRY);
    retry.createdAt = new Date(Date.now() - 30_000).toISOString();
    takeUp(w, RETRY).startedAt = new Date(Date.now() - 20_000).toISOString();
    assert.ok(retry.read?.includes(OLDER), "the retry acts on the message");
    atWork = RETRY;
  }
  if (list !== "can be read") {
    // The list cannot be read: several rounds of the follower, and the message is not sent again.
    for (let round = 0; round < 4; round++) await h.pass(16);
    assert.equal(w.sends.length, 1, "the message was not sent again while the list failed");
    assert.deepEqual(statuses(h), ["queued"]);
    assert.deepEqual(
      w.replies().filter((text) => !text.startsWith(":warning:")),
      [],
      "nothing was posted as an answer",
    );
    listOfRunsAnswers(w);
  }
  const settled = () => ["following", "failed", "done"].includes(statuses(h)[0] ?? "");
  for (let look = 0; look < 40 && !settled(); look++) {
    await h.pass(16);
    await h.tick(1);
  }
  await delay(80);
  assert.equal(w.sends.length, 1, "the message was sent once");
  w.finish(atWork, "The draft went to the whole team.");
  await h.follow(() => h.ended());
  await delay(50);
  return {
    turn: statuses(h)[0],
    sends: w.sends.length,
    toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    answers: w.replies().filter((text) => !text.startsWith(":warning:")),
    runsThatActedOnTheMessageAfterTheFirst: [...w.runs.values()].filter(
      (run) => run.id !== idOf(1) && run.read?.includes(OLDER),
    ).length,
  };
}

const THE_FIRST_RUN_ANSWERS_ONCE = {
  turn: "done",
  sends: 1,
  toldItLostTrack: 0,
  answers: ["The draft went to the whole team."],
  runsThatActedOnTheMessageAfterTheFirst: 0,
};
const THE_RETRY_ANSWERS_ONCE = {
  ...THE_FIRST_RUN_ANSWERS_ONCE,
  runsThatActedOnTheMessageAfterTheFirst: 1,
};

test("M3 control: with the list readable throughout, the run the first send made is found, followed and answered once, with one send", async (t) => {
  assert.deepEqual(
    await aSendFailsAfterItsRunWasMade(t, "the first run", "can be read"),
    THE_FIRST_RUN_ANSWERS_ONCE,
  );
});

test("M3 (the first run): while the list cannot be read the message is not sent again, and once it can be read the first run is found, followed and its reply posted once", async (t) => {
  assert.deepEqual(
    await aSendFailsAfterItsRunWasMade(t, "the first run", "cannot be read at first"),
    THE_FIRST_RUN_ANSWERS_ONCE,
  );
});

test("M3 (the retry): the same when the first run's process was lost and Paperclip's retry of it, which carries the message, is at work: the retry is found and followed, and its reply is posted once", async (t) => {
  assert.deepEqual(
    await aSendFailsAfterItsRunWasMade(
      t,
      "Paperclip's retry of the first run",
      "cannot be read at first",
    ),
    THE_RETRY_ANSWERS_ONCE,
  );
});

// ── U. An error nobody has classified, answered to the request to start a run ─────────────────
// The message is sent again only once the list of runs has been read and shows no run of the
// first send. While the list cannot be read it waits, and the owner is told once that it waits.

/** The first request to start a run fails, before Paperclip makes a run, with an unclassified error. */
function theFirstSendFailsBeforeAnyRun(h: ReturnType<typeof worker>) {
  const { sessions } = (h.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  const send = sessions.sendMessage.bind(sessions);
  const calls = { asked: 0 };
  sessions.sendMessage = (async (...args: Parameters<typeof send>) => {
    if (++calls.asked === 1) {
      throw new Error('Failed query: insert into "agent_wakeup_requests" ("id") values ($1)');
    }
    return send(...args);
  }) as typeof send;
  return calls;
}

test("U1: with the list readable and no run made by the failed send, the message is sent again after 15 seconds, once, and answered once", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const calls = theFirstSendFailsBeforeAnyRun(h);
  w.state.answer = () => "The draft went to the whole team.";

  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(w.sends.length, 0, "no run came of the first send");
  await h.pass(16);
  await h.follow(() => h.ended());
  await delay(50);

  assert.equal(calls.asked, 2, "the message was sent again once");
  assert.equal(w.sends.length, 1);
  assert.deepEqual(statuses(h), ["done"]);
  assert.deepEqual(
    w.replies().filter((text) => !text.startsWith(":warning:")),
    ["The draft went to the whole team."],
  );
});

test("U2: with the list unreadable for more looks than BLIND_LOOKS_TOLD, the message is still not sent again, and the owner, already told it is queued, is not told a second time", async (t) => {
  const w = world(t);
  listOfRunsFails(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const calls = theFirstSendFailsBeforeAnyRun(h);

  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  const notices = () => w.posts().filter((text) => text.startsWith(":hourglass_flowing_sand:"));
  assert.equal(notices().length, 1, "told at once that the message is queued");
  for (let round = 0; round < 15; round++) await h.pass(16);
  assert.equal(notices().length, 1, "no second notice: the owner knows it waits");
  assert.equal(calls.asked, 1, "the message was not sent again");
  assert.equal(w.sends.length, 0);
  assert.deepEqual(statuses(h), ["queued"]);
});

// ── A1. A turn that reuses what it kept can hand over more than a turn may load ───────────────
// A turn loads at most 20 MiB of images and 25 MiB of other files (README). Each download is
// given what is left of that, and a kept attachment that is reused is charged after the fact.
// So the order decides: an attachment that failed at the first look is fetched at the next with
// the whole allowance, because the ones after it, kept at the first look, are charged only when
// the loop gets to them. Before c2d4fc9 every look fetched everything in order against one
// allowance, and the later image no longer fit.

const MIB = 1024 * 1024;
const shot = (id: string, bytes: number) => ({
  id,
  name: `${id}.png`,
  mimetype: "image/png",
  size: bytes,
  url_private_download: `https://files.slack.com/files-pri/TTEST-${id}/download/${id}.png`,
});

/** The paths a prompt gives the agent as the message's own images. */
function ownImages(prompt: string): string[] {
  return prompt.match(/^\/\S+\/slack-images\/\S+\/image-\d+(?:\.F[A-Z0-9]+)?\.png$/gm) ?? [];
}

/**
 * The owner sends two images of 12 MiB each while a run of the conversation is at work, so the
 * message is looked at twice: when it arrives, and when that run has ended.
 */
async function twoLargeImagesWaitBehindARun(
  t: TestContext,
  atTheFirstLookSlack: "hands out both" | "fails the first image",
) {
  const w = world(t);
  const h = worker(t, w);
  let failing = atTheFirstLookSlack === "fails the first image";
  w.state.download = (url) =>
    failing && url.pathname.includes("F0SHOTA")
      ? new Response("oops", { status: 500 })
      : new Response(new Uint8Array(12 * MIB), { headers: { "content-type": "image/png" } });
  w.state.answer = () => "They differ in the header.";
  const AHEAD = idOf(500);
  w.add({ id: AHEAD, status: "running", prompt: "another task" });
  await h.sayIn("CISSUE", at(1), "compare these", OWNER, {
    subtype: "file_share",
    files: [shot("F0SHOTA", 12 * MIB), shot("F0SHOTB", 12 * MIB)],
  });
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(h.turns()[0]?.failure_kind, "run_ahead", "the message waits behind the run");
  failing = false;
  w.finish(AHEAD, "The other task is done.");
  await h.live(() => h.ended());
  await delay(30);
  const given = ownImages(w.sends[0]?.prompt ?? "");
  return {
    imagesGiven: given.length,
    mibGiven: given.reduce((sum, file) => sum + readFileSync(file).length, 0) / MIB,
  };
}

test("A1 control: of two 12 MiB images of a message that waited behind a run, one is handed over: both together are more than the 20 MiB a turn may load", async (t) => {
  assert.deepEqual(await twoLargeImagesWaitBehindARun(t, "hands out both"), {
    imagesGiven: 1,
    mibGiven: 12,
  });
});

test("A1: the same when the first image's download failed at the first look: the turn still hands over no more than 20 MiB of images", async (t) => {
  const { mibGiven } = await twoLargeImagesWaitBehindARun(t, "fails the first image");
  assert.ok(mibGiven <= 20, `the turn handed over ${mibGiven} MiB of images`);
});

// ── A2. What a waiting turn kept is forgotten when the worker is restarted ────────────────────
// What a turn kept is remembered in the worker's memory. A message can wait behind a run for
// two hours, and the plugin's worker is replaced in that time whenever it is deployed, reloaded
// or crashes. The next worker fetches everything again, and when Slack does not hand the file
// out that one time, the agent is told that it could not be loaded, while the copy the first
// worker kept lies in the turn's own directory, under the very name the next one would write
// (F1 of the tenth review, which c2d4fc9 closes for one worker's lifetime only).

const REPORT = Buffer.from("%PDF-1.7 the quarterly report");
const report = () => ({
  id: "F0REPORT1",
  name: "Report.pdf",
  mimetype: "application/pdf",
  size: REPORT.length,
  url_private_download: "https://files.slack.com/files-pri/TTEST-F0REPORT1/download/report.pdf",
});

const slackHandsOut = (w: World, what: "the report" | "nothing more for now") => {
  w.state.download = () =>
    what === "the report"
      ? new Response(new Uint8Array(REPORT), { headers: { "content-type": "application/pdf" } })
      : new Response("slow down", { status: 429 });
};

/** What a prompt gives the agent of the report. */
function givenOfTheReport(prompt: string): string {
  const kept = /^\/\S+\/slack-images\/\S+\/file-1\.F0REPORT1-Report\.pdf$/m.exec(prompt)?.[0];
  if (!kept)
    return prompt.includes("Report.pdf: ") ? "word that it could not be loaded" : "nothing";
  try {
    return readFileSync(kept).equals(REPORT) ? "a path that holds it" : "a path to something else";
  } catch {
    return "a path that holds nothing";
  }
}

/**
 * The owner sends a report while a run of the conversation is at work. The message waits, the
 * report kept. Then that run ends, at a moment when Slack hands out no more files.
 */
async function aReportWaitsBehindARun(
  t: TestContext,
  meanwhileTheWorker: "stays the same" | "is restarted",
) {
  const w = world(t);
  let h = worker(t, w);
  slackHandsOut(w, "the report");
  w.state.answer = () => "The launch is on Friday.";
  const AHEAD = idOf(500);
  w.add({ id: AHEAD, status: "running", prompt: "another task" });
  await h.sayIn("CISSUE", at(1), "summarise the attached report", OWNER, {
    subtype: "file_share",
    files: [report()],
  });
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(h.turns()[0]?.failure_kind, "run_ahead", "the message waits behind the run");
  assert.equal(w.downloads.length, 1, "the report was fetched and kept");
  if (meanwhileTheWorker === "is restarted") {
    await h.gateway.stop(0);
    h = worker(t, w, { dataDir: h.dataDir });
    h.gateway.start();
  }
  slackHandsOut(w, "nothing more for now");
  w.finish(AHEAD, "The other task is done.");
  await h.live(() => h.ended());
  await delay(30);
  return {
    given: w.sends.map(({ prompt }) => givenOfTheReport(prompt)),
    answers: w.replies(),
  };
}

const THE_KEPT_REPORT_IS_GIVEN = {
  given: ["a path that holds it"],
  answers: ["The launch is on Friday."],
};

test("A2 control: a report kept while its message waited behind a run is what the agent is given when Slack hands out nothing more (F1 of the tenth review)", async (t) => {
  assert.deepEqual(await aReportWaitsBehindARun(t, "stays the same"), THE_KEPT_REPORT_IS_GIVEN);
});

test("A2: the same when the worker was restarted while the message waited: the copy on disk is still what the agent is given", async (t) => {
  assert.deepEqual(await aReportWaitsBehindARun(t, "is restarted"), THE_KEPT_REPORT_IS_GIVEN);
});

// ── S1. Keeping a file fails far more often than before when a clean-up runs beside it ────────
// `write()` used to make both directories in one call and then write. It now makes and looks at
// each by itself, and still tries a second time only once. One `forgetOld()` removes an empty
// message directory and then its emptied conversation directory, two removals: the first makes
// the first try fail, and the second can land inside the second try, between the making of the
// conversation's directory and the look at it (or the making of the message's). That is the
// first attachment a conversation keeps, while another turn's clean-up passes by. The agent is
// then told that the attachment could not be loaded, of a file Slack handed out.
//
// The interleaving cannot be forced from outside, so this races them until it happens. Only a
// failure with ENOENT counts: a write into a directory that was just removed is ENOENT on the
// server's Linux, and EINVAL on macOS, where it failed before the commit as well. In this race
// the code of c2d4fc9 loses about one file in a hundred. The code before it lost about one in
// ten thousand (its `mkdir` of both directories was outside the second try), so it is not clean
// either, and this test fails on it now and then.

test("S1: a file kept as the first of its conversation while one clean-up runs is kept, whichever of its new directories the clean-up took", async (t) => {
  const dataDir = mkdtempSync(path.join(BASE_TMP, "paperclip-review-11-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const images = new SlackImages(dataDir);
  const store = path.join(dataDir, "slack-images");
  // A store that holds something already, so its own directory stays.
  const stays = await images.keep("slack:CSTAYS", "1.000001", 1, "png", Buffer.from("png"));
  const staying = path.relative(store, stays).split(path.sep)[0];
  const lostFiles: string[] = [];
  let kept = 0;
  for (let round = 0; round < 1_500 && !lostFiles.length; round++) {
    const keeps = [0, 1, 2, 3].map((n) =>
      images.keep(`slack:C${round}-${n}`, `${round}.00000${n}`, 1, "png", Buffer.from("png")).then(
        () => kept++,
        (err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") return;
          const depth = path.relative(store, err.path ?? "").split(path.sep).length;
          lostFiles.push(`${err.syscall} failed ${depth} level(s) below the store`);
        },
      ),
    );
    await Promise.all([...keeps, images.forgetOld()]);
    // The store stays small, so a clean-up stays as short as the keeping.
    for (const name of readdirSync(store)) {
      if (name !== staying) rmSync(path.join(store, name), { recursive: true, force: true });
    }
  }
  assert.deepEqual(lostFiles, [], `after ${kept} files were kept, one was not`);
});

// ── N1. A message that takes a waiting retry for its own is told nothing while it waits ───────
// The gateway's rule for a retry Paperclip makes of a turn's run is that one more than 90
// seconds away is announced (`waitingNotice`), and a message that waits behind a run gets the
// hourglass at once and a notice after a minute. A message folded into a retry that already
// waits gets neither: it carries the eyes and nothing else until the retry starts, or until its
// day is over ("I lost track of this run … It may have done some of the work", of a run that
// never began). This was so before c2d4fc9 for a retry no turn has on record. The commit sends
// the messages of the other case down the same path: before it they were held with the
// hourglass (and then run twice, which the commit fixes).

async function whatAMessageSentIntoARetryDueInThreeDaysIsTold(
  t: TestContext,
  theRetryIs: "on no turn's record" | "on the given-up turn's record",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  await h.gateway.settled();
  await delay(30);
  if (theRetryIs === "on no turn's record") listOfRunsFails(w);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryOf(w, idOf(1), RETRY, 3 * 86_400_000);
  await h.tick(3);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  const postsBefore = w.posts().length;

  listOfRunsFails(w);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  await delay(100);
  // Ten minutes of the follower's rounds.
  for (let round = 0; round < 10; round++) await h.pass(60);
  await delay(30);
  assert.ok(!h.ended(), "the newer message still waits");
  return {
    hourglass: w.marks().get(at(2))?.has("hourglass_flowing_sand") ?? false,
    notices: w.posts().slice(postsBefore).length,
  };
}

for (const theRetryIs of ["on no turn's record", "on the given-up turn's record"] as const) {
  test(`N1 (the retry is ${theRetryIs}): a message sent into a retry that is due in three days shows within minutes that it waits`, async (t) => {
    const told = await whatAMessageSentIntoARetryDueInThreeDaysIsTold(t, theRetryIs);
    assert.ok(
      told.hourglass || told.notices > 0,
      "the newer message carries no hourglass and was told nothing",
    );
  });
}

// ── T. What this review tried to break, and could not ─────────────────────────────────────────

/** Paperclip takes a request to stop a run: the run ends cancelled. */
const paperclipStopsWhatItIsAskedTo = (w: World) => {
  w.state.cancel = (runId) => {
    const run = w.runs.get(runId);
    if (!run) return Response.json({ error: "no run" }, { status: 404 });
    w.stop(runId);
    return Response.json(runJson(run));
  };
};

/** The older message's turn was given up after its day, with Paperclip's waiting retry on its record. */
async function aGivenUpTurnHasAWaitingRetryOnRecord(t: TestContext, w: World) {
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  const retry = retryOf(w, idOf(1), RETRY, 3 * 86_400_000);
  await h.tick(3);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(h.turns()[0]?.run_id, RETRY);
  // The retry was made a day ago.
  retry.createdAt = new Date(Date.now() - 86_400_000).toISOString();
  return h;
}

test("T1 (a message takes the waiting retry of a given-up turn, the worker is restarted, and someone else writes): the next worker follows the retry and posts its reply once, the other message waits behind it and gets a run of its own, and nothing is asked to stop", async (t) => {
  const w = world(t);
  const before = await aGivenUpTurnHasAWaitingRetryOnRecord(t, w);
  listOfRunsFails(w);
  before.say(at(2), NEWER).catch(() => {});
  await until(() => before.turns()[1]?.status === "following", "the newer turn follows the retry");
  assert.equal(before.turns()[1]?.run_id, RETRY);
  await before.gateway.settled();
  await before.gateway.stop(0);

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 3 ? "The plan is ready." : undefined);
  await after.say(at(3), ASIDE, "UFRIEND1");
  await after.gateway.settled();
  assert.equal(after.turns()[2]?.failure_kind, "run_ahead", "the other message waits");
  assert.equal(w.sends.length, 2, "nothing is sent while the retry waits");
  takeUp(w, RETRY);
  w.finish(RETRY, "I have not sent it.");
  await after.follow(() => after.ended());
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(after),
      runs: after.turns().map((turn) => turn.run_id),
      given: given(w),
      sentIntoARun: w.sends.map((sent) => sent.merged),
      runsThatActedOnTheNewerMessage: actedOnTheNewer(w),
      askedToStop: w.cancels,
      answers: w.replies().filter((text) => !text.startsWith(":warning:")),
    },
    {
      turns: ["failed", "done", "done"],
      runs: [RETRY, RETRY, idOf(2)],
      given: ["older", "newer", "aside"],
      sentIntoARun: [false, true, false],
      runsThatActedOnTheNewerMessage: 1,
      askedToStop: [],
      answers: ["I have not sent it.", "The plan is ready."],
    },
  );
});

test("T2 (the worker is stopped while it asks Paperclip how the retry of a given-up turn stands, and that answer comes after its database is closed): the retry is not on the message's record, the next worker has the retry stopped as one nobody follows, and the message is answered once by a run of its own", async (t) => {
  const w = world(t);
  const before = await aGivenUpTurnHasAWaitingRetryOnRecord(t, w);
  listOfRunsFails(w);
  const api = apiOf(before);
  const read = api.getRun.bind(api);
  let reading = false;
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  api.getRun = async (id: string) => {
    if (id === RETRY && w.sends.some((sent) => sent.merged)) {
      reading = true;
      await answered;
    }
    return read(id);
  };
  before.say(at(2), NEWER).catch(() => {});
  await until(() => reading, "the gateway asks how the run Paperclip answered with stands");
  await before.gateway.stop(30);
  answer();
  await delay(50);

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  assert.deepEqual(
    after.query("SELECT status, run_id FROM active_turns ORDER BY rowid")[1],
    { status: "running", run_id: null },
    "the stopped worker left the newer turn without a run",
  );
  w.state.apiDown = () => 0;
  paperclipStopsWhatItIsAskedTo(w);
  w.state.answer = (n) => (n >= 3 ? "I have not sent it, said a run of its own." : undefined);
  after.gateway.start();
  await after.live(() => after.ended());
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(after),
      askedToStop: w.cancels,
      theRetry: [w.runs.get(RETRY)?.status, w.runs.get(RETRY)?.read ?? null],
      runsThatActedOnTheNewerMessage: actedOnTheNewer(w),
      answers: w.replies().filter((text) => !text.startsWith(":warning:")),
    },
    {
      turns: ["failed", "done"],
      askedToStop: [RETRY],
      theRetry: ["cancelled", null],
      runsThatActedOnTheNewerMessage: 1,
      answers: ["I have not sent it, said a run of its own."],
    },
  );
});

test("T3 (the owner writes again while a message follows the waiting retry it took from a given-up turn): the retry is stopped before it starts, one turn answers both messages, and the agent acts on each once", async (t) => {
  const w = world(t);
  const h = await aGivenUpTurnHasAWaitingRetryOnRecord(t, w);
  listOfRunsFails(w);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => h.turns()[1]?.status === "following", "the newer turn follows the retry");
  await h.gateway.settled();
  paperclipStopsWhatItIsAskedTo(w);
  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 3 ? "Ana has it, and nobody else." : undefined);
  await h.say(at(3), NEWEST);
  await h.follow(() => h.ended());
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(h),
      askedToStop: w.cancels,
      theRetry: [w.runs.get(RETRY)?.status, w.runs.get(RETRY)?.read ?? null],
      given: given(w),
      runsThatActedOnTheNewerMessage: actedOnTheNewer(w),
      answers: w.replies().filter((text) => !text.startsWith(":warning:")),
    },
    {
      turns: ["failed", "redirected", "done"],
      askedToStop: [RETRY],
      theRetry: ["cancelled", null],
      given: ["older", "newer", "newer+newest"],
      runsThatActedOnTheNewerMessage: 1,
      answers: ["Ana has it, and nobody else."],
    },
  );
});

test("T4 (file names whose two-unit character sits on, before and after each cut: at 119 of the line, and at 2,000 of the name before its spaces are folded): the prompt names the file and holds no half character", async (t) => {
  const page = "\u{1F4C4}";
  const names = [
    ...[116, 117, 118, 119, 120].map((n) => `${"r".repeat(n)}${page} final.pdf`),
    // 2,000 units of which the first 1,900 fold into nothing, so the first cut decides.
    ...[97, 98, 99].map((n) => `${" ".repeat(1_900)}${"x".repeat(n)}${page}${"y".repeat(40)}`),
    // A name that is one lone half, and one that ends in one.
    "\uD83D",
    `report\uD83D`,
  ];
  for (const name of names) {
    const w = world(t);
    const h = worker(t, w);
    w.state.answer = () => "It is too large for me to read.";
    await h.sayIn("CISSUE", at(1), "read this", OWNER, {
      subtype: "file_share",
      files: [
        {
          id: "F0REPORT1",
          name,
          mimetype: "application/pdf",
          size: 30 * 1024 * 1024,
          url_private_download:
            "https://files.slack.com/files-pri/TTEST-F0REPORT1/download/report.pdf",
        },
      ],
    });
    await h.live(() => h.ended());
    const prompt = w.sends[0]?.prompt ?? "";
    const line = prompt.split("\n").find((one) => one.includes(": it is 30.0 MB, more than"));
    assert.ok(line, `the file is named with the reason (${JSON.stringify(name.slice(-12))})`);
    assert.ok(prompt.isWellFormed(), `a half character in the prompt (${name.length} units)`);
    assert.ok(line.length <= 300, `the line is ${line.length} units long`);
    await h.gateway.stop(0);
  }
});

test("T5 (4,000 made-up file names, and names of a million units built to cost time: of one ligature that becomes 18 letters, of dots, of separators, of an extension after a long run): each becomes a name that is not empty, not hidden, of one segment, of whole characters, at most 200 bytes, and that the store reads back as a kept file, in under a quarter of a second", () => {
  // Not asserted: that a safe name stays as it is when made safe again. A name cut at its 80th character
  // can end in "_" (16 of these 4,000 do), which a second pass strips. The same before the commit.
  const PIECES = [
    "..",
    "/",
    "\\",
    ".",
    "\0",
    "\n",
    " ",
    "‮",
    "／",
    "＼",
    "．",
    "․",
    "‥",
    "~",
    "$(id)",
    ";",
    "*",
    "-",
    "_",
    "a",
    "Z",
    "9",
    "é",
    "\u{1F4C4}",
    "\uD83D",
    "\uDCC4",
    "ﷺ",
    ".pdf",
    ".tar.gz",
    "file-1-",
    "image-1.png",
    ":",
    "\u{20000}",
    "x".repeat(90),
    "\u{20000}".repeat(50),
    "ﷺ".repeat(40),
    ".".repeat(30),
  ];
  let seed = 11;
  const next = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  const made = (pieces: number): string =>
    Array.from({ length: 1 + next(pieces) }, () => PIECES[next(PIECES.length)] ?? "").join("");
  const slow = [
    `${"ﷺ".repeat(1_000_000)}.pdf`,
    ".".repeat(1_000_000),
    "a/".repeat(500_000),
    `${"a.".repeat(500_000)}pdf`,
    `${"\u{1F4C4}".repeat(500_000)}.docx`,
    `${"_".repeat(1_000_000)}report.pdf`,
    "\uD83D".repeat(1_000_000),
  ];
  const wrong: string[] = [];
  const check = (name: string, within?: number): void => {
    const began = performance.now();
    const safe = safeFileName(name);
    const took = performance.now() - began;
    const kept = `file-12-${safe}`;
    const sound =
      safe.length > 0 &&
      !safe.startsWith(".") &&
      !/[/\\\p{C}\p{Z}]/u.test(safe) &&
      safe.isWellFormed() &&
      Buffer.byteLength(safe) <= 200 &&
      Buffer.byteLength(kept) <= 255 &&
      /^file-(\d+)-[^/\\]+$/.test(kept) &&
      (within === undefined || took < within);
    if (!sound)
      wrong.push(JSON.stringify({ name: name.slice(0, 60), safe, took: Math.round(took) }));
  };
  for (let n = 0; n < 4_000; n++) check(made(12));
  // The limit is one a busy machine keeps. Work that grows with the square of the length, as
  // it did before the cut, takes hours for names of this length.
  for (const name of slow) check(name, 5_000);
  assert.deepEqual(wrong, []);
  // A long name keeps the extension at its end. (A name of signs only, like 500,000 emoji before
  // ".docx", becomes "docx" without its dot; the same before the commit.)
  assert.ok(safeFileName(`${"é".repeat(500_000)}.docx`).endsWith(".docx"));
  assert.ok(safeFileName(`${"q".repeat(330)}.pdf`).endsWith(".pdf"));
  assert.ok(safeFileName(`${"a b".repeat(200)}.tar.gz`).endsWith(".gz"));
});

test("T6 (a clean-up over a store that is above its size limit and whose oldest file cannot be removed): it ends, the file that cannot go stays, and the others go, oldest first, until the store is within its limit", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can remove anything");
    return;
  }
  const dataDir = mkdtempSync(path.join(BASE_TMP, "paperclip-review-11-test-"));
  const { chmodSync, statSync, utimesSync, existsSync } = await import("node:fs");
  const images = new SlackImages(dataDir, { maxBytes: 20 });
  const eight = Buffer.from("8 bytes!");
  const kept: string[] = [];
  for (const n of [1, 2, 3, 4]) {
    const file = await images.keep("slack:CISSUE", `100.00000${n}`, 1, "png", eight);
    const then = new Date(Date.now() - (10 - n) * 60_000);
    utimesSync(file, then, then);
    kept.push(file);
  }
  const [stuck, second, third, newest] = kept as [string, string, string, string];
  chmodSync(path.dirname(stuck), 0o500);
  t.after(() => {
    chmodSync(path.dirname(stuck), 0o700);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const began = performance.now();
  await images.forgetOld();
  assert.ok(performance.now() - began < 2_000, "the clean-up ended");
  assert.deepEqual(
    [stuck, second, third, newest].map((file) => existsSync(file)),
    // 32 bytes against a limit of 20: the oldest cannot go, so the next two do.
    [true, false, false, true],
  );
  assert.equal(statSync(stuck).size + statSync(newest).size, 16);
});

test("T7 (addresses that look like Slack's file host: other schemes, ports, hosts that only begin or end like it, credentials, a trailing dot, a host written with a backslash or percent signs): nothing is requested from any place but https://files.slack.com, and the bot's token goes nowhere else", async (t) => {
  const { SlackWebClient } = await import("#slack-client");
  const requested: { url: URL; token: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    requested.push({
      url: new URL(input),
      token: new Headers(init?.headers).get("authorization"),
    });
    return new Response(new Uint8Array(Buffer.from("%PDF-1.7")), {
      headers: { "content-type": "application/pdf" },
    });
  });
  const client = new SlackWebClient("xoxb-test-token");
  const addresses = [
    "blob:https://files.slack.com/files-pri/T0-F0/a.pdf",
    "http://files.slack.com/a.pdf",
    "ftp://files.slack.com/a.pdf",
    "javascript:https://files.slack.com/a.pdf",
    "data:text/plain,https://files.slack.com/a.pdf",
    "file://files.slack.com/etc/passwd",
    "ws://files.slack.com/a.pdf",
    "https://files.slack.com:8443/a.pdf",
    "https://files.slack.com.evil.example/a.pdf",
    "https://evil.example/files.slack.com/a.pdf",
    "https://evil-files.slack.com.example/a.pdf",
    "https://files.slack.com@evil.example/a.pdf",
    "https://evil.example\\@files.slack.com/a.pdf",
    "https://user@files.slack.com/a.pdf",
    "https://:pw@files.slack.com/a.pdf",
    "https://files.slack.com./a.pdf",
    "https://files.slack.com%2eevil.example/a.pdf",
    "https://files.slack.com%00.evil.example/a.pdf",
    "https://evil.example#@files.slack.com/a.pdf",
    "https://evil.example?@files.slack.com/a.pdf",
    "//files.slack.com/a.pdf",
    "files.slack.com/a.pdf",
    "",
    // These do name the host, in other spellings.
    "HTTPS://FILES.SLACK.COM/a.pdf",
    "https://files.slack.com:443/a.pdf",
    "https:\\\\files.slack.com\\a.pdf",
    " https://files.slack.com/a.pdf ",
  ];
  for (const address of addresses) {
    for (const file of [
      { name: "Report.pdf", mimetype: "application/pdf", url_private_download: address },
      { name: "Report.pdf", mimetype: "application/pdf", url_private: address },
      { name: "shot.png", mimetype: "image/png", url_private_download: address },
      { name: "shot.png", mimetype: "image/png", size: 1, thumb_720: address },
    ]) {
      await client.downloadFile(file, 1024).catch(() => null);
      await client.downloadImage(file, 1024).catch(() => null);
    }
  }
  assert.ok(requested.length > 0, "the addresses that name the host were requested");
  assert.deepEqual(
    requested
      .filter(
        ({ url }) =>
          url.protocol !== "https:" ||
          url.hostname !== "files.slack.com" ||
          url.port !== "" ||
          url.username !== "" ||
          url.password !== "",
      )
      .map(({ url }) => url.href),
    [],
  );
});

test("T8 (six messages with a file each, in six conversations, one of them waiting behind a run meanwhile; then two messages that share one Slack file): each message's file is fetched once and kept with its Slack file ID in its own directory, a waiting message does not fetch again, and the second message sharing the file fetches it for itself", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  slackHandsOut(w, "the report");
  w.state.answer = () => "Read.";
  const AHEAD = idOf(500);
  w.add({
    id: AHEAD,
    status: "running",
    prompt: "another task",
    taskKey: `plugin:${PLUGIN_ID}:session:slack:CWAITS:top`,
  });
  /** The names in the directory of the message at `n`, in whichever conversation it is. */
  const directoryOf = (n: number): string[] => {
    const store = path.join(h.dataDir, "slack-images");
    for (const conversation of readdirSync(store)) {
      const dir = path.join(store, conversation, at(n));
      try {
        return readdirSync(dir).sort();
      } catch {
        // Not in this conversation.
      }
    }
    return [];
  };
  await h.sayIn("CWAITS", at(1), "read this", OWNER, { subtype: "file_share", files: [report()] });
  await h.gateway.settled();
  assert.equal(h.turns()[0]?.failure_kind, "run_ahead");
  assert.equal(w.downloads.length, 1, "the waiting message fetched its file at its first look");
  for (const n of [2, 3, 4, 5, 6]) {
    await h.sayIn(`CROOM${n}`, at(n), "read this", OWNER, {
      subtype: "file_share",
      files: [report()],
    });
    await h.live(() => h.turns().filter((turn) => turn.status === "done").length === n - 1);
    assert.equal(w.downloads.length, n, `each message fetched its file once, after ${n} messages`);
  }
  w.finish(AHEAD, "The other task is done.");
  await h.live(() => h.ended());
  assert.equal(w.downloads.length, 6, "the message that waited did not fetch its file again");
  for (const n of [1, 2, 3, 4, 5, 6]) {
    // The Slack file's ID is in the name of the copy: that is all the directory remembers.
    assert.deepEqual(directoryOf(n), ["file-1.F0REPORT1-Report.pdf"], `message ${n}'s directory`);
  }
  // The same Slack file again, in a second message of one of the conversations.
  await h.sayIn("CROOM2", at(7), "and once more", OWNER, {
    subtype: "file_share",
    files: [report()],
  });
  await h.live(() => h.ended());
  assert.equal(w.downloads.length, 7, "the second message fetched its own copy");
  assert.deepEqual(directoryOf(7), ["file-1.F0REPORT1-Report.pdf"]);
  const prompt = w.sends.at(-1)?.prompt ?? "";
  const own = /^\/\S+\/slack-images\/\S+\/file-1\.F0REPORT1-Report\.pdf$/m.exec(prompt)?.[0] ?? "";
  assert.ok(own.includes(`/${at(7)}/`), `its own file is in its own directory: ${own}`);
  assert.ok(readFileSync(own).equals(REPORT));
  // The earlier message's copy is the same Slack file, which this turn hands over as its own:
  // it is not named a second time as an earlier one (the fourteenth reading's J1; before that,
  // this test expected it listed).
  assert.ok(
    !prompt.includes(`/${at(2)}/file-1.F0REPORT1-Report.pdf`),
    "the earlier message's copy of the same Slack file is not named a second time",
  );
});
