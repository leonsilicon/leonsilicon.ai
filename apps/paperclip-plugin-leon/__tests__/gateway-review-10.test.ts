/**
 * A tenth outside review, of 2026-12-09, of the gateway at commit 56b7334 (the range from df5a8cc
 * in this package): a message sent without Paperclip's list of runs that Paperclip folded into a
 * run already at work is given up at once (`missedBy`), a turn whose run Paperclip does not
 * report on is told so once (`tellOfSilence`), a followed turn's retry is stopped for the owner's
 * waiting message (`stoppingFor`), a retry is never the run a message started (`findStartedRun`),
 * a conversation's images are kept (`SlackImages`), the parts of a reply the owner's DM has
 * taken are on record (`tellOwner`), and the files of a message that are not images are fetched,
 * kept and handed to the agent (`downloadFile`, `keepFile`, `nameInLine`).
 *
 * Sections R and F hold sequences in which the gateway does not do what its README or its own
 * comments say. Each has a control that passes and a test whose title states what should hold
 * and which fails on this code. Sections H and I hold what the review tried to break and could
 * not: those tests pass.
 *
 * The harness is the one of gateway-review-9.test.ts. Its stand-in for Paperclip is changed in
 * three places, to what Paperclip's server does (heartbeat/queue.ts, run-preparation.ts and
 * retries.ts, as read on the production host):
 *   - a message folded into a run is merged over the run's stored context, also when the run is
 *     at work (`prompt`), and what the run's process acts on is what the context held when the
 *     run was taken up (`read`);
 *   - a retry is made of the failed run's stored context, so it carries the newest message that
 *     was folded into that run, with a wake reason of its own, and it waits (`scheduled_retry`,
 *     no `startedAt`) until Paperclip takes it up (`takeUp`);
 *   - a message is folded into the conversation's queued run first, else its scheduled retry,
 *     else its running run.
 * Its stand-in for Slack counts the downloads from files.slack.com, and a test can answer them.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-10-test-"));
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
const listOfRunsAnswers = (w: World) => {
  w.state.apiDown = () => 0;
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

/** The run's process is lost, and Paperclip retries it. */
function retried(w: World, failed: string, retry: string): FakeRun {
  lost(w, failed);
  return retryOf(w, failed, retry);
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

// ── R1. A message folded into a waiting run that a given-up turn still names is held, and ─────
// sent again after that run has acted on it ────────────────────────────────────────────────────
// `sendAndAwaitRun` asks first whether the run Paperclip answered with is on record as another
// turn's (`runOfAnotherTurn`), and that asks for any row, also one of a turn that has ended. A
// turn given up at the end of its day while Paperclip's retry still waits (a usage limit that
// lasts longer than a day) keeps that retry as its `run_id`. A message sent without the list is
// folded into the retry, which will act on it when it is taken up: by the rule of this commit
// it is the message's own run from there. It is held as behind another turn's run instead, and
// sent again when the retry has ended, so the agent acts on it twice and the first reply reaches
// no one.

/**
 * The older message's run hit a usage limit, and Paperclip's retry of it waits for three days.
 * The older message's turn was given up at the end of its day, with the retry on its record or
 * (the list of runs could not be read) without. Then the owner writes again, the message is sent
 * without the list, and the limit ends.
 */
async function aMessageIsSentIntoARetryThatWaits(
  t: TestContext,
  theRetryIs: "on no turn's record" | "on the given-up turn's record",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  if (theRetryIs === "on no turn's record") listOfRunsFails(w);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryOf(w, idOf(1), RETRY, 3 * 86_400_000);
  await h.tick(3);
  // A day and an hour on, the older message's turn is given up.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(
    h.turns()[0]?.run_id,
    theRetryIs === "on no turn's record" ? idOf(1) : RETRY,
    "what the given-up turn has on record",
  );

  // The owner writes again, and the message is sent without the list.
  listOfRunsFails(w);
  w.state.answer = (n) => (n >= 2 ? "I have not sent it, said a second run." : undefined);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  await delay(80);
  assert.ok(w.runs.get(RETRY)?.prompt.includes(NEWER), "the retry holds the newer message");
  const tookTheRetryForItsOwn = h.turns()[1]?.run_id === RETRY;

  // The limit is over: Paperclip takes the retry up, and it does what the newer message says.
  takeUp(w, RETRY);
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

test("R1 control: a message sent without the list into a retry that waits and that no turn has on record is the retry's from there, and the agent acts on it once", async (t) => {
  assert.deepEqual(
    await aMessageIsSentIntoARetryThatWaits(t, "on no turn's record"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

test("R1: the same when the turn that was given up a day ago still has the retry on its record", async (t) => {
  assert.deepEqual(
    await aMessageIsSentIntoARetryThatWaits(t, "on the given-up turn's record"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

// ── R2. A turn that is sent again takes its own run, made by its first send, for one that ─────
// missed the message ───────────────────────────────────────────────────────────────────────────
// `missedBy` takes a run for "made for this message" only when it was made within a second of
// THIS send. A turn is sent again after an error nobody has classified (`UNCLASSIFIED_RESENDS`),
// each time after a look for a run that came of the earlier try. With the list unreadable that
// look finds nothing, the message is sent again, Paperclip folds it into the run the first send
// started, which is at work on this very message, and the turn is given up: "I lost track of
// this run", and the run's reply, the answer to the message, is never posted. 494baec went by
// when the turn began and took that run for the turn's. The fix that shipped is that the message
// waits for the list (it is not sent again while the list cannot be read, then the run the first
// send made is found and followed), not an exemption in `missedBy`.

/**
 * Paperclip starts the run for a message and then fails the request (a statement after the run
 * was made is refused). A minute later the message is sent again.
 */
async function aSendFailsAfterItsRunWasMade(
  t: TestContext,
  list: "can be read" | "cannot be read at first",
) {
  const w = world(t);
  if (list === "cannot be read at first") listOfRunsFails(w);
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
  const run = w.runs.get(idOf(1));
  assert.ok(run);
  run.createdAt = new Date(Date.now() - 60_000).toISOString();
  run.startedAt = run.createdAt;
  h.rewrite("UPDATE active_turns SET started_at = started_at - 60");
  if (list === "cannot be read at first") {
    // Several rounds of the follower with the list failing: the message is not sent again.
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
  w.finish(idOf(1), "The draft went to the whole team.");
  await h.follow(() => h.ended());
  await delay(50);
  return {
    turn: statuses(h)[0],
    runs: w.runs.size,
    toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    answers: w.replies().filter((text) => !text.startsWith(":warning:")),
  };
}

const THE_FIRST_RUN_ANSWERS = {
  turn: "done",
  runs: 1,
  toldItLostTrack: 0,
  answers: ["The draft went to the whole team."],
};

test("R2 control: a send that failed after Paperclip made its run finds that run in the list, follows it and posts its reply", async (t) => {
  assert.deepEqual(await aSendFailsAfterItsRunWasMade(t, "can be read"), THE_FIRST_RUN_ANSWERS);
});

test("R2: the same when the list cannot be read at first: the message is not sent again, and once the list can be read the first run is found and followed, and its reply is posted once", async (t) => {
  assert.deepEqual(
    await aSendFailsAfterItsRunWasMade(t, "cannot be read at first"),
    THE_FIRST_RUN_ANSWERS,
  );
});

// ── F1. A message that waits behind a run fetches its attachments again at every look ─────────
// A turn's attachments are fetched while its prompt is put together, and only then does the turn
// look for a run of its conversation that is still going (`runAhead`). A message that waits
// behind such a run is taken up every 15 seconds (`RUN_AHEAD_CHECK_SECONDS`), for up to two
// hours, and each look puts the whole prompt together again: every attachment is downloaded
// from Slack and written again (up to 20 MB of images and 25 MB of other files), the whole store
// is walked (`forgetOld`), and then the look turns out to have been for nothing. The agent is
// given what the LAST look fetched. When Slack does not hand the file out that one time (it
// limits how often it does, or does not answer), the agent is told the file could not be
// loaded, while the copy the first look kept lies in the turn's own directory, which `earlier`
// leaves out. Images have behaved so since they were first fetched; 7d4b5c7 adds the files.

const REPORT = Buffer.from("%PDF-1.7 the quarterly report");
const report = (over: Record<string, unknown> = {}) => ({
  id: "F0REPORT1",
  name: "Report.pdf",
  mimetype: "application/pdf",
  size: REPORT.length,
  url_private_download: "https://files.slack.com/files-pri/TTEST-F0REPORT1/download/report.pdf",
  ...over,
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
 * The owner sends a report. Either nothing is going in the conversation, or a run is at work in
 * it that the message has to wait for: three looks find it still at work, then it ends, and at
 * that moment Slack hands out no more files.
 */
async function aMessageWithAReportIsSent(
  t: TestContext,
  when: "nothing is going" | "a run of the conversation is at work",
) {
  const w = world(t);
  const h = worker(t, w);
  slackHandsOut(w, "the report");
  w.state.answer = () => "The launch is on Friday.";
  const AHEAD = idOf(500);
  if (when !== "nothing is going") w.add({ id: AHEAD, status: "running", prompt: "another task" });
  await h.sayIn("CISSUE", at(1), "summarise the attached report", OWNER, {
    subtype: "file_share",
    files: [report()],
  });
  await h.gateway.settled();
  if (when !== "nothing is going") {
    assert.deepEqual(statuses(h), ["queued"]);
    assert.equal(h.turns()[0]?.failure_kind, "run_ahead", "the message waits behind the run");
    for (let look = 0; look < 3; look++) {
      await h.pass();
      assert.deepEqual(statuses(h), ["queued"]);
    }
    assert.equal(w.sends.length, 0, "nothing is sent while the run is at work");
    slackHandsOut(w, "nothing more for now");
    w.finish(AHEAD, "The other task is done.");
  }
  await h.live(() => h.ended());
  await delay(30);
  return {
    fetchedFromSlack: w.downloads.length,
    given: w.sends.map(({ prompt }) => givenOfTheReport(prompt)),
    answers: w.replies(),
  };
}

const THE_REPORT_IS_FETCHED_ONCE_AND_GIVEN = {
  fetchedFromSlack: 1,
  given: ["a path that holds it"],
  answers: ["The launch is on Friday."],
};

test("F1 control: a message with a report, sent at once, fetches the report from Slack once and gives the agent the path that holds it", async (t) => {
  assert.deepEqual(
    await aMessageWithAReportIsSent(t, "nothing is going"),
    THE_REPORT_IS_FETCHED_ONCE_AND_GIVEN,
  );
});

test("F1: the same when the message first waits behind a run of its conversation: the report is not fetched again at every look, and the copy that was kept is what the agent is given", async (t) => {
  assert.deepEqual(
    await aMessageWithAReportIsSent(t, "a run of the conversation is at work"),
    THE_REPORT_IS_FETCHED_ONCE_AND_GIVEN,
  );
});

// ── F2. A file's name, cut for the prompt, can end in half a character ────────────────────────
// `nameInLine` turns every control character of a name into a space, and then cuts the line at
// 119 UTF-16 units. A character outside the basic plane (an emoji, a rarer Han character) takes
// two units, and a cut between them leaves a lone surrogate in the prompt: a character of the
// very class (`\p{C}`) the function keeps out. `longPrompt` cuts a long prompt the same way.
// Whether it matters is Paperclip's to say, and this file cannot show it: a lone surrogate is no
// valid UTF-8, and PostgreSQL refuses one in a `jsonb` value, which is where a run's context,
// and the message in it, is kept.

/** How many lone surrogates the prompt of a message holds whose file is too large to load. */
async function halfCharactersInThePromptOf(t: TestContext, name: string) {
  const w = world(t);
  const h = worker(t, w);
  w.state.answer = () => "It is too large for me to read.";
  await h.sayIn("CISSUE", at(1), "read this", OWNER, {
    subtype: "file_share",
    files: [report({ name, size: 30 * 1024 * 1024 })],
  });
  await h.live(() => h.ended());
  const prompt = w.sends[0]?.prompt ?? "";
  assert.ok(prompt.includes(": it is 30.0 MB, more than"), "the file is named with the reason");
  assert.equal(w.downloads.length, 0, "a file that large is not fetched");
  return Array.from(prompt).filter((character) => /^\p{Cs}$/u.test(character)).length;
}

test("F2 control: a long file name with an emoji that ends before the cut is whole in the prompt", async (t) => {
  assert.equal(await halfCharactersInThePromptOf(t, `${"r".repeat(117)}\u{1F4C4} final.pdf`), 0);
});

test("F2: the same with the emoji one character on, where the cut falls: the prompt holds no half character", async (t) => {
  assert.equal(await halfCharactersInThePromptOf(t, `${"r".repeat(118)}\u{1F4C4} final.pdf`), 0);
});

// ── F3. Making a long file name safe holds the worker's one thread ────────────────────────────
// `safeFileName` shortens a name one character at a time, and joins all that is left of it each
// time to measure it: the square of the name's length. It runs on the event loop, so for that
// long nothing else of the gateway runs. A name as long as this needs Slack to pass one on, which
// this review could not check; cutting the name before the loop costs nothing either way.

test("F3: a file name of 20,000 characters is made safe in a quarter of a second", () => {
  const name = `${"a".repeat(20_000)}.pdf`;
  const began = performance.now();
  const safe = safeFileName(name);
  const took = performance.now() - began;
  assert.equal(safe, `${"a".repeat(76)}.pdf`);
  assert.ok(took < 250, `it took ${Math.round(took)} ms, with nothing else running meanwhile`);
});

// ── H. What the review tried to break, and could not ──────────────────────────────────────────

test("H1 (a message sent without the list into a run at work that no turn has; that run then fails and Paperclip's retry of it, which carries the message, acts on it): the message is given up once, the gateway sends it no second time and stops nothing, and the next message waits behind the retry and gets a run of its own", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  // The older message's run fails, its retry is taken up and works, and the list cannot be read
  // for the rest of the older turn's day.
  listOfRunsFails(w);
  retried(w, idOf(1), RETRY).createdAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  takeUp(w, RETRY).startedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await h.tick(2);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);

  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.status === "failed", "the newer message's turn is given up");
  await h.gateway.settled();
  assert.equal(h.turns()[1]?.failure_kind, "outcome_unknown");
  assert.equal(w.posts().filter((text) => text === MISSED_NOTICE).length, 1);
  assert.ok(w.runs.get(RETRY)?.prompt.includes(NEWER), "the run's record holds the newer message");

  // The run at work fails. Paperclip's retry of it carries the newer message, and acts on it.
  const second = retried(w, RETRY, idOf(902));
  assert.ok(second.prompt.includes(NEWER));
  takeUp(w, second.id);
  w.state.apiDown = () => 0;
  for (let look = 0; look < 8; look++) await h.tick(1);
  assert.equal(w.sends.length, 2, "the given-up message is not sent again");

  // The owner writes again: held behind the retry, then answered by a run of its own.
  w.state.answer = (n) => (n >= 3 ? "Ana has it." : undefined);
  await h.say(at(3), NEWEST);
  await until(() => h.turns()[2]?.failure_kind === "run_ahead", "the next message waits");
  await h.gateway.settled();
  assert.equal(w.sends.length, 2, "nothing is sent while the retry works");
  w.finish(second.id, "I have not sent it.");
  await h.follow(() => h.ended());
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(h),
      askedToStop: w.cancels,
      runsThatActedOnTheNewerMessage: actedOnTheNewer(w),
      given: given(w),
      answers: w.replies().filter((text) => !text.startsWith(":warning:")),
      toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    },
    {
      turns: ["failed", "failed", "done"],
      askedToStop: [],
      runsThatActedOnTheNewerMessage: 1,
      given: ["older", "newer", "newest"],
      answers: ["Ana has it."],
      toldItLostTrack: 1,
    },
  );
});

// ── I. The kept files: what the review tried to break, and could not ──────────────────────────

test("I1 (600 made-up file names, message times and conversation keys, of pieces that mean something to a file system, a shell or Unicode): every file is kept two levels below the store, in its own conversation's directory, under a name of one plain segment of at most 255 bytes, and no other conversation is told of it", async (t) => {
  const dataDir = mkdtempSync(path.join(BASE_TMP, "paperclip-review-10-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const images = new SlackImages(dataDir);
  const store = path.join(dataDir, "slack-images");
  const PIECES = [
    "..",
    "/",
    "\\",
    ".",
    "\0",
    "\n",
    "\r\n",
    " ",
    "‮",
    "／",
    "＼",
    "．",
    "․",
    "‥",
    "∕",
    "~",
    "$(reboot)",
    "`id`",
    ";",
    "|",
    "*",
    "?",
    " ",
    "-",
    "_",
    "a",
    "Z",
    "9",
    "é",
    "é",
    "\u{1F4C4}",
    "\uD83D",
    "\uDCC4",
    "ﷺ",
    "con",
    ".pdf",
    ".tar.gz",
    "%2e%2e%2f",
    "file-1-",
    "image-1.png",
    ":",
    "\t",
    "1765300000.000100",
    "x".repeat(90),
  ];
  let seed = 10;
  const next = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  const made = (pieces: number): string =>
    Array.from({ length: 1 + next(pieces) }, () => PIECES[next(PIECES.length)] ?? "").join("");
  const conversationOf = (convKey: string): string =>
    createHash("sha256").update(convKey).digest("hex").slice(0, 32);

  const wrong: string[] = [];
  const conversations = new Set<string>();
  for (let n = 0; n < 600; n++) {
    const convKey = n % 3 ? made(4) : "CISSUE:top";
    const ts = made(3);
    const name = made(8);
    const bytes = Buffer.from(`file ${n}`);
    const kept =
      n % 5
        ? await images.keepFile(convKey, ts, 1 + next(3), name, bytes)
        : await images.keep(convKey, ts, 1 + next(3), name, bytes);
    conversations.add(convKey);
    const [conversation, turn, base, ...deeper] = path.relative(store, kept).split(path.sep);
    const plain = (segment: string | undefined): boolean =>
      segment !== undefined &&
      segment !== "." &&
      segment !== ".." &&
      segment.length > 0 &&
      Buffer.byteLength(segment) <= 255 &&
      !/[\p{C}\p{Z}/\\]/u.test(segment);
    if (
      !kept.startsWith(store + path.sep) ||
      deeper.length > 0 ||
      conversation !== conversationOf(convKey) ||
      !plain(turn) ||
      !plain(base) ||
      !/^(file|image)-[123][-.]/.test(base ?? "") ||
      !readFileSync(kept).equals(bytes)
    ) {
      wrong.push(JSON.stringify({ convKey, ts, name, kept }));
    }
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(readdirSync(dataDir), ["slack-images"], "nothing was written beside the store");

  // Each conversation is told of its own directory only, and one that kept nothing of nothing.
  for (const convKey of conversations) {
    const told = await images.earlier(convKey, "0");
    assert.ok(told.length > 0 && told.length <= 12, `${told.length} listed`);
    const own = path.join(store, conversationOf(convKey)) + path.sep;
    assert.deepEqual(
      told.filter((kept) => !kept.path.startsWith(own)),
      [],
    );
  }
  assert.deepEqual(await images.earlier("CISSUE:1765300000.000100", "0"), []);
});
