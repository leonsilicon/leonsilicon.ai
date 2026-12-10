/**
 * Sequences a fifth outside review of 2026-12-09 found in which the gateway (commit 30aedaf) does
 * not do what the README's "Reliability" section says. Each numbered section states the sequence
 * and what goes wrong in it. A test marked "control" shows the same sequence without the fault's
 * cause, and passes. The other's title states what should hold, and fails on this code.
 *
 * The harness (`world`, `worker`, `gate`, ...) is a copy of what these tests need of the one in
 * gateway-review-4.test.ts, with these additions: a thread's first message carries
 * `latest_reply`, as Slack returns it, `state.anonymous` is asked each time Slack is asked who
 * the bot is, and `state.unreadable` is told which conversation is read.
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
import {
  joinTurns,
  SlackGateway,
  type SlackGatewayHooks,
  type SlackGatewayTiming,
  type SlackTurnRequest,
} from "#slack-gateway";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-12-07 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18);
const ts = (ms: number, n = 0): string => `${Math.floor(ms / 1000)}.${String(n).padStart(6, "0")}`;

const caller = new AsyncLocalStorage<{ dead: boolean }>();
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface Posted {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  /** On a thread's first message: the `ts` of its newest reply, as Slack returns it. */
  latest_reply?: string;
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
    unreadable: (_method: string, _channel?: string): boolean => false,
    /** What Slack says to a read it does not answer. */
    unreadableAs: "internal_error",
    /** A request Paperclip's REST API does not answer (it answers 503). */
    apiDown: (_what: string): boolean => false,
    /** Whether Slack does not say who the bot is, asked each time it is asked. */
    anonymous: (): boolean => false,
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
      if (state.anonymous()) return Response.json({ ok: false, error: "internal_error" });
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
      if (state.unreadable(method, param("channel"))) {
        return Response.json({ ok: false, error: state.unreadableAs });
      }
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

function recorded<Row>(dataDir: string, sql: string): Row[] {
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as Row[];
  } finally {
    db.close();
  }
}

function sharedDir(t: TestContext): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-gateway-review-5-"));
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

const OLDER = "email the draft to the whole team";
const NEWER = "stop, do not send it yet";
const NEWEST = "send it to Ana only";

/** Which of the three messages each prompt gave the agent, in the order the prompts were sent. */
const given = (prompts: string[]) =>
  prompts.map((prompt) =>
    [
      prompt.includes(OLDER) ? "older" : "",
      prompt.includes(NEWER) ? "newer" : "",
      prompt.includes(NEWEST) ? "newest" : "",
    ]
      .filter(Boolean)
      .join("+"),
  );

// ── 1. A message that waits in line to be taken in, when the worker ends ──────────────────────
// A channel's messages are taken in one at a time (`inOrder`). A message is written down as held
// only once it is its turn to be taken in (`holdUnsettled`, in `handleSlackEvent`), and Slack was
// told that it arrived when the socket got it. While the message before it is being taken in,
// which takes as long as Slack and AutoLinear take to answer, it is in the worker's memory and
// nowhere else. A worker that is stopped or killed then leaves no record of it, and the next one
// has only the read of Slack's history to find it by. That read does not return a reply in a
// thread started more than a day before, so such a reply is never answered and nobody is told.
// The build in production held every message as it arrived, whatever was being taken in.

async function replyInLineWhenTheWorkerEnds(
  t: TestContext,
  how: { threadStarted: number; ends: "stop" | "kill" },
) {
  const w = world(t);
  const dataDir = sharedDir(t);
  const root = ts(how.threadStarted);
  const first = ts(NOW - 2 * MINUTE);
  const second = ts(NOW - MINUTE);
  // Slack's own record: a top-level message, and after it a reply in an earlier thread.
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: root, user: "UFRIEND1", text: "the task", thread_ts: root, latest_reply: second },
    { ts: first, user: OWNER, text: OLDER },
    { ts: second, user: OWNER, text: NEWER, thread_ts: root },
  ]);
  const send = answering(w.runs, (n) => `Answer ${n}.`);
  const before = worker(t, { dataDir, send });
  // The history was read to its end an hour ago.
  await before.catchUp(NOW - HOUR);
  // Slack is slow to answer for the first message's reaction, the last thing asked for it.
  const slow = w.gate(
    (what, body) => what === "reactions.add" && body.timestamp === first && body.name === "eyes",
  );
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", first, OLDER), "TTEST")
    .catch(() => {});
  await until(() => slow.waiting() === 1, "the first message is being taken in");
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", second, NEWER, root), "TTEST")
    .catch(() => {});
  await delay(30);
  // The worker ends here: stopped, as for an install, or killed.
  if (how.ends === "kill") before.kill();
  else await before.gateway.stop();
  const onRecord = recorded<{ message_key: string }>(
    dataDir,
    "SELECT message_key FROM unsettled_messages UNION SELECT message_key FROM seen_messages",
  ).map((row) => row.message_key);
  slow.open();
  await delay(30);

  const after = worker(t, { dataDir, send });
  after.gateway.start();
  await after.catchUp(NOW);
  await after.gateway.settled();
  await after.catchUp(NOW + 30 * MINUTE);
  await after.gateway.settled();
  await delay(50);
  const status = after.gateway.status();
  return {
    secondWasOnRecord: onRecord.includes(`CISSUE:${second}`),
    given: given(after.sent).toSorted(),
    ownerToldOrStatusNamesIt:
      w.texts().some((text) => text.includes(NEWER)) ||
      (status.problems as string[]).length > 0 ||
      status.stuck !== null,
  };
}

test("1 control: a reply in a thread started ninety minutes ago, in line to be taken in when the worker is stopped, is found in Slack's history and answered", async (t) => {
  const outcome = await replyInLineWhenTheWorkerEnds(t, {
    threadStarted: NOW - 90 * MINUTE,
    ends: "stop",
  });
  assert.deepEqual(outcome.given, ["newer", "older"]);
});

test("1: a reply in a thread started two days ago, in line to be taken in when the worker is stopped, is answered or its sender told", async (t) => {
  const outcome = await replyInLineWhenTheWorkerEnds(t, {
    threadStarted: NOW - 48 * HOUR,
    ends: "stop",
  });
  assert.ok(
    outcome.given.includes("newer") || outcome.ownerToldOrStatusNamesIt,
    `the agent was given ${JSON.stringify(outcome.given)}, the reply was ${outcome.secondWasOnRecord ? "" : "not "}on record when the worker stopped, the owner was told nothing and the status names nothing`,
  );
});

test("1b: the same when the worker is killed", async (t) => {
  const outcome = await replyInLineWhenTheWorkerEnds(t, {
    threadStarted: NOW - 48 * HOUR,
    ends: "kill",
  });
  assert.ok(
    outcome.given.includes("newer") || outcome.ownerToldOrStatusNamesIt,
    `the agent was given ${JSON.stringify(outcome.given)}, the reply was ${outcome.secondWasOnRecord ? "" : "not "}on record when the worker was killed, the owner was told nothing and the status names nothing`,
  );
});

// ── 2. The list of missed messages, posted as the worker ends ─────────────────────────────────
// A reply and a failure notice are on record as sent from before their post (`post_began_at`),
// and a stopping gateway keeps its database open until their outcome is recorded (`track`). The
// list of missed messages has neither: `reportMissed` writes `missed_list` only after a post that
// came back in doubt, in a worker that is not stopped, and nothing waits for it. A worker that is
// stopped, or killed, while the list is on its way leaves no trace of it: Slack takes the list,
// the messages on it are not recorded as listed, and the next worker's first read of the history,
// three seconds after it connects, posts the same list again.

async function listOfMissedMessagesPostedAsTheWorkerEnds(
  t: TestContext,
  how: { ends: "no" | "stop" | "kill" },
) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  const send = answering(w.runs, () => "Done.");
  const before = worker(t, { dataDir, send });
  // The history was read to its end four hours ago. A message came an hour later, while the
  // gateway was not connected.
  await before.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  const posting = w.gate(
    (what, body) =>
      what === "chat.postMessage" && String(body.text).includes("Slack messages I missed"),
  );
  const reading = before.catchUp(NOW);
  await until(() => posting.waiting() === 1, "the list is on its way to Slack");
  // The worker ends while Slack is taking the list.
  if (how.ends === "stop") await before.gateway.stop();
  if (how.ends === "kill") before.kill();
  posting.open();
  if (how.ends !== "kill") await reading;
  await delay(30);
  const listsBefore = w.shown("DOWNER").filter((text) => text.includes("Slack messages I missed"));

  // The next worker, and its first reads of the history.
  const after = worker(t, { dataDir, send });
  after.gateway.start();
  await after.catchUp(NOW + MINUTE);
  await after.catchUp(NOW + 31 * MINUTE);
  await after.gateway.settled();
  return {
    slackHadTheListWhenTheWorkerEnded: listsBefore.length,
    lists: w.shown("DOWNER").filter((text) => text.includes("Slack messages I missed")).length,
    givenToTheAgent: before.sent.length + after.sent.length,
  };
}

test("2 control: a list of missed messages posted by a worker that goes on is not posted again by the next worker", async (t) => {
  assert.deepEqual(await listOfMissedMessagesPostedAsTheWorkerEnds(t, { ends: "no" }), {
    slackHadTheListWhenTheWorkerEnded: 1,
    lists: 1,
    givenToTheAgent: 0,
  });
});

test("2: a list of missed messages Slack took as the worker was stopped is not posted again by the next worker", async (t) => {
  assert.deepEqual(await listOfMissedMessagesPostedAsTheWorkerEnds(t, { ends: "stop" }), {
    slackHadTheListWhenTheWorkerEnded: 1,
    lists: 1,
    givenToTheAgent: 0,
  });
});

test("2b: nor when the worker was killed", async (t) => {
  assert.deepEqual(await listOfMissedMessagesPostedAsTheWorkerEnds(t, { ends: "kill" }), {
    slackHadTheListWhenTheWorkerEnded: 1,
    lists: 1,
    givenToTheAgent: 0,
  });
});

test("2c: a worker that is stopped while the list is on its way waits for Slack's answer and clears the record", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  const only = worker(t, { dataDir, send: answering(w.runs, () => "Done.") });
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  const posting = w.gate(
    (what, body) =>
      what === "chat.postMessage" && String(body.text).includes("Slack messages I missed"),
  );
  const reading = only.catchUp(NOW);
  await until(() => posting.waiting() === 1, "the list is on its way to Slack");
  const record = () =>
    recorded<{ value: string }>(
      dataDir,
      "SELECT value FROM gateway_state WHERE key = 'missed_list'",
    ).length;
  assert.equal(record(), 1, "the list is on record before it is posted");
  // Slack answers a moment after the worker is told to stop.
  setTimeout(() => posting.open(), 50);
  await only.gateway.stop();
  await reading;
  assert.equal(
    w.shown("DOWNER").filter((text) => text.includes("Slack messages I missed")).length,
    1,
  );
  assert.equal(record(), 0, "the record is cleared once Slack has answered");
});

// ── 3. An earlier message whose handling fails again when it is taken up before a newer one ───
// The README: "Before a new message is taken in, the held ones of its channel that nobody has in
// hand are taken up first, so an earlier message whose handling failed is not answered after a
// later one." `recallAhead` takes the earlier one up, and when that fails again it lets it go and
// takes the newer one in all the same ("The newer message does not wait for that"). So when what
// failed the earlier message ends between the two, the newer one is started and the earlier one
// comes a minute later, by its timer: the agent is given the later word first. Here Slack does
// not say who the bot is for the earlier message, twice, and says so for the newer one.

async function identityComesBackBetweenTwoMessages(t: TestContext, how: { silentFor: number }) {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // Slack does not say who the bot is the first `silentFor` times it is asked. The gateway asks
  // three times for a message.
  let asked = 0;
  w.state.anonymous = () => asked++ < how.silentFor;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, (n) => `Answer ${n}.`),
    // A minute and five minutes, shortened.
    timing: { recallAfterMs: [1_500, 3_000], clock: () => NOW },
  });
  only.gateway.start();
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 2 * MINUTE), OLDER), "TTEST")
    .catch(() => {});
  assert.deepEqual(only.unsettled().length, 1, "the earlier message is held");
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST")
    .catch(() => {});
  await until(
    () =>
      only.sent.some((prompt) => prompt.includes(OLDER)) &&
      only.sent.some((prompt) => prompt.includes(NEWER)) &&
      only.turns().every((turn) => turn.status === "done") &&
      only.unsettled().length === 0,
    "both messages were answered",
  );
  await only.gateway.settled();
  return given(only.sent);
}

test("3 control: an earlier message held because Slack did not say who the bot is reaches the agent before a newer one, when Slack says so by then (about 1.5 s)", async (t) => {
  assert.deepEqual(await identityComesBackBetweenTwoMessages(t, { silentFor: 3 }), [
    "older",
    "newer",
  ]);
});

test("3: an earlier message whose handling fails again when it is taken up before a newer one is not answered after that newer one (about 3 s)", async (t) => {
  const prompts = await identityComesBackBetweenTwoMessages(t, { silentFor: 6 });
  assert.ok(
    prompts[0]?.startsWith("older"),
    `the agent was given, in this order: ${JSON.stringify(prompts)}`,
  );
});

// Slack can deliver an earlier message after a later one (it sends an event again a minute later
// when it saw no acknowledgement), and the read of the history finds one that never arrived. A
// later message of the channel that is held then, because its handling failed, is not taken up
// ahead of the earlier one that is being taken in.
test("3c: a later message that is held is not taken up ahead of an earlier one that arrives after it (about 1.5 s)", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  // Slack does not say who the bot is for the first message, which is the later one.
  let asked = 0;
  w.state.anonymous = () => asked++ < 3;
  const only = worker(t, {
    dataDir: sharedDir(t),
    send: answering(w.runs, (n) => `Answer ${n}.`),
    timing: { recallAfterMs: [1_500, 3_000], clock: () => NOW },
  });
  only.gateway.start();
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST")
    .catch(() => {});
  assert.deepEqual(only.unsettled().length, 1, "the later message is held");
  await only.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 2 * MINUTE), OLDER), "TTEST")
    .catch(() => {});
  await until(
    () =>
      only.sent.some((prompt) => prompt.includes(OLDER)) &&
      only.sent.some((prompt) => prompt.includes(NEWER)) &&
      only.turns().every((turn) => turn.status === "done") &&
      only.unsettled().length === 0,
    "both messages were answered",
  );
  await only.gateway.settled();
  assert.deepEqual(given(only.sent), ["older", "newer"]);
});

// What a worker left held is handled again by the next one. The older message arrived after the
// newer one here, so it is the later row on record: it is still the one the agent is given first.
test("3d: held messages a worker left are handled oldest first, also when the earlier one arrived later", async (t) => {
  const w = world(t);
  w.add("CISSUE", { name: "leon-711" });
  const dataDir = sharedDir(t);
  const send = answering(w.runs, (n) => `Answer ${n}.`);
  // Slack does not say who the bot is to the first worker, whose two messages stay held.
  w.state.anonymous = () => true;
  const before = worker(t, { dataDir, send, timing: { recallAfterMs: [], clock: () => NOW } });
  before.gateway.start();
  await before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - MINUTE), NEWER), "TTEST")
    .catch(() => {});
  await before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 2 * MINUTE), OLDER), "TTEST")
    .catch(() => {});
  assert.deepEqual(before.unsettled().length, 2, "both messages are held");
  before.kill();

  w.state.anonymous = () => false;
  const after = worker(t, { dataDir, send });
  after.gateway.start();
  await after.catchUp(NOW);
  await until(
    () =>
      after.sent.some((prompt) => prompt.includes(OLDER)) &&
      after.sent.some((prompt) => prompt.includes(NEWER)) &&
      after.turns().every((turn) => turn.status === "done") &&
      after.unsettled().length === 0,
    "both messages were answered",
  );
  await after.gateway.settled();
  assert.deepEqual(given(after.sent), ["older", "newer"]);
});

// ── 4. A reply that goes to the owner's DM, as the worker is killed ───────────────────────────
// A reply Slack will never take in its channel goes to the owner's DM (`replyRefused`,
// `tellOwner`). That post has no owner and is not on record as sent: `tellOwner` posts under a
// name made up for the one call, and the turn stays `delivering` until both DM posts are
// answered. A worker killed after Slack took the reply in the DM leaves the turn as it was, and
// the next worker sends the reply to the DM a second time. The failure notice that moves to the
// DM is on record there (`marksIn`), the reply is not.

async function replyMovedToTheOwnersDm(t: TestContext, how: { killedAsSlackTakesIt: boolean }) {
  const w = world(t);
  w.state.keepPosts = true;
  const dataDir = sharedDir(t);
  w.add("CISSUE", { name: "leon-702" });
  w.add("DOWNER", { is_im: true });
  const reply = "The room is booked for Friday.";
  const send = answering(w.runs, () => reply);
  const timing = { followTickMs: 3_600_000 };
  // The bot was taken out of the channel while the run went on.
  w.state.refuse = (method, body) =>
    method === "chat.postMessage" && body.channel === "CISSUE"
      ? { ok: false, error: "not_in_channel" }
      : null;
  const before = worker(t, { dataDir, apiKey: "board-key", send, timing });
  if (how.killedAsSlackTakesIt) {
    // Slack takes the reply in the DM, and the worker is gone before its answer.
    w.state.lost = (method, body) => {
      if (method !== "chat.postMessage" || body.channel !== "DOWNER" || body.text !== reply) {
        return false;
      }
      w.state.lost = () => false;
      before.kill();
      return true;
    };
  }
  void before.gateway
    .handleSlackMessage(inChannel("CISSUE", ts(NOW - 10 * MINUTE), "book the room"), "TTEST")
    .catch(() => {});
  await until(() => w.shown("DOWNER").includes(reply), "Slack took the reply in the owner's DM");
  await delay(40);

  const after = worker(t, { dataDir, apiKey: "board-key", send, timing });
  after.gateway.start();
  for (let look = 0; look < 5; look++) {
    await after.gateway.followDueTurns({ all: true });
    await delay(20);
  }
  await after.gateway.settled();
  return {
    statuses: after.turns().map((turn) => turn.status),
    repliesInTheDm: w.shown("DOWNER").filter((text) => text === reply).length,
    givenToTheAgent: before.sent.length + after.sent.length,
  };
}

test("4 control: a reply Slack will never take in its channel is in the owner's DM once", async (t) => {
  assert.deepEqual(await replyMovedToTheOwnersDm(t, { killedAsSlackTakesIt: false }), {
    statuses: ["failed"],
    repliesInTheDm: 1,
    givenToTheAgent: 1,
  });
});

test("4: a reply Slack took in the owner's DM as the worker was killed is not sent there again by the next worker", async (t) => {
  assert.deepEqual(await replyMovedToTheOwnersDm(t, { killedAsSlackTakesIt: true }), {
    statuses: ["failed"],
    repliesInTheDm: 1,
    givenToTheAgent: 1,
  });
});

// ── 5. A list of missed messages in doubt, when another old message is found by the next read ──
// A list Slack took without saying so, while it could not show the DM either, is kept
// (`missed_list`) and asked about at the next read. The messages on it are counted as listed only
// when the list of that next read reads the same. When one more old message has turned up by
// then (here: Slack did not return its conversation at the first read), the first list is found
// in Slack, the record of it is dropped, and the new list is posted whole: the owner is told of
// the first list's messages a second time. No other test reaches `missed_list`: the list of
// gateway-review-4's test 9 is found by `post()` itself, a second after the request.
// The waits between the tries of a post are 1, 2 and 4 seconds, and nothing shortens them.

async function listInDoubtAtTheNextRead(t: TestContext, how: { anotherTurnsUp: boolean }) {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  w.add("COTHER", { name: "leon-703" });
  const dataDir = sharedDir(t);
  const only = worker(t, { dataDir, send: answering(w.runs, () => "Done.") });
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  if (how.anotherTurnsUp) {
    w.add("COTHER", { name: "leon-703" }, [
      { ts: ts(NOW - 170 * MINUTE), user: OWNER, text: "and tell the hotel" },
    ]);
  }
  // At the first read Slack does not return the other conversation. It takes the list without
  // answering, and for the seconds after that it does not show the owner's DM.
  let firstRead = true;
  let dmDark = false;
  let lost = 0;
  w.state.lost = (method, body) => {
    if (
      method !== "chat.postMessage" ||
      !String(body.text).includes("Slack messages I missed") ||
      lost++ > 0
    ) {
      return false;
    }
    dmDark = true;
    return true;
  };
  w.state.unreadable = (method, channel) =>
    method === "conversations.history" &&
    ((firstRead && channel === "COTHER") || (dmDark && channel === "DOWNER"));
  await only.catchUp(NOW);
  firstRead = false;
  dmDark = false;
  const inDoubt = recorded<{ value: string }>(
    dataDir,
    "SELECT value FROM gateway_state WHERE key = 'missed_list'",
  ).length;
  await only.catchUp(NOW + 30 * MINUTE);
  await only.catchUp(NOW + 60 * MINUTE);
  await only.gateway.settled();
  const lists = w.shown("DOWNER").filter((text) => text.includes("Slack messages I missed"));
  const listed = (words: string) => lists.filter((text) => text.includes(words)).length;
  return {
    listKeptInDoubt: inDoubt,
    timesTheFirstWasListed: listed("cancel the order"),
    timesTheOtherWasListed: listed("and tell the hotel"),
    givenToTheAgent: only.sent.length,
  };
}

test("5 control: a list of missed messages Slack took without saying so, and could not show for a while, is not posted again by the next read (about 7 s)", async (t) => {
  assert.deepEqual(await listInDoubtAtTheNextRead(t, { anotherTurnsUp: false }), {
    listKeptInDoubt: 1,
    timesTheFirstWasListed: 1,
    timesTheOtherWasListed: 0,
    givenToTheAgent: 0,
  });
});

test("5: a missed message on a list in doubt is not listed a second time when the next read finds one more (about 7 s)", async (t) => {
  assert.deepEqual(await listInDoubtAtTheNextRead(t, { anotherTurnsUp: true }), {
    listKeptInDoubt: 1,
    timesTheFirstWasListed: 1,
    timesTheOtherWasListed: 1,
    givenToTheAgent: 0,
  });
});

// ── 6. Two sources of missed messages with a list each, one of them in doubt ──────────────────
// The read of the history and the recall of held messages both list what is too old for the
// owner, and each list that Slack may have taken without saying so is kept to be asked about
// first. With one record for both, the recall posting its own list asked about, and dropped, the
// history's list; the read after it, finding no record, posted the history's list again. Here the
// history's list is in doubt, one held message is too old, and the next read comes after the
// recall: each message is on exactly one list.

test("6: a list of the history's missed messages in doubt is not posted again after a list of held messages", async (t) => {
  const w = world(t);
  w.state.keepPosts = true;
  w.add("DOWNER", { is_im: true });
  w.add("CISSUE", { name: "leon-702" });
  w.add("COTHER", { name: "leon-703" });
  const dataDir = sharedDir(t);
  const only = worker(t, { dataDir, send: answering(w.runs, () => "Done.") });
  await only.catchUp(NOW - 4 * HOUR);
  w.add("CISSUE", { name: "leon-702" }, [
    { ts: ts(NOW - 3 * HOUR), user: OWNER, text: "cancel the order" },
  ]);
  // Slack takes the history's list without answering, and does not show the DM for a while.
  let dmDark = false;
  let lost = 0;
  w.state.lost = (method, body) => {
    if (
      method !== "chat.postMessage" ||
      !String(body.text).includes("Slack messages I missed") ||
      lost++ > 0
    ) {
      return false;
    }
    dmDark = true;
    return true;
  };
  w.state.unreadable = (method, channel) =>
    method === "conversations.history" && dmDark && channel === "DOWNER";
  await only.catchUp(NOW);
  dmDark = false;
  // A message the last worker received and never gave a turn, too old to act on.
  const heldAt = ts(NOW - 170 * MINUTE);
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  db.prepare(
    "INSERT INTO unsettled_messages(message_key, seen_at, event, team) VALUES (?, ?, ?, ?)",
  ).run(
    `COTHER:${heldAt}`,
    Math.floor(NOW / 1000),
    JSON.stringify({
      type: "message",
      channel: "COTHER",
      channel_type: "channel",
      ts: heldAt,
      user: OWNER,
      text: "and tell the hotel",
    }),
    "TTEST",
  );
  db.close();
  await only.catchUp(NOW + 30 * MINUTE);
  await only.catchUp(NOW + 60 * MINUTE);
  await only.gateway.settled();
  const lists = w.shown("DOWNER").filter((text) => text.includes("Slack messages I missed"));
  const listed = (words: string) => lists.filter((text) => text.includes(words)).length;
  assert.deepEqual(
    {
      first: listed("cancel the order"),
      held: listed("and tell the hotel"),
      agent: only.sent.length,
    },
    { first: 1, held: 1, agent: 0 },
  );
});

// ── 7. A joined turn that was put back, joined with an older message ──────────────────────────
// A request that answers several messages carries the earlier ones (`earlier`). Joined with an
// older request, as when a message the history read found late waits beside it, the newest
// request's own earlier messages were replaced by the older request, and were marked done
// without the agent being given them.

test("7: joining an older request with the newest, which carries earlier messages, keeps every message once, oldest first", () => {
  const request = (at: string, text: string, earlier?: SlackTurnRequest["earlier"]) =>
    ({
      convKey: "CISSUE:main",
      turnContext: { message_id: at },
      event: { text },
      initialFiles: [],
      autolinearPrefix: "",
      replyFlat: false,
      reportRoute: "existing",
      trackReaction: false,
      unsettled: [`CISSUE:${at}`],
      ...(earlier && { earlier }),
    }) as unknown as SlackTurnRequest;
  const first = { ts: "100.000001", text: "first", trackReaction: false, interrupted: true };
  const late = request("150.000001", "late");
  const newest = request("200.000001", "newest", [first]);
  const joined = joinTurns([newest, late, request("100.000001", "first")]);
  assert.deepEqual(
    joined.earlier?.map((message) => message.ts),
    ["100.000001", "150.000001"],
  );
  assert.equal(joined.earlier?.[0]?.interrupted, true);
  assert.deepEqual(joined.unsettled?.toSorted(), [
    "CISSUE:100.000001",
    "CISSUE:150.000001",
    "CISSUE:200.000001",
  ]);
});
