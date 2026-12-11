/**
 * A seventh outside review, of 2026-12-09, of the gateway at commit 2b8f904. Sections A and B are
 * sequences in which it does not do what its README says: each has a control that passes, and a
 * test whose title states what should hold and which fails on this code. Section C holds
 * sequences the review tried to break and could not: those tests pass.
 *
 * The harness is the one of gateway-review-6.test.ts, with these additions: `state.apiDown`
 * names the status Paperclip's REST API answers a request with, `state.slackHold` and
 * `state.imageHold` make Slack take its time over a request, and `watchForSpin` counts how often
 * a conversation's queue asks for its next turn without letting anything else run.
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

const FRIEND = "UFRIEND1";
const BASE_TMP = os.tmpdir();
const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";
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
  };

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer board-key");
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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-7-test-"));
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

/** A request that is answered only when `release` is called. */
function gate() {
  let release = (): void => {};
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { closed, release };
}

/**
 * Counts how often a conversation's queue asks for its next turn without anything else getting
 * to run in between (no timer, no answer from Slack or Paperclip). A queue that does so without
 * end holds the whole worker: this stops the gateway at 2,000, so the test ends. Every worker of
 * this file is watched, so that a spin fails a test and does not hold the file.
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

// ── A. The worker spins for good when Slack is slow about a held message's hourglass or notice ──
// A turn that is held behind a run (or that Paperclip refused) is put on record as queued, with
// its next look 15 seconds on, and only then shows its hourglass or its "I couldn't start on this
// yet" notice. Its handler, and so the conversation's queue, waits for Slack's answer to that.
// When Slack takes longer than the 15 seconds (one request that times out takes 15), the follower
// takes the turn up meanwhile: it marks it running and puts its resend in line, behind whatever
// is in the queue. When what is in the queue is the loop that starts the waiting messages
// (`startWaiting`), that loop goes on once Slack has answered: a message waits, no turn is ahead
// by the record (the turn is `running`), so it calls `runWaitingTurn`, which returns at once
// because a resend is in line (`resendsInLine`, added for soak seed 104). The loop asks again,
// and again: it never lets the resend behind it run, and it awaits nothing that is not already
// settled, so no timer and no answer from Slack or Paperclip is handled by this worker again. The
// process uses a whole processor until something outside ends it.

async function slackIsSlowAbout(t: TestContext, what: "nothing" | "the hourglass" | "the notice") {
  const w = world(t);
  // Paperclip does not stop the run, so the owner's next message is held behind it.
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);

  const slow = gate();
  w.state.slackHold = (method, body) => {
    const hourglass =
      what === "the hourglass" &&
      method === "reactions.add" &&
      body.name === "hourglass_flowing_sand" &&
      body.timestamp === at(2);
    const notice =
      what === "the notice" && method === "chat.postMessage" && body.text === RUN_AHEAD_NOTICE;
    return hourglass || notice ? slow.closed : undefined;
  };
  h.say(at(2), NEWER).catch(() => {});
  await until(
    () => h.turns()[1]?.failure_kind === "run_ahead",
    "the message is held behind the run",
  );
  h.say(at(3), NEWEST).catch(() => {});
  await until(() => h.held().includes(`CISSUE:${at(3)}`), "the next message waits");
  await delay(30);
  // Where Slack has answered, the turn's handler is done with the hourglass.
  if (what !== "the hourglass") await h.gateway.settled();

  if (what === "the notice") {
    // A minute on the run is still there: the held turn is looked at, and says what it waits for.
    h.rewrite(
      "UPDATE active_turns SET started_at = started_at - 70, next_check_at = next_check_at - 20 WHERE status = 'queued'",
    );
    await h.gateway.followDueTurns();
    await until(() => w.posts().includes(RUN_AHEAD_NOTICE), "the notice is being posted");
  }
  // Slack has not answered for more than 15 seconds, and the follower makes its round.
  h.rewrite("UPDATE active_turns SET next_check_at = next_check_at - 20 WHERE status = 'queued'");
  await h.gateway.followDueTurns();
  // Now Slack answers.
  slow.release();
  await delay(100);
  if (h.seen.most >= SPIN) return { spun: true, given: given(w), replies: w.replies() };

  // The run ends, and everything is answered in the order it was written.
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.finish(idOf(1), "Answer 1.");
  await h.follow(() => h.ended());
  return { spun: h.seen.most >= SPIN, given: given(w), replies: w.replies() };
}

const ANSWERED_IN_ORDER = {
  spun: false,
  given: ["older", "newer", "newest"],
  replies: ["Answer 1.", "Answer 2.", "Answer 3."],
};

test("A control: a message held behind a run, and one behind that, are answered in order when the run has ended", async (t) => {
  assert.deepEqual(await slackIsSlowAbout(t, "nothing"), ANSWERED_IN_ORDER);
});

test("A1: when Slack takes more than 15 seconds over a held message's hourglass, the conversation's queue does not spin, and the messages are answered", async (t) => {
  assert.deepEqual(await slackIsSlowAbout(t, "the hourglass"), ANSWERED_IN_ORDER);
});

test("A2: when Slack takes more than 15 seconds over the notice of what a held message waits for, the conversation's queue does not spin, and the messages are answered", async (t) => {
  assert.deepEqual(await slackIsSlowAbout(t, "the notice"), ANSWERED_IN_ORDER);
});

// ── B. A followed turn whose run has failed is followed for good while the list of runs fails ──
// A run that ended without success is given up only after Paperclip's list of runs has shown no
// retry of it. While that list cannot be had (`recent === null` in `followTurn`), the turn is
// looked at again every 30 seconds, and that wait, unlike the others of a followed turn, has no
// end: not after the day a run is followed for. Until this commit that was one turn that was
// never called failed. Now the gateway goes by its own record first (`runAhead`): while that turn
// is `following`, nothing is sent in its conversation. Every later message there is held, told
// after a minute that "the run before it in this conversation is still going" (it failed, and
// the gateway has read that), and given up after two hours.

async function runListIs(t: TestContext, list: "there" | "failing") {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say(at(1), "what is due this week?");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  if (list === "failing") {
    w.state.apiDown = (what) => (what.startsWith("GET /api/companies/") ? 503 : 0);
  }
  w.fail(idOf(1), "the adapter process was lost", "process_lost");
  await first;
  await h.tick(4);

  // A day and an hour on. Paperclip made no retry, and still does not return its list of runs.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  const firstTurn = statuses(h)[0];

  // The owner writes again.
  w.state.answer = (n) => (n >= 2 ? "Friday is free." : undefined);
  h.say(at(2), "and what about Friday?").catch(() => {});
  await delay(30);
  // More than two minutes pass, then more than one, then more than two hours.
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 130 WHERE redirect_asked > 0",
  );
  await h.tick(4);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 70 WHERE status = 'queued'");
  await h.tick(4);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 7300 WHERE status = 'queued'");
  await h.tick(6);
  await delay(50);
  return {
    firstTurn,
    sent: w.sends.length,
    toldTheRunIsStillGoing: w.posts().includes(RUN_AHEAD_NOTICE),
    replies: w.replies(),
  };
}

test("B control: a run that failed and is not retried ends its turn, and the next message is answered", async (t) => {
  assert.deepEqual(await runListIs(t, "there"), {
    firstTurn: "failed",
    sent: 2,
    toldTheRunIsStillGoing: false,
    replies: ["Friday is free."],
  });
});

test("B: while Paperclip's list of runs fails, a turn whose run has failed is not followed past its day, and the conversation still takes messages", async (t) => {
  assert.deepEqual(await runListIs(t, "failing"), {
    firstTurn: "failed",
    sent: 2,
    toldTheRunIsStillGoing: false,
    // Nobody could say for a day whether Paperclip tried the run again, and the owner is told
    // that, not that it failed for good.
    replies: [
      ":warning: I lost track of this run: the run failed, and Paperclip could not say whether it tried again. It may have done some of the work. Reply here and I'll check what was done before continuing.",
      "Friday is free.",
    ],
  });
});

// The eighth review showed what ending the turn after a limited time cost: Paperclip's retry of
// the run, which only the list shows, was then on no turn's record, and the next message was sent
// into it. The turn now stays followed for its day, and the owner is told once what it waits for.
test("B, sooner: a turn whose run has failed tells the owner after a limited time that Paperclip does not say whether it tries again, stays followed, and ends as failed when the list shows no retry", async (t) => {
  const w = world(t);
  // Ten minutes in production. Long enough here that a slow runner still checks "nothing is
  // said yet" inside the wait (80 ms failed on CI on 2026-12-11).
  const h = worker(t, w, { timing: { retryListWaitMs: 400 } });
  const first = h.say(at(1), "what is due this week?");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  w.state.apiDown = (what) => (what.startsWith("GET /api/companies/") ? 503 : 0);
  w.fail(idOf(1), "the adapter process was lost", "process_lost");
  await first;
  await h.tick(3);
  assert.deepEqual(statuses(h), ["following"], "the list is waited for at first");
  assert.deepEqual(w.posts(), [], "and nothing is said yet");

  await delay(450);
  await h.tick(3);
  await h.tick(3);
  const told = w.posts().filter((text) => text.includes("isn't telling me whether it is trying"));
  assert.deepEqual(statuses(h), ["following"], "the turn is still followed");
  assert.equal(told.length, 1, "the owner is told once what the turn waits for");
  assert.ok(told[0]?.startsWith(":hourglass_flowing_sand: I hit a temporary problem: "));

  // The owner writes again while the list still fails: nothing is sent.
  w.state.answer = (n) => (n >= 2 ? "Friday is free." : undefined);
  h.say(at(2), "and what about Friday?").catch(() => {});
  await delay(30);
  assert.equal(w.sends.length, 1, "the next message is not sent while a retry may be going");

  // The list can be read again and shows no retry: the turn ends as failed, and the message
  // that waited is answered.
  w.state.apiDown = () => 0;
  await h.follow(() => h.ended());
  assert.deepEqual(statuses(h)[0], "failed");
  assert.ok(
    w.posts().some((text) => text.startsWith(":x:")),
    "the owner is told the run failed",
  );
  assert.deepEqual(w.replies(), ["Friday is free."]);
});

// ── A request to stop is on record with the time it was made ──────────────────────────────────
// The review suspected: every newer message of the owner moved the time a followed run was asked
// to stop, also when no new request was made. While that time is less than two minutes old the
// waiting messages get no turn, so an owner who kept writing saw nothing of them (no hourglass,
// no word of what they wait for) for as long as the run did not stop.

test("messages that keep coming do not move the time a followed run was asked to stop, and the waiting ones get their turn behind it", async (t) => {
  const w = world(t);
  // Paperclip takes the request, and the run goes on.
  w.state.cancel = (runId) => Response.json(runJson(w.runs.get(runId) as FakeRun));
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);

  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  // The request was made 100 seconds ago.
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 100 WHERE redirect_asked > 0",
  );
  const asked = h.turns()[0]?.redirect_asked ?? 0;
  assert.ok(asked > 0);

  await h.say(at(3), NEWEST);
  await delay(30);
  assert.equal(w.cancels.length, 1, "the run is asked once");
  assert.equal(h.turns()[0]?.redirect_asked, asked, "the time of the request stays");

  // Half a minute on, two minutes have passed since the request: the waiting messages get a
  // turn, which is held behind the run and says so.
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 30 WHERE redirect_asked > 0",
  );
  await h.tick(4);
  await until(() => h.turns().length === 2, "the waiting messages got a turn");
  await until(() => h.turns()[1]?.status === "queued", "it is held behind the run");
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.failure_kind]),
    [
      ["following", null],
      ["queued", "run_ahead"],
    ],
  );
});

// ── C. What the review tried to break, and could not ──────────────────────────────────────────

/** The retry Paperclip schedules for a run that hit a usage limit, with the same prompt. */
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

test("C1 (D1 with the API key refused): nothing is sent into a waiting run while Paperclip answers every request with 401, and each message gets its own answer when it answers again", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say(at(1), "what is due this week?");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  providerLimit(w, idOf(1));
  await first;
  await h.follow(() => h.turns()[0]?.run_id === RETRY);

  w.state.apiDown = () => 401;
  await h.say(at(2), ASIDE, FRIEND);
  await h.say(at(3), "and what about Friday?");
  await h.tick(8);
  assert.equal(w.sends.length, 1, "nothing is sent while the first turn follows a run");
  assert.match(w.runs.get(RETRY)?.prompt ?? "", /what is due this week\?$/);

  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.finish(RETRY, "Nothing is due this week.");
  await h.follow(() => h.ended());
  assert.deepEqual(
    w.sends.map((sent) => sent.merged),
    [false, false, false],
  );
  assert.deepEqual(w.replies(), ["Nothing is due this week.", "Answer 2.", "Answer 3."]);
});

test("C2 (D4 with someone else's message): a friend's message held behind the owner's run keeps the owner's next message from stopping that run, and all three are answered in order", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.say(at(2), ASIDE, FRIEND);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the friend's message is held");
  await h.gateway.settled();
  await h.say(at(3), NEWEST);
  await delay(40);
  await h.tick(4);
  assert.deepEqual(w.cancels, [], "the run is left to finish");
  assert.equal(w.sends.length, 1);

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.finish(idOf(1), "Answer 1.");
  await h.follow(() => h.ended());
  assert.deepEqual(given(w), ["older", "aside", "newest"]);
  assert.deepEqual(w.replies(), ["Answer 1.", "Answer 2.", "Answer 3."]);
});

const imageFile = {
  id: "FIMAGE",
  mimetype: "image/png",
  url_private_download: "https://files.slack.com/files-pri/TTEST-FIMAGE/download/image.png",
};

/**
 * The owner's message is held behind a followed run Paperclip did not stop at first. The next
 * message has the run stopped, and the run ends while the held turn is being sent again (it is on
 * record as `running`, so the stopped turn does not take it back): the held turn finds the
 * stopped messages waiting as it is about to be sent.
 */
async function stoppedWhileTheHeldTurnIsSentAgain(t: TestContext, w: World) {
  w.state.cancel = (runId, n) =>
    n === 1
      ? Response.json({ error: "forbidden" }, { status: 403 })
      : Response.json(runJson(w.runs.get(runId) as FakeRun));
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.sayIn("CISSUE", at(2), NEWER, OWNER, { subtype: "file_share", files: [imageFile] });
  await until(
    () => h.turns()[1]?.failure_kind === "run_ahead",
    "the message is held behind the run",
  );
  await h.gateway.settled();
  await h.say(at(3), NEWEST);
  await until(() => w.cancels.length === 2, "Paperclip was asked again, and took it");
  await h.gateway.settled();

  // The held turn is sent again, and takes its time over the image.
  const image = gate();
  w.state.imageHold = () => image.closed;
  await h.gateway.followDueTurns({ all: true });
  await until(() => h.turns()[1]?.status === "running", "the held turn is being sent again");
  // The run stops meanwhile, and its turn is handed on.
  w.stop(idOf(1));
  await h.gateway.followDueTurns({ all: true });
  assert.deepEqual(statuses(h), ["redirected", "running"]);
  return { h, image };
}

test("C3 (a turn that goes back as it is about to be sent): one turn then answers the stopped message and both newer ones, oldest first, once, and no hourglass is left", async (t) => {
  const w = world(t);
  const { h, image } = await stoppedWhileTheHeldTurnIsSentAgain(t, w);
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  image.release();
  await h.follow(() => h.ended());
  assert.deepEqual(given(w), ["older", "older+newer+newest"]);
  assert.deepEqual(statuses(h), ["redirected", "redirected", "done"]);
  assert.deepEqual(w.replies(), ["Answer 2."]);
  await h.tick(3);
  for (const n of [1, 2, 3]) {
    const marks = w.marks().get(at(n)) ?? new Set();
    assert.ok(!marks.has("hourglass_flowing_sand"), `message ${n} still carries the hourglass`);
    assert.ok(marks.has("white_check_mark"), `message ${n} is not marked as answered`);
  }
});

test("C4 (the worker ends right after such a turn went back): the next worker answers all three in one turn, once", async (t) => {
  const w = world(t);
  const { h: before, image } = await stoppedWhileTheHeldTurnIsSentAgain(t, w);
  // Slack does not answer when the turn takes its hourglass off, which comes after the write that
  // puts it back among the waiting and before the conversation's next turn is started.
  let holding = true;
  const never = new Promise<void>(() => {});
  w.state.slackHold = (method, body) =>
    holding && method === "reactions.remove" && body.timestamp === at(2) ? never : undefined;
  image.release();
  await until(
    () =>
      w.slack.some((call) => call.method === "reactions.remove" && call.body.timestamp === at(2)),
    "the turn went back among the waiting",
  );
  assert.deepEqual(statuses(before), ["redirected", "redirected"]);
  assert.equal(w.sends.length, 1);
  await before.gateway.stop(0);
  holding = false;

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.ended(), "every message was answered");
  assert.deepEqual(given(w), ["older", "older+newer+newest"]);
  assert.deepEqual(w.replies(), ["Answer 2."]);
});

test("C5 (two followed turns in one conversation): the owner's newer message has both runs stopped, and one turn answers all three, oldest first", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  // As a record an earlier build left: a second turn of the conversation with a run of its own.
  // Here the turn is first held behind the run (Paperclip is not asked to stop it: no API key
  // would be one reason), and the record is then changed.
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the message is held");
  await h.gateway.settled();
  const other = idOf(50);
  w.add({ id: other, status: "running", prompt: NEWER });
  h.rewrite(
    `UPDATE active_turns SET status = 'following', run_id = '${other}', failure_kind = NULL WHERE status = 'queued'`,
  );
  assert.deepEqual(statuses(h), ["following", "following"]);

  w.state.cancel = (runId) => Response.json(runJson(w.runs.get(runId) as FakeRun));
  w.cancels.length = 0;
  h.say(at(3), NEWEST).catch(() => {});
  await until(() => w.cancels.length === 2, "both runs were asked to stop");
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.stop(other);
  await h.tick(4);
  assert.equal(w.sends.length, 1, "nothing is sent while the other run is being stopped");
  w.stop(idOf(1));
  await h.follow(() => h.ended());
  assert.deepEqual(given(w), ["older", "older+newer+newest"]);
  assert.deepEqual(w.replies(), ["Answer 2."]);
});

test("C6 (restart with a turn held behind a run that was stopped meanwhile): the next worker, started more than two minutes later, gives the stopped message and the newer ones to one turn", async (t) => {
  const w = world(t);
  w.state.cancel = (runId, n) =>
    n === 1
      ? Response.json({ error: "forbidden" }, { status: 403 })
      : Response.json(runJson(w.runs.get(runId) as FakeRun));
  const before = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await before.say(at(1), OLDER);
  assert.deepEqual(statuses(before), ["following"]);
  await before.say(at(2), NEWER);
  await until(() => before.turns()[1]?.failure_kind === "run_ahead", "the message is held");
  await before.gateway.settled();
  await before.say(at(3), NEWEST);
  await until(() => w.cancels.length === 2, "Paperclip was asked again, and took it");
  await delay(30);
  await before.gateway.stop(0);
  assert.deepEqual(statuses(before), ["following", "queued"]);
  w.stop(idOf(1));
  before.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 130 WHERE redirect_asked > 0",
  );

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.ended(), "every message was answered");
  assert.deepEqual(given(w), ["older", "older+newer+newest"]);
  assert.deepEqual(w.replies(), ["Answer 2."]);
});
