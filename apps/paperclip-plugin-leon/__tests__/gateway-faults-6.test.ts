/**
 * Sequences a sixth round of planted faults showed no test for: what the gateway does when a
 * worker ends between Slack's answer and its own record, how a turn's marks and notices survive a
 * worker that ends, what a conversation waits for while a run is stopped, how a worker treats the
 * messages another held, and what is kept on record about the posts that are in doubt.
 *
 * The harness (`world`, `worker`, ...) is a copy of the one in gateway-review-4.test.ts, with one
 * addition: `state.refuse` also answers a request to open the owner's DM.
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
import { HOST_DISPOSED_MESSAGE } from "#turn-failures";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;
const RUN = { one: "11111111-1111-4111-8111-000000000001" } as const;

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
  /** The reactions on each message, by `channel:ts`. */
  const reactions = new Map<string, Set<string>>();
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
    /** A call that never reaches Slack: the connection drops first, and Slack has nothing. */
    dropped: (_method: string, _body: Record<string, unknown>): boolean => false,
    /** A read of a conversation's history or of a thread that Slack does not answer. */
    unreadable: (_method: string): boolean => false,
    /** What Slack says to a read it does not answer. */
    unreadableAs: "internal_error",
    /** A request Paperclip's REST API does not answer (it answers 503). */
    apiDown: (_what: string): boolean => false,
    /** Slack does not say who the bot is. */
    anonymous: false,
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
  // Each post gets a `ts` of its own, as in Slack, also when two are taken in one millisecond.
  let lastMicros = 0;
  const take = (body: Record<string, unknown>): string => {
    taken.push([String(body.channel), String(body.text)]);
    lastMicros = Math.max(lastMicros + 1, Math.round(Date.now() * 1000));
    const at = `${Math.floor(lastMicros / 1_000_000)}.${String(lastMicros % 1_000_000).padStart(6, "0")}`;
    if (state.keepPosts) {
      conversations.get(String(body.channel))?.messages.push({
        ts: at,
        user: "UBOT",
        text: String(body.text),
        ...(typeof body.thread_ts === "string" && { thread_ts: body.thread_ts }),
      });
    }
    return at;
  };

  const answer = async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin === API) {
      const what = `${init?.method ?? "GET"} ${url.pathname}`;
      await pass(what, {});
      if (state.apiDown(what)) return Response.json({ error: "unavailable" }, { status: 503 });
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        const run = state.cancel(cancel[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "conflict" }, { status: 409 });
      }
      // What a run was started with, among its first events. A run here is made up already
      // working, with the context it was started with, and that context is never changed.
      const events = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/events$/);
      if (events) {
        const run = runs.get(events[1] ?? "");
        if (!run) return Response.json({ error: "not found" }, { status: 404 });
        const started = run.contextSnapshot;
        return Response.json(
          started === undefined
            ? []
            : [
                {
                  seq: 15,
                  eventType: "adapter.invoke",
                  payload: {
                    context: { taskKey: started.taskKey, wakeReason: started.wakeReason },
                  },
                },
              ],
        );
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
      if (state.anonymous) return Response.json({ ok: false, error: "internal_error" });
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
    if (method === "conversations.history" || method === "conversations.replies") {
      if (state.unreadable(method)) return Response.json({ ok: false, error: state.unreadableAs });
    }
    if (method === "conversations.history") {
      const found = conversations.get(param("channel"));
      const oldest = Number(param("oldest"));
      const messages = (found?.messages ?? [])
        .filter((m) => Number(m.ts) > oldest && (!m.thread_ts || m.thread_ts === m.ts))
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      // In pages, newest first, as Slack returns them.
      const limit = Number(param("limit")) || 100;
      const from = Number(param("cursor")) || 0;
      const more = from + limit < messages.length;
      return Response.json({
        ok: true,
        messages: messages.slice(from, from + limit),
        has_more: more,
        ...(more && { response_metadata: { next_cursor: String(from + limit) } }),
      });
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
      const refusedOpen = state.refuse(method, body);
      if (refusedOpen) return Response.json(refusedOpen);
      return Response.json({ ok: true, channel: { id: "DOWNER" } });
    }
    const refused = state.refuse(method, body);
    if (refused) return Response.json(refused);
    if (state.dropped(method, body)) throw new TypeError("fetch failed");
    if (method === "chat.postMessage") {
      const at = take(body);
      // Slack has the message. Whether the worker hears of it is another matter.
      if (state.lost(method, body)) throw new TypeError("fetch failed");
      return Response.json({ ok: true, ts: at });
    }
    if (method === "chat.update") {
      const message = conversations
        .get(String(body.channel))
        ?.messages.find((one) => one.ts === body.ts);
      if (message) message.text = String(body.text);
      return Response.json({ ok: true, ts: body.ts });
    }
    if (method === "reactions.add" || method === "reactions.remove") {
      const key = `${String(body.channel)}:${String(body.timestamp)}`;
      const on = reactions.get(key) ?? new Set<string>();
      reactions.set(key, on);
      if (method === "reactions.add") on.add(String(body.name));
      else on.delete(String(body.name));
      return Response.json({ ok: true });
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
    /** The texts Slack took in one conversation. */
    textsIn: (channel: string): string[] =>
      taken.filter(([where]) => where === channel).map(([, text]) => text),
    /** What Slack shows now of the bot's messages in a conversation, oldest first. */
    shown: (channel: string): string[] =>
      (conversations.get(channel)?.messages ?? [])
        .filter((message) => message.user === "UBOT")
        .toSorted((a, b) => Number(a.ts) - Number(b.ts))
        .map((message) => message.text ?? ""),
    /** The reactions a message carries now. */
    reactions: (channel: string, at: string): string[] =>
      [...(reactions.get(`${channel}:${at}`) ?? [])].toSorted(),
    /** As if `seconds` had passed since Slack took what the bot posted so far. */
    age: (seconds: number): void => {
      for (const { messages } of conversations.values()) {
        for (const message of messages) {
          if (message.user === "UBOT") message.ts = (Number(message.ts) - seconds).toFixed(6);
        }
      }
    },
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
    apiKey?: string;
    overrides?: Partial<LeonPluginConfig>;
    hooks?: (gateway: () => SlackGateway) => SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
    /** Resolves when Paperclip has opened a session it is asked for. At once when left out. */
    open?: () => Promise<void>;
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
          await opts.open?.();
          return self.dead ? never() : { sessionId: `session of ${session.taskKey}` };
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
        failure_kind: string | null;
      }>(
        "SELECT status, run_id, ts, delivered, reply, channel, failure_kind FROM active_turns ORDER BY rowid",
      ),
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

/** Change what is on record between two workers, as time or another build would have. */
function rewrite(dataDir: string, sql: string, ...values: number[]): void {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-review-4-"));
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

/** A Paperclip that starts a run for each message and has it answer at once. */
const answering =
  (runs: Map<string, StoredRun>, text: (n: number) => string): Send =>
  async ({ emit, context }) => {
    const n = runs.size + 1;
    const runId = `11111111-1111-4111-8111-0000000007${String(n).padStart(2, "0")}`;
    runs.set(runId, {
      id: runId,
      status: "succeeded",
      contextSnapshot: context,
      resultJson: { summary: text(n) },
    });
    setImmediate(() => emit({ runId, eventType: "done", message: text(n) }));
    return { runId };
  };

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

/** The cards' service on the gateway's Slack client, as the plugin wires it. */
function withCards(t: TestContext, dataDir: string) {
  let muse: MuseService | undefined;
  t.after(() => muse?.stop());
  return (gateway: () => SlackGateway): SlackGatewayHooks => {
    const service = (): MuseService =>
      (muse ??= new MuseService({
        config: config(dataDir),
        slack: gateway().slack,
        getActiveTurn: () => undefined,
        log: () => undefined,
      }));
    return {
      onStartTaskThread: (turn) => service().onStartTaskThread(turn),
      onTaskTurnFinished: (turn, finalText, opts) =>
        service().onTaskTurnFinished(turn, finalText, opts),
      onTaskTurnNotice: (turn, notice) => service().onTaskTurnNotice(turn, notice),
    };
  };
}

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";
const isNotice = (text: string): boolean => text.includes("I couldn't complete this");

// ── A failure notice Slack took, whose worker ended before it recorded so ─────────────────────
// Like a reply, the failure notice of a turn is on record as sent, and the next worker asks Slack
// for it under the notice's own name. Slack has it, so it is not posted a second time.

test("a failure notice Slack confirmed to a worker that ended before it recorded so is not posted again", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, send: runThatFails, timing });
  const { slack } = before.gateway;
  const post = slack.postMessage.bind(slack);
  slack.postMessage = async (params, opts) => {
    const res = await post(params, opts);
    if (!isNotice(params.text)) return res;
    // Slack said it has the notice, and the worker ends before the turn's record says so.
    before.kill();
    return never();
  };
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => w.texts().some(isNotice), "Slack took the notice");
  await delay(20);
  assert.deepEqual(
    before.turns().map((turn) => [turn.status, turn.reply !== null]),
    [["failed", true]],
  );

  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing,
  });
  after.gateway.start();
  for (let look = 0; look < 3; look++) await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(
    after.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", null]],
  );
  assert.equal(w.shown("CISSUE").filter(isNotice).length, 1);
});

// ── A message another worker held, with `slack_lost_turns` switched off ───────────────────────
// A worker that does not take up lost turns leaves alone what another worker held: only what its
// own handlers failed on is handled again. With the switch on, the same message is answered.

async function messageAnotherWorkerHeld(t: TestContext, how: { lostTurnsOff: boolean }) {
  const w = world(t);
  const at = ts(NOW - 2 * MINUTE);
  w.add("CISSUE", { name: "leon-711" }, [{ ts: at, user: OWNER, text: OLDER }]);
  const dataDir = sharedDir(t);
  const timing = { recallAfterMs: [250], clock: () => NOW, followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, send: answering(w.runs, () => "Done."), timing });
  // Slack does not say who the bot is, so the message is held, and the worker ends.
  w.state.anonymous = true;
  await before.gateway.handleSlackMessage(inChannel("CISSUE", at, OLDER), "TTEST").catch(() => {});
  before.kill();
  assert.deepEqual(before.unsettled(), [`CISSUE:${at}`]);
  w.state.anonymous = false;

  const after = worker(t, {
    dataDir,
    send: answering(w.runs, () => "Done."),
    timing,
    ...(how.lostTurnsOff && {
      overrides: {
        disabledFeatures: new Set([...config(dataDir).disabledFeatures, "slack_lost_turns"]),
      },
    }),
  });
  after.gateway.start();
  await after.catchUp(NOW - HOUR);
  await after.gateway.followDueTurns({ all: true });
  await delay(600);
  await after.catchUp(NOW + 30 * MINUTE);
  await after.gateway.settled();
  return { givenToTheAgent: after.sent.length, stillHeld: after.unsettled().length };
}

test("a worker takes up the message another worker held", async (t) => {
  assert.deepEqual(await messageAnotherWorkerHeld(t, { lostTurnsOff: false }), {
    givenToTheAgent: 1,
    stillHeld: 0,
  });
});

test("with `slack_lost_turns` switched off a worker leaves alone the message another worker held", async (t) => {
  assert.deepEqual(await messageAnotherWorkerHeld(t, { lostTurnsOff: true }), {
    givenToTheAgent: 0,
    stillHeld: 1,
  });
});

// ── A failure notice Slack will not take, and a DM Slack does not open at once ────────────────
// A notice the channel never takes goes to the owner's DM. When Slack does not open the DM that
// time, the notice stays owed and is tried again, not given up as posted nowhere.

test("a failure notice Slack takes nowhere else reaches the owner's DM when Slack opens it at a later try", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  let opened = 0;
  w.state.refuse = (method, body) => {
    // The bot was taken out of the channel while the run went on.
    if (method === "chat.postMessage" && body.channel === "CISSUE") {
      return { ok: false, error: "not_in_channel" };
    }
    // Slack does not open the DM the first time it is asked.
    if (method === "conversations.open" && opened++ === 0) {
      return { ok: false, error: "internal_error" };
    }
    return null;
  };
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: runThatFails,
    timing: { followTickMs: 3_600_000 },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"),
    "TTEST",
  );
  for (let look = 0; look < 4; look++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await only.gateway.settled();
  assert.ok(opened >= 2, "the DM was asked for again");
  assert.deepEqual(w.textsIn("DOWNER").filter(isNotice).length, 1);
  assert.deepEqual(
    only.turns().map((turn) => [turn.status, turn.reply]),
    [["failed", null]],
  );
});

// ── The list of missed messages, when Slack took it and could not say so ──────────────────────
// A list is posted with a request that got no answer, and Slack cannot be asked about it for a
// while. The list is on record as in doubt. At the next read of the history Slack is asked, and
// has it: the owner is not sent the same list again.

test("a list of missed messages that Slack took without saying so is not posted again once Slack says it has it", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, () => "Done."),
  });
  const isList = (text: string): boolean => text.includes("Slack messages I missed");
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  // Slack takes the list and the answer is lost; asking for it gets no answer either.
  w.state.lost = (method, body) => method === "chat.postMessage" && isList(String(body.text));
  w.state.unreadable = (method) =>
    method === "conversations.history" && w.texts().some((text) => isList(text));
  await only.catchUp(NOW);
  assert.equal(w.texts().filter(isList).length, 1);
  // Slack answers again.
  w.state.lost = () => false;
  w.state.unreadable = () => false;
  await only.catchUp(NOW + 30 * MINUTE);
  await only.catchUp(NOW + 60 * MINUTE);
  await only.gateway.settled();
  assert.equal(only.sent.length, 0);
  assert.equal(w.texts().filter(isList).length, 1);
});

// ── The note that this build keeps the markers ────────────────────────────────────────────────
// A worker that runs for hours keeps the note fresh. A turn it leaves under way is then not taken
// for one a build without the markers touched after a rollback, and the next worker sends it at
// once instead of looking for its run first.

test("a worker that ran for hours leaves a turn under way that the next worker sends at once", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  let asked = false;
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    timing: { followTickMs: 3_600_000 },
    // Paperclip never opens the session: the worker ends before it asks for a run.
    open: () => {
      asked = true;
      return never();
    },
  });
  // The worker started an hour ago, and the follower has gone round since.
  rewrite(
    dataDir,
    "UPDATE gateway_state SET value = json_object('at', ?) WHERE key = 'markers_kept'",
    Math.floor(Date.now() / 1000) - 3_600,
  );
  await before.gateway.followDueTurns();
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  await until(() => asked, "Paperclip is asked to open the session");
  before.kill();

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  // The send runs detached from the follower's pass; the hour-long follower tick is what "at once" is told apart from.
  await until(() => after.sent.length === 1, "the message is sent at once");
  await until(() => after.turns().every((turn) => turn.status === "done"), "the turn ended");
  await after.gateway.settled();
  assert.deepEqual(w.texts(), ["Done."]);
});

// ── A run that is being stopped and goes on ───────────────────────────────────────────────────
// A newer message asks Paperclip to stop the running turn's run, and the run goes on. The turn
// does not hold its conversation for good: once it lets go of the run (the follower takes the run
// from there), the newer message gets its turn. That turn sends nothing while the run still goes,
// because Paperclip would fold the message into it, and sends it when the run has ended.

test("a message that arrives while a run is being stopped gets its turn once the turn lets go of a run that goes on, and is sent when that run has ended", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // Paperclip takes the request to stop the run, and the run goes on.
  w.state.cancel = (runId) => ({ ...w.runs.get(runId), id: runId, status: "running" });
  let started = 0;
  const answer = answering(w.runs, () => "Done.");
  const send: Send = async (sent) => {
    if (++started > 1) return answer(sent);
    w.runs.set(RUN.one, { id: RUN.one, status: "running", contextSnapshot: sent.context });
    return { runId: RUN.one };
  };
  const only = worker(t, {
    dataDir: sharedDir(t),
    apiKey: "board-key",
    send,
    timing: { followTickMs: 3_600_000, inTurnCapMs: 200 },
  });
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), OLDER), "TTEST")
    .catch(() => {});
  await until(() => only.turns()[0]?.run_id === RUN.one, "the first turn runs");
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 9 * MINUTE), NEWER), "TTEST")
    .catch(() => {});
  await until(() => w.cancels.length === 1, "Paperclip was asked to stop the run");
  await until(
    () =>
      only.turns().some((turn) => turn.status === "queued" && turn.failure_kind === "run_ahead"),
    "the newer message has its turn, which waits for the run to end",
  );
  assert.equal(only.sent.length, 1, "nothing is sent into the run that goes on");

  // The run ends with its answer after all.
  w.runs.set(RUN.one, {
    ...w.runs.get(RUN.one),
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "First." },
  });
  for (let pass = 0; pass < 200 && only.sent.length < 2; pass++) {
    await only.gateway.followDueTurns({ all: true });
    await delay(10);
  }
  assert.equal(only.sent.length, 2, "the newer message is sent once the run has ended");
  assert.ok(only.sent[1]?.includes(NEWER));
  assert.ok(!only.sent[1]?.includes(OLDER));
  await until(() => only.turns().every((turn) => turn.status === "done"), "both are answered");
  await only.gateway.settled();
  assert.deepEqual(w.texts(), ["First.", "Done."]);
});

// ── The marks of a turn, when its worker ends at the end of the turn ──────────────────────────
// How a turn's messages are marked is owed in the write that ends the turn, so a worker that ends
// a moment later, before it asks Slack, leaves the marks to the next worker.

test("a worker that ended as it was about to tell the card that its turn was done leaves the done mark to the next worker", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const at = ts(NOW - 10 * MINUTE);
  const answer = answering(w.runs, () => "Booked.");
  let refused = true;
  let ends = (): void => {};
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    timing: { followTickMs: 3_600_000 },
    // Paperclip does not take the message at first, so it waits, and the card says so.
    send: async (sent) => {
      if (refused) throw new Error(HOST_DISPOSED_MESSAGE);
      return answer(sent);
    },
    hooks: () => ({
      onTaskTurnNotice: async (_turn, notice) => {
        if (notice !== null) return true;
        // The turn is over, and the worker ends before it asks Slack for anything.
        ends();
        return never<boolean>();
      },
    }),
  });
  ends = () => before.kill();
  await before.gateway.handleSlackMessage(inChannel("CISSUE", at, "book the room"), "TTEST");
  assert.deepEqual(
    before.turns().map((turn) => turn.status),
    ["queued"],
  );
  assert.deepEqual(w.reactions("CISSUE", at), ["eyes", "hourglass_flowing_sand"]);
  refused = false;
  void before.gateway.followDueTurns({ all: true }).catch(() => {});
  await until(() => before.turns().some((turn) => turn.status === "done"), "the turn is done");
  await delay(20);
  assert.deepEqual(w.reactions("CISSUE", at), ["eyes", "hourglass_flowing_sand"]);

  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send: answer,
    timing: { followTickMs: 3_600_000 },
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.reactions("CISSUE", at), ["white_check_mark"]);
  assert.deepEqual(w.texts(), ["Booked."]);
});

test("a worker that ended as it was about to tell of a failed turn leaves the failed mark to the next worker", async (t) => {
  const w = world(t);
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  const at = ts(NOW - 10 * MINUTE);
  const timing = { followTickMs: 3_600_000 };
  const before = worker(t, { dataDir, send: runThatFails, timing });
  // The worker ends as the turn is called failed and before anything is shown of it. (This
  // reaches into the gateway's private `noticeTurn`: the turn of someone else than the owner has
  // no card and no notice, so nothing else is awaited between the record and the first mark.)
  const gateway = before.gateway as unknown as { noticeTurn: () => Promise<void> };
  gateway.noticeTurn = async () => {
    before.kill();
    return never<void>();
  };
  void before.gateway
    .handleSlackMessage({ ...inChannel("CISSUE", at, "book the room"), user: "UFRIEND1" }, "TTEST")
    .catch(() => {});
  await until(() => before.turns().some((turn) => turn.status === "failed"), "the turn failed");
  await delay(20);
  assert.deepEqual(w.reactions("CISSUE", at), ["eyes"]);

  const after = worker(t, {
    dataDir,
    send: async () => {
      throw new Error("nothing should be sent again");
    },
    timing,
  });
  after.gateway.start();
  await after.gateway.followDueTurns({ all: true });
  assert.deepEqual(w.reactions("CISSUE", at), ["x"]);
  assert.deepEqual(w.texts(), []);
});

// ── A worker that is stopped while a notice is on its way ─────────────────────────────────────
// A stopped worker whose database is closed posts nothing more: it could not put the post on
// record, and the next worker posts the notice from the record.

test("a gateway stopped while its failure notice is on its way to the card posts nothing once its database is closed", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-702" });
  let release = (): void => {};
  const held = new Promise<boolean>((resolve) => {
    release = () => resolve(false);
  });
  let asked = 0;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: runThatFails,
    timing: { followTickMs: 3_600_000 },
    hooks: () => ({
      onTaskTurnNotice: () => {
        asked++;
        return held;
      },
    }),
  });
  void only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => asked === 1, "the notice is on its way to the card");
  // The gateway is stopped, and closes its database after a short while.
  await only.gateway.stop(30);
  release();
  await delay(100);
  assert.deepEqual(w.texts(), []);
});

// ── A card Slack took, whose worker ended before it recorded it ───────────────────────────────

const THINKING = "Thinking";

test("a card Slack took for a worker that ended before it recorded it is taken up when its message is answered", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  const timing = { followTickMs: 3_600_000 };
  const send = answering(w.runs, () => "It is due Sunday.");
  const before = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    timing,
    hooks: withCards(t, dataDir),
  });
  const { slack } = before.gateway;
  const post = slack.postMessage.bind(slack);
  slack.postMessage = async (params, opts) => {
    const res = await post(params, opts);
    if (!params.text.includes(THINKING)) return res;
    // Slack has the card, and the worker ends before the card is on record.
    before.kill();
    return never();
  };
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"), "TTEST")
    .catch(() => {});
  await until(() => w.texts().some((text) => text.includes(THINKING)), "Slack took the card");
  await delay(20);

  // Slack cannot be asked for the card while the next worker opens its turn, and can be asked
  // when the turn has an answer.
  w.state.unreadable = (method) => method === "conversations.history" && w.runs.size === 0;
  const after = worker(t, {
    dataDir,
    apiKey: "board-key",
    send,
    timing,
    hooks: withCards(t, dataDir),
  });
  after.gateway.start();
  for (let look = 0; look < 5; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await after.gateway.settled();
  assert.deepEqual(
    after.turns().map((turn) => turn.status),
    ["done"],
  );
  const shown = w.shown("CISSUE");
  assert.ok(shown.some((text) => text.includes("It is due Sunday.")));
  assert.equal(shown.filter((text) => text.includes(THINKING)).length, 0);
});

test("a card Slack took without saying so shows the notice that the message is queued, which is not posted as a message of its own", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-711-classes" });
  // Slack takes the card, the connection drops before its answer, and the read that follows at
  // once is not answered. Slack answers again when Paperclip is asked to start the run.
  let lost = 0;
  let slackAnswers = false;
  w.state.lost = (method, body) =>
    method === "chat.postMessage" && String(body.text).includes(THINKING) && lost++ === 0;
  w.state.unreadable = (method) => method === "conversations.history" && !slackAnswers;
  const only = worker(t, {
    dataDir,
    apiKey: "board-key",
    timing: { followTickMs: 3_600_000 },
    hooks: withCards(t, dataDir),
    send: async () => {
      slackAnswers = true;
      throw new Error(HOST_DISPOSED_MESSAGE);
    },
  });
  await only.gateway.handleSlackMessage(
    inChannel("CISSUE", ts(NOW - 10 * MINUTE), "when is it due?"),
    "TTEST",
  );
  await only.gateway.settled();
  assert.deepEqual(
    only.turns().map((turn) => turn.status),
    ["queued"],
  );
  const shown = w.shown("CISSUE");
  assert.equal(shown.length, 1, `Slack shows: ${JSON.stringify(shown)}`);
  assert.ok(shown[0]?.includes("I couldn't start on this yet"), shown[0]);
  assert.deepEqual(
    w.texts().filter((text) => text.includes("I couldn't start on this yet")),
    [],
  );
});
