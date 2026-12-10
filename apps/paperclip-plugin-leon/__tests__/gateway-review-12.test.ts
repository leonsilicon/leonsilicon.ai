/**
 * An outside review of commit e7e6823 ("Slack gateway: look for a run before sending again, and
 * keep on disk what a turn kept").
 *
 * The harness (the fake Paperclip and Slack, `world`, `worker` and their helpers) is that of
 * `gateway-review-11.test.ts`, copied as it stands, less what this file does not use.
 *
 * Each test whose name has no "control" in it is a sequence that goes wrong, and fails. The
 * "control" beside it is the same sequence without the one step that breaks it, and passes.
 *
 * Against the code before the commit (e7e6823^): K1, M1 (the retry is on the given-up turn's
 * record), B1, W1, N1 and S1 pass, so the commit introduced them. M1 (the retry is on no turn's
 * record), D1 and O1 fail there too. The control of M1 (the given-up turn's record) fails there:
 * it is M2 of the review before this one, which the commit fixes.
 *
 * K: the list of kept files. M: the send path (`standing`). B: a start the last worker left
 * unanswered. W: the two hours of waiting for the list. S: a start left on record. N: the new
 * announcement of a retry. D: the README. O: older than the commit, met on the way.
 *
 * What the commit after the review did, where it changed what a test here looks at: `kept.json`
 * is gone and a kept file carries Slack's ID in its name (K1 reads the names). And a message
 * with a start of its own on record is no longer sent while Paperclip's list of runs cannot be
 * read (B1 lets the list answer in the end, and expects the run to be found then).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-12-test-"));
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

// ── K1. A turn that answers two messages hands the agent the older message's picture twice ────
// `kept.json` says which of Slack's files a kept file is, by the file's NAME in the message's
// directory, and a name is `image-<place in the turn's list of files>`. The list of a message's
// directory is read once, before the turn's files are fetched (`own`), and a file that is on it
// is handed over by that name without another look. But a message's directory can be written by
// two turns with different lists of files: the newer message's own turn (its picture is file 1),
// and then the turn that answers the stopped older message together with it (`joinTurns`: the
// newest message's turn, with the older message's files first, so the OLDER picture is file 1).
// The joined turn fetches the older picture, writes it over `image-1.png`, and then hands over
// "what it kept before" of the newer picture: the same `image-1.png`. The agent gets the older
// picture twice and never sees the newer one, and `kept.json` now says of both IDs that they
// are `image-1.png`, for every later look.
//
// Before e7e6823 what a turn kept was remembered by the turn's ID, the joined turn is a new
// turn, and it fetched both: `image-1.png` and `image-2.png`.

const picture = (id: string) => ({
  id,
  name: "image.png",
  mimetype: "image/png",
  size: 32,
  url_private_download: `https://files.slack.com/files-pri/TTEST-${id}/download/image.png`,
});

/** The paths a prompt gives the agent as the message's own images. */
function ownImages(prompt: string): string[] {
  return prompt.match(/^\/\S+\/slack-images\/\S+\/image-\d+(?:\.F[A-Z0-9]+)?\.png$/gm) ?? [];
}

/**
 * The owner sends a picture, and its run goes on in the background. The owner sends a second
 * picture: the run is asked to stop, and stops. One turn then answers both messages.
 */
async function twoMessagesWithAPictureEachAreAnsweredTogether(
  t: TestContext,
  beforeTheRunStoppedTheNewerMessage:
    | "had no turn of its own"
    | "had a turn of its own, held behind the run",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  w.state.download = (url) =>
    new Response(
      Buffer.from(url.pathname.includes("F0FIRST") ? "the first picture" : "the second picture"),
      { headers: { "content-type": "image/png" } },
    );
  w.state.answer = (n) => (n >= 2 ? "The second chart is the newer one." : undefined);
  await h.sayIn("CISSUE", at(1), OLDER, OWNER, {
    subtype: "file_share",
    files: [picture("F0FIRST")],
  });
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  // Paperclip takes the request to stop the run, and the run does not stop yet.
  await h.sayIn("CISSUE", at(2), NEWER, OWNER, {
    subtype: "file_share",
    files: [picture("F0SECOND")],
  });
  await until(() => w.cancels.length === 1, "the run is asked to stop for the newer message");
  if (beforeTheRunStoppedTheNewerMessage === "had a turn of its own, held behind the run") {
    // Over two minutes on the run still has not stopped: the newer message gets its turn,
    // which keeps its picture and waits behind the run.
    h.rewrite(
      "UPDATE active_turns SET redirect_asked = redirect_asked - 130 WHERE redirect_asked > 0",
    );
    await h.tick(3);
    await h.gateway.settled();
    assert.deepEqual(statuses(h), ["following", "queued"]);
    assert.equal(h.turns()[1]?.failure_kind, "run_ahead");
  } else {
    assert.deepEqual(statuses(h), ["following"]);
  }
  w.stop(idOf(1));
  await h.follow(() => h.ended());
  await delay(30);
  const prompt = w.sends.at(-1)?.prompt ?? "";
  const own = ownImages(prompt);
  // Which of Slack's files each kept file of the newer message's directory is, by the ID in its
  // name (`kept.json`, which said so in e7e6823, is gone).
  const dir = path.dirname(own[0] ?? "");
  const names = existsSync(dir) ? readdirSync(dir) : [];
  return {
    sends: w.sends.length,
    answersBothMessages: prompt.includes(OLDER) && prompt.includes(NEWER),
    picturesGiven: own.map((file) => readFileSync(file, "utf8")).sort(),
    // What the file that carries each of Slack's IDs holds.
    listed: Object.fromEntries(
      names.flatMap((name) => {
        const id = /^image-\d+\.(F[A-Z0-9]+)\./.exec(name)?.[1];
        return id ? [[id, readFileSync(path.join(dir, name), "utf8")]] : [];
      }),
    ),
    listKept: names.includes("kept.json"),
    answers: w.replies(),
  };
}

/** Both pictures reach the agent, and each kept file holds the picture its name says it is. */
function assertBothPicturesAreGiven(
  outcome: Awaited<ReturnType<typeof twoMessagesWithAPictureEachAreAnsweredTogether>>,
): void {
  assert.deepEqual(outcome, {
    sends: 2,
    answersBothMessages: true,
    picturesGiven: ["the first picture", "the second picture"],
    listed: { F0FIRST: "the first picture", F0SECOND: "the second picture" },
    listKept: false,
    answers: ["The second chart is the newer one."],
  });
}

test("K1 control: two messages with a picture each, answered in one turn after the older one's run was stopped, give the agent both pictures", async (t) => {
  assertBothPicturesAreGiven(
    await twoMessagesWithAPictureEachAreAnsweredTogether(t, "had no turn of its own"),
  );
});

test("K1: the same when the run took over two minutes to stop, so the newer message had a turn of its own that kept its picture: the agent is still given both pictures, not the older one twice", async (t) => {
  assertBothPicturesAreGiven(
    await twoMessagesWithAPictureEachAreAnsweredTogether(
      t,
      "had a turn of its own, held behind the run",
    ),
  );
});

// ── M1. A run that Paperclip took up after the message was SENT and before it was FOLDED in ────
// `standing` calls a run `reads` when its `startedAt` is not before `askedAt`, the moment the
// gateway made the request. Paperclip folds the message in when it gets to the request, which is
// later: by milliseconds when it is idle, by up to the SDK's 30 seconds when it is busy (and a
// message is sent without the list of runs exactly when Paperclip is not answering well). A run
// that was waiting when the message was sent and is taken up in between is at work when the
// message is folded into it: it never reads it (the fact `standing` is built on). Its
// `startedAt` is after `askedAt` all the same, so it is taken for the message's own, its answer
// to the OLDER message is posted as the answer to the newer one, the turn is done, and nothing
// ever reads the newer message.
//
// For a run on an ended turn's record this is new in e7e6823: before, such a run counted only
// while it still waited at the gateway's look, and one at work held the message, which was sent
// again when the run had ended. For a run on no turn's record it was so before (`missedBy`).

type RetryOn = "the given-up turn's record" | "no turn's record";

/**
 * The older message's turn was given up after its day while Paperclip's retry of its run still
 * waited: with the retry on its record, or without (the list of runs never showed it the retry).
 */
async function aGivenUpTurnLeftAWaitingRetry(t: TestContext, w: World, theRetryIsOn: RetryOn) {
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  if (theRetryIsOn === "no turn's record") listOfRunsFails(w);
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  const retry = retryOf(w, idOf(1), RETRY, 3 * 86_400_000);
  await h.tick(3);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(
    h.turns()[0]?.run_id,
    theRetryIsOn === "no turn's record" ? idOf(1) : RETRY,
    "what the given-up turn has on record",
  );
  retry.createdAt = new Date(Date.now() - 86_400_000).toISOString();
  return h;
}

async function aMessageIsSentWhileTheRetryIsAboutToStart(
  t: TestContext,
  theRetryIsOn: RetryOn,
  paperclipTakesTheRetryUp:
    | "just after it folded the message into it"
    | "after the message was sent, just before it folds the message into it",
) {
  const w = world(t);
  const h = await aGivenUpTurnLeftAWaitingRetry(t, w, theRetryIsOn);
  listOfRunsFails(w);
  const postsBefore = w.posts().length;
  const { sessions } = (h.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  const send = sessions.sendMessage.bind(sessions);
  let asked = 0;
  sessions.sendMessage = (async (...args: Parameters<typeof send>) => {
    if (++asked !== 1) return send(...args);
    // The request is on its way to Paperclip, which gets to it 40 ms later.
    await delay(20);
    if (paperclipTakesTheRetryUp !== "just after it folded the message into it") {
      takeUp(w, RETRY);
    }
    await delay(20);
    const sent = await send(...args);
    if (paperclipTakesTheRetryUp === "just after it folded the message into it") takeUp(w, RETRY);
    return sent;
  }) as typeof send;
  w.state.answer = (n) => (n >= 3 ? "I have not sent it, said a run of its own." : undefined);

  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  await delay(80);
  assert.ok(w.sends[1]?.merged, "Paperclip folded the newer message into the retry");
  const retry = w.runs.get(RETRY);
  assert.ok(retry?.status === "running" && retry.read, "the retry is at work");
  // The retry answers the message it read.
  const retryReadTheNewer = retry.read.includes(NEWER);
  const TO_THE_OLDER = "The draft went to the whole team.";
  w.finish(RETRY, retryReadTheNewer ? "I have not sent it." : TO_THE_OLDER);
  for (let look = 0; look < 12; look++) await h.tick(1);
  await h.follow(() => h.ended());
  await delay(50);
  const said = w.posts().slice(postsBefore);
  return {
    retryReadTheNewer,
    // Nothing a run wrote about the older message is posted as the answer to the newer one.
    theAnswerToTheOlderMessageIsPostedForTheNewer: said.includes(TO_THE_OLDER),
    // The newer message is acted on by one run, or the owner is told that track of it was lost.
    theNewerMessageIsActedOnOnceOrTheOwnerIsTold:
      actedOnTheNewer(w) === 1 || (actedOnTheNewer(w) === 0 && said.includes(MISSED_NOTICE)),
  };
}

for (const theRetryIsOn of ["the given-up turn's record", "no turn's record"] as const) {
  test(`M1 control (the retry is on ${theRetryIsOn}): a message folded into a waiting retry that Paperclip takes up just afterwards is read by the retry, and the retry's reply is its answer`, async (t) => {
    assert.deepEqual(
      await aMessageIsSentWhileTheRetryIsAboutToStart(
        t,
        theRetryIsOn,
        "just after it folded the message into it",
      ),
      {
        retryReadTheNewer: true,
        theAnswerToTheOlderMessageIsPostedForTheNewer: false,
        theNewerMessageIsActedOnOnceOrTheOwnerIsTold: true,
      },
    );
  });

  test(`M1 (the retry is on ${theRetryIsOn}): the same when Paperclip takes the retry up after the message was sent and before it folds the message in: the retry's answer to the older message is not posted as the answer to the newer one`, async (t) => {
    assert.deepEqual(
      await aMessageIsSentWhileTheRetryIsAboutToStart(
        t,
        theRetryIsOn,
        "after the message was sent, just before it folds the message into it",
      ),
      {
        retryReadTheNewer: false,
        theAnswerToTheOlderMessageIsPostedForTheNewer: false,
        theNewerMessageIsActedOnOnceOrTheOwnerIsTold: true,
      },
    );
  });
}

// ── B1. A turn's own late run is given up as "at work before the message was sent" ────────────
// The rule c2d4fc9 added to `missedBy` (a run made since the turn began that no other turn has
// is the turn's own) is gone, and the commit says its cause is closed at the root: a message is
// not sent again before Paperclip's list of runs has been read. That holds for a start Paperclip
// ANSWERED with an error. A start it never answered, in a worker that ended meanwhile, is still
// sent again after four looks that found nothing, and that second send reads the list by itself
// (`runAhead`) and goes out without it when the list does not answer. Paperclip starts a run
// "whenever it gets to the request" (README): when it has made the first request's run a few
// seconds before, the second send is folded into it, and `standing` says `missed` of a run that
// is the turn's own, at work on this very message. The turn is given up ("I lost track of this
// run"), and the run's reply, the answer to the message, is never posted. Before e7e6823 the
// run was taken for the turn's and its reply was posted.
//
// Since then a turn with a start of its own on record does not send without the list: it waits
// for it, as it does before the looks, and the list shows the run. The review's test let the
// list fail for good and expected the message to go into its own run. Here the list answers a
// minute later, nothing has been sent meanwhile, and the run is found.

const LATE = idOf(700);

async function theWorkerEndsBeforePaperclipAnswersTheStart(
  t: TestContext,
  whenTheMessageIsSentAgainTheListOfRuns: "can be read" | "cannot be read at first",
) {
  const w = world(t);
  const before = worker(t, w, { timing: { inTurnCapMs: 40 } });
  // Paperclip takes the request to start a run and does not answer it. It has made no run.
  const asked = { reason: "", prompt: "" };
  const { sessions } = (before.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  sessions.sendMessage = ((_session: string, _company: string, options: typeof asked) => {
    asked.reason = options.reason;
    asked.prompt = options.prompt;
    return new Promise(() => {});
  }) as unknown as typeof sessions.sendMessage;
  before.say(at(1), OLDER).catch(() => {});
  await until(() => asked.reason !== "", "Paperclip is asked to start the run");
  await before.gateway.stop(0);

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  assert.deepEqual(
    after.query("SELECT status, run_id, start_asked_at IS NOT NULL AS asked FROM active_turns"),
    [{ status: "running", run_id: null, asked: 1 }],
    "the stopped worker left the turn with a start that was asked for and not answered",
  );
  // The next worker looks for the run four times, over two and a half minutes, and finds none.
  // Then Paperclip gets to the first request: it makes the run, which goes to work on the
  // message. Three seconds later the gateway sends the message again, and asks for the list.
  const api = apiOf(after);
  const list = api.listRuns.bind(api);
  let lists = 0;
  let theListAnswers = whenTheMessageIsSentAgainTheListOfRuns === "can be read";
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
    }
    return theListAnswers ? list(...args) : null;
  };
  after.gateway.start();
  for (let look = 0; look < 12 && lists < 5; look++) {
    await after.pass(90);
    await delay(20);
  }
  assert.ok(lists >= 5, "the message is to be sent again after four looks");
  assert.ok(w.runs.get(LATE)?.read?.includes(OLDER), "the late run acts on the message");
  await delay(80);
  for (let round = 0; round < 3; round++) await after.pass(20);
  await delay(50);
  // A minute on. What was sent while the list could not be read, and what the owner was told.
  const sentWithoutTheList = w.sends.length;
  const toldMeanwhile = w.posts().length;
  theListAnswers = true;
  for (let round = 0; round < 3; round++) await after.pass(20);
  await delay(50);
  w.finish(LATE, "The draft went to the whole team.");
  await after.live(() => after.ended());
  await delay(50);
  return {
    turn: statuses(after)[0],
    sentWithoutTheList,
    toldMeanwhile,
    foldedIntoItsOwnRun: w.sends.map((sent) => sent.runId === LATE && sent.merged),
    runsThatActedOnTheMessage: [...w.runs.values()].filter((run) => run.read?.includes(OLDER))
      .length,
    toldItLostTrack: w.posts().filter((text) => text === MISSED_NOTICE).length,
    answers: w.replies().filter((text) => !text.startsWith(":warning:")),
  };
}

test("B1 control: a start the last worker left unanswered, whose run Paperclip makes just before the message is sent again, with the list readable: the run is found and its reply posted once", async (t) => {
  assert.deepEqual(await theWorkerEndsBeforePaperclipAnswersTheStart(t, "can be read"), {
    turn: "done",
    sentWithoutTheList: 0,
    toldMeanwhile: 0,
    foldedIntoItsOwnRun: [],
    runsThatActedOnTheMessage: 1,
    toldItLostTrack: 0,
    answers: ["The draft went to the whole team."],
  });
});

test("B1: the same when the list of runs does not answer the send that follows the four looks: the message is not sent while the list cannot be read, and once it can the run is found and its reply posted once", async (t) => {
  assert.deepEqual(
    await theWorkerEndsBeforePaperclipAnswersTheStart(t, "cannot be read at first"),
    {
      turn: "done",
      sentWithoutTheList: 0,
      toldMeanwhile: 0,
      foldedIntoItsOwnRun: [],
      runsThatActedOnTheMessage: 1,
      toldItLostTrack: 0,
      answers: ["The draft went to the whole team."],
    },
  );
});

// ── W1. After two hours without the list, the owner is told to send the message again ─────────
// A start that Paperclip answered with an error nobody has classified stays on record because
// "it may have made the run first", and the turn waits for the list of runs. When the list has
// not answered for the two hours a queued message is worth, the turn ends through the branch
// for a message Paperclip never took: ":x: I gave up on this message after retrying: … Send it
// again when you want me to try once more." Nothing was retried, and by the commit's own
// premise a run may have come of the request: here it did, and it has done the work. The owner
// is told to send again a message the agent has acted on, and is not told (as for a start that
// got no answer, or a run lost track of) that some of the work may be done. Before e7e6823 the
// message was sent again after three looks, into its own run, and that run's reply was posted.

test("W1: a send that failed after Paperclip made its run, with the list of runs unreadable for two hours: the owner gets the run's reply or is told that the agent may have acted, and is not told to send the message again", async (t) => {
  const w = world(t);
  listOfRunsFails(w);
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
  const first = w.runs.get(idOf(1));
  assert.ok(first, "Paperclip made the run");
  assert.ok(first.read?.includes(OLDER), "the run acts on the message");
  first.createdAt = new Date(Date.now() - 60_000).toISOString();
  first.startedAt = first.createdAt;
  h.rewrite("UPDATE active_turns SET started_at = started_at - 60");
  for (let round = 0; round < 6; round++) {
    await h.pass(16);
    await delay(20);
  }
  await h.gateway.settled();
  // The agent finishes the work. Two hours on, the list of runs still does not answer.
  w.finish(idOf(1), "The draft went to the whole team.");
  await h.tick(3);
  await h.gateway.settled();
  h.rewrite("UPDATE active_turns SET started_at = started_at - 7300");
  for (let round = 0; round < 6 && !h.ended(); round++) {
    await h.pass(16);
    await delay(20);
  }
  await h.gateway.settled();
  await delay(50);
  assert.ok(h.ended(), `the turn has ended: ${JSON.stringify(h.turns())}`);
  const said = w.posts();
  assert.deepEqual(
    {
      toldToSendItAgain: said.filter((text) => text.includes("Send it again")),
      answeredOrToldThatTheAgentMayHaveActed: said.some(
        (text) =>
          text === "The draft went to the whole team." ||
          text.includes("It may have done some of the work"),
      ),
    },
    { toldToSendItAgain: [], answeredOrToldThatTheAgentMayHaveActed: true },
  );
});

// ── N1. "Paperclip will try again around …" is said of a retry that is being stopped ──────────
// Where a failed run's retry is found, a retry that waits long is not announced while the run
// is to stop for the owner's newer message (`stoppingFor`): the retry is asked to stop, and the
// messages go into the newer message's turn. The new announcement, a round later, asks only
// `redirectPending`, which leaves out a turn whose stop this worker asked for while it had the
// turn in hand, and a request older than two minutes. So when Paperclip has not stopped the
// retry by the follower's next round (10 s; a request to stop is waited on for 15 s), the owner
// reads under the older message that Paperclip will try again in an hour and the answer will be
// posted there, and a moment later the retry is stopped and the answer comes with the newer
// message's. Before e7e6823 nothing was said here.

test("N1: the owner writes again while a run is in hand, the run hits the provider's limit before it stops, and Paperclip takes a while to stop its retry: nothing says meanwhile that Paperclip will try again", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { retryAppearsWithinMs: 60_000 } });
  let stopTheRetry = (): void => {};
  const whenAnswered = new Promise<void>((resolve) => (stopTheRetry = resolve));
  // Paperclip takes each request to stop. The first run does not stop; the retry does, late.
  w.state.cancel = async (runId, n) => {
    const run = w.runs.get(runId);
    if (!run) return Response.json({ error: "no run" }, { status: 404 });
    if (n >= 2) {
      await whenAnswered;
      w.stop(runId);
    }
    return Response.json(runJson(run));
  };
  w.state.answer = (n) => (n >= 2 ? "I have not sent it." : undefined);
  h.say(at(1), OLDER).catch(() => {});
  await until(() => w.sends.length === 1, "the older message is sent");
  await delay(30);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.cancels.length === 1, "the run is asked to stop for the newer message");
  // The run hits the provider's limit before it stops. Its turn is followed from the record,
  // and the newer message waits behind it with a turn of its own.
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  await until(() => statuses(h)[0] === "following", "the older message's turn is followed");
  await h.tick(2);
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["following", "queued"]);
  // Paperclip makes its retry, due in an hour. The follower finds it and asks it to stop.
  retryOf(w, idOf(1), RETRY, 3_600_000);
  await h.tick(1);
  await until(() => w.cancels.length === 2, "the retry is asked to stop");
  assert.equal(w.cancels[1], RETRY);
  assert.deepEqual(
    w.posts().filter((text) => text.includes("Paperclip will try again")),
    [],
    "nothing is said of the retry when it is found and asked to stop",
  );
  // The follower's next rounds, before Paperclip has stopped the retry.
  await h.tick(3);
  await delay(30);
  const saidMeanwhile = w.posts().filter((text) => text.includes("Paperclip will try again"));
  stopTheRetry();
  await h.follow(() => h.ended());
  await delay(50);
  assert.deepEqual(
    { saidMeanwhile, turns: statuses(h).at(-1), given: given(w).at(-1), answers: w.replies() },
    { saidMeanwhile: [], turns: "done", given: "older+newer", answers: ["I have not sent it."] },
  );
});

// ── D1. The README says a run that waits more than 90 seconds is announced ────────────────────
// "A run that still waited takes the message and is the turn's from there […]. Such a run is
// followed from Paperclip's record like any retry, and one that waits more than 90 seconds is
// announced." The code announces a `scheduled_retry` whose time is more than 90 seconds away.
// A run that waits its turn (`queued`: the agent is at work elsewhere) is the other kind of run
// that "still waited", and a message folded into it shows the eyes and nothing else for as long
// as it waits. So it was before e7e6823 as well; the sentence is new.

test("D1: a message sent without the list into a run that has been queued for five minutes, and stays queued, shows within ten minutes that it waits", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  listOfRunsFails(w);
  const QUEUED = idOf(600);
  w.add({
    id: QUEUED,
    status: "queued",
    prompt: "another request, made five minutes ago",
    createdAt: new Date(Date.now() - 300_000).toISOString(),
  });
  h.say(at(1), NEWER).catch(() => {});
  await until(() => w.sends.length === 1, "the message is sent");
  await until(() => statuses(h)[0] === "following", "the run is followed from the record");
  assert.equal(h.turns()[0]?.run_id, QUEUED);
  for (let round = 0; round < 10; round++) await h.pass(60);
  await delay(30);
  assert.deepEqual(statuses(h), ["following"], "the message still waits");
  assert.ok(
    (w.marks().get(at(1))?.has("hourglass_flowing_sand") ?? false) ||
      w.posts().some((text) => text.startsWith(":hourglass_flowing_sand:")),
    "the message carries no hourglass and was told nothing",
  );
});

// ── O1 (older than e7e6823, met while writing N1). The retry of a run that was to stop for ────
// the owner's newer message is not stopped when the newer message's turn is just being begun ──
// `stoppingFor` holds a run to be stopping while the owner's messages "still wait behind the
// turn": among the waiting, or held behind it (`heldBehind`: queued, never sent). A message whose
// turn `runWaitingTurn` has just taken is neither: it is off the waiting list and on record as
// `running` until it has put its prompt together and found the run ahead. The turn that held
// the conversation lets go of it at the very moment its run ends, so when Paperclip's retry is
// already there at the follower's first look, that look falls into this gap: the retry is not
// asked to stop, it is announced ("Paperclip will try again around …"), and the newer message
// waits behind it for as long as the provider's limit lasts (given up after two hours). Nothing
// asks again: `stoppingFor` is only asked when a retry is found.

test("O1: the owner writes again while a run is in hand, and the run hits the provider's limit before it stops, with Paperclip's retry there at once: the retry is asked to stop and one turn answers both messages", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  // Paperclip takes each request to stop. The first run does not stop in time; a retry does.
  w.state.cancel = (runId) => {
    const run = w.runs.get(runId);
    if (!run) return Response.json({ error: "no run" }, { status: 404 });
    if (runId === RETRY) w.stop(runId);
    return Response.json(runJson(run));
  };
  w.state.answer = (n) => (n >= 2 ? "I have not sent it." : undefined);
  h.say(at(1), OLDER).catch(() => {});
  await until(() => w.sends.length === 1, "the older message is sent");
  await delay(30);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.cancels.length === 1, "the run is asked to stop for the newer message");
  w.fail(idOf(1), QUOTA_ERROR, "provider_quota");
  retryOf(w, idOf(1), RETRY, 3_600_000);
  await until(() => statuses(h)[0] !== "running", "the older message's turn lets go");
  for (let round = 0; round < 10 && !h.ended(); round++) {
    await h.tick(1);
    await h.gateway.settled();
  }
  // Ten minutes of the follower's rounds.
  for (let round = 0; round < 10 && !h.ended(); round++) await h.pass(60);
  await delay(30);
  assert.deepEqual(
    {
      askedToStop: w.cancels,
      turns: statuses(h),
      given: given(w),
      saidThatPaperclipWillTryAgain: w
        .posts()
        .filter((text) => text.includes("Paperclip will try again")).length,
    },
    {
      askedToStop: [idOf(1), RETRY],
      turns: ["redirected", "redirected", "done"],
      given: ["older", "older+newer"],
      saidThatPaperclipWillTryAgain: 0,
    },
  );
});

// ── S1. A start that a look has cleared stays on record as in doubt ───────────────────────────
// After an error nobody has classified the request stays on record (`start_asked_at`, with
// `start_failed_at`), and "one look that finds none is enough": the message is sent again. But
// the record is only cleared by the next request, and the turn that is to make it can stop short
// of it: it finds a run of the conversation ahead (the list could not be read at the first send,
// or the run came since) and is held behind it. From then on it is a message held behind a run
// like any other, except that its record still says a run may come of its own request. When the
// list of runs then cannot be read, it is not sent as a held message is (after three looks,
// without the list): it waits for the list, the run ahead long over, and after its two hours it
// is given up with the words "the run before it in this conversation is still going". It also
// counts as a turn that claims a run (`claimsRun`) and not as one held behind a run
// (`heldBehind`). Before e7e6823 the request was cleared when the error came in.

async function aMessageSentAgainIsHeldBehindARun(
  t: TestContext,
  onceThatRunHasEndedTheListOfRuns: "can be read" | "cannot be read",
) {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  // The first request to start a run fails, before any run, with an error nobody has classified.
  const { sessions } = (h.gateway as unknown as { ctx: PluginContext }).ctx.agents;
  const send = sessions.sendMessage.bind(sessions);
  let asked = 0;
  sessions.sendMessage = (async (...args: Parameters<typeof send>) => {
    if (++asked === 1) {
      throw new Error('Failed query: insert into "agent_wakeup_requests" ("id") values ($1)');
    }
    return send(...args);
  }) as typeof send;
  w.state.answer = () => "The draft went to the whole team.";
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  // A run of the conversation that no turn has goes to work meanwhile.
  const AHEAD = idOf(500);
  w.add({ id: AHEAD, status: "running", prompt: "another task" });
  // The look, 15 seconds on, reads the list and finds no run of the first request. The message
  // is to be sent again, and is held behind the run that is ahead.
  await h.pass(16);
  await h.gateway.settled();
  assert.deepEqual(statuses(h), ["queued"]);
  assert.equal(h.turns()[0]?.failure_kind, "run_ahead", "the message waits behind the run");
  assert.equal(asked, 1, "it was not sent again");
  // That run ends.
  w.finish(AHEAD, "The other task is done.");
  if (onceThatRunHasEndedTheListOfRuns === "cannot be read") listOfRunsFails(w);
  for (let round = 0; round < 12 && !h.ended(); round++) {
    await h.pass(16);
    await delay(10);
    await h.gateway.settled();
  }
  await delay(50);
  // Its two hours pass.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 7300");
  for (let round = 0; round < 4 && !h.ended(); round++) {
    await h.pass(16);
    await delay(10);
    await h.gateway.settled();
  }
  await delay(50);
  return {
    turn: statuses(h)[0],
    timesSentAgain: asked - 1,
    answers: w.replies(),
    givenUp: w.posts().filter((text) => text.startsWith(":x:")),
  };
}

const THE_MESSAGE_IS_SENT_WHEN_THE_RUN_HAS_ENDED = {
  turn: "done",
  timesSentAgain: 1,
  answers: ["The draft went to the whole team."],
  givenUp: [],
};

test("S1 control: a message whose first send failed, cleared by a look and then held behind a run, is sent when that run has ended and answered once", async (t) => {
  assert.deepEqual(
    await aMessageSentAgainIsHeldBehindARun(t, "can be read"),
    THE_MESSAGE_IS_SENT_WHEN_THE_RUN_HAS_ENDED,
  );
});

test("S1: the same when the list of runs cannot be read once that run has ended: the message is sent without the list, as any message held behind a run is, and is not given up as behind a run that is still going", async (t) => {
  assert.deepEqual(
    await aMessageSentAgainIsHeldBehindARun(t, "cannot be read"),
    THE_MESSAGE_IS_SENT_WHEN_THE_RUN_HAS_ENDED,
  );
});
