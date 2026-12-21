/**
 * One run per conversation. Paperclip folds a message sent while a run of the same conversation
 * is still going into that run, and answers with that run's ID: a run already working never reads
 * the new message. The gateway therefore stops a followed run for the owner's newer message,
 * sends nothing while a run of its conversation is going, never takes a run another turn has,
 * and passes on no more of a long prompt than Paperclip keeps.
 *
 * The fake Paperclip below does what Paperclip does: a message sent to a session that has a run
 * queued, scheduled for retry or running is merged into that run, which keeps its ID.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID } from "#constants";
import { API, config, OWNER } from "#fixtures";
import { PaperclipApi } from "#paperclip-api";
import { NO_ANSWER_NOTICE, SlackGateway, type SlackGatewayTiming } from "#slack-gateway";
import { classifyTurnFailure, failedNotice, queuedNotice, RunAheadError } from "#turn-failures";

const FRIEND = "UFRIEND1";
const BASE_TMP = os.tmpdir();
const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Try again at Dec 12th, 2026 9:08 AM.";
const RUN_AHEAD_NOTICE =
  ":hourglass_flowing_sand: I couldn't start on this yet: the run before it in this conversation is still going. Your message is queued and I'll run it as soon as that run has ended.";
const CONV_KEY = "CISSUE:top";
const TASK_KEY = `plugin:${PLUGIN_ID}:session:slack:${CONV_KEY}`;

/** Run IDs the fake issues, and ones the tests make up. */
const idOf = (n: number): string => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const RETRY = idOf(901);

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
    /** Paperclip's answer to a request to stop a run. By default it takes it and the run goes on. */
    cancel: (runId: string): Response | Promise<Response> => {
      const run = runs.get(runId);
      return run
        ? Response.json(runJson(run))
        : Response.json({ error: "no run" }, { status: 404 });
    },
    /** For the n-th message sent (from 1): a run ID to answer with, or "hang" (a string no run has) for no answer. */
    sendRun: (_n: number): string | undefined => undefined,
    /** For the n-th message sent (from 1): the reply its new run gives a moment after it starts. */
    answer: (_n: number): string | undefined => undefined,
    /** Runs while Paperclip is asked for the agent's runs. */
    onList: (): void => {},
    lists: 0,
  };

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer board-key");
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        return state.cancel(cancel[1] ?? "");
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run
          ? Response.json(runJson(run))
          : Response.json({ error: "no run" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        assert.equal(url.searchParams.get("agentId"), "agent-1");
        state.lists++;
        state.onList();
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
      return Response.json({ ok: true, channel: { id: "DOWNER", name: "dm", is_im: true } });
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

  const makeContext = (): PluginContext =>
    ({
      logger: { info() {}, warn() {}, error() {} },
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
            if (options.onEvent)
              listeners.set(sessionId, [...(listeners.get(sessionId) ?? []), options.onEvent]);
            const planned = state.sendRun(sends.length);
            if (planned === "hang") return new Promise<{ runId: string }>(() => {});
            if (planned) {
              sent.runId = planned;
              sessionOfRun.set(planned, sessionId);
              return { runId: planned };
            }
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
              return { runId: going.id };
            }
            const run = add({
              id: idOf(++counter.runs),
              status: "running",
              taskKey,
              wakeReason: options.reason,
              prompt: options.prompt,
            });
            sent.runId = run.id;
            sessionOfRun.set(run.id, sessionId);
            const reply = state.answer(sends.length);
            if (reply !== undefined) setTimeout(() => finish(run.id, reply), 10);
            return { runId: run.id };
          },
        },
      },
    }) as unknown as PluginContext;

  const marks = () =>
    slack
      .filter((call) => call.method.startsWith("reactions."))
      .map(
        (call) =>
          `${call.method === "reactions.add" ? "+" : "-"}${String(call.body.name)}@${String(call.body.timestamp)}`,
      );
  /** The reactions each message has at the end, from what was added and removed. */
  const marksNow = (): Record<string, string[]> => {
    const now = new Map<string, Set<string>>();
    for (const mark of marks()) {
      const sign = mark.slice(0, 1);
      const rest = mark.slice(1);
      const [name = "", at = ""] = rest.split("@");
      const set = now.get(at) ?? new Set<string>();
      if (sign === "+") set.add(name);
      else set.delete(name);
      now.set(at, set);
    }
    return Object.fromEntries([...now].map(([at, names]) => [at, [...names].toSorted()]));
  };
  return {
    runs,
    slack,
    cancels,
    sends,
    state,
    emit,
    finish,
    stop,
    add,
    makeContext,
    marks,
    marksNow,
    posts: () =>
      slack
        .filter((call) => call.method === "chat.postMessage")
        .map((call) => String(call.body.text)),
    added: (name: string, ts: string) => marks().filter((mark) => mark === `+${name}@${ts}`).length,
  };
}

type World = ReturnType<typeof world>;

interface WorkerOpts {
  dataDir?: string;
  /** Without it the gateway has no REST API to ask. */
  apiKey?: string;
  timing?: Partial<SlackGatewayTiming>;
  overrides?: Partial<LeonPluginConfig>;
}

/** One worker: a gateway on a data directory, wired to the world. */
function worker(t: TestContext, w: World, opts: WorkerOpts = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-one-run-test-"));
  if (!opts.dataDir) t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const gateway = new SlackGateway({
    ctx: w.makeContext(),
    config: config(dataDir, { paperclipApiKey: opts.apiKey ?? "board-key", ...opts.overrides }),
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
  const sayIn = (
    channel: string,
    ts: string,
    text: string,
    user = OWNER,
    extra: Record<string, unknown> = {},
  ) => gateway.handleSlackMessage({ type: "message", channel, ts, user, text, ...extra }, "TTEST");
  const say = (ts: string, text: string, user = OWNER) => sayIn("CISSUE", ts, text, user);
  const follow = async (done: () => boolean) => {
    for (let step = 0; step < 300 && !done(); step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
    assert.ok(done(), "the gateway did not reach the expected state");
  };
  /** A few passes over the turns, to show that nothing more happens. */
  const passes = async (count = 4) => {
    for (let step = 0; step < count; step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
  };
  return { gateway, dataDir, query, rewrite, turns, say, sayIn, follow, passes };
}

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let step = 0; step < 4_000 && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

const statuses = (h: ReturnType<typeof worker>) => h.turns().map((turn) => turn.status);

/** Turn the first message's run into one that hit a usage limit, with Paperclip's retry scheduled. */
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
  });
}

// ── 1 and 2. The owner's newer message and a run that is followed ────────────────────────────

test("during a provider-limit wait, the owner's newer message has Paperclip's retry stopped, and one message with both goes out once it has", async (t) => {
  const w = world(t);
  const h = worker(t, w);

  const first = h.say("100.000001", "what is due this week?");
  await until(() => w.runs.size === 1 && h.turns()[0]?.run_id === idOf(1), "the first run started");
  providerLimit(w, idOf(1));
  await first;
  await h.follow(() => h.turns()[0]?.run_id === RETRY && w.posts().length === 1);
  assert.match(
    w.posts()[0] ?? "",
    /^:hourglass_flowing_sand: I can't answer yet.*NanoClaw will try again/,
  );
  assert.equal(h.turns()[0]?.status, "following");

  w.state.answer = (n) => (n === 2 ? "Nothing is due on Friday." : undefined);
  const second = h.say("100.000002", "and what about Friday?");
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the retry");
  assert.deepEqual(w.cancels, [RETRY]);
  assert.ok((h.turns()[0]?.redirect_asked ?? 0) > 0, "the request to stop is on record");

  // The retry is still going: nothing is sent, and the newer message has no turn yet.
  await h.passes(6);
  assert.equal(w.sends.length, 1);
  assert.deepEqual(statuses(h), ["following"]);
  assert.deepEqual(w.cancels, [RETRY], "asked once");

  w.stop(RETRY);
  await second;
  await h.follow(() => statuses(h).join() === "redirected,done");

  assert.equal(w.sends.length, 2, "one message to Paperclip after the stop");
  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /what is due this week\?/);
  assert.match(joined, /and what about Friday\?$/);
  assert.equal(w.sends[1]?.merged, false, "it got a run of its own");
  assert.deepEqual(w.posts().slice(1), ["Nothing is due on Friday."]);
  assert.deepEqual(
    w.posts().filter((text) => text.startsWith(":x:")),
    [],
  );
  // The hourglass of the waiting notice is taken off, and both messages end checked.
  assert.deepEqual(w.marksNow(), {
    "100.000001": ["white_check_mark"],
    "100.000002": ["white_check_mark"],
  });
});

test("the same for a followed run that is still running when a worker has taken it over after a restart", async (t) => {
  const w = world(t);
  const before = worker(t, w);
  void before.say("100.000001", "add my classes to todoist").catch(() => {});
  await until(() => before.turns()[0]?.run_id === idOf(1), "the first run started");
  void before.gateway.stop(0);
  assert.deepEqual(statuses(before), ["running"]);

  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "following", "the next worker follows the run");
  assert.equal(after.turns()[0]?.run_id, idOf(1));

  w.state.answer = (n) => (n === 2 ? "Only Mondays, done." : undefined);
  const second = after.say("100.000002", "actually only the monday ones");
  await until(() => w.cancels.length === 1, "the run was asked to stop");
  assert.deepEqual(w.cancels, [idOf(1)]);
  assert.ok((after.turns()[0]?.redirect_asked ?? 0) > 0);
  await after.passes(6);
  assert.equal(w.sends.length, 1, "nothing is sent while the run is going");

  w.stop(idOf(1));
  await second;
  await after.follow(() => statuses(after).join() === "redirected,done");

  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /add my classes to todoist/);
  assert.match(joined, /actually only the monday ones$/);
  assert.deepEqual(w.posts(), ["Only Mondays, done."]);
  assert.equal(w.sends.length, 2);
});

// ── 3. Someone else's message ────────────────────────────────────────────────────────────────

test("a message that comes while someone else's turn is followed stops nothing, and is queued behind the run until it has ended", async (t) => {
  const w = world(t);
  // A turn is handed to the follower when its run outlasts it.
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "can you check the plan?", FRIEND);
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";
  assert.equal(running, idOf(1));

  await h.say("100.000002", "and the budget?");
  assert.deepEqual(w.cancels, [], "the owner's message does not stop someone else's turn");
  assert.equal(w.sends.length, 1, "nothing is sent while the run goes on");
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.run_id, turn.failure_kind]),
    [
      ["following", running, null],
      ["queued", null, "run_ahead"],
    ],
  );
  assert.equal(
    w.added("hourglass_flowing_sand", "100.000002"),
    1,
    "the hourglass is shown at once",
  );
  assert.deepEqual(w.posts(), []);
  assert.equal(h.gateway.status().consecutiveFailures, 0);

  // The message waits and is looked at again; after a minute the owner is told what for, once.
  await h.passes(3);
  assert.deepEqual(w.posts(), []);
  h.rewrite("UPDATE active_turns SET started_at = started_at - 61 WHERE ts = '100.000002'");
  await h.passes(3);
  assert.deepEqual(w.posts(), [RUN_AHEAD_NOTICE]);
  await h.passes(3);
  assert.deepEqual(w.posts(), [RUN_AHEAD_NOTICE]);
  assert.equal(w.added("hourglass_flowing_sand", "100.000002"), 1);
  assert.equal(w.sends.length, 1);
  assert.equal(h.gateway.status().consecutiveFailures, 0);
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead");

  // The run ends: its reply comes first, then the message is sent and gets a run of its own.
  w.state.answer = (n) => (n === 2 ? "The budget is fine." : undefined);
  w.finish(running, "The plan is fine.");
  await h.follow(() => statuses(h).join() === "done,done");
  assert.equal(w.sends.length, 2);
  assert.equal(w.sends[1]?.merged, false);
  assert.match(w.sends[1]?.prompt ?? "", /and the budget\?$/);

  assert.deepEqual(w.posts(), [RUN_AHEAD_NOTICE, "The plan is fine.", "The budget is fine."]);
  assert.notEqual(h.turns()[1]?.run_id, running);
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

test("the owner's turn that is followed is not stopped for someone else's message, which is queued behind the run", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "plan my week");
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  await h.say("100.000002", "hi", FRIEND);
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 1);
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.failure_kind, turn.redirect_asked]),
    [
      ["following", null, 0],
      ["queued", "run_ahead", 0],
    ],
  );
  assert.equal(w.added("hourglass_flowing_sand", "100.000002"), 1);
  await h.passes(3);
  assert.equal(w.sends.length, 1);
  assert.equal(h.gateway.status().consecutiveFailures, 0);

  w.state.answer = (n) => (n === 2 ? "Hello." : undefined);
  w.finish(running, "Here is your week.");
  await h.follow(() => statuses(h).join() === "done,done");
  assert.deepEqual(w.posts(), ["Here is your week.", "Hello."]);
});

test("a run going in another conversation does not hold a message back: it is sent at once and gets a run of its own", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "plan my week");
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  w.state.answer = (n) => (n === 2 ? "Answered elsewhere." : undefined);
  await h.sayIn("CELSE", "100.000002", "a question somewhere else");
  await h.follow(() => h.turns()[1]?.status === "done");

  assert.equal(w.sends.length, 2);
  assert.equal(w.sends[1]?.merged, false);
  assert.notEqual(h.turns()[1]?.run_id, running);
  assert.deepEqual(w.cancels, []);
  assert.deepEqual(w.posts(), ["Answered elsewhere."]);
});

// ── 4. Paperclip refuses to stop the run ─────────────────────────────────────────────────────

test("when Paperclip refuses to stop a followed run, the newer message is held behind it and sent when it has ended, each answered once in order", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "draft the email");
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  const second = h.say("100.000002", "make it shorter");
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await second;
  // Its turn is on record before its prompt is put together and the run ahead is seen.
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the newer message is held");

  assert.deepEqual(w.cancels, [running]);
  assert.equal(h.turns()[0]?.redirect_asked, 0, "the request to stop is taken back");
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.failure_kind]),
    [
      ["following", null],
      ["queued", "run_ahead"],
    ],
  );
  await h.passes(4);
  assert.equal(w.sends.length, 1, "nothing is sent while the run goes on");
  assert.deepEqual(w.cancels, [running], "Paperclip is not asked again");

  w.state.answer = (n) => (n === 2 ? "Draft: hi." : undefined);
  w.finish(running, "Draft: hello.");
  await h.follow(() => statuses(h).join() === "done,done");

  assert.deepEqual(w.posts(), ["Draft: hello.", "Draft: hi."]);
  assert.match(w.sends[1]?.prompt ?? "", /\n---\n\nmake it shorter$/);
  assert.doesNotMatch(w.sends[1]?.prompt ?? "", /draft the email/);
  assert.equal(w.sends.length, 2);
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

test("two newer messages one after the other have a followed run asked to stop once, and both go out with its message when it has stopped", async (t) => {
  const w = world(t);
  // Paperclip takes the first request and refuses a second one for a run that is being stopped.
  const taken = w.state.cancel;
  w.state.cancel = (runId) =>
    w.cancels.length > 1 ? Response.json({ error: "conflict" }, { status: 409 }) : taken(runId);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "draft the email");
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  w.state.answer = (n) => (n === 2 ? "Short and to Ana." : undefined);
  const second = h.say("100.000002", "make it shorter");
  const third = h.say("100.000003", "and send it to Ana");
  await until(() => w.cancels.length >= 1, "Paperclip was asked to stop the run");
  await h.passes(4);
  assert.deepEqual(w.cancels, [running], "asked once");
  assert.ok((h.turns()[0]?.redirect_asked ?? 0) > 0, "the request to stop is on record");

  w.stop(running);
  await Promise.all([second, third]);
  await h.follow(() => statuses(h).join() === "redirected,done");

  assert.equal(w.sends.length, 2, "one message to Paperclip after the stop");
  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /draft the email/);
  assert.match(joined, /make it shorter/);
  assert.match(joined, /and send it to Ana$/);
  assert.deepEqual(w.posts(), ["Short and to Ana."]);
});

test("a request to stop that Paperclip refuses because the run has ended does not take back that the run was to stop", async (t) => {
  const w = world(t);
  // The run is stopped by the time Paperclip answers, and Paperclip answers with a conflict.
  w.state.cancel = (runId) => {
    w.stop(runId);
    return Response.json({ error: "conflict" }, { status: 409 });
  };
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });

  await h.say("100.000001", "draft the email");
  assert.deepEqual(statuses(h), ["following"]);

  w.state.answer = (n) => (n === 2 ? "Shorter." : undefined);
  await h.say("100.000002", "make it shorter");
  await h.follow(() => statuses(h).join() === "redirected,done");

  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /draft the email/);
  assert.match(joined, /make it shorter$/);
  assert.deepEqual(w.posts(), ["Shorter."]);
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

test("a later request to stop that Paperclip refuses does not take back the one the last worker made, which Paperclip took", async (t) => {
  const w = world(t);
  const before = worker(t, w);
  // Sent a minute ago: what the worker leaves held is still young enough to act on.
  const at = (n: number): string => `${Math.floor(Date.now() / 1000) - 60}.00000${n}`;
  void before.say(at(1), "add my classes to todoist").catch(() => {});
  await until(() => before.turns()[0]?.run_id === idOf(1), "the first run started");
  // The owner's newer message: the worker asks Paperclip to stop the run, and Paperclip takes it.
  void before.say(at(2), "actually only the monday ones").catch(() => {});
  await until(() => w.cancels.length === 1, "the run was asked to stop");
  assert.ok((before.turns()[0]?.redirect_asked ?? 0) > 0, "on record with the turn");
  void before.gateway.stop(0);

  // The run is still stopping. Paperclip refuses what the next worker asks of it meanwhile.
  w.state.cancel = () => Response.json({ error: "conflict" }, { status: 409 });
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await until(() => after.turns()[0]?.status === "following", "the next worker follows the run");
  w.state.answer = (n) => (n === 2 ? "Only Mondays, done." : undefined);
  const asked = w.cancels.length;
  const third = after.say(at(3), "and remind me on Sunday");
  await until(() => w.cancels.length > asked, "Paperclip was asked again");
  await after.passes(4);
  assert.ok(
    (after.turns()[0]?.redirect_asked ?? 0) > 0,
    "the record that the run was asked to stop stays",
  );
  assert.equal(w.sends.length, 1, "nothing is sent while the run is going");

  w.stop(idOf(1));
  await third;
  await after.follow(() => statuses(after).join() === "redirected,done");

  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /add my classes to todoist/);
  assert.match(joined, /actually only the monday ones/);
  assert.match(joined, /and remind me on Sunday$/);
  assert.equal(w.sends.length, 2);
  assert.deepEqual(w.posts(), ["Only Mondays, done."]);
});

test("a refusal after a request to stop that got no answer does not take back that the run was asked to stop", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say("100.000001", "add my classes to todoist");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");

  // The first request gets no answer: the connection drops. Paperclip took it all the same.
  w.state.cancel = () => Promise.reject(new Error("socket hang up"));
  const second = h.say("100.000002", "actually only the monday ones");
  await until(() => w.cancels.length === 1, "the run was asked to stop");
  // Long enough for the worker to stop watching for the run to end (60 checks, 5 ms apart), also
  // on a busy machine.
  await delay(3_000);
  assert.ok((h.turns()[0]?.redirect_asked ?? 0) > 0, "on record with the turn");

  // A later message asks again, and this time Paperclip refuses: the stop is under way.
  w.state.cancel = () => Response.json({ error: "conflict" }, { status: 409 });
  w.state.answer = (n) => (n === 2 ? "Only Mondays, done." : undefined);
  const third = h.say("100.000003", "and remind me on Sunday");
  await until(() => w.cancels.length === 2, "Paperclip was asked again");
  await delay(30);
  assert.ok(
    (h.turns()[0]?.redirect_asked ?? 0) > 0,
    "the record that the run was asked to stop stays",
  );

  w.stop(idOf(1));
  await Promise.all([first, second, third]);
  await h.follow(() => statuses(h).join() === "redirected,done");

  const joined = w.sends[1]?.prompt ?? "";
  assert.match(joined, /add my classes to todoist/);
  assert.match(joined, /and remind me on Sunday$/);
  assert.deepEqual(w.posts(), ["Only Mondays, done."]);
});

// ── 5. A stop that Paperclip answers as pending ──────────────────────────────────────────────

test("a stop Paperclip answers with a conflict that says the stop is pending ends the turn redirected, and the next turn answers both", async (t) => {
  const w = world(t);
  w.state.cancel = (runId) => {
    setTimeout(() => w.stop(runId), 20);
    return Response.json(
      { error: "Run stop is pending", details: { code: "adapter_stop_pending", runId } },
      { status: 409 },
    );
  };
  w.state.answer = (n) => (n === 2 ? "Only Mondays, done." : undefined);
  const h = worker(t, w);

  const first = h.say("100.000001", "add my classes to todoist");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  const second = h.say("100.000002", "actually only the monday ones");
  await Promise.all([first, second]);
  await h.follow(() => statuses(h).join() === "redirected,done");

  assert.deepEqual(w.cancels, [idOf(1)]);
  assert.equal(h.turns()[0]?.failure_kind, null);
  assert.match(w.sends[1]?.prompt ?? "", /add my classes to todoist/);
  assert.match(w.sends[1]?.prompt ?? "", /actually only the monday ones$/);
  assert.deepEqual(w.posts(), ["Only Mondays, done."]);
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

test("a stop that Paperclip answers as pending for a native session is taken the same way", async (t) => {
  const w = world(t);
  w.state.cancel = (runId) => {
    setTimeout(() => w.stop(runId), 20);
    return Response.json({ error: "x", details: { code: "native_stop_pending" } }, { status: 409 });
  };
  w.state.answer = (n) => (n === 2 ? "Both." : undefined);
  const h = worker(t, w);
  const first = h.say("100.000001", "one");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  const second = h.say("100.000002", "two");
  await Promise.all([first, second]);
  await h.follow(() => statuses(h).join() === "redirected,done");
  assert.deepEqual(w.posts(), ["Both."]);
});

test("cancelRun tells a refusal from a stop that is pending and from no answer", async (t) => {
  const run = idOf(5);
  const api = new PaperclipApi({ baseUrl: API, apiKey: "k" });
  let next: () => Response | Promise<Response> = () => Response.json({});
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    calls.push(String(input));
    return next();
  });
  const cancel = (answer: () => Response | Promise<Response>) => {
    next = answer;
    return api.cancelRun(run);
  };

  const pending = (code: string) =>
    Response.json({ error: "pending", details: { code, runId: run } }, { status: 409 });
  assert.equal(await cancel(() => pending("adapter_stop_pending")), undefined);
  assert.equal(await cancel(() => pending("native_stop_pending")), undefined);
  assert.equal(await cancel(() => Response.json({ error: "conflict" }, { status: 409 })), null);
  assert.equal(
    await cancel(() => Response.json({ error: "x", details: { code: "other" } }, { status: 409 })),
    null,
  );
  assert.equal(await cancel(() => new Response("", { status: 409 })), null);
  // A server error can come after the stop was recorded: it is no refusal.
  assert.equal(await cancel(() => Response.json({ error: "boom" }, { status: 500 })), undefined);
  assert.equal(await cancel(() => new Response("", { status: 503 })), undefined);
  assert.equal(await cancel(() => Response.json({ error: "forbidden" }, { status: 403 })), null);
  assert.equal(await cancel(() => pending("adapter_stop_pending").clone()), undefined);
  // Only a conflict says a stop is pending: the same words with another refusal are a refusal.
  assert.equal(
    await cancel(() =>
      Response.json({ details: { code: "adapter_stop_pending" } }, { status: 422 }),
    ),
    null,
  );
  assert.equal(await cancel(() => Response.json({ error: "no" }, { status: 403 })), null);
  assert.equal(
    await cancel(() => {
      throw new TypeError("fetch failed");
    }),
    undefined,
  );
  const stopped = await cancel(() => Response.json({ id: run, status: "cancelled" }));
  assert.equal(stopped?.id, run);
  assert.equal(stopped?.status, "cancelled");
  assert.equal(stopped?.terminal, true);

  // Not asked at all: no key, or an ID that is none.
  const before = calls.length;
  assert.equal(await new PaperclipApi({ baseUrl: API, apiKey: "" }).cancelRun(run), null);
  assert.equal(await api.cancelRun("not-a-run"), null);
  assert.equal(calls.length, before);
  assert.ok(calls.every((call) => call.endsWith(`/api/heartbeat-runs/${run}/cancel`)));
});

// ── 6. A run another turn has ────────────────────────────────────────────────────────────────

test("without Paperclip's API, a run another turn has on record is not taken: the message is queued and answered once when a fresh run comes", async (t) => {
  const w = world(t);
  const h = worker(t, w, { apiKey: "" });
  const first = h.say("100.000001", "first question");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  w.finish(idOf(1), "First.");
  await first;
  await until(() => h.turns()[0]?.status === "done", "the first turn is done");

  // Paperclip answers the next message with the run the first turn has.
  w.state.sendRun = (n) => (n === 2 ? idOf(1) : undefined);
  await h.say("100.000002", "second question");

  assert.equal(w.sends.length, 2);
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.run_id, turn.failure_kind]),
    [
      ["done", idOf(1), null],
      ["queued", null, "run_ahead"],
    ],
  );
  assert.deepEqual(w.posts(), ["First."], "the run's reply is not posted for the second message");
  assert.equal(h.gateway.status().consecutiveFailures, 0);
  assert.equal(w.added("hourglass_flowing_sand", "100.000002"), 1);

  w.state.answer = (n) => (n === 3 ? "Second." : undefined);
  await h.follow(() => h.turns()[1]?.status === "done");
  assert.equal(w.sends.length, 3);
  assert.equal(w.sends[2]?.runId, idOf(2));
  assert.deepEqual(w.posts(), ["First.", "Second."]);
  assert.equal(h.turns()[1]?.run_id, idOf(2));
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

test("with Paperclip's API, a run another turn has on record that is over is not taken either: the message is queued and answered once when a fresh run comes", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say("100.000001", "first question");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  w.finish(idOf(1), "First.");
  await first;
  await until(() => h.turns()[0]?.status === "done", "the first turn is done");

  // Paperclip answers the next message with the run of the first turn, which has succeeded.
  w.state.sendRun = (n) => (n === 2 ? idOf(1) : undefined);
  await h.say("100.000002", "second question");

  assert.equal(w.sends.length, 2);
  assert.deepEqual(
    h.turns().map((turn) => [turn.status, turn.run_id, turn.failure_kind]),
    [
      ["done", idOf(1), null],
      ["queued", null, "run_ahead"],
    ],
  );
  assert.deepEqual(w.posts(), ["First."], "the run's reply is not posted for the second message");
  assert.equal(h.gateway.status().consecutiveFailures, 0);
  assert.equal(w.added("hourglass_flowing_sand", "100.000002"), 1);

  w.state.answer = (n) => (n === 3 ? "Second." : undefined);
  await h.follow(() => h.turns()[1]?.status === "done");
  assert.equal(w.sends.length, 3);
  assert.equal(w.sends[2]?.runId, idOf(2));
  assert.deepEqual(w.posts(), ["First.", "Second."]);
  assert.equal(h.turns()[1]?.run_id, idOf(2));
  assert.equal(h.gateway.status().consecutiveFailures, 0);
});

// ── 7. A turn's run is not one made before it, nor one another turn has ─────────────────────

/**
 * A worker sends a message and ends while Paperclip is answering: the turn is on record with no
 * run, and the next worker looks for the run Paperclip started for it.
 */
async function sentWithoutAnswer(t: TestContext, w: World, firstAnswer?: string) {
  const before = worker(t, w);
  if (firstAnswer) {
    const first = before.say("100.000001", "first question");
    await until(() => before.turns()[0]?.run_id === idOf(1), "the first run started");
    w.finish(idOf(1), firstAnswer);
    await first;
    await until(() => before.turns()[0]?.status === "done", "the first turn is done");
  }
  const n = firstAnswer ? 2 : 1;
  w.state.sendRun = (at) => (at === n ? "hang" : undefined);
  void before.say(`100.00000${n}`, "the question").catch(() => {});
  await until(() => w.sends.length === n, "the message was sent");
  const turn = before.turns().at(-1);
  assert.ok(turn);
  assert.equal(turn.run_id, null);
  void before.gateway.stop(0);
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  return { after, turn, reason: w.sends[n - 1]?.reason ?? "" };
}

test("a run that was going before the turn began is not taken for the turn's run, though it carries its reason", async (t) => {
  const w = world(t);
  const { after, turn, reason } = await sentWithoutAnswer(t, w);
  w.add({
    id: idOf(800),
    status: "succeeded",
    reply: "OLD ANSWER",
    wakeReason: reason,
    createdAt: new Date(turn.started_at * 1000 - 3_600_000).toISOString(),
    finishedAt: new Date(turn.started_at * 1000 - 3_000_000).toISOString(),
  });

  w.state.answer = (n) => (n === 2 ? "NEW ANSWER" : undefined);
  await after.follow(() => after.turns()[0]?.status === "done");
  assert.equal(w.sends[1]?.merged, false);

  assert.deepEqual(w.posts(), ["NEW ANSWER"]);
  assert.equal(after.turns()[0]?.run_id, idOf(1));
  assert.equal(w.sends.length, 2, "the message was sent again");
});

test("a run another turn has on record is not taken for a turn that has none, though it carries its reason", async (t) => {
  const w = world(t);
  const { after, reason, turn } = await sentWithoutAnswer(t, w, "First.");
  // Paperclip folded the second message into the first turn's run, which now carries its reason.
  const earlier = w.runs.get(idOf(1));
  assert.ok(earlier);
  earlier.wakeReason = reason;
  earlier.createdAt = new Date(turn.started_at * 1000 + 500).toISOString();

  w.state.answer = (n) => (n === 3 ? "Second." : undefined);
  await after.follow(() => after.turns().every((row) => row.status === "done"));
  assert.equal(w.sends[2]?.merged, false);

  assert.deepEqual(w.posts(), ["First.", "Second."]);
  assert.deepEqual(
    after.turns().map((row) => row.run_id),
    [idOf(1), idOf(2)],
  );
});

test("a run that began with the turn is still taken for it, and the message is not sent again", async (t) => {
  const w = world(t);
  const { after, turn, reason } = await sentWithoutAnswer(t, w);
  w.add({
    id: idOf(800),
    status: "succeeded",
    reply: "ITS ANSWER",
    wakeReason: reason,
    createdAt: new Date(turn.started_at * 1000 + 1_000).toISOString(),
    finishedAt: new Date().toISOString(),
  });
  await after.follow(() => after.turns()[0]?.status === "done");
  assert.deepEqual(w.posts(), ["ITS ANSWER"]);
  assert.equal(w.sends.length, 1, "the message was not sent again");
  assert.equal(after.turns()[0]?.run_id, idOf(800));
});

// ── 8. Given up ──────────────────────────────────────────────────────────────────────────────

test("a message held behind a run that is still going after more than two hours is given up when the follower next takes it up, once, as one that waited for the run, with nothing ever sent", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say("100.000001", "can you check the plan?", FRIEND);
  const running = h.turns()[0]?.run_id ?? "";
  await h.say("100.000002", "and the budget?");
  assert.equal(h.turns()[1]?.status, "queued");

  h.rewrite("UPDATE active_turns SET started_at = started_at - 7300 WHERE ts = '100.000002'");
  await h.follow(() => h.turns()[1]?.status === "failed");
  await h.passes(3);

  const gaveUp = w.posts().filter((text) => text.startsWith(":x:"));
  assert.equal(gaveUp.length, 1);
  assert.match(
    gaveUp[0] ?? "",
    /^:x: I gave up on this message after retrying: the run before it in this conversation is still going\./,
  );
  assert.equal(
    gaveUp[0],
    failedNotice(classifyTurnFailure(new RunAheadError(running)), { gaveUp: true }),
  );
  assert.equal(w.sends.length, 1, "nothing was ever sent for the message");
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead", "it is given up for what it waited for");
  assert.equal(w.added("hourglass_flowing_sand", "100.000002"), 1);
  assert.deepEqual(w.marksNow()["100.000002"]?.includes("x"), true);
});

// ── 10. A run to stop that ends by itself ────────────────────────────────────────────────────

test("a run that was to stop and ends failed by itself has Paperclip's retry of it stopped, with no notice that Paperclip will try again", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say("100.000001", "what is due this week?");
  assert.deepEqual(statuses(h), ["following"]);
  const running = h.turns()[0]?.run_id ?? "";

  w.state.answer = (n) => (n === 2 ? "Nothing on Friday." : undefined);
  const second = h.say("100.000002", "and what about Friday?");
  await until(() => w.cancels.length === 1, "the run was asked to stop");
  assert.deepEqual(w.cancels, [running]);

  // The run fails by itself before the stop takes, and Paperclip schedules a retry an hour away.
  providerLimit(w, running);
  await h.follow(() => w.cancels.length === 2);
  assert.deepEqual(w.cancels, [running, RETRY]);
  assert.equal(h.turns()[0]?.run_id, RETRY, "the retry is the run followed now");
  await h.passes(3);
  assert.equal(w.sends.length, 1);
  assert.deepEqual(
    w.posts().filter((text) => text.includes("NanoClaw will try again")),
    [],
  );

  w.stop(RETRY);
  await second;
  await h.follow(() => statuses(h).join() === "redirected,done");
  assert.match(w.sends[1]?.prompt ?? "", /what is due this week\?[\s\S]*and what about Friday\?$/);
  assert.deepEqual(w.posts(), ["Nothing on Friday."]);
});

test("a run that ends failed by itself with no newer message waiting still announces Paperclip's retry", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say("100.000001", "what is due this week?");
  const running = h.turns()[0]?.run_id ?? "";
  providerLimit(w, running);
  await h.follow(() => h.turns()[0]?.run_id === RETRY && w.posts().length === 1);
  assert.match(w.posts()[0] ?? "", /NanoClaw will try again/);
  assert.deepEqual(w.cancels, []);
});

// ── 9. A long prompt ─────────────────────────────────────────────────────────────────────────

/** Point the temporary directory at a fresh one for the test. */
function ownTmpdir(t: TestContext): string {
  const dir = mkdtempSync(path.join(BASE_TMP, "paperclip-one-run-tmp-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const LAST_WORDS = "and these are my very last words.";
const longText = (words = 2_600) => `${"lorem ipsum dolor ".repeat(words)}${LAST_WORDS}`;

async function answered(t: TestContext, w: World, h: ReturnType<typeof worker>, text: string) {
  const turn = h.say("100.000001", text);
  await until(() => w.sends.length === 1, "the message was sent");
  w.finish(w.sends[0]?.runId ?? "", "Read it.");
  await turn;
  await h.follow(() => h.turns()[0]?.status === "done");
  return w.sends[0]?.prompt ?? "";
}

test("a prompt longer than 11,000 characters goes whole into a private file, and what is sent names it and stays within 11,000", async (t) => {
  const tmp = ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w);
  // A note the agent is given ahead of the message, as after a turn that was lost.
  h.rewrite(
    `INSERT INTO pending_recovery_notes(conv_key, settled_at) VALUES ('${CONV_KEY}', ${Math.floor(Date.now() / 1000)})`,
  );
  const text = longText();
  const prompt = await answered(t, w, h, text);

  assert.ok(prompt.length <= 11_000, `${prompt.length} characters`);
  assert.ok(prompt.length > 9_000, "the beginning of the prompt is sent as far as there is room");
  assert.match(prompt, /^Source: slack channel=CISSUE /);
  const file = /(\/\S+paperclip-slack-messages\/\S+?\.txt)(?=\.\s)/.exec(prompt)?.[1] ?? "";
  assert.ok(file, `no file named in: ${prompt.slice(0, 600)}`);
  assert.ok(file.startsWith(path.join(tmp, "paperclip-slack-messages")), file);
  assert.ok(existsSync(file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  const whole = readFileSync(file, "utf8");
  assert.ok(whole.length > 11_000);
  assert.ok(whole.startsWith("Source: slack channel=CISSUE "));
  assert.ok(whole.endsWith(LAST_WORDS), "the owner's last words are in the file");
  assert.ok(whole.includes(text), "the owner's whole message is in the file");
  assert.match(whole, /\n---\n\nlorem ipsum/);
  // Everything that went into the prompt before the owner's words is in the file too.
  const context = whole.slice(whole.indexOf("\n\n") + 2, whole.indexOf("\n---\n\n"));
  assert.ok(context.length > 0, "the prompt has context blocks");
  assert.ok(prompt.includes(context.slice(0, 80)), "the beginning of the prompt is what is sent");
  assert.ok(!prompt.includes(LAST_WORDS), "the end of the message is not sent");
  assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.deepEqual(w.posts(), ["Read it."]);
});

test("with a long context, the owner's message still goes whole, after as much of the context as there is room for", async (t) => {
  ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w);
  const text = `${"what I want ".repeat(300)}${LAST_WORDS}`;
  const internals = h.gateway as unknown as {
    longPrompt(turn: string, source: string, whole: string, message: string): Promise<string>;
  };
  const source = "Source: slack channel=CISSUE";
  const whole = [source, "earlier talk ".repeat(2_000), "---", text].join("\n\n");
  const prompt = await internals.longPrompt("CISSUE:1.1", source, whole, text);
  assert.ok(prompt.length <= 11_000, `${prompt.length} characters`);
  assert.ok(prompt.length > 10_500, `${prompt.length} characters`);
  assert.ok(prompt.endsWith(`\n\n---\n\n${text}`), "the whole message, last");
  assert.match(prompt, /earlier talk earlier talk/);
});

test("a prompt with half an emoji in it is sent without the half, which no model reads", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const prompt = await answered(t, w, h, "half \ud83d of one");
  assert.ok(prompt.isWellFormed());
  assert.match(prompt, /half \ufffd of one$/);
});

test("a run that ends without a word tells the owner so", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const turn = h.say("100.000001", "are you there?");
  await until(() => w.sends.length === 1, "the message was sent");
  w.finish(w.sends[0]?.runId ?? "", "");
  await turn;
  await h.follow(() => h.turns()[0]?.status === "done");
  assert.deepEqual(w.posts(), [NO_ANSWER_NOTICE]);
});

test("a run that chooses silence leaves none", async (t) => {
  const w = world(t);
  const h = worker(t, w);
  const turn = h.say("100.000001", "no need to answer");
  await until(() => w.sends.length === 1, "the message was sent");
  w.finish(w.sends[0]?.runId ?? "", "NO_REPLY");
  await turn;
  await h.follow(() => h.turns()[0]?.status === "done");
  assert.deepEqual(w.posts(), []);
});

test("a prompt cut inside an emoji is cut before it, so what is sent has no lone half of a pair", async (t) => {
  ownTmpdir(t);
  const lengths = new Set<number>();
  for (const pad of [0, 1, 2, 3]) {
    const w = world(t);
    const h = worker(t, w);
    const prompt = await answered(t, w, h, `${"x".repeat(pad)}${"\u{1F600}".repeat(8_000)}`);
    assert.ok(prompt.length <= 11_000, `pad ${pad}: ${prompt.length} characters`);
    assert.ok(prompt.length > 9_000, `pad ${pad}: the beginning is sent`);
    assert.ok(prompt.endsWith("\u{1F600}"), `pad ${pad}: the cut is in the emoji`);
    assert.ok(prompt.isWellFormed(), `pad ${pad}: no lone surrogate in what is sent`);
    lengths.add(prompt.length);
    await h.gateway.stop();
  }
  assert.ok(lengths.size > 1, "one of the pads put the cut inside a pair and it was moved back");
});

test("a short message is sent unchanged and no file is written", async (t) => {
  const tmp = ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w);
  const prompt = await answered(t, w, h, "a short question");

  assert.match(prompt, /^Source: slack channel=CISSUE /);
  assert.match(prompt, /\n---\n\na short question$/);
  assert.doesNotMatch(prompt, /paperclip-slack-messages/);
  assert.equal(existsSync(path.join(tmp, "paperclip-slack-messages")), false);
});

test("a prompt of exactly the limit is sent whole", async (t) => {
  const tmp = ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w);
  // Find the message length that makes the prompt exactly 11,000 characters.
  const probe = await answered(t, w, h, "x");
  const overhead = probe.length - 1;
  const w2 = world(t);
  const h2 = worker(t, w2);
  const exact = "y".repeat(11_000 - overhead);
  const prompt = await answered(t, w2, h2, exact);
  assert.equal(prompt.length, 11_000);
  assert.doesNotMatch(prompt, /paperclip-slack-messages/);
  assert.equal(existsSync(path.join(tmp, "paperclip-slack-messages")), false);
});

test("when the file cannot be written, the whole prompt is sent and the turn completes", async (t) => {
  const dir = mkdtempSync(path.join(BASE_TMP, "paperclip-one-run-notdir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const regular = path.join(dir, "a-regular-file");
  writeFileSync(regular, "not a directory");
  const before = process.env.TMPDIR;
  process.env.TMPDIR = path.join(regular, "tmp");
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  const w = world(t);
  const h = worker(t, w);
  const text = longText();
  const prompt = await answered(t, w, h, text);

  assert.ok(prompt.length > 11_000);
  assert.ok(prompt.endsWith(`\n---\n\n${text}`));
  assert.doesNotMatch(prompt, /paperclip-slack-messages/);
  assert.deepEqual(w.posts(), ["Read it."]);
  assert.deepEqual(statuses(h), ["done"]);
});

test("a file of a long prompt from three days ago is removed when a new one is written, and one from an hour ago is kept", async (t) => {
  const tmp = ownTmpdir(t);
  const dir = path.join(tmp, "paperclip-slack-messages");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = path.join(dir, "old-turn.txt");
  const recent = path.join(dir, "recent-turn.txt");
  writeFileSync(old, "old");
  writeFileSync(recent, "recent");
  utimesSync(old, new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
  utimesSync(recent, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));

  const w = world(t);
  const h = worker(t, w);
  await answered(t, w, h, longText());
  await until(() => !existsSync(old), "the old file was removed");

  assert.ok(existsSync(recent));
  assert.equal(readFileSync(recent, "utf8"), "recent");
  assert.equal(readdirSync(dir).length, 2, "the recent file and the new one");
});

test("the queued notice for a run ahead differs from the one for a Paperclip that is down", () => {
  const ahead = queuedNotice(classifyTurnFailure(new RunAheadError(idOf(1))));
  assert.equal(ahead, RUN_AHEAD_NOTICE);
  assert.doesNotMatch(ahead, /as soon as NanoClaw recovers/);
});

// ── Images of a turn, which are kept for the conversation's later turns ───────────────────────

const imageFile = {
  id: "FIMAGE",
  mimetype: "image/png",
  url_private_download: "https://files.slack.com/files-pri/TTEST-FIMAGE/download/image.png",
};
/** What the gateway used to leave in the system's temporary directory, and no longer does. */
const imageDirs = (tmp: string) =>
  readdirSync(tmp).filter((name) => name.startsWith("paperclip-slack-images-"));
const imagePathIn = (prompt: string) => /^\/.*\/image-1\.FIMAGE\.png$/m.exec(prompt)?.[0] ?? "";
const KEPT = `${path.sep}slack-images${path.sep}`;

test("the image of a turn that ends in hand is kept, in the plugin's own directory", async (t) => {
  const tmp = ownTmpdir(t);
  const w = world(t);
  w.state.answer = (n) => (n === 1 ? "I saw it." : undefined);
  const h = worker(t, w);
  await h.sayIn("CISSUE", "100.000001", "what is this?", OWNER, {
    subtype: "file_share",
    files: [imageFile],
  });
  await h.follow(() => h.turns()[0]?.status === "done");

  const file = imagePathIn(w.sends[0]?.prompt ?? "");
  assert.ok(file.includes(KEPT), "the prompt names the image, in the plugin's directory");
  assert.ok(existsSync(file), "the file is there for the conversation's next turn");
  assert.deepEqual(imageDirs(tmp), []);
});

test("the image of a turn whose run fails and is retried by Paperclip stays, and the retry's prompt names it", async (t) => {
  const tmp = ownTmpdir(t);
  const w = world(t);
  const h = worker(t, w);
  const first = h.sayIn("CISSUE", "100.000001", "what is this?", OWNER, {
    subtype: "file_share",
    files: [imageFile],
  });
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  const retry = providerLimit(w, idOf(1));
  await first;
  await h.follow(() => h.turns()[0]?.run_id === RETRY);
  assert.equal(h.turns()[0]?.status, "following");

  const file = imagePathIn(w.sends[0]?.prompt ?? "");
  assert.ok(file.includes(KEPT));
  assert.ok(existsSync(file), "the file is still there after the turn's handler returned");
  assert.deepEqual(imageDirs(tmp), []);
  // Paperclip runs the retry with the prompt of the run it retries.
  retry.prompt = w.runs.get(idOf(1))?.prompt ?? "";
  assert.ok(retry.prompt.includes(file), "the retry's prompt names the file");

  w.finish(RETRY, "I saw it.");
  await h.follow(() => h.turns()[0]?.status === "done");
  assert.ok(existsSync(file), "the file stays for the conversation's later turns");
  assert.deepEqual(w.posts().slice(-1), ["I saw it."]);
});

// ── A run nobody waits for, ahead in a conversation ──────────────────────────────────────────

/** A conversation whose first turn was given up, while Paperclip may still have a run of it. */
async function givenUpTurn(t: TestContext) {
  const w = world(t);
  const h = worker(t, w);
  const first = h.say("100.000001", "first question");
  await until(() => h.turns()[0]?.run_id === idOf(1), "the first run started");
  Object.assign(w.runs.get(idOf(1)) ?? {}, {
    status: "failed",
    error: "boom",
    finishedAt: new Date().toISOString(),
  });
  await first;
  await h.follow(() => h.turns()[0]?.status === "failed");
  return { w, h };
}

const STRAY = idOf(700);
const agoMs = (ms: number) => new Date(Date.now() - ms).toISOString();

test("a retry that waits at Paperclip with no turn following it is asked to stop, and the message is sent once it has stopped", async (t) => {
  const { w, h } = await givenUpTurn(t);
  w.add({
    id: STRAY,
    status: "scheduled_retry",
    retryOfRunId: idOf(699),
    createdAt: agoMs(600_000),
  });
  w.state.answer = (n) => (n === 2 ? "Second." : undefined);

  await h.say("100.000002", "second question");
  assert.deepEqual(w.cancels, [STRAY]);
  assert.equal(w.sends.length, 1, "nothing is sent while the run is still going");
  assert.equal(h.turns()[0]?.status, "failed");
  assert.equal(h.turns()[1]?.status, "queued");
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead");
  await h.passes(3);
  assert.equal(w.sends.length, 1);

  w.stop(STRAY);
  await h.follow(() => h.turns()[1]?.status === "done");
  assert.equal(w.sends.length, 2);
  assert.equal(w.sends[1]?.merged, false);
  assert.equal(h.turns()[1]?.run_id, idOf(2));
  assert.equal(w.posts().filter((text) => text === "Second.").length, 1);
});

test("a run that is working is not asked to stop: the message is held behind it", async (t) => {
  const { w, h } = await givenUpTurn(t);
  w.add({ id: STRAY, status: "running", createdAt: agoMs(600_000) });
  await h.say("100.000002", "second question");
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 1);
  assert.equal(h.turns()[1]?.status, "queued");
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead");
});

test("a waiting run created ten seconds ago is not asked to stop: the message is held behind it", async (t) => {
  const { w, h } = await givenUpTurn(t);
  w.add({ id: STRAY, status: "scheduled_retry", createdAt: agoMs(10_000) });
  await h.say("100.000002", "second question");
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 1);
  assert.equal(h.turns()[1]?.status, "queued");
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead");
});

test("a retry of the run a following turn has on record is not asked to stop by a message waiting behind it", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say("100.000001", "plan my week");
  assert.deepEqual(statuses(h), ["following"]);
  const followed = h.turns()[0]?.run_id ?? "";
  // Paperclip has made the retry; the follower has not recorded it yet.
  w.add({
    id: STRAY,
    status: "scheduled_retry",
    retryOfRunId: followed,
    createdAt: agoMs(600_000),
  });

  await h.say("100.000002", "hi", FRIEND);
  assert.deepEqual(w.cancels, []);
  assert.equal(w.sends.length, 1);
  assert.equal(h.turns()[1]?.status, "queued");
  assert.equal(h.turns()[1]?.failure_kind, "run_ahead");
});
