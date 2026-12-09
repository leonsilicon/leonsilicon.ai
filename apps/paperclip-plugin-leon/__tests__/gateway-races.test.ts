/**
 * Sequences an outside review found in which a reply or a notice was posted twice, a message was
 * reported as failed although its run went on, or nobody was told: each depends on what happens
 * while a call to Slack or Paperclip is under way. A test's title states what holds. A test marked
 * "control" shows the same sequence without the fault's cause.
 *
 * The harness (`world`, `worker`) is the one of gateway-restarts.test.ts, with two additions:
 * `gate` holds chosen calls to Slack or Paperclip until the test lets them go, so that no test
 * depends on timing, and `state.lost` is a post Slack takes whose answer never reaches the worker.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import type { LeonPluginConfig } from "#config";
import { API, config, OWNER } from "#fixtures";
import { MuseService } from "#muse";
import { SlackGateway, type SlackGatewayHooks, type SlackGatewayTiming } from "#slack-gateway";

const MINUTE = 60_000;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;
const RUN = {
  one: "11111111-1111-4111-8111-000000000001",
  two: "11111111-1111-4111-8111-000000000002",
  three: "11111111-1111-4111-8111-000000000003",
} as const;

const caller = new AsyncLocalStorage<{ dead: boolean }>();
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface Posted {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
}

interface StoredRun {
  id: string;
  status: string;
  error?: string;
  createdAt?: string;
  finishedAt?: string;
  resultJson?: { summary?: string };
  contextSnapshot?: { taskKey: string; wakeReason: string };
}

/** Calls held back until the test lets them go. */
interface Gate {
  /** How many calls wait at the gate now. */
  waiting: () => number;
  /** Let the waiting calls go, and every later one through. */
  open: () => void;
}

/** Slack and Paperclip's REST API as every worker of one test sees them. */
function world(t: TestContext) {
  const conversations = new Map<string, { info: Record<string, unknown>; messages: Posted[] }>();
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const runs = new Map<string, StoredRun>();
  const cancels: string[] = [];
  const state = {
    /** Paperclip's answer to a request to stop a run; null refuses it. */
    cancel: (_runId: string): StoredRun | null => null,
    /** Slack's answer to a call it does not take, e.g. `{ ok: false, error: "is_archived" }`. */
    refuse: (_method: string, _body: Record<string, unknown>): Record<string, unknown> | null =>
      null,
    /** A call Slack takes whose answer never reaches the worker: the connection drops first. */
    lost: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** Slack shows what the bot posted in the conversation's history, at the time it took it. */
    keepPosts: false,
  };
  /** The messages Slack took, as `[channel, text]`. */
  const taken: [string, string][] = [];
  const gates: {
    match: (what: string, body: Record<string, unknown>) => boolean;
    opened: boolean;
    waiting: number;
    let: Promise<void>;
  }[] = [];
  const pass = async (what: string, body: Record<string, unknown>): Promise<void> => {
    for (const one of gates) {
      if (one.opened || !one.match(what, body)) continue;
      one.waiting++;
      await one.let;
      one.waiting--;
    }
  };

  const answer = async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin === API) {
      await pass(`${init?.method ?? "GET"} ${url.pathname}`, {});
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        const run = state.cancel(cancel[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "conflict" }, { status: 409 });
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        return Response.json([...runs.values()].reverse());
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    const param = (name: string): string => {
      const sent = body[name];
      const given = typeof sent === "string" || typeof sent === "number" ? String(sent) : "";
      return url.searchParams.get(name) ?? given;
    };
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    calls.push({ method, body });
    await pass(method, body);
    if (method === "users.conversations") {
      return Response.json({ ok: true, channels: [...conversations.values()].map((c) => c.info) });
    }
    if (method === "conversations.info") {
      const found = conversations.get(param("channel"));
      return Response.json({ ok: true, channel: found?.info ?? { id: param("channel") } });
    }
    if (method === "conversations.history") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      const messages = (found?.messages ?? [])
        .filter((m) => Number(m.ts) > oldest && (!m.thread_ts || m.thread_ts === m.ts))
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      return Response.json({ ok: true, messages, has_more: false });
    }
    if (method === "conversations.replies") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      const root = param("ts");
      const messages = (found?.messages ?? []).filter(
        (m) => m.ts === root || (m.thread_ts === root && Number(m.ts) > oldest),
      );
      return Response.json({ ok: true, messages });
    }
    if (method === "conversations.open") {
      return Response.json({ ok: true, channel: { id: "DOWNER" } });
    }
    const refused = state.refuse(method, body);
    if (refused) return Response.json(refused);
    if (method === "chat.postMessage") {
      taken.push([String(body.channel), String(body.text)]);
      const at = (Date.now() / 1000).toFixed(6);
      if (state.keepPosts) {
        conversations.get(String(body.channel))?.messages.push({
          ts: at,
          user: "UBOT",
          text: String(body.text),
          ...(typeof body.thread_ts === "string" && { thread_ts: body.thread_ts }),
        });
      }
      // Slack has the message. Whether the worker hears of it is another matter.
      if (state.lost(method, body)) throw new TypeError("fetch failed");
      return Response.json({ ok: true, ts: at });
    }
    return Response.json({ ok: true, ts: ts(NOW, calls.length) });
  };
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const from = caller.getStore();
    if (from?.dead) return never<Response>();
    const response = await answer(input, init);
    return from?.dead ? never<Response>() : response;
  });

  return {
    add: (id: string, info: Record<string, unknown>, messages: Posted[] = []) =>
      conversations.set(id, { info: { id, ...info }, messages }),
    calls,
    runs,
    cancels,
    state,
    taken,
    /** The texts Slack took. */
    texts: (): string[] => taken.map(([, text]) => text),
    /**
     * Hold every call that matches until the gate is opened. `what` is the Slack method, or
     * `GET /api/heartbeat-runs/<id>` and the like for Paperclip's API.
     */
    gate: (match: (what: string, body: Record<string, unknown>) => boolean): Gate => {
      let open = () => {};
      const one = {
        match,
        opened: false,
        waiting: 0,
        let: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      gates.push(one);
      t.after(() => open());
      return {
        waiting: () => one.waiting,
        open: () => {
          one.opened = true;
          open();
        },
      };
    },
  };
}

type Send = (opts: {
  prompt: string;
  emit: (event: Partial<AgentSessionEvent> & { runId: string }) => void;
  context: { taskKey: string; wakeReason: string };
}) => Promise<{ runId: string }>;

/** One worker: a gateway on `dataDir`, with a scripted Paperclip host. */
function worker(
  t: TestContext,
  opts: {
    dataDir: string;
    send: Send;
    /** What Paperclip answers a request to open a session with, when not a session. */
    create?: () => Error | null;
    apiKey?: string;
    overrides?: Partial<LeonPluginConfig>;
    hooks?: (gateway: () => SlackGateway) => SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
  },
) {
  const sent: string[] = [];
  const self = { dead: false };
  const logged: string[] = [];
  const say = (message: string) => {
    logged.push(message);
    if (process.env.GATEWAY_SEQUENCE_LOG) console.log(`    [${opts.dataDir.slice(-6)}] ${message}`);
  };
  const ctx = {
    logger: { info: say, warn: say, error: say },
    agents: {
      sessions: {
        async create(_agentId: string, _companyId: string, session: { taskKey: string }) {
          if (self.dead) return never();
          const refused = opts.create?.();
          if (refused) throw refused;
          return { sessionId: `session of ${session.taskKey}` };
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
          if (self.dead) return never();
          sent.push(options.prompt);
          const started = await opts.send({
            prompt: options.prompt,
            context: {
              taskKey: sessionId.replace(/^session of /, ""),
              wakeReason: options.reason,
            },
            emit: (event) => {
              if (self.dead) return;
              options.onEvent?.({
                sessionId,
                seq: 0,
                eventType: "status",
                stream: "system",
                message: null,
                payload: null,
                ...event,
              } as AgentSessionEvent);
            },
          });
          return self.dead ? never() : started;
        },
      },
    },
  } as unknown as PluginContext;
  const made: { gateway?: SlackGateway } = {};
  const gateway = new SlackGateway({
    ctx,
    config: config(opts.dataDir, { paperclipApiKey: opts.apiKey ?? "", ...opts.overrides }),
    hooks: opts.hooks?.(() => made.gateway as SlackGateway) ?? {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
      clock: () => NOW,
      ...opts.timing,
    },
  });
  made.gateway = gateway;
  const entries = gateway as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["start", "stop", "handleSlackMessage", "followDueTurns", "catchUp"]) {
    const original = entries[name] as (...args: unknown[]) => unknown;
    entries[name] = (...args: unknown[]) => caller.run(self, () => original.apply(gateway, args));
  }
  t.after(() => gateway.stop());
  const read = <Row>(sql: string): Row[] => {
    const db = new DatabaseSync(path.join(opts.dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return db.prepare(sql).all() as Row[];
    } finally {
      db.close();
    }
  };
  return {
    gateway,
    sent,
    logged,
    unsettled: (): string[] =>
      read<{ message_key: string }>(
        "SELECT message_key FROM unsettled_messages ORDER BY message_key",
      ).map((row) => row.message_key),
    turns: () =>
      read<{
        status: string;
        run_id: string | null;
        ts: string;
        delivered: number;
        reply: string | null;
        channel: string;
      }>("SELECT status, run_id, ts, delivered, reply, channel FROM active_turns ORDER BY rowid"),
    catchUp: (now: number) => gateway.catchUp({ now, urgent: true, pause: async () => {} }),
    /** End the worker as a kill does: nothing of it runs again, and nothing more is written. */
    kill: () => {
      self.dead = true;
      const internals = gateway as unknown as {
        stopped: boolean;
        dbClosed: boolean;
        closing: Promise<void> | null;
        db: DatabaseSync;
        timers: Set<ReturnType<typeof setTimeout>>;
        runWaits: Set<(reason: Error, force?: boolean) => void>;
      } & Record<string, ReturnType<typeof setInterval> | null>;
      internals.stopped = true;
      for (const name of [
        "autoJoinTimer",
        "turnsHeartbeatTimer",
        "followTimer",
        "hostProbeTimer",
        "catchUpTimer",
      ]) {
        const timer = internals[name];
        if (timer) clearInterval(timer);
      }
      for (const timer of internals.timers) clearTimeout(timer);
      internals.dbClosed = true;
      internals.db.close();
      internals.closing = Promise.resolve();
      caller.run(self, () => {
        for (const abort of internals.runWaits) abort(new Error("the worker was killed"), true);
      });
    },
  };
}

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-review-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

/** A top-level message of the owner's in a channel. */
const inChannel = (channel: string, at: string, text: string, thread?: string) => ({
  type: "message",
  channel,
  ts: at,
  user: OWNER,
  text,
  ...(thread && { thread_ts: thread }),
});

/** Waits for a state the sequence must reach, however slow the machine is. */
async function until(holds: () => boolean, what: string): Promise<void> {
  for (let step = 0; step < 4_000 && !holds(); step++) await delay(5);
  assert.ok(holds(), `never happened: ${what}`);
}

const refusing =
  (error: string, where?: string) =>
  (method: string, body: Record<string, unknown>): Record<string, unknown> | null =>
    method === "chat.postMessage" && (!where || body.channel === where)
      ? { ok: false, error }
      : null;

const isNotice = (text: string): boolean => /^:(x|warning):/.test(text);
/** A text Slack was given, or nothing. */
const said = (text: unknown): string => (typeof text === "string" ? text : "");

// ── 1. The follower works from a read of the turns that goes stale ────────────────────────────
// `followDueTurns` reads every due turn once (slack-gateway.ts:3112) and then handles them one
// after another, waiting on Slack or Paperclip for each. A turn whose own worker is posting its
// reply is among them (`delivering`, with no time to wait for). `resumeDelivery` leaves such a
// turn alone only while it is in `deliveringTurns` (3223). When the post ends while the follower
// is still busy with an older turn, the turn has left `deliveringTurns` and `deliveriesBegun`
// (3038), and the follower delivers it again from the row it read before: `delivered = 0`, and
// taken for a delivery another worker began. `replyLanded` then finds the first part in Slack and
// every later part is posted a second time.

async function followerAndAReplyBeingPosted(t: TestContext, followerReadsDuringThePost: boolean) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CEARLIER", { name: "leon-701-earlier" });
  w.add("CLATER", { name: "leon-702-later" });
  const [one, two] = ["first ", "second "].map((word) => word.repeat(500).trim());
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ prompt, emit }) => {
      const [runId, text] = prompt.includes("what is due?")
        ? [RUN.one, "The report is due Sunday."]
        : [RUN.two, `${one}\n${two}`];
      w.runs.set(runId, { id: runId, status: "succeeded", resultJson: { summary: text } });
      setImmediate(() => emit({ runId, eventType: "done", message: text }));
      return { runId };
    },
  });

  // An earlier turn's reply, which Slack did not take: it is on record and due to be posted again.
  w.state.refuse = refusing("internal_error", "CEARLIER");
  await only.gateway.handleSlackMessage(
    inChannel("CEARLIER", ts(NOW - 10 * MINUTE), "what is due?"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => [turn.channel, turn.status]),
    [["CEARLIER", "delivering"]],
  );
  w.state.refuse = () => null;

  // A later turn in another channel ends, and its worker starts posting its two-part reply.
  const firstPart = w.gate((what, body) => what === "chat.postMessage" && body.text === one);
  const laterTurn = only.gateway.handleSlackMessage(
    inChannel("CLATER", ts(NOW - 9 * MINUTE), "write it out"),
    "TTEST",
  );
  await until(() => firstPart.waiting() === 1, "the first part's post is under way");

  // Slack is slow to take the earlier reply this time.
  const earlierReply = w.gate(
    (what, body) => what === "chat.postMessage" && body.channel === "CEARLIER",
  );
  let tick: Promise<void> | undefined;
  if (followerReadsDuringThePost) {
    // The follower's tick: it reads both turns, and starts with the earlier one.
    tick = only.gateway.followDueTurns({ all: true });
    await until(() => earlierReply.waiting() === 1, "the follower posts the earlier reply again");
  }
  // The later turn's own delivery finishes: both parts posted, the turn done.
  firstPart.open();
  await laterTurn;
  assert.deepEqual(
    only
      .turns()
      .filter((turn) => turn.channel === "CLATER")
      .map((turn) => [turn.status, turn.delivered]),
    [["done", 2]],
  );
  assert.deepEqual(
    w.taken.filter(([channel]) => channel === "CLATER").map(([, text]) => text),
    [one, two],
  );
  // The control: the follower reads the turns only now.
  tick ??= only.gateway.followDueTurns({ all: true });
  await until(() => earlierReply.waiting() === 1, "the follower posts the earlier reply again");
  // Slack takes the earlier reply, and the follower goes on to the next turn it read.
  earlierReply.open();
  await tick;
  await only.gateway.followDueTurns({ all: true });
  return {
    statuses: only.turns().map((turn) => turn.status),
    earlier: w.taken.filter(([channel]) => channel === "CEARLIER").map(([, text]) => text),
    firstPartPosted: w.texts().filter((text) => text === one).length,
    secondPartPosted: w.texts().filter((text) => text === two).length,
  };
}

test("control: a reply posted in full before the follower reads the turns is posted once", async (t) => {
  assert.deepEqual(await followerAndAReplyBeingPosted(t, false), {
    statuses: ["done", "done"],
    earlier: ["The report is due Sunday."],
    firstPartPosted: 1,
    secondPartPosted: 1,
  });
});

test("a reply its worker finishes posting while the follower is busy with an older turn is posted once", async (t) => {
  assert.deepEqual(await followerAndAReplyBeingPosted(t, true), {
    statuses: ["done", "done"],
    earlier: ["The report is due Sunday."],
    firstPartPosted: 1,
    secondPartPosted: 1,
  });
});

// ── 2. A post Slack took, whose answer was lost ───────────────────────────────────────────────
// `postReliably` (slack-gateway.ts:2670) posts again, up to three times, when the request failed
// (`requestFailed`: a timeout after 15 s, a dropped connection, a 5xx). Slack can have the message
// all the same. The gateway asks Slack whether a part is there (`replyLanded`) only for a delivery
// another worker began (2769, 3235), never for its own post that ended without an answer.

test("a reply Slack took, whose answer never reached the worker, is not posted a second time", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ emit }) => {
      w.runs.set(RUN.one, {
        id: RUN.one,
        status: "succeeded",
        resultJson: { summary: "It is due Sunday." },
      });
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "It is due Sunday." }));
      return { runId: RUN.one };
    },
  });
  // The connection drops once, after Slack took the post.
  let drops = 1;
  w.state.lost = (method, body) =>
    method === "chat.postMessage" && body.text === "It is due Sunday." && drops-- > 0;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.deepEqual(w.texts(), ["It is due Sunday."]);
});

// ── 3. A failure notice is not among the work a stop waits for ────────────────────────────────
// A reply being posted keeps the database open (`track`, slack-gateway.ts:2739). A failure notice
// does not: neither the first post (`noticeTurn`, 2963) nor a later one (`postOwedNotice`, 2992).
// A gateway stopped while one is under way closes its database at once (856), and what Slack
// answers is written nowhere (`setTurn` returns at 946).

const runThatFails: Send = async ({ emit }) => {
  setImmediate(() =>
    emit({
      runId: RUN.one,
      eventType: "error",
      message: "adapter crashed",
      payload: { status: "failed", error: "adapter crashed" },
    }),
  );
  return { runId: RUN.one };
};

test("a failure notice being posted again when the worker is stopped is not posted by the next worker too", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const before = worker(t, { dataDir, send: runThatFails });
  // Slack does not take the notice when the turn fails: it is owed.
  w.state.refuse = refusing("internal_error");
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.reply !== null]),
    [["failed", true]],
  );
  assert.deepEqual(w.taken, []);
  w.state.refuse = () => null;

  // The follower posts the owed notice, and the worker is stopped while Slack answers.
  const post = w.gate((what) => what === "chat.postMessage");
  const tick = before.gateway.followDueTurns({ all: true });
  await until(() => post.waiting() === 1, "the owed notice's post is under way");
  const closed = before.gateway.stop();
  post.open();
  await closed;
  await tick;
  assert.equal(w.texts().filter(isNotice).length, 1, "Slack took the notice");

  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    w.texts().filter(isNotice).length,
    1,
    `the owner got the notice this many times: ${JSON.stringify(w.texts())}`,
  );
});

test("a failure notice Slack refuses while the worker is stopped is still owed to the owner", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const before = worker(t, { dataDir, send: runThatFails });
  // The turn fails, and its notice is on the way to Slack when the worker is stopped.
  const post = w.gate((what) => what === "chat.postMessage");
  const handling = before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the notice's post is under way");
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["failed"],
  );
  const closed = before.gateway.stop();
  // Slack is busy and does not take it.
  w.state.refuse = refusing("internal_error");
  post.open();
  await closed;
  await handling;
  assert.deepEqual(w.taken, []);
  w.state.refuse = () => null;

  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.equal(
    w.texts().filter(isNotice).length,
    1,
    `the turn is ${JSON.stringify(after.turns())}, and the owner was told nothing`,
  );
});

// ── 4. A request to Paperclip that times out in a worker that goes on ─────────────────────────
// The plugin SDK ends a call to the host after 30 s (`DEFAULT_RPC_TIMEOUT_MS`,
// worker-rpc-host.js) with `Worker→host call "agents.sessions.sendMessage" timed out after
// 30000ms`. `classifyTurnFailure` takes that for a failure of an unknown kind that is not sent
// again (turn-failures.ts:126), so `executePaperclipTurn` fails the turn (slack-gateway.ts:2451)
// without looking for the run among Paperclip's. `findStartedRun` (3151) is only reached from
// `resendQueuedTurn`, for a turn that is queued. Paperclip can have started the run all the same,
// which is what the comment above `findStartedRun` says of a request that times out.

async function requestThatTimesOut(t: TestContext, paperclipStartedTheRun: boolean) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ context }) => {
      if (paperclipStartedTheRun) {
        w.runs.set(RUN.one, {
          id: RUN.one,
          status: "running",
          createdAt: new Date().toISOString(),
          contextSnapshot: context,
        });
      }
      // The answer does not arrive in time, and the SDK ends the call.
      throw new Error('Worker→host call "agents.sessions.sendMessage" timed out after 30000ms');
    },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "add my classes to todoist"),
    "TTEST",
  );
  // The run goes on in Paperclip, and ends.
  if (paperclipStartedTheRun) {
    w.runs.set(RUN.one, {
      ...w.runs.get(RUN.one),
      id: RUN.one,
      status: "succeeded",
      resultJson: { summary: "Added all of them." },
    });
  }
  for (let look = 0; look < 5; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  return {
    turns: only.turns().map((turn) => [turn.status, turn.run_id]),
    failureNotices: w.texts().filter(isNotice).length,
    replies: w.texts().filter((text) => !isNotice(text)),
  };
}

test("control: a request to Paperclip that times out with no run started is reported as failed", async (t) => {
  const outcome = await requestThatTimesOut(t, false);
  assert.equal(outcome.failureNotices, 1);
  assert.deepEqual(outcome.replies, []);
});

test("a request to Paperclip that times out after Paperclip started the run has that run's reply delivered", async (t) => {
  assert.deepEqual(await requestThatTimesOut(t, true), {
    turns: [["done", RUN.one]],
    failureNotices: 0,
    replies: ["Added all of them."],
  });
});

// ── 5. A restart during a redirect, with the follower ahead of the recall ─────────────────────
// The next worker gives a stopped turn's messages and the newer one their turn only when the held
// newer message is back among the waiting (`recallHeld`) before the follower finds the stopped
// run. A worker's timers have it the other way round: the follower's first tick is one second
// after the start (slack-gateway.ts:801), the recall comes with the first read of Slack's history,
// three seconds after the socket connects (652). A restart takes longer than a run takes to stop,
// so at that first tick the run is cancelled: `followTurn` puts the stopped turn's messages among
// the waiting (3319) and `followDueTurns` starts them at once (3131), alone. The message that
// stopped them is recalled two seconds later, waits for that turn to end, and gets its own. The
// test of this sequence in gateway-restarts.test.ts calls `catchUp` before any tick.

async function restartDuringARedirect(t: TestContext, recallComesFirst: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-711" }, [
    { ts: first, user: OWNER, text: "email the draft to the whole team" },
    { ts: second, user: OWNER, text: "stop, do not send it yet" },
  ]);
  // Paperclip takes the request to stop the run.
  w.state.cancel = (runId) => ({ id: runId, status: "running" });
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      w.runs.set(RUN.one, { id: RUN.one, status: "running" });
      return { runId: RUN.one };
    },
  });
  await before.catchUp(NOW - 60 * MINUTE);
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", first, "email the draft to the whole team"), "TTEST")
    .catch(() => {});
  await until(() => before.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, "stop, do not send it yet"), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  // The worker is stopped here, and the run ends cancelled before the next worker is up.
  await before.gateway.stop();
  assert.deepEqual(before.unsettled(), [`CISSUE:${second}`]);
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "cancelled",
    error: "Cancelled by a board operator",
    finishedAt: new Date().toISOString(),
  });

  let started = 0;
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      const runId = `11111111-1111-4111-8111-0000000005${String(++started).padStart(2, "0")}`;
      const text = `Answer ${started}.`;
      w.runs.set(runId, { id: runId, status: "succeeded", resultJson: { summary: text } });
      setImmediate(() => emit({ runId, eventType: "done", message: text }));
      return { runId };
    },
    // The test makes the follower's ticks itself, in the order it states.
    timing: { followTickMs: 3_600_000 },
  });
  // The turn the last worker left running is followed from here (`settleTurnsAtBoot`).
  after.gateway.start();
  if (recallComesFirst) {
    await after.catchUp(NOW);
    await after.gateway.followDueTurns({ all: true });
  } else {
    // One second after the start: the follower's first tick.
    await after.gateway.followDueTurns({ all: true });
    // Two seconds pass in production. Here, long enough for what the tick started to begin.
    await delay(50);
    // Three seconds after the socket connected: the recall, with the read of Slack's history.
    await after.catchUp(NOW);
  }
  await until(
    () =>
      after.sent.length >= 1 &&
      after.turns().every((turn) => !["running", "following"].includes(turn.status)) &&
      after.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await after.gateway.settled();
  const carries = (prompt: string) => ({
    stopped: prompt.includes("email the draft to the whole team"),
    newer: prompt.includes("stop, do not send it yet"),
  });
  return { failureNotices: w.texts().filter(isNotice), prompts: after.sent.map(carries) };
}

test("control: after a restart during a redirect, one turn answers both messages when the recall comes first", async (t) => {
  assert.deepEqual(await restartDuringARedirect(t, true), {
    failureNotices: [],
    prompts: [{ stopped: true, newer: true }],
  });
});

test("after a restart during a redirect, the stopped message is not run again without the message that stopped it", async (t) => {
  assert.deepEqual(await restartDuringARedirect(t, false), {
    failureNotices: [],
    prompts: [{ stopped: true, newer: true }],
  });
});

// ── 6. What a turn showed while it waited, when the worker is stopped as it shows it ──────────
// A message Paperclip refuses is queued, and `noticeTurn` puts the hourglass on it and tells the
// owner (slack-gateway.ts:2947, 2963), then records that it did (`noticed`, 2972). Nothing keeps
// the database open for that. "Host services have been disposed" is such a refusal, and on it the
// gateway asks Paperclip to disable and enable the plugin (`noteHostDisposed`, 3413): the stop
// comes half a second later, about when the notice is posted. The record is then not written, and
// the worker that answers the message takes nothing back (`completeTurn`, 3036, 3046).

async function queuedThenAnswered(t: TestContext, stoppedWhileItShowsTheWait: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-702" });
  // Without the API key, so that no process is started to reload the plugin.
  const before = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("Host services have been disposed");
    },
  });
  const hourglass = w.gate(
    (what, body) => what === "reactions.add" && body.name === "hourglass_flowing_sand",
  );
  const handling = before.gateway
    .handleSlackMessage(inChannel("CISSUE", sentAt, "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => hourglass.waiting() === 1, "the hourglass is on its way to the message");
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["queued"],
  );
  if (stoppedWhileItShowsTheWait) {
    const closed = before.gateway.stop();
    hourglass.open();
    await closed;
    await handling;
  } else {
    hourglass.open();
    await handling;
    await before.gateway.stop();
  }

  const after = worker(t, {
    dataDir,
    send: async ({ emit }) => {
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "Sunday." }));
      return { runId: RUN.one };
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  await until(() => after.turns()[0]?.status === "done", "the next worker answered the message");
  await after.gateway.settled();
  const shown = new Set<string>();
  for (const call of w.calls) {
    if (call.body.timestamp !== sentAt) continue;
    if (call.method === "reactions.add") shown.add(String(call.body.name));
    if (call.method === "reactions.remove") shown.delete(String(call.body.name));
  }
  return { replies: w.texts().filter((text) => text === "Sunday.").length, reactions: [...shown] };
}

test("control: a queued message answered by the next worker loses its hourglass", async (t) => {
  assert.deepEqual(await queuedThenAnswered(t, false), {
    replies: 1,
    reactions: ["white_check_mark"],
  });
});

test("a message queued just as the worker is stopped loses its hourglass when it is answered", async (t) => {
  assert.deepEqual(await queuedThenAnswered(t, true), {
    replies: 1,
    reactions: ["white_check_mark"],
  });
});

// ── 7. A request to stop a run that gets no answer ────────────────────────────────────────────
// `cancelRun` took a request that got no answer for one Paperclip refused, and the run was no
// longer marked as asked to stop. Paperclip can have taken the request all the same: the run then
// ended cancelled, was reported as a failure, and its message was not given to the newer one's
// turn.

async function stopRequestWithoutAnAnswer(t: TestContext, paperclipStoppedTheRun: boolean) {
  const w = world(t);
  const first = ts(NOW - 10 * MINUTE);
  const second = ts(NOW - 9 * MINUTE);
  w.add("CISSUE", { name: "leon-711" });
  let started = 0;
  let finishFirst = () => {};
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ emit }) => {
      if (++started === 1) {
        w.runs.set(RUN.one, { id: RUN.one, status: "running" });
        finishFirst = () => {
          w.runs.set(RUN.one, {
            id: RUN.one,
            status: "succeeded",
            resultJson: { summary: "Sent it." },
          });
          emit({ runId: RUN.one, eventType: "done", message: "Sent it." });
        };
        return { runId: RUN.one };
      }
      w.runs.set(RUN.two, {
        id: RUN.two,
        status: "succeeded",
        resultJson: { summary: "Understood." },
      });
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Understood." }));
      return { runId: RUN.two };
    },
  });
  // The request reaches Paperclip, and the connection drops before its answer.
  w.state.cancel = (runId) => {
    if (paperclipStoppedTheRun) {
      w.runs.set(runId, {
        id: runId,
        status: "cancelled",
        error: "Cancelled by a board operator",
        finishedAt: new Date().toISOString(),
      });
    }
    throw new TypeError("fetch failed");
  };
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", first, "email the draft to the whole team"), "TTEST")
    .catch(() => {});
  await until(() => only.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", second, "stop, do not send it yet"), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  // The control: the request was lost on its way, and the run ends by itself.
  if (!paperclipStoppedTheRun) finishFirst();
  await until(
    () =>
      only.sent.length === 2 &&
      only.turns().every((turn) => !["running", "following", "delivering"].includes(turn.status)) &&
      only.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await only.gateway.settled();
  const carries = (prompt: string) => ({
    stopped: prompt.includes("email the draft to the whole team"),
    newer: prompt.includes("stop, do not send it yet"),
  });
  return {
    failureNotices: w.texts().filter(isNotice),
    prompts: only.sent.map(carries),
    replies: w.texts().filter((text) => !isNotice(text)),
  };
}

test("control: a request to stop a run that never reached Paperclip leaves the run to end, and the newer message its own turn", async (t) => {
  assert.deepEqual(await stopRequestWithoutAnAnswer(t, false), {
    failureNotices: [],
    prompts: [
      { stopped: true, newer: false },
      { stopped: false, newer: true },
    ],
    replies: ["Sent it.", "Understood."],
  });
});

test("a run Paperclip stopped on a request it never answered hands its message to the newer one's turn", async (t) => {
  assert.deepEqual(await stopRequestWithoutAnAnswer(t, true), {
    failureNotices: [],
    prompts: [
      { stopped: true, newer: false },
      { stopped: true, newer: true },
    ],
    replies: ["Understood."],
  });
});

// ── 8. A Task Progress card Slack took and nobody recorded ────────────────────────────────────
// The card that says "Thinking…" is posted, then recorded (`onStartTaskThread` in muse.ts). A
// worker that ends in between, or never hears Slack's answer, leaves a card nobody knows of. The
// turn that follows opened a second one, and the first said "Thinking…" for good.

async function cardNobodyRecorded(t: TestContext, how: "stopped" | "killed" | "answer lost") {
  const w = world(t);
  // Slack's history shows the card only where the test says the gateway must find it there.
  w.state.keepPosts = how !== "stopped";
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-711-classes" });
  const services = new Map<SlackGateway, MuseService>();
  t.after(() => {
    for (const service of services.values()) service.stop();
  });
  // As worker.ts wires them.
  const hooks = (gateway: () => SlackGateway): SlackGatewayHooks => {
    const muse = (): MuseService => {
      let made = services.get(gateway());
      if (!made) {
        made = new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        });
        services.set(gateway(), made);
      }
      return made;
    };
    return {
      onStartTaskThread: (turn) => muse().onStartTaskThread(turn),
      onTaskTurnFinished: (turn, finalText, opts) =>
        muse().onTaskTurnFinished(turn, finalText, opts),
      onTaskTurnNotice: (turn, notice) => muse().onTaskTurnNotice(turn, notice),
    };
  };
  const answering: Send = async ({ emit }) => {
    w.runs.set(RUN.one, {
      id: RUN.one,
      status: "succeeded",
      resultJson: { summary: "It is due Sunday." },
    });
    setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "It is due Sunday." }));
    return { runId: RUN.one };
  };
  const isCard = (what: string, body: Record<string, unknown>): boolean =>
    what === "chat.postMessage" && body.text === "Thinking…";
  const message = inChannel("CISSUE", sentAt, "when is it due?");

  let last = worker(t, { dataDir, apiKey: "board-key", send: answering, hooks });
  if (how === "answer lost") {
    // Slack takes the card, and the connection drops before its answer.
    let drops = 1;
    w.state.lost = (method, body) => isCard(method, body) && drops-- > 0;
    await last.gateway.handleSlackMessage(message, "TTEST");
  } else {
    const card = w.gate(isCard);
    const handling = last.gateway.handleSlackMessage(message, "TTEST").catch(() => {});
    await until(() => card.waiting() === 1, "the card's post is under way");
    if (how === "stopped") {
      // As worker.ts stops them: the gateway first, and the cards' service when it has closed.
      const stopping = last.gateway;
      const closed = stopping.stop().then(() => services.get(stopping)?.stop());
      card.open();
      await closed;
      await handling;
    } else {
      last.kill();
      // Slack takes the card. The worker is gone and never hears of it.
      card.open();
      await until(() => w.texts().includes("Thinking…"), "Slack took the card");
    }
    last = worker(t, { dataDir, apiKey: "board-key", send: answering, hooks });
    last.gateway.start();
    await last.gateway.followDueTurns({ all: true });
  }
  await until(() => last.turns()[0]?.status === "done", "the message was answered");
  await last.gateway.settled();
  return {
    cardsOpened: w.texts().filter((text) => text === "Thinking…").length,
    cardSays: said(w.calls.findLast((call) => call.method === "chat.update")?.body.text),
    answersSent: last.sent.length,
  };
}

for (const how of ["stopped", "killed", "answer lost"] as const) {
  const title = {
    stopped:
      "a card opened as the worker is stopped is on record, and the next worker opens no second one",
    killed:
      "a card Slack took as the worker was killed is taken up by the next worker, which opens no second one",
    "answer lost":
      "a card Slack took, whose answer never reached the worker, is taken up and not opened a second time",
  }[how];
  test(title, async (t) => {
    const outcome = await cardNobodyRecorded(t, how);
    assert.equal(outcome.cardsOpened, 1);
    assert.match(outcome.cardSays, /It is due Sunday\./);
    assert.equal(outcome.answersSent, 1);
  });
}

// ── 9. A failure notice under way when the worker ends without notice ─────────────────────────
// A stop waits for the notice to be on record. A kill does not. The notice is owed from before it
// is posted, so the next worker knows of it, and asks Slack whether it has it before posting.

async function noticeAsTheWorkerIsKilled(t: TestContext, slackTookIt: boolean) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, { dataDir, send: runThatFails });
  const post = w.gate((what) => what === "chat.postMessage");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the notice's post is under way");
  before.kill();
  if (slackTookIt) {
    post.open();
    await until(() => w.texts().filter(isNotice).length === 1, "Slack took the notice");
  } else {
    // The request never reached Slack.
    w.state.refuse = refusing("internal_error");
    post.open();
    await delay(20);
    w.state.refuse = () => null;
  }
  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  return {
    notices: w.texts().filter(isNotice).length,
    owed: after.turns().map((turn) => turn.reply),
  };
}

test("a failure notice Slack took as the worker was killed is not posted again by the next worker", async (t) => {
  assert.deepEqual(await noticeAsTheWorkerIsKilled(t, true), { notices: 1, owed: [null] });
});

test("a failure notice that never reached Slack as the worker was killed is posted by the next worker", async (t) => {
  assert.deepEqual(await noticeAsTheWorkerIsKilled(t, false), { notices: 1, owed: [null] });
});

// ── 10. A start Paperclip did not answer in time, and a worker that ends while it looks ───────
// The turn is on record as waiting for word of its run, with why. The next worker goes on looking
// and never sends the message again: Paperclip may have started the run, or may yet.

async function startUnansweredThenRestart(t: TestContext, paperclipStartedTheRun: boolean) {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  let context: { taskKey: string; wakeReason: string } | undefined;
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async (sent) => {
      context = sent.context;
      throw new Error('Worker→host call "agents.sessions.sendMessage" timed out after 30000ms');
    },
  });
  await before.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "add my classes to todoist"),
    "TTEST",
  );
  // The worker is killed during its first look for the run.
  const list = w.gate((what) => what === "GET /api/companies/company-1/heartbeat-runs");
  void before.gateway.followDueTurns({ all: true });
  await until(() => list.waiting() === 1, "the worker is reading Paperclip's runs");
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", null]],
  );
  before.kill();
  list.open();
  // Paperclip gets to the request only now.
  if (paperclipStartedTheRun && context) {
    w.runs.set(RUN.one, {
      id: RUN.one,
      status: "succeeded",
      createdAt: new Date().toISOString(),
      contextSnapshot: context,
      resultJson: { summary: "Added all of them." },
    });
  }
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  for (let look = 0; look < 6; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  return {
    turns: after.turns().map((turn) => [turn.status, turn.run_id]),
    sentAgain: after.sent.length,
    failureNotices: w.texts().filter(isNotice).length,
    replies: w.texts().filter((text) => !isNotice(text)),
  };
}

test("a start Paperclip answered too late is found by the next worker, which does not send the message again", async (t) => {
  assert.deepEqual(await startUnansweredThenRestart(t, true), {
    turns: [["done", RUN.one]],
    sentAgain: 0,
    failureNotices: 0,
    replies: ["Added all of them."],
  });
});

test("a start Paperclip never made is reported by the next worker, which does not send the message again", async (t) => {
  assert.deepEqual(await startUnansweredThenRestart(t, false), {
    turns: [["failed", null]],
    sentAgain: 0,
    failureNotices: 1,
    replies: [],
  });
});

// ── 11. What each of the above rests on, one at a time ────────────────────────────────────────

test("a run Paperclip starts after the gateway's first look is found at a later one", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  let context: { taskKey: string; wakeReason: string } | undefined;
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async (sent) => {
      context = sent.context;
      throw new Error('Worker→host call "agents.sessions.sendMessage" timed out after 30000ms');
    },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "add my classes to todoist"),
    "TTEST",
  );
  // The first look finds nothing, and nothing is said yet.
  await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.run_id]),
    [["queued", null]],
  );
  assert.deepEqual(w.texts(), []);
  // Paperclip gets to the request, and the run ends.
  assert.ok(context);
  w.runs.set(RUN.one, {
    id: RUN.one,
    status: "succeeded",
    createdAt: new Date().toISOString(),
    contextSnapshot: context,
    resultJson: { summary: "Added all of them." },
  });
  for (let look = 0; look < 3; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.run_id]),
    [["done", RUN.one]],
  );
  assert.equal(only.sent.length, 1);
  assert.deepEqual(w.texts(), ["Added all of them."]);
});

test("a failure notice Slack takes while the worker is stopped is on record as posted", async (t) => {
  // Slack's history shows nothing here: the next worker could not ask whether the notice is there.
  const w = world(t);
  const dataDir = sharedDir(t);
  const before = worker(t, { dataDir, send: runThatFails });
  const post = w.gate((what) => what === "chat.postMessage");
  const handling = before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the notice's post is under way");
  const closed = before.gateway.stop();
  post.open();
  await closed;
  await handling;
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", null]],
  );
  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.equal(w.texts().filter(isNotice).length, 1);
});

test("a failure notice on its way to Slack is not posted by the follower as well", async (t) => {
  const w = world(t);
  const only = worker(t, { dataDir: sharedDir(t), send: runThatFails });
  const post = w.gate((what) => what === "chat.postMessage");
  const handling = only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => post.waiting() === 1, "the notice's post is under way");
  // The follower's tick, with the owed notice's time come.
  const tick = only.gateway.followDueTurns({ all: true });
  await Promise.race([tick, delay(200)]);
  assert.equal(post.waiting(), 1, "the follower posts the notice as well");
  post.open();
  await handling;
  await tick;
  await only.gateway.followDueTurns({ all: true });
  assert.equal(w.texts().filter(isNotice).length, 1);
  assert.deepEqual(
    only.turns().map((turn) => turn.reply),
    [null],
  );
});

test("a message queued as the worker is killed loses its hourglass when it is answered", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const sentAt = ts(NOW - 10 * MINUTE);
  w.add("CISSUE", { name: "leon-702" });
  const before = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("Host services have been disposed");
    },
  });
  const hourglass = w.gate(
    (what, body) => what === "reactions.add" && body.name === "hourglass_flowing_sand",
  );
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", sentAt, "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => hourglass.waiting() === 1, "the hourglass is on its way to the message");
  before.kill();
  // Slack puts the hourglass on the message. The worker is gone and never hears of it.
  hourglass.open();

  const after = worker(t, {
    dataDir,
    send: async ({ emit }) => {
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "Sunday." }));
      return { runId: RUN.one };
    },
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  await until(() => after.turns()[0]?.status === "done", "the next worker answered the message");
  await after.gateway.settled();
  const shown = new Set<string>();
  for (const call of w.calls) {
    if (call.body.timestamp !== sentAt) continue;
    if (call.method === "reactions.add") shown.add(said(call.body.name));
    if (call.method === "reactions.remove") shown.delete(said(call.body.name));
  }
  assert.deepEqual([...shown], ["white_check_mark"]);
});

test("a request to stop a run that never arrived is made again for a later message", async (t) => {
  const w = world(t);
  const [first, second, third] = [10, 9, 8].map((minutes) => ts(NOW - minutes * MINUTE));
  w.add("CISSUE", { name: "leon-711" });
  let started = 0;
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send: async ({ emit }) => {
      if (++started === 1) {
        w.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      w.runs.set(RUN.two, {
        id: RUN.two,
        status: "succeeded",
        resultJson: { summary: "Understood." },
      });
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Understood." }));
      return { runId: RUN.two };
    },
    timing: { redirectCheckMs: 1 },
  });
  // The first request is lost on its way. Paperclip takes the second and stops the run.
  w.state.cancel = (runId) => {
    if (w.cancels.length === 1) throw new TypeError("fetch failed");
    const stopped = {
      id: runId,
      status: "cancelled",
      error: "Cancelled by a board operator",
      finishedAt: new Date().toISOString(),
    };
    w.runs.set(runId, stopped);
    return stopped;
  };
  const arrives = (at: string | undefined, text: string) =>
    void only.gateway
      .handleSlackMessage(inChannel("CISSUE", at ?? "", text), "TTEST")
      .catch(() => {});
  arrives(first, "email the draft to the whole team");
  await until(() => only.turns()[0]?.run_id === RUN.one, "the first turn runs");
  arrives(second, "stop, do not send it yet");
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await until(
    () => only.logged.some((line) => line.includes("was not stopped")),
    "the gateway saw the run go on",
  );
  arrives(third, "are you still sending it?");
  await until(() => w.cancels.length === 2, "Paperclip was asked again");
  await until(
    () =>
      only.sent.length === 2 &&
      only.turns().every((turn) => !["running", "following", "delivering"].includes(turn.status)) &&
      only.unsettled().length === 0,
    "every message got its turn, and every turn ended",
  );
  await only.gateway.settled();
  const prompt = only.sent[1] ?? "";
  assert.deepEqual(
    [
      "email the draft to the whole team",
      "stop, do not send it yet",
      "are you still sending it?",
    ].map((text) => prompt.includes(text)),
    [true, true, true],
  );
  assert.deepEqual(w.texts().filter(isNotice), []);
});

test("an answer that pings the owner, taken by Slack without its answer arriving, is not posted again", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  const answer = `<@${OWNER}> It is due Sunday.`;
  let muse: MuseService | undefined;
  t.after(() => muse?.stop());
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: async ({ emit }) => {
      w.runs.set(RUN.one, { id: RUN.one, status: "succeeded", resultJson: { summary: answer } });
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: answer }));
      return { runId: RUN.one };
    },
    hooks: (gateway) => {
      const cards = (): MuseService =>
        (muse ??= new MuseService({
          config: config(dataDir),
          slack: gateway().slack,
          getActiveTurn: () => undefined,
          log: () => undefined,
        }));
      return {
        onStartTaskThread: (turn) => cards().onStartTaskThread(turn),
        onTaskTurnFinished: (turn, finalText, opts) =>
          cards().onTaskTurnFinished(turn, finalText, opts),
        onTaskTurnNotice: (turn, notice) => cards().onTaskTurnNotice(turn, notice),
      };
    },
  });
  // Slack takes the answer, and the connection drops before it says so.
  let drops = 1;
  w.state.lost = (method, body) =>
    method === "chat.postMessage" && body.text === answer && drops-- > 0;
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  for (let look = 0; look < 3; look++) await only.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.equal(w.texts().filter((text) => text === answer).length, 1);
});

test("a session Paperclip does not open in time is asked for again, and the message is answered", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  // No run can exist before the session does, so the message is safe to send again.
  let slow = 1;
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    create: () =>
      slow-- > 0
        ? new Error('Worker→host call "agents.sessions.create" timed out after 30000ms')
        : null,
    send: async ({ emit }) => {
      w.runs.set(RUN.one, { id: RUN.one, status: "succeeded", resultJson: { summary: "Sunday." } });
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "Sunday." }));
      return { runId: RUN.one };
    },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["queued"],
  );
  await only.gateway.followDueTurns({ all: true });
  await until(() => only.turns()[0]?.status === "done", "the message was answered");
  await only.gateway.settled();
  assert.equal(only.sent.length, 1);
  assert.deepEqual(
    w.texts().filter((text) => !text.startsWith(":hourglass_flowing_sand:")),
    ["Sunday."],
  );
});

test("a card nobody recorded is found since the oldest message its turn answers", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  const [first, card, second] = [10, 9, 8].map((minutes) => ts(NOW - minutes * MINUTE));
  assert.ok(first && card && second);
  // The card an earlier try at the first message opened, on record nowhere.
  w.add("CISSUE", { name: "leon-711-classes" }, [{ ts: card, user: "UBOT", text: "Thinking…" }]);
  const only = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing is sent in this test");
    },
  });
  const muse = new MuseService({
    config: config(dataDir),
    slack: only.gateway.slack,
    getActiveTurn: () => undefined,
    log: () => undefined,
  });
  t.after(() => muse.stop());
  // One turn answers both messages, and is known by the newer.
  const opened = await muse.onStartTaskThread({
    platform: "slack",
    user_id: OWNER,
    scope_id: "TTEST",
    chat_id: "CISSUE",
    channel_name: "leon-711-classes",
    message_id: second,
    earlier_message_ids: [first],
    is_dm: false,
    is_issue_channel: true,
    is_agent_report: false,
  });
  assert.equal(opened.progressTs, card);
  assert.deepEqual(w.texts(), []);
});
