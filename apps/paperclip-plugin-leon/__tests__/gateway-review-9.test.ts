/**
 * A ninth outside review, of 2026-12-09, of the gateway at commit d886c7a: the diff from 2ed9a0b,
 * which keeps a turn followed while its run has failed and Paperclip's list of runs cannot be
 * read (the owner is told after ten minutes, and the turn is given up after its day), and no
 * longer moves the time of a request to stop a followed run when the request is made again.
 *
 * Sections N and P are sequences in which the gateway does not do what its README says: each has
 * a control that passes and a test whose title states what should hold and which fails on this
 * code. Section H holds what the review tried to break and could not: those tests pass.
 *
 * The second half is of commit 494baec, the diff from d886c7a, which looks at the run Paperclip
 * answers with when a message was sent while the list of runs could not be read. Section W is
 * built like N and P (W1: the rule goes by when the turn began, so a turn that is sent again
 * takes a later retry for its own; W2: a retry that waited and started is read as one that was
 * working), and H10 and H11 held.
 *
 * The harness is the one of gateway-review-8.test.ts, less `gate`, which nothing here uses.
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
import { unreadRunNotice } from "#turn-failures";

const FRIEND = "UFRIEND1";
const BASE_TMP = os.tmpdir();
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
  /** Set when Paperclip takes the run up to work; absent while it waits. */
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  errorCode?: string;
  retryOfRunId?: string;
  scheduledRetryAt?: string;
  reply?: string;
}

const LIVE = new Set(["queued", "scheduled_retry", "running"]);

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
      await state.imageHold();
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
    // A run that works has been taken up: it carries the time. One that waits has none.
    if (made.status === "running" && !made.startedAt) made.startedAt = made.createdAt;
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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-9-test-"));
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
const UNSEEN = "isn't telling me whether it is trying again";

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

/** The run's process is lost, and Paperclip retries it: a new run on the same prompt. */
function retried(w: World, failed: string, retry: string): FakeRun {
  const earlier = lost(w, failed);
  return w.add({
    id: retry,
    status: "running",
    taskKey: earlier.taskKey,
    retryOfRunId: failed,
    wakeReason: earlier.wakeReason,
    prompt: earlier.prompt,
  });
}

/** Paperclip stops a run that is going when asked, and refuses for one that has ended. */
const stopsWhatIsGoing = (w: World) => (runId: string) => {
  const run = w.runs.get(runId);
  if (!run || !LIVE.has(run.status)) {
    return Response.json({ error: "Run is not active" }, { status: 409 });
  }
  w.stop(runId);
  return Response.json(runJson(run));
};

// ── N. The owner is not told that a failed run's turn waits for the list, when the turn has ───
// had any notice before ───────────────────────────────────────────────────────────────────────
// The notice of that wait is posted only while the turn has no message notice on record
// (`row.noticed & (NOTICED_MESSAGE | NOTICED_CARD)`), which is how it is kept to one. That record
// is also set by every earlier notice of the turn, and is never taken back: that Paperclip's
// retry is due at some hour (a usage limit, the chain with the most failed runs), that the
// message was queued behind a run, that Paperclip refused it and it is sent again. Such a turn,
// once its run has failed and the list cannot be read, says nothing more for up to a day: its
// thread still reads "Paperclip will try again at …" or "I'll run it as soon as that run has
// ended", long after that hour or that run.

async function aFailedRunWaitsForTheList(
  t: TestContext,
  toldBefore: "nothing" | "when Paperclip's retry is due" | "that a run was ahead of it",
) {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  // Ten minutes in production.
  const h = worker(t, w, { timing: { retryListWaitMs: 80, inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);

  // The run whose failure cannot be followed up, and the turn it belongs to (0 or 1).
  let failing = idOf(1);
  let turn = 0;
  let earlierNotice = "";
  if (toldBefore === "when Paperclip's retry is due") {
    // A usage limit: Paperclip schedules a retry an hour on, and the owner is told when.
    const first = w.runs.get(idOf(1));
    assert.ok(first);
    Object.assign(first, {
      status: "failed",
      error: QUOTA_ERROR,
      errorCode: "provider_quota",
      finishedAt: new Date().toISOString(),
    });
    w.add({
      id: RETRY,
      status: "scheduled_retry",
      retryOfRunId: idOf(1),
      scheduledRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
      wakeReason: first.wakeReason,
      prompt: first.prompt,
    });
    await h.follow(() => h.turns()[0]?.run_id === RETRY);
    await h.tick(2);
    earlierNotice = "Paperclip will try again";
    // The hour has passed and the retry runs.
    Object.assign(w.runs.get(RETRY) as FakeRun, {
      status: "running",
      startedAt: new Date().toISOString(),
      scheduledRetryAt: undefined,
    });
    failing = RETRY;
  } else if (toldBefore === "that a run was ahead of it") {
    // The owner's next message waits behind the run for more than a minute, and is told so.
    await h.say(at(2), NEWER);
    await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the message is held");
    await h.gateway.settled();
    h.rewrite("UPDATE active_turns SET started_at = started_at - 70 WHERE status = 'queued'");
    await h.pass(20);
    earlierNotice = RUN_AHEAD_NOTICE;
    // The run ahead ends, and the message gets its own run.
    w.finish(idOf(1), "Answer 1.");
    await h.follow(() => h.turns()[1]?.status === "following");
    await h.gateway.settled();
    await delay(30);
    failing = idOf(2);
    turn = 1;
  }
  if (earlierNotice) {
    assert.ok(
      w.posts().some((text) => text.includes(earlierNotice)),
      "the earlier notice was posted",
    );
  }

  // The run fails, and Paperclip's list of runs cannot be read for longer than the wait.
  listOfRunsFails(w);
  lost(w, failing);
  await h.tick(2);
  await delay(120);
  for (let look = 0; look < 4; look++) await h.tick(2);
  return {
    turn: statuses(h)[turn],
    toldOfTheWaitForTheList: w.posts().filter((text) => text.includes(UNSEEN)).length,
    toldItFailed: w.posts().some((text) => text.startsWith(":x:")),
  };
}

const TOLD_ONCE = { turn: "following", toldOfTheWaitForTheList: 1, toldItFailed: false };

test("N control: a turn whose run failed tells the owner once, after the wait, that Paperclip does not say whether it tries again", async (t) => {
  assert.deepEqual(await aFailedRunWaitsForTheList(t, "nothing"), TOLD_ONCE);
});

for (const toldBefore of ["when Paperclip's retry is due", "that a run was ahead of it"] as const) {
  test(`N: the same for a turn whose owner was told earlier ${toldBefore}`, async (t) => {
    assert.deepEqual(await aFailedRunWaitsForTheList(t, toldBefore), TOLD_ONCE);
  });
}

// ── P. The owner's newer message does not stop Paperclip's retry, when the list was unreadable ─
// for more than two minutes ───────────────────────────────────────────────────────────────────
// The owner writes while the turn waits for the list. The run on record has failed, so the
// request to stop it is refused, and `redirect_asked` stays on the turn. Paperclip's retry, which
// is doing the work, is unknown until the list answers. When it does, the retry is asked to stop
// only if the turn is the one `redirectPending` names, which it is for two minutes after the
// request and no longer. A turn that stays followed through an unreadable list is the case of
// this commit, and a list that is back within two minutes is the lesser part of it: after that
// the retry finishes what the owner said to stop, and the newer message is answered afterwards.
// (For a retry that waits out a usage limit the newer message is given up after its two hours,
// and the retry then runs the older one.)

async function theOwnerWritesWhileTheTurnWaitsForTheList(
  t: TestContext,
  retry: "is working" | "has succeeded" | "was not made",
  listIsBack: "within two minutes" | "after more than two minutes",
) {
  const w = world(t);
  w.state.cancel = stopsWhatIsGoing(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);

  listOfRunsFails(w);
  if (retry === "was not made") lost(w, idOf(1));
  else retried(w, idOf(1), RETRY);
  await h.tick(2);

  // The owner writes again. The run on record has ended: there is nothing to stop yet.
  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run on record");
  await delay(30);
  if (listIsBack === "after more than two minutes") {
    h.rewrite(
      "UPDATE active_turns SET redirect_asked = redirect_asked - 130 WHERE redirect_asked > 0",
    );
    await h.tick(3);
    await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");
    await h.gateway.settled();
  }
  const sentWhileTheListFailed = w.sends.length - 1;

  // The list answers again.
  if (retry === "has succeeded") w.finish(RETRY, "The draft went to the whole team.");
  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 2 ? "I have not sent it." : undefined);
  await h.tick(4);
  await delay(40);
  const retryAskedToStop = w.cancels.includes(RETRY);
  // A retry that was not stopped finishes the work.
  if (LIVE.has(w.runs.get(RETRY)?.status ?? "")) {
    w.finish(RETRY, "The draft went to the whole team.");
  }
  await h.follow(() => h.ended());
  return {
    sentWhileTheListFailed,
    sentIntoARun: w.sends.filter((sent) => sent.merged).length,
    retryAskedToStop,
    turns: statuses(h),
    given: given(w),
    replies: w.replies(),
    toldItFailed: w.posts().filter((text) => text.startsWith(":x:")).length,
  };
}

const RETRY_STOPPED_AND_ONE_TURN_ANSWERS_BOTH = {
  sentWhileTheListFailed: 0,
  sentIntoARun: 0,
  retryAskedToStop: true,
  given: ["older", "older+newer"],
  replies: ["I have not sent it."],
  toldItFailed: 0,
};

test("P control: the owner writes while a failed run's turn waits for Paperclip's list, the list is back within two minutes and shows a retry at work: the retry is stopped, and one turn answers both messages", async (t) => {
  const { turns: _turns, ...seen } = await theOwnerWritesWhileTheTurnWaitsForTheList(
    t,
    "is working",
    "within two minutes",
  );
  assert.deepEqual(seen, RETRY_STOPPED_AND_ONE_TURN_ANSWERS_BOTH);
});

test("P: the same when the list is back after more than two minutes", async (t) => {
  const { turns: _turns, ...seen } = await theOwnerWritesWhileTheTurnWaitsForTheList(
    t,
    "is working",
    "after more than two minutes",
  );
  assert.deepEqual(seen, RETRY_STOPPED_AND_ONE_TURN_ANSWERS_BOTH);
});

// The same rule, reached through the change of this commit that leaves the time of a request
// where it was when the request is made again. On 2ed9a0b the second request put the time at
// now, so a run that then ended by itself had its retry stopped. Now the retry is stopped only
// when the first request, the one Paperclip never confirmed, is less than two minutes old.
test("P, with the request made again: a run that was asked to stop a second time, more than two minutes after the first, and then fails by itself has Paperclip's retry of it stopped, and one turn answers all three messages", async (t) => {
  const w = world(t);
  // Paperclip does not answer the first request, and the run goes on.
  w.state.cancel = (runId, n) =>
    n === 1 ? Response.json({ error: "busy" }, { status: 503 }) : stopsWhatIsGoing(w)(runId);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await delay(30);
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 300 WHERE redirect_asked > 0",
  );
  await h.tick(3);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");
  await h.gateway.settled();

  // The run's process is lost, and Paperclip retries it, as the owner writes once more.
  retried(w, idOf(1), RETRY);
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  await h.say(at(3), NEWEST);
  await until(() => w.cancels.length >= 2, "the request was made again");
  await h.tick(4);
  await delay(40);
  const retryAskedToStop = w.cancels.includes(RETRY);
  if (LIVE.has(w.runs.get(RETRY)?.status ?? "")) {
    w.finish(RETRY, "The draft went to the whole team.");
  }
  await h.follow(() => h.ended());
  assert.deepEqual(
    { retryAskedToStop, given: given(w), replies: w.replies() },
    { retryAskedToStop: true, given: ["older", "older+newer+newest"], replies: ["Answer 2."] },
  );
});

// ── H. What the review tried to break, and could not ──────────────────────────────────────────

for (const listIsBack of ["within two minutes", "after more than two minutes"] as const) {
  test(`H1 (the owner writes while the turn waits for the list, which is back ${listIsBack} and shows no retry): the failure is reported once, and the newer message is answered by its own run, once`, async (t) => {
    assert.deepEqual(
      await theOwnerWritesWhileTheTurnWaitsForTheList(t, "was not made", listIsBack),
      {
        sentWhileTheListFailed: 0,
        sentIntoARun: 0,
        retryAskedToStop: false,
        turns: ["failed", "done"],
        given: ["older", "newer"],
        replies: ["I have not sent it."],
        toldItFailed: 1,
      },
    );
  });

  test(`H2 (the same, and the list shows a retry that has succeeded meanwhile): the retry's reply is posted for the older message, then the newer one is answered by its own run`, async (t) => {
    const { retryAskedToStop: _asked, ...seen } = await theOwnerWritesWhileTheTurnWaitsForTheList(
      t,
      "has succeeded",
      listIsBack,
    );
    assert.deepEqual(seen, {
      sentWhileTheListFailed: 0,
      sentIntoARun: 0,
      turns: ["done", "done"],
      given: ["older", "newer"],
      replies: ["The draft went to the whole team.", "I have not sent it."],
      toldItFailed: 0,
    });
  });
}

/**
 * A request to stop that Paperclip never confirmed, five minutes old, with the owner's message
 * of then held behind the run (or, with `fromTheLastWorker`, on record with nothing held), and
 * the owner writes again: the request is made a second time, and its time stays.
 */
async function anOldRequestIsMadeAgain(
  t: TestContext,
  second: "taken" | "refused",
  opts: { fromTheLastWorker?: boolean } = {},
) {
  const w = world(t);
  w.state.cancel = (runId, n) => {
    if (n === 1 && !opts.fromTheLastWorker) {
      return Response.json({ error: "busy" }, { status: 503 });
    }
    return second === "taken"
      ? stopsWhatIsGoing(w)(runId)
      : Response.json({ error: "forbidden" }, { status: 403 });
  };
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);

  if (opts.fromTheLastWorker) {
    h.rewrite(`UPDATE active_turns SET redirect_asked = ${Math.floor(Date.now() / 1000) - 300}`);
  } else {
    await h.say(at(2), NEWER);
    await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
    await delay(30);
    h.rewrite(
      "UPDATE active_turns SET redirect_asked = redirect_asked - 300 WHERE redirect_asked > 0",
    );
    await h.tick(3);
    await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");
    await h.gateway.settled();
  }
  const asked = h.turns()[0]?.redirect_asked ?? 0;
  assert.ok(asked > 0);

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const requests = w.cancels.length;
  await h.say(at(3), NEWEST);
  await until(() => w.cancels.length === requests + 1, "the request was made again");
  await delay(40);
  const timeOfTheRequestStays =
    h.turns()[0]?.status !== "following" || h.turns()[0]?.redirect_asked === asked;
  if (second === "refused") w.finish(idOf(1), "Answer 1.");
  await h.follow(() => h.ended());
  return {
    timeOfTheRequestStays,
    sentIntoARun: w.sends.filter((sent) => sent.merged).length,
    given: given(w),
    replies: w.replies(),
  };
}

test("H3 (an old request Paperclip never confirmed, the message of then held behind the run, and the second request is taken): one turn answers all three messages, oldest first, once", async (t) => {
  assert.deepEqual(await anOldRequestIsMadeAgain(t, "taken"), {
    timeOfTheRequestStays: true,
    sentIntoARun: 0,
    given: ["older", "older+newer+newest"],
    replies: ["Answer 2."],
  });
});

test("H4 (the same, and the second request is refused): the run's reply comes first, then each newer message is answered in order, once", async (t) => {
  assert.deepEqual(await anOldRequestIsMadeAgain(t, "refused"), {
    timeOfTheRequestStays: true,
    sentIntoARun: 0,
    given: ["older", "newer", "newest"],
    replies: ["Answer 1.", "Answer 2.", "Answer 3."],
  });
});

test("H5 (an old request on record with nothing held, as the last worker leaves it, and the request made again is taken): the newer message gets its turn at once, is not sent ahead of the stopped one, and one turn answers both", async (t) => {
  assert.deepEqual(await anOldRequestIsMadeAgain(t, "taken", { fromTheLastWorker: true }), {
    timeOfTheRequestStays: true,
    sentIntoARun: 0,
    given: ["older", "older+newest"],
    replies: ["Answer 2."],
  });
});

test("H6 (the same, refused): the newer message is held behind the run and answered after its reply", async (t) => {
  assert.deepEqual(await anOldRequestIsMadeAgain(t, "refused", { fromTheLastWorker: true }), {
    timeOfTheRequestStays: true,
    sentIntoARun: 0,
    given: ["older", "newest"],
    replies: ["Answer 1.", "Answer 2."],
  });
});

test("H7 (three conversations wait for an unreadable list while a run of a fourth ends): the fourth's reply is posted in the same round, and the round costs one read of the list for each turn that waits", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const others = ["CAAAAAAA", "CBBBBBBB", "CCCCCCCC"];
  for (const [i, channel] of others.entries()) await h.sayIn(channel, at(i + 1), `question ${i}`);
  await h.say(at(4), ASIDE);
  assert.deepEqual(statuses(h), ["following", "following", "following", "following"]);
  await h.gateway.settled();
  await delay(30);

  listOfRunsFails(w);
  for (const n of [1, 2, 3]) lost(w, idOf(n));
  await h.pass(40);
  assert.deepEqual(statuses(h), ["following", "following", "following", "following"]);

  w.finish(idOf(4), "The plan is ready.");
  const reads = w.listReads();
  await h.pass(40);
  assert.deepEqual(w.replies(), ["The plan is ready."]);
  assert.deepEqual(statuses(h), ["following", "following", "following", "done"]);
  assert.equal(w.listReads() - reads, 3);
});

test("H8 (a friend's turn waits for the list and the owner writes): no run is asked to stop, nothing is sent while the list fails, and each message gets its own answer in order when the list shows the retry", async (t) => {
  const w = world(t);
  w.state.cancel = stopsWhatIsGoing(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), ASIDE, FRIEND);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  listOfRunsFails(w);
  retried(w, idOf(1), RETRY);
  await h.tick(2);

  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the owner's message is held");
  await h.gateway.settled();
  await h.tick(3);
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 1);

  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 2 ? "I have not sent it." : undefined);
  w.finish(RETRY, "The plan is ready.");
  await h.follow(() => h.ended());
  assert.deepEqual(given(w), ["aside", "newer"]);
  assert.deepEqual(
    w.sends.map((sent) => sent.merged),
    [false, false],
  );
  assert.deepEqual(w.replies(), ["The plan is ready.", "I have not sent it."]);
});

// What the owner sees when the run itself cannot be read (the whole API fails, or answers 401):
// the turn is followed for its day like the one that waits for the list, and after the wait the
// owner is told once that Paperclip is not saying how the run goes.
test("H9 (the run itself cannot be read, for longer than the wait): the turn stays followed and nothing is sent, and its owner is told once that Paperclip does not say how the run goes", async (t) => {
  const w = world(t);
  // Ten minutes in production.
  const h = worker(t, w, { timing: { retryListWaitMs: 80, inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  w.state.apiDown = () => 503;
  lost(w, idOf(1));
  await h.tick(2);
  assert.deepEqual(w.posts(), [], "nothing is said before the wait is over");
  await delay(120);
  for (let look = 0; look < 4; look++) await h.tick(2);
  assert.deepEqual(statuses(h), ["following"]);
  assert.equal(w.sends.length, 1);
  assert.deepEqual(w.posts(), [unreadRunNotice()]);
});

// ══ The diff from d886c7a to 494baec ══════════════════════════════════════════════════════════
// A message sent while Paperclip's list of runs cannot be read has the run Paperclip answers
// with looked at (`missedBy`): a run that had started before the message was sent, and is working
// or ended, never read the message, so the message's turn is given up (the first design held the
// message and sent it again; see W1). A run that waits, or started after the send, is the turn's.

const RETRY_OF_THE_RETRY = idOf(902);
const LOST_TRACK =
  ":warning: I lost track of this run: the run failed, and Paperclip could not say whether it tried again. It may have done some of the work. Reply here and I'll check what was done before continuing.";

/**
 * The older message's run has failed, Paperclip's retry of it is at work on the older message
 * (made three hours ago), the list of runs cannot be read, and the older message's turn has been
 * given up at the end of its day.
 */
async function aRetryWorksAndNoTurnHasIt(t: TestContext, w: World) {
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  listOfRunsFails(w);
  const retry = retried(w, idOf(1), RETRY);
  retry.createdAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  retry.startedAt = retry.createdAt;
  await h.tick(2);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  assert.deepEqual(statuses(h), ["failed"]);
  return { h, retry };
}

// ── W1. A message sent without the list into a run that is already at work is given up ────────
// Paperclip folds the message into a run of the conversation that is going, and a run at work
// never reads it. Whether Paperclip ever acts on the message cannot be told (it keeps the message
// for a retry of that run), so the message's turn is given up at once: failed, the owner told
// once that the run was lost track of. The run is not asked to stop, the message is not sent
// again, and the run's reply is not posted as the answer to the message. (Before 2026-12-09 the
// run was remembered and stopped, and the message was held and sent again when it had ended.)

const MISSED_NOTICE =
  ":warning: I lost track of this run: Paperclip put this message into a run that was already going, and that run may not read it. It may have done some of the work. Reply here and I'll check what was done before continuing.";
const SECOND_RETRY_WAITS = "it is retried, and the second retry waits";
const SECOND_RETRY_WORKS = "it is retried, and the second retry works";

/**
 * The newer message is sent without the list into the retry at work, and its turn is given up.
 * Then the retry ends (it succeeds, or its process is lost and Paperclip retries it again, the
 * second retry waiting or at work), the list is readable again or not, and the owner writes a
 * later message.
 */
async function aMessageSentIntoTheRetryIsGivenUp(
  t: TestContext,
  how: "it succeeds" | typeof SECOND_RETRY_WAITS | typeof SECOND_RETRY_WORKS,
  list: "still cannot be read" | "is back",
) {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h } = await aRetryWorksAndNoTurnHasIt(t, w);
  w.state.answer = (n) => (n >= 3 ? "I have not sent it." : undefined);

  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.status === "failed", "the newer message's turn is given up");
  await h.gateway.settled();
  const givenUp = {
    turns: statuses(h),
    failureKind: h.turns()[1]?.failure_kind,
    sends: w.sends.length,
    sentIntoARun: w.sends.filter((sent) => sent.merged).length,
    told: w.posts().filter((text) => text === MISSED_NOTICE).length,
    askedToStop: [...w.cancels],
  };

  // The retry ends; the working run's reply is not the answer to anything.
  if (how === "it succeeds") {
    w.finish(RETRY, "The draft went to the whole team.");
  } else {
    const made = retried(w, RETRY, RETRY_OF_THE_RETRY);
    if (how === SECOND_RETRY_WAITS) {
      made.status = "scheduled_retry";
      delete made.startedAt;
    }
  }
  if (list === "is back") w.state.apiDown = () => 0;
  for (let look = 0; look < 6; look++) await h.tick(1);
  const sendsAfterTheRetryEnded = w.sends.length;

  // The owner writes again: this message is handled as usual.
  await h.say(at(3), NEWEST);
  if (how !== "it succeeds") {
    // It waits behind the run that is going (the list shows it), and gets its own run after.
    await until(() => h.turns()[2]?.failure_kind === "run_ahead", "the later message waits");
    await h.gateway.settled();
    assert.equal(w.sends.length, sendsAfterTheRetryEnded, "nothing is sent while the run goes");
    w.finish(RETRY_OF_THE_RETRY, "The draft went to the whole team.");
  }
  await h.follow(() => h.ended());
  await delay(50);
  return {
    givenUp,
    sendsAfterTheRetryEnded,
    turns: statuses(h),
    laterMessageSentIntoARun: w.sends.at(-1)?.merged,
    askedToStop: w.cancels,
    given: given(w),
    replies: w.replies(),
  };
}

const GIVEN_UP_ONCE = {
  turns: ["failed", "failed"],
  failureKind: "outcome_unknown",
  sends: 2,
  sentIntoARun: 1,
  told: 1,
  askedToStop: [],
};

test("W1 control: a message sent without the list into a retry at work is given up, and the retry is not stopped; the retry's success is not the message's answer, and a later message is answered by a run of its own", async (t) => {
  assert.deepEqual(
    await aMessageSentIntoTheRetryIsGivenUp(t, "it succeeds", "still cannot be read"),
    {
      givenUp: GIVEN_UP_ONCE,
      sendsAfterTheRetryEnded: 2,
      turns: ["failed", "failed", "done"],
      laterMessageSentIntoARun: false,
      askedToStop: [],
      given: ["older", "newer", "newest"],
      replies: [LOST_TRACK, MISSED_NOTICE, "I have not sent it."],
    },
  );
});

for (const second of [SECOND_RETRY_WAITS, SECOND_RETRY_WORKS] as const) {
  test(`W1, with the list back (${second}): the given-up message is not sent again, nobody asks the second retry to stop, and a later message waits behind it and is answered by a run of its own, once`, async (t) => {
    assert.deepEqual(await aMessageSentIntoTheRetryIsGivenUp(t, second, "is back"), {
      givenUp: GIVEN_UP_ONCE,
      sendsAfterTheRetryEnded: 2,
      turns: ["failed", "failed", "done"],
      laterMessageSentIntoARun: false,
      askedToStop: [],
      given: ["older", "newer", "newest"],
      replies: [LOST_TRACK, MISSED_NOTICE, "I have not sent it."],
    });
  });
}

test("W1, with the list back, control: when the retry has succeeded, a later message is answered by a run of its own, and the retry's reply is not posted", async (t) => {
  assert.deepEqual(await aMessageSentIntoTheRetryIsGivenUp(t, "it succeeds", "is back"), {
    givenUp: GIVEN_UP_ONCE,
    sendsAfterTheRetryEnded: 2,
    turns: ["failed", "failed", "done"],
    laterMessageSentIntoARun: false,
    askedToStop: [],
    given: ["older", "newer", "newest"],
    replies: [LOST_TRACK, MISSED_NOTICE, "I have not sent it."],
  });
});

/**
 * The day-bound case itself, for a message that was already held when the day ended: the owner
 * wrote while the older message's turn still waited for the list, so the newer message's turn
 * began then, and is sent when the older turn is given up. It is sent without the list into the
 * retry at work: its turn is given up, as in the cases above.
 */
async function aHeldMessageIsSentWhenTheDayIsOver(
  t: TestContext,
  retryAtWork: "made before the newer message came" | "made after the newer message came",
) {
  const w = world(t);
  w.state.cancel = stopsWhatIsGoing(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  listOfRunsFails(w);
  const old = retried(w, idOf(1), RETRY);
  old.createdAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  old.startedAt = old.createdAt;
  await h.tick(2);

  // The owner writes. The run on record has ended, so nothing is stopped, and two minutes on the
  // newer message is held behind the older one's turn.
  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run on record");
  await delay(30);
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 130 WHERE redirect_asked > 0",
  );
  await h.tick(3);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");
  await h.gateway.settled();
  const sentWhileTheOlderTurnWasFollowed = w.sends.length - 1;

  // Paperclip's retries go on meanwhile: the first one's process is lost, and a second is made.
  if (retryAtWork === "made after the newer message came") {
    retried(w, RETRY, RETRY_OF_THE_RETRY);
  }
  const atWork = retryAtWork === "made after the newer message came" ? RETRY_OF_THE_RETRY : RETRY;

  // The older turn's day is over, and it is given up. The newer message is sent, without the list,
  // into the retry at work, and its turn is given up too.
  h.rewrite(`UPDATE active_turns SET started_at = started_at - 90000 WHERE ts = '${at(1)}'`);
  for (let look = 0; look < 40 && w.sends.length < 2; look++) await h.tick(1);
  await until(() => h.turns()[1]?.status === "failed", "the newer message's turn is given up");
  await h.gateway.settled();
  await delay(80);
  const afterTheDay = {
    sentWhileTheOlderTurnWasFollowed,
    turns: statuses(h),
    sends: w.sends.length,
    sentIntoARun: w.sends.filter((sent) => sent.merged).length,
    askedToStop: [...w.cancels],
    told: w.posts().filter((text) => text === MISSED_NOTICE).length,
  };

  // The retry ends, and the list is back: a later message gets a run of its own.
  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 3 ? "I have not sent it." : undefined);
  w.finish(atWork, "The draft went to the whole team.");
  await h.say(at(3), NEWEST);
  await h.follow(() => h.ended());
  await delay(50);
  return {
    afterTheDay,
    turns: statuses(h),
    askedToStop: w.cancels,
    given: given(w),
    replies: w.replies(),
  };
}

const HELD_MESSAGE_IS_GIVEN_UP = {
  afterTheDay: {
    sentWhileTheOlderTurnWasFollowed: 0,
    turns: ["failed", "failed"],
    sends: 2,
    sentIntoARun: 1,
    // Only the request for the run on record when the owner wrote: no retry is asked to stop.
    askedToStop: [idOf(1)],
    told: 1,
  },
  turns: ["failed", "failed", "done"],
  askedToStop: [idOf(1)],
  given: ["older", "newer", "newest"],
  replies: [LOST_TRACK, MISSED_NOTICE, "I have not sent it."],
};

test("W1, at the day's end, control: a message held behind a turn that waited for the list is sent without it when that turn is given up, into the retry at work: its turn is given up, the retry is not stopped, and a later message is answered by its own run", async (t) => {
  assert.deepEqual(
    await aHeldMessageIsSentWhenTheDayIsOver(t, "made before the newer message came"),
    HELD_MESSAGE_IS_GIVEN_UP,
  );
});

test("W1, at the day's end: the same when the retry at work was made while the message was held", async (t) => {
  assert.deepEqual(
    await aHeldMessageIsSentWhenTheDayIsOver(t, "made after the newer message came"),
    HELD_MESSAGE_IS_GIVEN_UP,
  );
});

// ── W2. A retry that waits takes the message, starts, and is then read as "was working" ───────
// A run that waits takes the newer message for its prompt. The gateway reads the run after
// Paperclip has answered, and goes by the status it reads. A run that starts between the two (a
// queued one does so at Paperclip's next step) reads "running" and was made long before: it is
// judged a run the message never reached, is asked to stop while it works on that very message,
// and the message is sent again when it has ended.

async function aWaitingRetryTakesTheMessage(
  t: TestContext,
  starts: "after the gateway has read it" | "before the gateway reads it",
) {
  const w = world(t);
  // As where Paperclip does not carry the stop out: the run goes on.
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h, retry } = await aRetryWorksAndNoTurnHasIt(t, w);
  // A retry that waits has not been taken up: no start on record.
  retry.status = "scheduled_retry";
  delete retry.startedAt;
  if (starts === "before the gateway reads it") {
    // Its hour comes between Paperclip's answer to the message and the gateway's read of the run:
    // the read is the first thing asked about the retry after it took the message.
    w.state.apiDown = (what) => {
      const took = w.sends.some((sent) => sent.merged);
      if (what === `GET /api/heartbeat-runs/${RETRY}` && took) {
        if (retry.status === "scheduled_retry") {
          retry.status = "running";
          retry.startedAt = new Date().toISOString();
        }
      }
      return what.startsWith("GET /api/companies/") ? 503 : 0;
    };
  }

  w.state.answer = (n) => (n >= 2 ? "I have not sent it, said a second run." : undefined);
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  await delay(80);
  const tookTheRetryForItsOwn = h.turns()[1]?.run_id === RETRY;
  // The retry has the newer message for its prompt, and does what it says.
  assert.ok(retry.prompt.includes(NEWER), "the retry did not take the newer message");
  for (let look = 0; look < 8; look++) await h.tick(1);
  w.finish(RETRY, "I have not sent it.");
  await h.follow(() => h.ended());
  await delay(50);
  return {
    tookTheRetryForItsOwn,
    askedToStop: w.cancels,
    runsThatDidTheNewerMessage: [...w.runs.values()].filter(
      (run) => run.prompt.includes(NEWER) && run.status === "succeeded",
    ).length,
    replies: w.replies(),
  };
}

const THE_RETRY_ANSWERS_THE_MESSAGE_ONCE = {
  tookTheRetryForItsOwn: true,
  askedToStop: [],
  runsThatDidTheNewerMessage: 1,
  replies: [LOST_TRACK, "I have not sent it."],
};

test("W2 control: a retry that waits takes a message sent without the list, is the message's run, and answers it once", async (t) => {
  assert.deepEqual(
    await aWaitingRetryTakesTheMessage(t, "after the gateway has read it"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

test("W2: the same when the retry starts on the message before the gateway reads it: it is not asked to stop, and the message is not run a second time", async (t) => {
  assert.deepEqual(
    await aWaitingRetryTakesTheMessage(t, "before the gateway reads it"),
    THE_RETRY_ANSWERS_THE_MESSAGE_ONCE,
  );
});

// ── What held in the diff to 494baec ──────────────────────────────────────────────────────────

// There is no state any more in which a message is held behind a retry it was sent into: that
// message's turn is given up when the answer comes. So H10 (the worker is restarted while such a
// message is held) is replaced by the nearest case that exists: the worker is restarted right
// after the turn was given up.
test("H10 (the worker is restarted right after a message sent without the list into a retry at work was given up): the next worker does not send the message again, does not stop the retry, and does not tell the owner a second time", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h: before } = await aRetryWorksAndNoTurnHasIt(t, w);
  w.state.answer = (n) => (n >= 3 ? "Answer 3." : undefined);
  await before.say(at(2), NEWER);
  await until(() => before.turns()[1]?.status === "failed", "the newer message's turn is given up");
  await before.gateway.settled();
  await before.gateway.stop(0);

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  for (let look = 0; look < 12; look++) await after.tick(1);
  await delay(80);
  w.finish(RETRY, "The draft went to the whole team.");
  for (let look = 0; look < 8; look++) await after.tick(1);
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(after),
      sends: w.sends.length,
      sentIntoARun: w.sends.filter((sent) => sent.merged).length,
      given: given(w),
      askedToStop: w.cancels,
      told: w.posts().filter((text) => text === MISSED_NOTICE).length,
      replies: w.replies(),
    },
    {
      turns: ["failed", "failed"],
      sends: 2,
      sentIntoARun: 1,
      given: ["older", "newer"],
      askedToStop: [],
      told: 1,
      replies: [LOST_TRACK, MISSED_NOTICE],
    },
  );
});

test("H11 (the worker is stopped while the run Paperclip answered with is being read): the message is never answered with the other run's reply and is not run twice", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h: before } = await aRetryWorksAndNoTurnHasIt(t, w);
  // The read of the retry, after it took the message, is answered only when the test says so.
  const api = (before.gateway as unknown as { api: { getRun: (id: string) => Promise<unknown> } })
    .api;
  const read = api.getRun.bind(api);
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let reading = false;
  api.getRun = async (id: string) => {
    if (id === RETRY && w.sends.some((sent) => sent.merged)) {
      reading = true;
      await answered;
    }
    return read(id);
  };
  w.state.answer = (n) => (n >= 3 ? "I have not sent it." : undefined);
  before.say(at(2), NEWER).catch(() => {});
  await until(() => reading, "the gateway reads the run Paperclip answered with");
  const stopped = before.gateway.stop();
  await delay(30);
  answer();
  await stopped;

  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  for (let look = 0; look < 12; look++) await after.tick(1);
  await delay(80);
  assert.notEqual(after.turns()[1]?.run_id, RETRY, "the retry was taken for the message's run");
  w.finish(RETRY, "The draft went to the whole team.");
  await after.follow(() => after.ended());
  await delay(50);
  assert.ok(
    !w.replies().includes("The draft went to the whole team."),
    "the retry's reply was posted as an answer",
  );
  // The reply of the other run is never the message's answer, and no run of its own is made for
  // the message twice. The stopped worker's send got no answer on record, so the next worker
  // sends the message once more: Paperclip folds it into the retry again, which is read as before
  // and the turn is given up. Both sends went into the retry, which does not read either.
  assert.deepEqual(
    w.sends.map((sent) => [sent.runId, sent.merged]),
    [
      [idOf(1), false],
      [RETRY, true],
      [RETRY, true],
    ],
  );
  assert.equal(
    [...w.runs.values()].filter((run) => run.prompt.includes(NEWER)).length,
    0,
    "a run was made for the newer message",
  );
  assert.deepEqual(
    { replies: w.replies(), askedToStop: w.cancels, turns: statuses(after), sends: w.sends.length },
    {
      // The turn is given up with the notice, once, and the message is not sent again.
      replies: [LOST_TRACK, MISSED_NOTICE],
      askedToStop: [],
      turns: ["failed", "failed"],
      sends: 3,
    },
  );
});

test("H12 (a message sent without the list starts a run of its own, which answers while the gateway still reads it): the answer is not lost, and is posted once", async (t) => {
  const w = world(t);
  listOfRunsFails(w);
  const h = worker(t, w);
  const api = (h.gateway as unknown as { api: { getRun: (id: string) => Promise<unknown> } }).api;
  const read = api.getRun.bind(api);
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let reading = false;
  api.getRun = async (id: string) => {
    if (id === idOf(1) && !reading) {
      reading = true;
      await answered;
    }
    return read(id);
  };
  const said = h.say(at(1), OLDER);
  await until(() => reading, "the gateway reads the run Paperclip answered with");
  w.finish(idOf(1), "The draft went to the whole team.");
  await delay(40);
  assert.deepEqual(w.replies(), [], "nothing is posted before the run is known to be the turn's");
  answer();
  await said;
  await h.follow(() => h.ended());
  assert.deepEqual(statuses(h), ["done"]);
  assert.deepEqual(w.replies(), ["The draft went to the whole team."]);
  assert.deepEqual(w.cancels, []);
});

// ══ After the ninth review ══
// A message sent without the list into a run at work is given up (W1 above); these are the
// edges of that rule, and the other changes made with it.

test("C1 (the run Paperclip folded a message into ends before the gateway reads it, and had begun before the message was sent): the message's turn is given up, the run's reply is not posted for the message, and the message is not sent again", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h } = await aRetryWorksAndNoTurnHasIt(t, w);
  // The retry succeeds between Paperclip's answer to the message and the gateway's read of it.
  w.state.apiDown = (what) => {
    if (what === `GET /api/heartbeat-runs/${RETRY}` && w.sends.some((sent) => sent.merged)) {
      if (w.runs.get(RETRY)?.status === "running")
        w.finish(RETRY, "The draft went to the whole team.");
    }
    return what.startsWith("GET /api/companies/") ? 503 : 0;
  };
  w.state.answer = (n) => (n >= 3 ? "I have not sent it." : undefined);
  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.status === "failed", "the newer message's turn is given up");
  for (let look = 0; look < 8; look++) await h.tick(1);
  await delay(50);
  assert.equal(w.runs.get(RETRY)?.status, "succeeded");
  assert.deepEqual(
    {
      turns: statuses(h),
      sends: w.sends.length,
      askedToStop: w.cancels,
      replies: w.replies(),
    },
    {
      turns: ["failed", "failed"],
      sends: 2,
      askedToStop: [],
      replies: [LOST_TRACK, MISSED_NOTICE],
    },
  );
});

test("C2 (a message is sent without the list and the run Paperclip answered with cannot be read either): the run is taken for the message's, as documented: the turn follows it and nothing is given up", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const { h } = await aRetryWorksAndNoTurnHasIt(t, w);
  w.state.apiDown = (what) =>
    what.startsWith("GET /api/companies/") ||
    (what.startsWith("GET /api/heartbeat-runs/") && w.sends.some((sent) => sent.merged))
      ? 503
      : 0;
  h.say(at(2), NEWER).catch(() => {});
  await until(() => w.sends.length >= 2, "the newer message is sent");
  for (let look = 0; look < 8; look++) await h.tick(1);
  await delay(50);
  assert.deepEqual(
    {
      turns: statuses(h),
      run: h.turns()[1]?.run_id,
      failureKind: h.turns()[1]?.failure_kind,
      sends: w.sends.length,
      askedToStop: w.cancels,
      told: w.posts().filter((text) => text === MISSED_NOTICE).length,
    },
    {
      // The turn's own handler awaits the run it was given: it is not given up.
      turns: ["failed", "running"],
      run: RETRY,
      failureKind: null,
      sends: 2,
      askedToStop: [],
      told: 0,
    },
  );
});

/**
 * A followed turn whose run is not readable (or whose failed run's retry cannot be looked for) for
 * the wait is told once. The worker is then replaced, and the wait passes again.
 */
async function aNoticeOfTheWaitSurvivesARestart(t: TestContext, what: "the list" | "the run") {
  const w = world(t);
  const timing = { retryListWaitMs: 80, inTurnCapMs: 40 };
  const before = worker(t, w, { timing });
  await before.say(at(1), OLDER);
  assert.deepEqual(statuses(before), ["following"]);
  await before.gateway.settled();
  await delay(30);
  if (what === "the list") listOfRunsFails(w);
  else w.state.apiDown = () => 503;
  lost(w, idOf(1));
  const notice = what === "the list" ? UNSEEN : unreadRunNotice();
  const told = () => w.posts().filter((text) => text.includes(notice)).length;
  await before.tick(2);
  await delay(120);
  for (let look = 0; look < 4; look++) await before.tick(2);
  const first = told();
  await before.gateway.stop(0);

  const after = worker(t, w, { dataDir: before.dataDir, timing });
  after.gateway.start();
  await after.tick(2);
  await delay(120);
  for (let look = 0; look < 4; look++) await after.tick(2);
  return {
    first,
    second: told(),
    turns: statuses(after),
    failed: w.posts().filter((text) => text.startsWith(":x:")),
  };
}

for (const what of ["the list", "the run"] as const) {
  test(`C3 (${what} cannot be read for longer than the wait, and the worker is restarted): the owner was told once, and the next worker does not tell them again after the wait has passed once more`, async (t) => {
    assert.deepEqual(await aNoticeOfTheWaitSurvivesARestart(t, what), {
      first: 1,
      second: 1,
      turns: ["following"],
      failed: [],
    });
  });
}

test("C4 (a failed run carries no time of its end, the list is readable and shows no retry): the turn is failed, and the owner told once, after the time a retry takes to appear, and is not left followed", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { retryAppearsWithinMs: 80, inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  const run = lost(w, idOf(1));
  delete run.finishedAt;
  await h.tick(2);
  await delay(120);
  await h.follow(() => h.ended());
  for (let look = 0; look < 4; look++) await h.tick(1);
  assert.deepEqual(statuses(h), ["failed"]);
  assert.equal(w.posts().filter((text) => text.startsWith(":x:")).length, 1);
  assert.equal(w.sends.length, 1);
});

test("C5 (a turn's send got no answer on record, and the conversation has a retry that carries the turn's wake reason): the retry is not taken for the run the message started, and the turn is not answered with its reply", async (t) => {
  const w = world(t);
  const before = worker(t, w, { timing: { inTurnCapMs: 40 } });
  // Paperclip is asked, and the worker ends before an answer is on record.
  const sessions = (
    before.gateway as unknown as {
      ctx: { agents: { sessions: { sendMessage: (...args: unknown[]) => Promise<unknown> } } };
    }
  ).ctx.agents.sessions;
  let reason = "";
  sessions.sendMessage = (_id, _company, options) => {
    reason = (options as { reason: string }).reason;
    return new Promise(() => {});
  };
  before.say(at(1), OLDER).catch(() => {});
  await until(() => reason !== "", "the message is sent");
  await before.gateway.stop(0);
  assert.equal(w.sends.length, 0);

  // Paperclip has a retry of another run in the conversation, which carries the turn's reason.
  const retry = w.add({
    id: RETRY,
    status: "running",
    retryOfRunId: idOf(50),
    wakeReason: reason,
    prompt: "something else",
  });
  w.state.answer = (n) => (n >= 1 ? "Answer 1." : undefined);
  const after = worker(t, w, { dataDir: before.dataDir, timing: { inTurnCapMs: 40 } });
  after.gateway.start();
  for (let look = 0; look < 8; look++) await after.tick(1);
  await delay(50);
  assert.notEqual(after.turns()[0]?.run_id, RETRY, "the retry was taken for the turn's run");
  assert.deepEqual(w.replies(), [], "no reply was posted yet");
  // The retry ends; the message gets a run of its own and is answered by it.
  w.finish(retry.id, "Another message's answer.");
  await after.follow(() => after.ended());
  await delay(50);
  assert.deepEqual(w.replies(), ["Answer 1."]);
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0]?.merged, false);
});

test("C6 (a request to stop a run was made long ago, nothing waits behind the turn any more, and the run fails by itself and is retried): the retry is not asked to stop, and its reply is posted for the turn", async (t) => {
  const w = world(t);
  w.state.cancel = stopsWhatIsGoing(w);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);
  h.rewrite(`UPDATE active_turns SET redirect_asked = ${Math.floor(Date.now() / 1000) - 300}`);
  retried(w, idOf(1), RETRY);
  await h.tick(4);
  await delay(40);
  assert.deepEqual(w.cancels, []);
  w.finish(RETRY, "The draft went to the whole team.");
  await h.follow(() => h.ended());
  assert.deepEqual(w.cancels, []);
  assert.deepEqual(statuses(h), ["done"]);
  assert.deepEqual(w.replies(), ["The draft went to the whole team."]);
});
