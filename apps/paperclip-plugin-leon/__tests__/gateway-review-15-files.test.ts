/**
 * An outside review of commit 8568ea2 (the fix of the kept-files review): `handed`, the ID-less
 * filter of `earlier()`, the awaited sweep, the six-hour sweep, and `safeFileName`.
 * The harness is that of `gateway-review-12.test.ts`. A test with "control" in its name passes.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

const picture = (id: string, name = "image.png") => ({
  id,
  name,
  mimetype: "image/png",
  size: 32,
  url_private_download: `https://files.slack.com/files-pri/TTEST-${id}/download/${name}`,
});
const CONV = "CISSUE:top";

function storePaths(prompt: string): string[] {
  return [
    ...prompt.matchAll(/^(\/\S+\/slack-images\/\S+?)(?: \(Slack message ts=[\d.]+\))?$/gm),
  ].map((found) => found[1] ?? "");
}
const find = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? find(path.join(dir, e.name)) : [path.join(dir, e.name)],
  );
const daysAgo = (file: string, days: number) => {
  const then = new Date(Date.now() - days * 86_400_000);
  utimesSync(file, then, then);
};
const sparse = (file: string) => truncateSync(file, Math.floor(1.2 * 2 ** 30));

function tmp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-review-15-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ── A1. Two different files of one message directory with the same number ─────────────────────
// `earlier()` hides an ID-less file when the directory holds an ID'd file of the same kind and
// number, taking them for the same file. A turn that answers two messages numbers its files by
// position in the whole list, so the number says nothing of which file it is: a file the
// previous build kept as `image-1.png` (message's own picture Q) and the picture X of another
// message that the joined turn kept as `image-1.<ID of X>.png` are two files.
test("A1: an ID-less kept file is listed unless the very same file is there with its ID", async (t) => {
  const images = new SlackImages(tmp(t));
  const q = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("Q"));
  const x = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("X"), "F0X");
  const told = (await images.earlier(CONV, "3000.000001")).map((kept) => kept.path);
  assert.deepEqual(told.toSorted(), [q, x].toSorted());
});
test("A1 control: the same file kept with and without its ID is listed once", async (t) => {
  const images = new SlackImages(tmp(t));
  await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("Q"));
  const withId = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("Q"), "F0Q");
  assert.deepEqual(
    (await images.earlier(CONV, "3000.000001")).map((k) => k.path),
    [withId],
  );
});

// ── L2. A turn that kept nothing is told of a file that its own sweep then removes ────────────
// Only a turn that kept a file waits for the sweep. A turn without an attachment starts the
// sweep (due at the first turn of a worker) and lists the earlier files at once.
async function resumedWithoutAttachment(t: TestContext, overLimit: boolean) {
  const w = world(t);
  const h = worker(t, w);
  w.state.answer = () => "done";
  await h.sayIn("CISSUE", at(1), OLDER, OWNER, {
    subtype: "file_share",
    files: [picture("F0FIRST")],
  });
  await h.follow(() => h.ended());
  const [first] = find(path.join(h.dataDir, "slack-images"));
  assert.ok(first);
  daysAgo(first, 10);
  if (overLimit) {
    const other = await new SlackImages(h.dataDir).keepFile(
      "COTHER:top",
      "5.000001",
      1,
      "b.bin",
      Buffer.from("x"),
      "F0BIG",
    );
    sparse(other);
    daysAgo(other, 5);
  }
  // A worker that has just started: its first sweep is due.
  const h2 = worker(t, w, { dataDir: h.dataDir });
  const before = w.sends.length;
  await h2.sayIn("CISSUE", at(2), NEWER);
  await until(() => w.sends.length > before, "sent");
  await h2.follow(() => h2.ended());
  await delay(300);
  const told = storePaths(w.sends.at(-1)?.prompt ?? "");
  return { told, first };
}
test("L2: a turn with no attachment names no earlier file that the store's clean-up removes", async (t) => {
  const { told, first } = await resumedWithoutAttachment(t, true);
  // The reviewer expected the earlier picture named and spared. It is the oldest file of a
  // store over its size, so it goes, as the limit says; the turn waits for that and does not
  // name it (the same choice as L1 of the fourteenth reading).
  assert.ok(!existsSync(first), "the oldest file of a store over its limit is removed");
  assert.ok(!told.includes(first), "the prompt does not name the file that was removed");
  assert.deepEqual(
    told.filter((file) => !existsSync(file)),
    [],
  );
});
test("L2 control: with the store under its limit the named file is still there", async (t) => {
  const { told, first } = await resumedWithoutAttachment(t, false);
  assert.ok(told.includes(first));
  assert.deepEqual(
    told.filter((file) => !existsSync(file)),
    [],
  );
});

// ── L3. A file handed over as the message's OWN is removed by the sweep of the same turn ──────
// A retried message: picture A was kept by the first attempt (and is old, the oldest of a store
// over its limit); picture B is fetched now. The turn reuses A, fetches B, sweeps, and names A
// as an attached picture of the message.
async function retriedWithOneMore(t: TestContext, overLimit: boolean) {
  const w = world(t);
  const h = worker(t, w);
  w.state.answer = () => "done";
  const a = await new SlackImages(h.dataDir).keep(CONV, at(1), 1, "png", Buffer.from("A"), "F0A");
  daysAgo(a, 10);
  if (overLimit) {
    const other = await new SlackImages(h.dataDir).keepFile(
      "COTHER:top",
      "5.000001",
      1,
      "b.bin",
      Buffer.from("x"),
      "F0BIG",
    );
    sparse(other);
    daysAgo(other, 5);
  }
  await h.sayIn("CISSUE", at(1), OLDER, OWNER, {
    subtype: "file_share",
    files: [picture("F0A"), picture("F0B")],
  });
  await h.follow(() => h.ended());
  await delay(300);
  return { told: storePaths(w.sends[0]?.prompt ?? ""), a };
}
test("L3: a picture the prompt hands over as the message's own is still there after the turn's clean-up", async (t) => {
  const { told, a } = await retriedWithOneMore(t, true);
  assert.ok(told.includes(a), "A is handed over");
  assert.deepEqual(
    told.filter((file) => !existsSync(file)),
    [],
  );
});
test("L3 control: with the store under its limit both pictures are there", async (t) => {
  const { told, a } = await retriedWithOneMore(t, false);
  assert.ok(told.includes(a));
  assert.equal(told.length, 2);
  assert.deepEqual(
    told.filter((file) => !existsSync(file)),
    [],
  );
});

// ── H1. An own file that fails to fetch is not hidden by an earlier copy of it ────────────────
test("H1 control: the older picture's second download fails in a joined turn, and its earlier copy is still named", async (t) => {
  const w = world(t);
  const h = worker(t, w, { timing: { inTurnCapMs: 40 } });
  let firstDownloads = 0;
  w.state.download = (url) => {
    if (url.pathname.includes("F0FIRST") && ++firstDownloads > 1) {
      return new Response("no", { status: 403 });
    }
    return new Response(Buffer.from(url.pathname.includes("F0FIRST") ? "first" : "second"), {
      headers: { "content-type": "image/png" },
    });
  };
  w.state.answer = (n) => (n >= 2 ? "done" : undefined);
  await h.sayIn("CISSUE", at(1), OLDER, OWNER, {
    subtype: "file_share",
    files: [picture("F0FIRST")],
  });
  await h.gateway.settled();
  await h.sayIn("CISSUE", at(2), NEWER, OWNER, {
    subtype: "file_share",
    files: [picture("F0SECOND")],
  });
  await until(() => w.cancels.length === 1, "asked to stop");
  w.stop(idOf(1));
  await h.follow(() => h.ended());
  await delay(30);
  const prompt = w.sends.at(-1)?.prompt ?? "";
  const bodies = storePaths(prompt)
    .map((file) => readFileSync(file, "utf8"))
    .toSorted();
  assert.deepEqual(bodies, ["first", "second"]);
});

// ── S2. safeFileName ──────────────────────────────────────────────────────────────────────────
test("S2: names stay safe and short; a huge name is quick", () => {
  for (const name of [
    "\u{1F600}.pdf",
    "_.pdf",
    "___.tar",
    "\u{1F600}.tar.gz",
    ".pdf",
    "\u{1F600}\u{1F600}.PDF",
    `${"_".repeat(5_000_000)}.pdf`,
    `${"\u{1F600}".repeat(1_000_000)}.pdf`,
  ]) {
    const start = Date.now();
    const safe = safeFileName(name);
    assert.ok(Date.now() - start < 500, `slow for ${name.slice(0, 8)}`);
    assert.match(safe, /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u);
    assert.ok(Buffer.byteLength(safe) <= 200);
  }
});
// The reviewer's S2 asked that a file named only '.pdf' keep its extension. Left as it is: a
// name that starts with a dot is a hidden file's, and its dot is taken off on purpose
// (`slack-files.test.ts`, "a hidden file": '.env' is kept as 'env'). '.pdf' cannot be told
// from that.
test("S2 (as it is): a name that is only a dot and an extension loses the dot, like any hidden file's", () => {
  assert.equal(safeFileName(".pdf"), "pdf");
  assert.equal(safeFileName(".env"), "env");
});
