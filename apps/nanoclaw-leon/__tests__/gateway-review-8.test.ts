/**
 * An eighth outside review, of 2026-12-09, of the gateway at commit 2ed9a0b: the diff from
 * 2b8f904, which ends the loop that starts a conversation's waiting turns when a pass starts
 * nothing, and gives up a failed run's turn after ten minutes without Paperclip's list of runs.
 *
 * Section S holds the sequences in which a message could be left waiting with nobody due to
 * start it. The review could not strand one: those tests pass. Sections B1, B2 and R are
 * sequences in which the gateway does not do what its README says: each has a control that
 * passes and a test whose title states what should hold and which fails on this code. "B2, what
 * the owner sees" passes: it records what the README describes, and what that costs.
 *
 * The harness is the one of gateway-review-7.test.ts, with these changes: `watchForSpin` passes
 * on what `runWaitingTurn` returns, `state.refuse` has Paperclip refuse a message, `listReads`
 * counts the requests for Paperclip's list of runs, and `pass` and `live` have the follower
 * look only at what is due, as its timer does.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID } from "#constants";
import { API, config, OWNER } from "#fixtures";
import { SlackGateway, type SlackGatewayTiming } from "#slack-gateway";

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
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(BASE_TMP, "paperclip-review-8-test-"));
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

/** How many turns of one conversation were in line to be sent again at the same time, at most. */
function mostInLine(gateway: SlackGateway) {
  const inner = gateway as unknown as { resendsInLine: Map<string, number> };
  const set = inner.resendsInLine.set.bind(inner.resendsInLine);
  const seen = { most: 0 };
  inner.resendsInLine.set = (convKey: string, count: number) => {
    seen.most = Math.max(seen.most, count);
    return set(convKey, count);
  };
  return seen;
}

const UNCLASSIFIED = "Paperclip said something nobody has classified";

// ── S. Stranding: what the review tried to break, and could not ───────────────────────────────
// The loop that starts a conversation's waiting turns now ends when a pass starts nothing. These
// are the sequences in which a message could then be left among the waiting with nobody due to
// start it. Each is driven the way production is: `pass` and `live` let time go by and have the
// follower look only at what is due (never `all: true`, which calls `startWaiting` for every open
// turn and would start a stranded message by accident), and no further message is written.

/** As section A of the seventh review, with the loop's answer passed through and no `all`. */
async function slackIsSlowAbout(t: TestContext, what: "the hourglass" | "the notice") {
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
  h.say(at(3), ASIDE, FRIEND).catch(() => {});
  await until(() => h.held().includes(`CISSUE:${at(3)}`), "the next message waits");
  h.say(at(4), NEWEST).catch(() => {});
  await until(() => h.held().includes(`CISSUE:${at(4)}`), "and the one after it");
  await delay(30);
  if (what !== "the hourglass") await h.gateway.settled();

  if (what === "the notice") {
    h.rewrite(
      "UPDATE active_turns SET started_at = started_at - 70, next_check_at = next_check_at - 20 WHERE status = 'queued'",
    );
    await h.gateway.followDueTurns();
    await until(() => w.posts().includes(RUN_AHEAD_NOTICE), "the notice is being posted");
  }
  // Slack has not answered for more than 15 seconds, and the follower makes its round.
  h.rewrite("UPDATE active_turns SET next_check_at = next_check_at - 20 WHERE status = 'queued'");
  await h.gateway.followDueTurns();
  return { w, h, slow };
}

for (const what of ["the hourglass", "the notice"] as const) {
  test(`S1 (Slack slow about ${what} of a held message, as A of the seventh review): the queue does not spin, and a friend's and the owner's later messages are answered in order with no pass over anything but what is due`, async (t) => {
    const { w, h, slow } = await slackIsSlowAbout(t, what);
    slow.release();
    await delay(100);
    assert.ok(h.seen.most < SPIN, "the queue spun");
    w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
    w.finish(idOf(1), "Answer 1.");
    await h.live(() => h.ended());
    assert.deepEqual(given(w), ["older", "newer", "aside", "newest"]);
    assert.deepEqual(w.replies(), ["Answer 1.", "Answer 2.", "Answer 3.", "Answer 4."]);
  });
}

test("S2 (a turn that is sent again is given up after its two hours, with a message waiting behind it): the waiting message is answered, with no pass after the one that gave the turn up", async (t) => {
  const w = world(t);
  w.state.refuse = () => UNCLASSIFIED;
  const h = worker(t, w);
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  await h.say(at(2), NEWER);
  assert.deepEqual(statuses(h), ["queued"], "the newer message waits behind the queued turn");
  assert.ok(h.held().includes(`CISSUE:${at(2)}`));

  // More than two hours on, Paperclip takes messages again.
  w.state.refuse = () => undefined;
  w.state.answer = (n) => `Answer ${n}.`;
  h.rewrite("UPDATE active_turns SET started_at = started_at - 7300");
  for (let step = 0; step < 20 && statuses(h)[0] !== "failed"; step++) await h.pass(100);
  assert.equal(statuses(h)[0], "failed");
  await until(() => h.ended(), "the message that waited was answered", 400);
  assert.deepEqual(given(w), ["newer"]);
  assert.deepEqual(w.replies(), ["Answer 1."]);
  assert.ok(w.posts().some((text) => text.startsWith(":x:")));
});

test("S3 (a turn that is sent again is refused again, twice, with the owner's and a friend's message waiting behind it): each gets its turn in order once the first is taken", async (t) => {
  const w = world(t);
  w.state.refuse = (n) => (n <= 3 ? UNCLASSIFIED : undefined);
  w.state.answer = (n) => `Answer ${n}.`;
  const h = worker(t, w);
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  await h.say(at(2), NEWER);
  await h.say(at(3), ASIDE, FRIEND);
  assert.deepEqual(statuses(h), ["queued"]);
  await h.live(() => h.ended(), 100);
  assert.ok(h.seen.most < SPIN, "the queue spun");
  assert.deepEqual(given(w), ["older", "newer", "aside"]);
  assert.deepEqual(w.replies(), ["Answer 1.", "Answer 2.", "Answer 3."]);
});

test("S4 (two turns of one conversation in line to be sent again at once, behind a loop that waits for Slack, and a message waiting): no spin, and all four are answered in order", async (t) => {
  const w = world(t);
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  const inLine = mostInLine(h.gateway);
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.say(at(2), NEWER);
  await until(() => h.turns()[1]?.failure_kind === "run_ahead", "the second message is held");
  await h.gateway.settled();

  // Two held turns in one conversation is a record this build does not make by itself (a turn
  // that is queued keeps the next from starting): an earlier build's, or a restart's. The second
  // turn is taken off the queued ones while the third message gets its turn, and put back.
  h.rewrite("UPDATE active_turns SET status = 'running' WHERE status = 'queued'");
  const slow = gate();
  w.state.slackHold = (method, body) =>
    method === "reactions.add" && body.name === "hourglass_flowing_sand" && body.timestamp === at(3)
      ? slow.closed
      : undefined;
  h.say(at(3), NEWEST).catch(() => {});
  await until(() => h.turns()[2]?.failure_kind === "run_ahead", "the third message is held too");
  h.rewrite(`UPDATE active_turns SET status = 'queued' WHERE ts = '${at(2)}'`);
  h.say(at(4), ASIDE, FRIEND).catch(() => {});
  await until(() => h.held().includes(`CISSUE:${at(4)}`), "the fourth message waits");
  await delay(30);

  // Slack has not answered for more than 15 seconds: the follower takes both held turns up.
  h.rewrite("UPDATE active_turns SET next_check_at = next_check_at - 20 WHERE status = 'queued'");
  await h.gateway.followDueTurns();
  assert.equal(inLine.most, 2, "both turns are in line to be sent again");
  slow.release();
  await delay(100);
  assert.ok(h.seen.most < SPIN, "the queue spun");

  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.finish(idOf(1), "Answer 1.");
  await h.live(() => h.ended());
  assert.deepEqual(given(w), ["older", "newer", "newest", "aside"]);
  assert.deepEqual(w.replies(), ["Answer 1.", "Answer 2.", "Answer 3.", "Answer 4."]);
});

test("S5 (the worker is stopped while a turn is in line to be sent again, behind a loop that waits for Slack, with messages waiting): the next worker answers every message once, in order", async (t) => {
  const { w, h: before, slow } = await slackIsSlowAbout(t, "the hourglass");
  assert.deepEqual(statuses(before), ["following", "running"]);
  await before.gateway.stop(0);
  slow.release();
  await delay(30);

  w.state.slackHold = () => undefined;
  w.state.answer = (n) => (n >= 2 ? `Answer ${n}.` : undefined);
  w.finish(idOf(1), "Answer 1.");
  const after = worker(t, w, { dataDir: before.dataDir });
  after.gateway.start();
  await after.live(() => after.ended());
  assert.deepEqual(given(w), ["older", "newer", "aside", "newest"]);
  assert.deepEqual(w.replies(), ["Answer 1.", "Answer 2.", "Answer 3.", "Answer 4."]);
});

test("S6 (planted fault: the function that sends a turn again throws): the message that waited behind it is still answered; the turn itself stays on record as running, as before this commit", async (t) => {
  const w = world(t);
  w.state.refuse = (n) => (n === 1 ? UNCLASSIFIED : undefined);
  w.state.answer = (n) => `Answer ${n}.`;
  const h = worker(t, w);
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["queued"]);
  await h.say(at(2), NEWER);

  const inner = h.gateway as unknown as {
    executePaperclipTurn: (request: unknown, resume?: unknown) => Promise<void>;
  };
  const original = inner.executePaperclipTurn.bind(h.gateway);
  let thrown = 0;
  inner.executePaperclipTurn = async (request, resume) => {
    if (resume && !thrown++) throw new Error("planted fault");
    return original(request, resume);
  };
  for (let step = 0; step < 20 && !thrown; step++) await h.pass(100);
  assert.equal(thrown, 1);
  await until(() => w.replies().length === 1, "the message that waited was answered", 400);
  assert.deepEqual(given(w), ["newer"]);
  // Nothing in this worker takes the first turn up again: it is neither queued nor followed.
  await h.pass(100);
  await h.pass(100);
  assert.deepEqual(statuses(h), ["running", "done"]);
});

// ── B1. One failed read of Paperclip's list ends a turn whose earlier run also had one ────────
// The time a failed run's turn has waited for Paperclip's list of runs is kept in memory from the
// first read that failed (`retryUnseenSince`), and is forgotten only when the turn is given up.
// A turn that then found its retry and follows it keeps that time. When the retry fails too, the
// first read of the list that fails, even a single one, is taken for ten minutes of it (the log
// says "could not be listed for N min"), and the turn ends as failed at once: the retry Paperclip
// made of the second failure is not looked for, its reply is never posted, and the owner is told
// the run failed. A usage limit is such a chain: Paperclip retries for hours.

const listOfRunsFails = (w: World) => {
  w.state.apiDown = (what) => (what.startsWith("GET /api/companies/") ? 503 : 0);
};

/** The run's process is lost, and Paperclip retries it: a new run on the same prompt. */
function retried(w: World, failed: string, retry: string): FakeRun {
  const earlier = w.runs.get(failed);
  assert.ok(earlier, `no run ${failed}`);
  Object.assign(earlier, {
    status: "failed",
    error: "the adapter process was lost",
    errorCode: "process_lost",
    finishedAt: new Date().toISOString(),
  });
  return w.add({
    id: retry,
    status: "running",
    retryOfRunId: failed,
    wakeReason: earlier.wakeReason,
    prompt: earlier.prompt,
  });
}

async function twoRunsOfOneTurnFail(t: TestContext, firstRead: "answered" | "failed once") {
  const w = world(t);
  // Ten minutes in production.
  const h = worker(t, w, { timing: { retryListWaitMs: 80, inTurnCapMs: 40 } });
  await h.say(at(1), "what is due this week?");
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  // The look the turn's own handler asked for, as it handed the run on, is over.
  await delay(30);

  // The run fails and Paperclip retries it.
  if (firstRead === "failed once") listOfRunsFails(w);
  retried(w, idOf(1), RETRY);
  await h.gateway.followDueTurns({ all: true });
  w.state.apiDown = () => 0;
  await h.follow(() => h.turns()[0]?.run_id === RETRY);

  // More than ten minutes later the retry fails as well, and Paperclip retries that. The list of
  // runs cannot be read at the first look, and can at the next.
  await delay(120);
  const second = idOf(902);
  retried(w, RETRY, second);
  listOfRunsFails(w);
  const readsBefore = w.listReads();
  await h.gateway.followDueTurns({ all: true });
  const failedReads = w.listReads() - readsBefore;
  const afterOneFailedRead = statuses(h);
  w.state.apiDown = () => 0;
  w.finish(second, "Nothing is due this week.");
  await h.tick(6);
  await delay(50);
  return {
    failedReads,
    afterOneFailedRead,
    replies: w.replies(),
    toldItFailed: w.posts().some((text) => text.startsWith(":x:")),
    // One read that failed is no long wait: the owner is told of none.
    toldItWaitsForTheList: w.posts().some((text) => text.includes("isn't telling me whether")),
  };
}

const RETRY_FOLLOWED = {
  failedReads: 1,
  afterOneFailedRead: ["following"],
  replies: ["Nothing is due this week."],
  toldItFailed: false,
  toldItWaitsForTheList: false,
};

test("B1 control: one failed read of Paperclip's list of runs after a turn's second run failed is waited out, and the retry's reply is delivered", async (t) => {
  assert.deepEqual(await twoRunsOfOneTurnFail(t, "answered"), RETRY_FOLLOWED);
});

test("B1: the same when a read of the list also failed once after the turn's first run failed, more than ten minutes earlier", async (t) => {
  assert.deepEqual(await twoRunsOfOneTurnFail(t, "failed once"), RETRY_FOLLOWED);
});

// ── B2. After the ten minutes, a later message is sent into the retry that is still working ───
// While the list of runs cannot be read, the only thing that keeps a message out of a run that is
// going is the gateway's own record: another turn of the conversation follows a run (`runAhead`).
// The bound ends that turn as failed with the failed run on its record. Paperclip's retry of that
// run, which the list would have shown, is then on no turn's record. The owner's next message is
// sent (the list still cannot be read, so nothing is seen ahead), Paperclip folds it into the
// retry and answers with the retry's ID, and the turn takes that run for its own
// (`runOfAnotherTurn` knows only the failed run). A retry that is working never reads the newer
// message: its reply to the older one is posted as the answer to the newer one, and the newer
// one is never read by any run. This is finding 1 of the sixth review again, ten minutes late.

async function aRetryWorksOn(
  t: TestContext,
  list: "there" | "failing for longer than the wait",
  opts: { laterMessage: boolean } = { laterMessage: true },
) {
  const w = world(t);
  // Paperclip does not stop a run for a newer message here: that message waits for the run.
  w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  // Ten minutes in production.
  const h = worker(t, w, { timing: { retryListWaitMs: 80, inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  // The look the turn's own handler asked for, as it handed the run on, is over.
  await delay(30);

  if (list !== "there") listOfRunsFails(w);
  retried(w, idOf(1), RETRY);
  await h.tick(2);
  await delay(120);
  await h.tick(2);
  const firstTurn = statuses(h)[0];
  const toldItFailed = w.posts().some((text) => text.startsWith(":x:"));

  if (opts.laterMessage) {
    h.say(at(2), NEWER).catch(() => {});
    await delay(80);
  }
  const sentIntoTheRetry = w.sends.filter((sent) => sent.merged).length;
  // The list can be read again, and the retry finishes the work.
  w.state.apiDown = () => 0;
  w.state.answer = (n) => (n >= 2 ? "I have not sent it." : undefined);
  w.finish(RETRY, "The draft went to the whole team.");
  if (opts.laterMessage) await h.follow(() => h.ended());
  else await h.tick(6);
  await delay(50);
  return { firstTurn, toldItFailed, sentIntoTheRetry, given: given(w), replies: w.replies() };
}

test("B2 control: a message that comes while Paperclip's retry of a failed run works is held behind it, and each message gets its own answer", async (t) => {
  assert.deepEqual(await aRetryWorksOn(t, "there"), {
    firstTurn: "following",
    toldItFailed: false,
    sentIntoTheRetry: 0,
    given: ["older", "newer"],
    replies: ["The draft went to the whole team.", "I have not sent it."],
  });
});

test("B2: when Paperclip's list of runs has failed for longer than a failed run's turn waits for it, a later message is not sent into the retry that is working, and is not answered with that run's reply", async (t) => {
  const seen = await aRetryWorksOn(t, "failing for longer than the wait");
  assert.deepEqual(
    {
      sentIntoTheRetry: seen.sentIntoTheRetry,
      given: seen.given,
      answerToTheNewerMessage: seen.replies.at(-1),
    },
    {
      sentIntoTheRetry: 0,
      given: ["older", "newer"],
      answerToTheNewerMessage: "I have not sent it.",
    },
  );
});

// As the review found it, the turn ended as failed here, the owner was told so while the retry
// worked on, and the retry's reply was never posted. The turn now stays followed.
test("B2, what the owner sees: the turn stays followed while the list fails, the owner is not told it failed, and the retry's reply is posted when the list can be read again", async (t) => {
  assert.deepEqual(
    await aRetryWorksOn(t, "failing for longer than the wait", { laterMessage: false }),
    {
      firstTurn: "following",
      toldItFailed: false,
      sentIntoTheRetry: 0,
      given: ["older"],
      replies: ["The draft went to the whole team."],
    },
  );
});

// ── R. The time a followed run was asked to stop is still moved, when Paperclip does not say ──
// that it took the request ────────────────────────────────────────────────────────────────────
// `followedStops` keeps a run only while its request was answered with the run. One that got no
// answer (a timeout, a 5xx) or the answer that a stop is already under way (409 with
// `native_stop_pending`, which is what a request repeated after a restart gets) is forgotten, so
// the owner's next message asks again, as the README says, and puts the time of the request at
// now, which it says does not happen. While the owner keeps writing less than two minutes apart
// and the run does not stop, the waiting messages get no turn: no hourglass, and no word of what
// they wait for.

async function theOwnerKeepsWriting(
  t: TestContext,
  paperclip: "takes the request" | "says a stop is under way" | "does not answer",
) {
  const w = world(t);
  w.state.cancel = (runId) =>
    paperclip === "takes the request"
      ? Response.json(runJson(w.runs.get(runId) as FakeRun))
      : paperclip === "does not answer"
        ? Response.json({ error: "busy" }, { status: 503 })
        : Response.json({ error: "native_stop_pending" }, { status: 409 });
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);

  await h.say(at(2), NEWER);
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await delay(30);
  // The request was made 100 seconds ago.
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 100 WHERE redirect_asked > 0",
  );
  const asked = h.turns()[0]?.redirect_asked ?? 0;
  assert.ok(asked > 0, "the request is on record");

  await h.say(at(3), NEWEST);
  await delay(30);
  const timeOfTheRequestStays = h.turns()[0]?.redirect_asked === asked;
  // Half a minute on, more than two minutes after the request.
  h.rewrite(
    "UPDATE active_turns SET redirect_asked = redirect_asked - 30 WHERE redirect_asked > 0",
  );
  await h.tick(4);
  // Their turn is tried, finds the run ahead of it, and goes back to waiting.
  await until(
    () => h.turns()[1]?.status === "queued" && h.turns()[1]?.failure_kind === "run_ahead",
    "the waiting messages got their turn",
  );
  return {
    timeOfTheRequestStays,
    turns: h.turns().map((turn) => [turn.status, turn.failure_kind]),
  };
}

const WAITING_GOT_THEIR_TURN = {
  timeOfTheRequestStays: true,
  turns: [
    ["following", null],
    ["queued", "run_ahead"],
  ],
};

test("R control: Paperclip takes the request to stop a followed run, the owner writes again, and two minutes after the request the waiting messages get their turn behind the run", async (t) => {
  assert.deepEqual(await theOwnerKeepsWriting(t, "takes the request"), WAITING_GOT_THEIR_TURN);
});

for (const paperclip of ["says a stop is under way", "does not answer"] as const) {
  test(`R: the same when Paperclip ${paperclip} (the request is made again, and its time is not moved)`, async (t) => {
    assert.deepEqual(await theOwnerKeepsWriting(t, paperclip), WAITING_GOT_THEIR_TURN);
  });
}

// ── What the fix for B1 and B2 says to the owner ──────────────────────────────────────────────
// A turn whose run has failed stays followed while Paperclip's list of runs cannot be read. The
// owner is told once, also when the conversation had another notice a moment ago, and again only
// while Slack does not take the notice. Someone else's message gets no notice.

const UNSEEN = "isn't telling me whether it is trying again";

async function aFailedRunWaitsForTheList(
  t: TestContext,
  opts: { from?: "a friend"; slackRefusesOnce?: boolean; toldOfAnotherWait?: boolean } = {},
) {
  const w = world(t);
  // Ten minutes in production.
  const h = worker(t, w, { timing: { retryListWaitMs: 80, inTurnCapMs: 40 } });
  if (opts.toldOfAnotherWait) {
    // The conversation had a waiting notice a moment ago, which puts an ordinary one off.
    (h.gateway as unknown as { lastWaitingNoticeAt: Map<string, number> }).lastWaitingNoticeAt.set(
      CONV_KEY,
      Date.now(),
    );
  }
  if (opts.from) await h.say(at(1), OLDER, FRIEND);
  else await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  await delay(30);

  listOfRunsFails(w);
  w.fail(idOf(1), "the adapter process was lost", "process_lost");
  await h.tick(2);
  const saidAtOnce = w.posts().filter((text) => text.includes(UNSEEN)).length;
  await delay(120);
  let refused = 0;
  if (opts.slackRefusesOnce) {
    w.state.slackRefuses = (method, body) =>
      method === "chat.postMessage" && String(body.text).includes(UNSEEN) && refused++ === 0
        ? "service_unavailable"
        : undefined;
  }
  for (let pass = 0; pass < 4; pass++) await h.tick(2);
  return {
    saidAtOnce,
    said: w.posts().filter((text) => text.includes(UNSEEN)).length,
    refused,
    turn: statuses(h)[0],
    toldItFailed: w.posts().some((text) => text.startsWith(":x:")),
  };
}

test("a turn whose run failed tells the owner once, after the wait, that Paperclip does not say whether it tries again", async (t) => {
  assert.deepEqual(await aFailedRunWaitsForTheList(t), {
    saidAtOnce: 0,
    said: 1,
    refused: 0,
    turn: "following",
    toldItFailed: false,
  });
});

test("the same when the conversation had another waiting notice a moment ago", async (t) => {
  assert.deepEqual(await aFailedRunWaitsForTheList(t, { toldOfAnotherWait: true }), {
    saidAtOnce: 0,
    said: 1,
    refused: 0,
    turn: "following",
    toldItFailed: false,
  });
});

test("a notice of that wait which Slack does not take is posted at the next look, once", async (t) => {
  assert.deepEqual(await aFailedRunWaitsForTheList(t, { slackRefusesOnce: true }), {
    saidAtOnce: 0,
    said: 1,
    // Asked twice: the first was refused, the second taken, and no third was made.
    refused: 2,
    turn: "following",
    toldItFailed: false,
  });
});

test("someone else's message whose run failed gets no notice of that wait, and stays followed", async (t) => {
  assert.deepEqual(await aFailedRunWaitsForTheList(t, { from: "a friend" }), {
    saidAtOnce: 0,
    said: 0,
    refused: 0,
    turn: "following",
    toldItFailed: false,
  });
});

// ── A message sent without Paperclip's list of runs ───────────────────────────────────────────
// After its day a turn is given up, also while the list cannot be read, and its conversation
// takes messages again. A retry Paperclip still has working is then on no turn's record and the
// list does not show it, so the next message is sent, and Paperclip folds it into that retry.
// What Paperclip answers with is looked at instead: a run that was working before the message's
// turn began is not this turn's. It is asked to stop, since nobody follows it, and the message
// is sent again when it has ended. A run that still waited takes the message for its own, and is
// this turn's from there.
//
// Since 2026-12-09 a run at work is no longer stopped and the message no longer sent again: the
// message's turn is given up at once (the owner is told once), and a later message is answered
// by a run of its own.

const LOST_TRACK =
  ":warning: I lost track of this run: the run failed, and NanoClaw could not say whether it tried again. It may have done some of the work. Reply here and I'll check what was done before continuing.";

async function aMessageIsSentWithoutTheList(
  t: TestContext,
  retry: "none" | "working" | "working, and Paperclip will not stop it" | "waiting",
) {
  const w = world(t);
  if (retry === "working, and Paperclip will not stop it") {
    w.state.cancel = () => Response.json({ error: "forbidden" }, { status: 403 });
  }
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  await h.say(at(1), OLDER);
  assert.deepEqual(statuses(h), ["following"]);
  await h.gateway.settled();
  // The look the turn's own handler asked for, as it handed the run on, is over.
  await delay(30);

  listOfRunsFails(w);
  if (retry === "none") {
    w.fail(idOf(1), "the adapter process was lost", "process_lost");
  } else {
    const made = retried(w, idOf(1), RETRY);
    // Paperclip made it hours ago.
    made.createdAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    made.startedAt = made.createdAt;
    if (retry === "waiting") {
      made.status = "scheduled_retry";
      delete made.startedAt;
    }
  }
  await h.tick(2);
  // A day and an hour on, and the list still cannot be read: the turn is given up.
  h.rewrite("UPDATE active_turns SET started_at = started_at - 90000");
  await h.tick(4);
  const firstTurn = statuses(h)[0];

  // The owner writes again, and the message is sent without the list.
  w.state.answer = (n) => (n === 2 ? "I have not sent it." : n >= 3 ? "Answer 3." : undefined);
  h.say(at(2), NEWER).catch(() => {});
  await delay(80);
  const tookTheRetryForItsOwn = h.turns()[1]?.run_id === RETRY;
  // The message is looked at again while the retry is as it was, more often than the four times
  // a turn without a run is looked at before it is sent again: nothing more is sent into it.
  await h.tick(8);
  await delay(30);
  const how = w.runs.get(RETRY)?.status;
  // The retry that works finishes the older message. The one that waited runs the newer one.
  if (how === "running") {
    w.finish(RETRY, "The draft went to the whole team.");
    // The turn of the message that went into the retry is over. A later message gets a run.
    await h.say(at(3), NEWEST);
  }
  if (how === "scheduled_retry") w.finish(RETRY, "I have not sent it.");
  await h.follow(() => h.ended());
  await delay(50);
  return {
    firstTurn,
    turns: statuses(h),
    tookTheRetryForItsOwn,
    askedToStop: w.cancels,
    sentIntoTheRetry: w.sends.filter((sent) => sent.merged).length,
    given: given(w),
    replies: w.replies(),
  };
}

test("sent without the list, control: with no retry going, the message starts a run of its own and is answered", async (t) => {
  assert.deepEqual(await aMessageIsSentWithoutTheList(t, "none"), {
    firstTurn: "failed",
    turns: ["failed", "done"],
    tookTheRetryForItsOwn: false,
    askedToStop: [],
    sentIntoTheRetry: 0,
    given: ["older", "newer"],
    replies: [LOST_TRACK, "I have not sent it."],
  });
});

const MISSED_NOTICE =
  ":warning: I lost track of this run: NanoClaw put this message into a run that was already going, and that run may not read it. It may have done some of the work. Reply here and I'll check what was done before continuing.";

test("sent without the list into a retry that works: the message's turn is given up at once, the owner is told once, the retry is not asked to stop, the message is not sent again, and a later message is answered by a run of its own", async (t) => {
  assert.deepEqual(await aMessageIsSentWithoutTheList(t, "working"), {
    firstTurn: "failed",
    turns: ["failed", "failed", "done"],
    tookTheRetryForItsOwn: false,
    askedToStop: [],
    sentIntoTheRetry: 1,
    given: ["older", "newer", "newest"],
    replies: [LOST_TRACK, MISSED_NOTICE, "Answer 3."],
  });
});

test("the same when Paperclip would not stop the retry: it is not asked to, the turn is given up all the same, and the retry's reply is not posted as the message's answer", async (t) => {
  assert.deepEqual(
    await aMessageIsSentWithoutTheList(t, "working, and Paperclip will not stop it"),
    {
      firstTurn: "failed",
      turns: ["failed", "failed", "done"],
      tookTheRetryForItsOwn: false,
      askedToStop: [],
      sentIntoTheRetry: 1,
      given: ["older", "newer", "newest"],
      replies: [LOST_TRACK, MISSED_NOTICE, "Answer 3."],
    },
  );
});

test("sent without the list into a retry that still waits: the retry takes the message, is the message's run from there, and answers it once", async (t) => {
  assert.deepEqual(await aMessageIsSentWithoutTheList(t, "waiting"), {
    firstTurn: "failed",
    turns: ["failed", "done"],
    tookTheRetryForItsOwn: true,
    askedToStop: [],
    sentIntoTheRetry: 1,
    given: ["older", "newer"],
    replies: [LOST_TRACK, "I have not sent it."],
  });
});
