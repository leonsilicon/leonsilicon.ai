/**
 * An outside review of commits e7e6823..a615ec1 ("look for a run before sending again", "fewer
 * rules where a message meets a run, and kept files named by Slack's ID", "may have acted only
 * while the list is unread").
 *
 * The harness (the fake Paperclip and Slack, `world`, `worker` and their helpers) is that of
 * `gateway-review-12.test.ts`, copied as it stands.
 *
 * Each test whose name has no "control" or "held" in it is a sequence that goes wrong, and
 * fails. The "control" beside it is the same sequence without the one step that breaks it, and
 * passes. A test named "held" is something that was tried and could not be broken: it passes.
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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-13-test-"));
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

// ── U1. The LAST send that Paperclip answers with an unclassified error is not looked for ─────
// The change's premise (README, "An error nobody has classified"): such an error can come after
// Paperclip made the run, so the request stays on record and the run is looked for. That holds
// for a send that may be followed by another (`attempt < UNCLASSIFIED_RESENDS`: `queueTurn`, and
// the look in `findOrResend`). The send that is the last one allowed goes to `failTurn` at once
// (`executePaperclipTurn`'s catch, slack-gateway.ts:3546-3553): the request is taken off the
// record, nothing looks for a run, and the owner reads ":x: I gave up on this message after
// retrying … Send it again when you want me to try once more." The run Paperclip made is at
// work on the message; its reply is never posted; and the owner is asked to have the agent do
// it a second time. The count of sends is shared with refusals (`attempts`), so after three
// refusals of any kind a single unclassified error is the last send.

type Before = "failed with the same error before any run" | "were refused: the wakeup was skipped";

async function paperclipMakesTheRunAndAnswersWithAnError(
  t: TestContext,
  onSend: number,
  theSendsBefore: Before,
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const { send, replace } = sendOf(h);
  let asked = 0;
  replace((async (...args: Parameters<Send>) => {
    const n = ++asked;
    if (n < onSend) {
      throw new Error(
        theSendsBefore === "were refused: the wakeup was skipped"
          ? "Agent wakeup was skipped"
          : DB_ERROR,
      );
    }
    const sent = await send(...args);
    // The run is made, and then the request is answered with an error.
    if (n === onSend) throw new Error(DB_ERROR);
    return sent;
  }) as Send);

  await h.say(at(1), OLDER);
  // The follower's rounds, five minutes apart: every wait the gateway set is over by the next.
  for (let round = 0; round < 12 && asked < onSend; round++) {
    await h.pass(301);
    await delay(10);
  }
  await h.gateway.settled();
  assert.equal(asked, onSend, `Paperclip was asked ${onSend} time(s)`);
  assert.equal(actedOnTheOlder(w), 1, "Paperclip made the run, and it acts on the message");
  for (let round = 0; round < 3; round++) {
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
    timesAsked: asked,
    runsThatActedOnTheMessage: actedOnTheOlder(w),
    answered: said.includes(ANSWER),
    toldThatTheAgentMayHaveActed: said.some((text) => text.includes(MAY_HAVE_ACTED)),
    toldToSendItAgain: said.filter((text) => text.includes("Send it again")),
  };
}

const THE_RUN_IS_FOUND_AND_ITS_REPLY_POSTED = {
  turn: "done",
  runsThatActedOnTheMessage: 1,
  answered: true,
  toldThatTheAgentMayHaveActed: false,
  toldToSendItAgain: [],
};

for (const theSendsBefore of [
  "failed with the same error before any run",
  "were refused: the wakeup was skipped",
] as const) {
  test(`U1 control (the sends before ${theSendsBefore}): Paperclip makes the run on the THIRD send and answers it with an unclassified error: the run is found and its reply posted`, async (t) => {
    assert.deepEqual(await paperclipMakesTheRunAndAnswersWithAnError(t, 3, theSendsBefore), {
      ...THE_RUN_IS_FOUND_AND_ITS_REPLY_POSTED,
      timesAsked: 3,
    });
  });

  test(`U1 (the sends before ${theSendsBefore}): the same on the FOURTH send, the last one allowed: the run is found and its reply posted, or the owner is told the agent may have acted; the owner is not told to send the message again`, async (t) => {
    const outcome = await paperclipMakesTheRunAndAnswersWithAnError(t, 4, theSendsBefore);
    assert.deepEqual(
      {
        runsThatActedOnTheMessage: outcome.runsThatActedOnTheMessage,
        answeredOrToldThatTheAgentMayHaveActed:
          outcome.answered || outcome.toldThatTheAgentMayHaveActed,
        toldToSendItAgain: outcome.toldToSendItAgain,
      },
      {
        runsThatActedOnTheMessage: 1,
        answeredOrToldThatTheAgentMayHaveActed: true,
        toldToSendItAgain: [],
      },
    );
  });
}

// ── H1. A message held behind a run that Paperclip folded it into is acted on twice ──────────
// A message sent without the list that Paperclip folds into a run already at work is "missed".
// When no turn has that run, the gateway gives the message up and says so, for the reason the
// README gives: the run keeps the message, Paperclip tries a run that fails again from that
// record, and sending the message again "could have the agent act on it twice". When the run is
// on the record of a turn that has ENDED (given up after its day while the run went on), the
// same answer is taken the other way (slack-gateway.ts:3745): `RunAheadError`, the message is
// held and sent again when the run has ended. The run then fails, Paperclip's retry of it
// carries the newer message and acts on it, nobody follows that retry (its reply is never
// posted), and when it has ended the gateway sends the message again: a second run acts on it.

type RunOn = "the record of a turn that was given up" | "no turn's record";

async function aMessageIsFoldedIntoARunAtWorkThatFailsAndIsRetried(
  t: TestContext,
  theRunIsOn: RunOn,
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  let atWorkId = idOf(500);
  if (theRunIsOn === "the record of a turn that was given up") {
    await h.say(at(1), OLDER);
    assert.deepEqual(statuses(h), ["following"]);
    await h.gateway.settled();
    // A day on the run is still at work. Its turn is given up, and the run goes on.
    h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
    await h.tick(4);
    assert.deepEqual(statuses(h), ["failed"]);
    atWorkId = idOf(1);
    assert.equal(h.turns()[0]?.run_id, atWorkId, "the given-up turn has the run on record");
  } else {
    w.add({ id: atWorkId, status: "running", prompt: `Another request. ${OLDER}` });
  }
  const atWork = w.runs.get(atWorkId);
  assert.ok(atWork && atWork.status === "running", "the run is at work");
  atWork.createdAt = new Date(Date.now() - 86_400_000).toISOString();
  atWork.startedAt = atWork.createdAt;
  const turnsBefore = h.turns().length;
  const sendsBefore = w.sends.length;
  const postsBefore = w.posts().length;
  w.state.answer = () => "I have not sent it, said a second run.";

  // The owner writes again while Paperclip's list of runs cannot be read.
  listOfRunsFails(w);
  await h.say(at(2), NEWER);
  assert.equal(w.sends.length, sendsBefore + 1, "the newer message is sent without the list");
  assert.ok(w.sends.at(-1)?.merged, "Paperclip folded it into the run at work");
  assert.ok(!atWork.read?.includes(NEWER), "the run at work never reads it");
  const afterTheFold = h.turns()[turnsBefore]?.status;

  // The run fails. Paperclip tries it again from its record, which holds the newer message, and
  // the list of runs answers again.
  w.fail(atWorkId, "The agent's process was lost", "process_lost");
  retryOf(w, atWorkId, RETRY, 20_000);
  w.state.apiDown = () => 0;
  for (let round = 0; round < 2; round++) {
    await h.pass(16);
    await delay(10);
  }
  // Twenty seconds on Paperclip takes the retry up. It acts on the newer message, and answers.
  const retry = takeUp(w, RETRY);
  assert.ok(retry.read?.includes(NEWER), "the retry acts on the newer message");
  for (let round = 0; round < 2; round++) {
    await h.pass(16);
    await delay(10);
  }
  w.finish(RETRY, TO_THE_NEWER);
  for (let round = 0; round < 12 && !h.ended(); round++) {
    await h.pass(16);
    await delay(20);
    await h.gateway.settled();
  }
  await delay(80);
  for (let round = 0; round < 6; round++) {
    await h.pass(16);
    await delay(20);
  }
  await h.gateway.settled();
  const said = w.posts().slice(postsBefore);
  return {
    afterTheFold,
    timesTheNewerMessageWasActedOn: actedOnTheNewer(w),
    timesItWasSentAgainAfterTheFold: w.sends.length - sendsBefore - 1,
    toldThatTrackWasLost: said.includes(MISSED_NOTICE),
    said: said.filter((text) => text !== MISSED_NOTICE),
  };
}

test("H1 control: a message sent without the list and folded into a run at work that NO turn has, which then fails and is tried again: the retry acts on it once, it is not sent again, and the owner is told track was lost", async (t) => {
  assert.deepEqual(
    await aMessageIsFoldedIntoARunAtWorkThatFailsAndIsRetried(t, "no turn's record"),
    {
      afterTheFold: "failed",
      timesTheNewerMessageWasActedOn: 1,
      timesItWasSentAgainAfterTheFold: 0,
      toldThatTrackWasLost: true,
      said: [],
    },
  );
});

test("H1: the same when the run at work is on the record of a turn that was given up: the newer message is acted on once, not by Paperclip's retry and then again by a second run", async (t) => {
  const outcome = await aMessageIsFoldedIntoARunAtWorkThatFailsAndIsRetried(
    t,
    "the record of a turn that was given up",
  );
  assert.deepEqual(
    {
      timesTheNewerMessageWasActedOn: outcome.timesTheNewerMessageWasActedOn,
      timesItWasSentAgainAfterTheFold: outcome.timesItWasSentAgainAfterTheFold,
    },
    { timesTheNewerMessageWasActedOn: 1, timesItWasSentAgainAfterTheFold: 0 },
    JSON.stringify(outcome),
  );
});

// ── C1. A start the last worker left unanswered is taken off the record by a run "ahead" ─────
// `executePaperclipTurn` (slack-gateway.ts:3471-3475, new in 8a6c77b) clears `start_asked_at`
// when the list of runs shows a run of the conversation ahead: "a run of this turn's own
// request that is on it is found by the next look". The next look finds it only if the list
// answers THEN. The run that is ahead can be the turn's own late run, made between the last
// look's read of the list and the send's read (the prompt is put together in between: the files
// of the message are fetched, for up to 90 s). When the list then does not answer for half a
// minute, the turn is no longer one "with a request of its own on record": it is sent without
// the list after three looks, Paperclip folds the message into the turn's own run, and
// `standing` says `missed` of a run that is at work on this very message. The turn is given up
// ("I lost track of this run"), and the run's reply is never posted. That is B1 of the review
// before this one, which 8a6c77b closed for a list that fails at the send and reopens here.

const LATE = idOf(700);

async function theLateRunIsFirstSeenAsARunAhead(
  t: TestContext,
  afterThatTheListOfRuns: "can be read" | "cannot be read for a minute",
) {
  const w = world(t);
  const before = worker(t, w, { timing: { inTurnCapMs: 40 } });
  // Paperclip takes the request to start a run and does not answer it. It has made no run.
  const asked = { reason: "", prompt: "" };
  sendOf(before).replace(((_session: string, _company: string, options: typeof asked) => {
    asked.reason = options.reason;
    asked.prompt = options.prompt;
    return new Promise(() => {});
  }) as unknown as Send);
  before.say(at(1), OLDER).catch(() => {});
  await until(() => asked.reason !== "", "Paperclip is asked to start the run");
  await before.gateway.stop(0);

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  // The next worker looks for the run four times and finds none. Then Paperclip gets to the
  // request and makes the run, which goes to work on the message. The send that follows the
  // fourth look reads the list and finds that run ahead.
  const api = apiOf(after);
  const list = api.listRuns.bind(api);
  let lists = 0;
  let theListAnswers = afterThatTheListOfRuns === "can be read";
  api.listRuns = async (...args: unknown[]) => {
    if (++lists < 5) return list(...args);
    if (lists === 5) {
      assert.equal(w.runs.size, 0, "four looks found no run");
      const made = new Date(Date.now() - 3_000).toISOString();
      w.add({
        id: LATE,
        status: "running",
        wakeReason: asked.reason,
        prompt: asked.prompt,
        createdAt: made,
        startedAt: made,
      });
      return list(...args);
    }
    return theListAnswers ? list(...args) : null;
  };
  after.gateway.start();
  for (let look = 0; look < 12 && lists < 5; look++) {
    await after.pass(90);
    await delay(20);
  }
  assert.ok(lists >= 5, "the message is to be sent again after four looks");
  await delay(50);
  await after.gateway.settled();
  const heldBehindItsOwnRun = after.query<{ status: string; failure_kind: string | null }>(
    "SELECT status, failure_kind FROM active_turns",
  )[0];
  // A minute of the follower's rounds.
  for (let round = 0; round < 6; round++) {
    await after.pass(11);
    await delay(20);
  }
  await after.gateway.settled();
  theListAnswers = true;
  for (let round = 0; round < 3; round++) {
    await after.pass(20);
    await delay(20);
  }
  w.finish(LATE, ANSWER);
  await after.live(() => after.ended());
  await delay(50);
  return {
    heldBehindItsOwnRun,
    turn: statuses(after)[0],
    foldedIntoItsOwnRun: w.sends.map((sent) => sent.runId === LATE && sent.merged),
    runsThatActedOnTheMessage: actedOnTheOlder(w),
    toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    answers: w.replies().filter((text) => !text.startsWith(":warning:")),
  };
}

const THE_LATE_RUN_IS_FOUND = {
  heldBehindItsOwnRun: { status: "queued", failure_kind: "run_ahead" },
  turn: "done",
  foldedIntoItsOwnRun: [],
  runsThatActedOnTheMessage: 1,
  toldItLostTrack: 0,
  answers: [ANSWER],
};

test("C1 control: a start the last worker left unanswered, whose late run the send after the four looks finds as a run ahead: the next look finds it as the turn's own, and its reply is posted once", async (t) => {
  assert.deepEqual(await theLateRunIsFirstSeenAsARunAhead(t, "can be read"), THE_LATE_RUN_IS_FOUND);
});

test("C1: the same when the list of runs does not answer for the minute after that: the message is not sent into its own run and given up as missed; the run is found when the list answers, and its reply is posted once", async (t) => {
  assert.deepEqual(
    await theLateRunIsFirstSeenAsARunAhead(t, "cannot be read for a minute"),
    THE_LATE_RUN_IS_FOUND,
  );
});

// ── L1. The late run of an EARLIER turn's unanswered request takes the next message ──────────
// (Older than the change; met while testing `made` in `standing`.) A request to start a run
// that Paperclip does not answer in time is looked for four times, over two and a half minutes,
// and then given up: ":x: I couldn't complete this … Reply here to have me try again." Paperclip
// starts that run "whenever it gets to the request". When it gets to it just before the owner's
// next message of the conversation (requests are taken in order, so: whenever the first is still
// waiting when the second is sent), the list of runs read a moment earlier shows nothing, the
// run is made and goes to work on the OLDER message, and the newer one is folded into it. The
// run is not a retry and was made after the newer message was sent, which is all `standing`
// asks of the message's own run (`made`), and with the list read nothing is asked at all. Its
// answer to the older message is posted as the answer to the newer one, the turn is done, and
// nothing ever reads the newer message.

async function theOwnerWritesAgainAfterAStartThatGotNoAnswerWasGivenUp(
  t: TestContext,
  paperclip: "never gets to the first request" | "gets to the first request just before the second",
  theListOfRuns: "can be read" | "cannot be read",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const { send, replace } = sendOf(h);
  let asked = 0;
  let first: Parameters<Send> | undefined;
  replace((async (...args: Parameters<Send>) => {
    if (++asked === 1) {
      // Paperclip has the request and does not get to it. The SDK stops waiting after 30 s.
      first = args;
      throw new Error('Worker→host call "agents.sessions.sendMessage" timed out after 30000 ms');
    }
    if (asked === 2 && first && paperclip === "gets to the first request just before the second") {
      // It makes the first request's run, which goes to work on the older message.
      await send(...first);
    }
    return send(...args);
  }) as Send);
  w.state.answer = (n) =>
    n >= 2 && w.runs.size >= 2 ? "I have not sent it, said a run of its own." : undefined;

  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  // Four looks, over two and a half minutes, find no run: the turn is given up, and says so.
  for (let look = 0; look < 8 && statuses(h)[0] !== "failed"; look++) {
    await h.pass(90);
    await delay(10);
  }
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(w.runs.size, 0, "no run came of the request in that time");
  const postsBefore = w.posts().length;
  assert.ok(
    w.posts().some((text) => text.includes("Reply here to have me try again")),
    "the owner is asked to reply to have it tried again",
  );

  if (theListOfRuns === "cannot be read") listOfRunsFails(w);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => asked >= 2 && w.sends.length >= 1, "the newer message is sent");
  await delay(60);
  await h.gateway.settled();
  const TO_THE_OLDER = "The draft went to the whole team.";
  const late = paperclip === "gets to the first request just before the second";
  if (late) {
    const run = w.runs.get(idOf(1));
    assert.ok(
      run?.read?.includes(OLDER) && !run.read.includes(NEWER),
      "the late run acts on the older message",
    );
    assert.ok(w.sends.at(-1)?.merged, "Paperclip folded the newer message into it");
    w.finish(idOf(1), TO_THE_OLDER);
  } else {
    w.finish(idOf(1), TO_THE_NEWER);
  }
  for (let round = 0; round < 12 && !h.ended(); round++) {
    await h.tick(1);
    await h.gateway.settled();
  }
  await h.follow(() => h.ended());
  await delay(50);
  const said = w.posts().slice(postsBefore);
  return {
    theAnswerToTheOlderMessageIsPostedForTheNewer: said.includes(TO_THE_OLDER),
    theNewerMessageIsActedOnOnceOrTheOwnerIsTold:
      actedOnTheNewer(w) === 1 || (actedOnTheNewer(w) === 0 && said.includes(MISSED_NOTICE)),
  };
}

for (const theListOfRuns of ["can be read", "cannot be read"] as const) {
  test(`L1 control (the list of runs ${theListOfRuns}): a start that got no answer is given up, the owner writes again, and Paperclip never gets to the first request: the newer message gets a run of its own`, async (t) => {
    assert.deepEqual(
      await theOwnerWritesAgainAfterAStartThatGotNoAnswerWasGivenUp(
        t,
        "never gets to the first request",
        theListOfRuns,
      ),
      {
        theAnswerToTheOlderMessageIsPostedForTheNewer: false,
        theNewerMessageIsActedOnOnceOrTheOwnerIsTold: true,
      },
    );
  });

  test(`L1 (the list of runs ${theListOfRuns}): the same when Paperclip gets to the first request just before the second: the late run's answer to the older message is not posted as the answer to the newer one`, async (t) => {
    assert.deepEqual(
      await theOwnerWritesAgainAfterAStartThatGotNoAnswerWasGivenUp(
        t,
        "gets to the first request just before the second",
        theListOfRuns,
      ),
      {
        theAnswerToTheOlderMessageIsPostedForTheNewer: false,
        theNewerMessageIsActedOnOnceOrTheOwnerIsTold: true,
      },
    );
  });
}
