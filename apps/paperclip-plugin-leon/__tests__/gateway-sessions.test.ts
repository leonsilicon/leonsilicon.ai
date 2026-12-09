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
import { SlackGateway } from "#slack-gateway";
import {
  classifyTurnFailure,
  failedNotice,
  queuedNotice,
  UNCLASSIFIED_RESENDS,
} from "#turn-failures";

const RUN = "11111111-1111-4111-8111-000000000201";
const INSERT_ERROR =
  'Failed query: insert into "agent_task_sessions" ("id", "company_id", "agent_id", "adapter_type", "task_key") values ($1, $2, $3, $4, $5)\nparams: a,b,c,d,e';
const REFUSED_DETAIL = `Paperclip's database refused a write to "agent_task_sessions"`;

interface ListedSession {
  sessionId: string;
  agentId: string;
  companyId: string;
  status: string;
  createdAt: string;
}

/** What `sessions.list` returns for these IDs. */
const listed = (...ids: string[]): ListedSession[] =>
  ids.map((sessionId) => ({
    sessionId,
    agentId: "agent-1",
    companyId: "company-1",
    status: "active",
    createdAt: "2026-12-09T00:00:00Z",
  }));

const taskKeyOf = (convKey: string) => `plugin:${PLUGIN_ID}:session:slack:${convKey}`;

interface Opts {
  /** Paperclip's answer to opening a session; `calls` counts the tries, from 1. */
  create: (taskKey: string, calls: number) => Promise<{ sessionId: string }>;
  /** Paperclip's answer to sending a message. Defaults to a run that answers "It is done.". */
  send?: (sessionId: string) => Promise<void> | void;
  list?: () => ListedSession[];
  /** The rows of GET /api/agents/agent-1/task-sessions, read when the test asks. */
  taskSessions?: () => unknown;
  overrides?: Partial<LeonPluginConfig>;
}

/** A gateway wired to a scripted Paperclip host, REST API and Slack. */
function harness(t: TestContext, opts: Opts) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-sessions-test-"));
  const cfg = config(dataDir, opts.overrides);
  const slack: { method: string; body: Record<string, unknown> }[] = [];
  const sent: { sessionId: string; prompt: string }[] = [];
  const creates: { taskKey: string; reason: string }[] = [];
  const restReads: string[] = [];
  let listCalls = 0;

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${cfg.paperclipApiKey}`,
      );
      if (url.pathname === "/api/agents/agent-1/task-sessions") {
        restReads.push(url.pathname);
        return Response.json(opts.taskSessions?.() ?? []);
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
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
    return Response.json({ ok: true, ts: `${900 + slack.length}.000001` });
  });

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        async create(
          _agentId: string,
          _companyId: string,
          session: { taskKey: string; reason: string },
        ) {
          creates.push({ taskKey: session.taskKey, reason: session.reason });
          return opts.create(session.taskKey, creates.length);
        },
        async list() {
          listCalls++;
          return opts.list?.() ?? [];
        },
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent?: (event: AgentSessionEvent) => void },
        ) {
          sent.push({ sessionId, prompt: options.prompt });
          await opts.send?.(sessionId);
          setImmediate(() =>
            options.onEvent?.({
              sessionId,
              seq: 0,
              eventType: "done",
              stream: "system",
              message: "It is done.",
              payload: null,
              runId: RUN,
            }),
          );
          return { runId: RUN };
        },
      },
    },
  } as unknown as PluginContext;

  const gateway = new SlackGateway({
    ctx,
    config: cfg,
    hooks: {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
    },
  });
  t.after(() => {
    gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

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
  const turns = () =>
    query<{ status: string; run_id: string | null; failure_kind: string | null; attempts: number }>(
      "SELECT status, run_id, failure_kind, attempts FROM active_turns ORDER BY rowid",
    );
  const sessions = () =>
    query<{ conv_key: string; session_id: string }>(
      "SELECT conv_key, session_id FROM slack_sessions ORDER BY conv_key",
    );
  const posts = () =>
    slack
      .filter((call) => call.method === "chat.postMessage")
      .map((call) => String(call.body.text));
  const failureNotices = () => posts().filter((text) => text.startsWith(":x:"));
  const ownerMessage = (ts: string, text: string) =>
    gateway.handleSlackMessage(
      { type: "message", channel: "DOWNER", channel_type: "im", ts, user: OWNER, text },
      "TTEST",
    );
  const follow = async (done: () => boolean) => {
    for (let step = 0; step < 200 && !done(); step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
    assert.ok(done(), "the gateway did not reach the expected state");
  };
  /** Put a session on record for a conversation, as an earlier turn would have. */
  const record = (convKey: string, sessionId: string) => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
    try {
      db.prepare(
        "INSERT OR REPLACE INTO slack_sessions(conv_key, session_id, channel, thread_key, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(convKey, sessionId, convKey.split(":")[0], convKey.split(":")[1] ?? "", 1);
    } finally {
      db.close();
    }
  };

  return {
    gateway,
    sent,
    creates,
    restReads,
    listCalls: () => listCalls,
    turns,
    sessions,
    posts,
    failureNotices,
    ownerMessage,
    follow,
    record,
  };
}

/**
 * A conversation whose session Paperclip replaced: `old-id` is on record, sending to it throws
 * "Session not found", and opening another is refused with the database error. The conversation
 * is the owner's direct message with timestamp 100.000002.
 */
function replacedSession(t: TestContext, opts: Omit<Opts, "create" | "send">) {
  const h = harness(t, {
    ...opts,
    create: () => Promise.reject(new Error(INSERT_ERROR)),
    send: (sessionId) => {
      if (sessionId === "old-id") throw new Error("Session not found: old-id");
    },
  });
  const convKey = "DOWNER:100.000002";
  h.record(convKey, "old-id");
  return { h, convKey };
}

test("a conversation whose session Paperclip replaced goes on in the session Paperclip holds for its task key", async (t) => {
  const convKey = "DOWNER:100.000002";
  const { h } = replacedSession(t, {
    overrides: { paperclipApiKey: "board-key" },
    taskSessions: () => [
      {
        id: "new-id",
        taskKey: taskKeyOf(convKey),
        adapterType: "codex",
        updatedAt: "2026-12-09T01:00:00Z",
      },
    ],
  });

  await h.ownerMessage("100.000002", "a question");
  await h.follow(() => h.turns()[0]?.status === "done");

  assert.deepEqual(
    h.sent.map((call) => call.sessionId),
    ["old-id", "new-id"],
  );
  assert.match(h.sent[1]?.prompt ?? "", /a question$/);
  assert.equal(h.creates.length, 1);
  assert.equal(h.creates[0]?.taskKey, taskKeyOf(convKey));
  assert.deepEqual(h.sessions(), [{ conv_key: convKey, session_id: "new-id" }]);
  assert.deepEqual(h.posts(), ["It is done."]);
  assert.deepEqual(h.failureNotices(), []);
  assert.equal(h.turns()[0]?.failure_kind, null);
  assert.equal(h.listCalls(), 0, "the REST route answered, so the host's list is not needed");
});

test("without Paperclip's API nothing is taken up on a guess: the one listed session no conversation has on record is left alone, and the message is tried again and then failed", async (t) => {
  const { h } = replacedSession(t, {
    list: () => listed("other-id", "new-id"),
  });
  h.record("DOTHER:100.000009", "other-id");

  await h.ownerMessage("100.000002", "a question");
  await h.follow(() => h.turns()[0]?.status === "failed");

  assert.equal(h.creates.length, 1 + UNCLASSIFIED_RESENDS, "the first try and each resend");
  assert.deepEqual(
    h.sent.map((call) => call.sessionId),
    ["old-id"],
    "nothing was sent after the stale session",
  );
  assert.equal(h.restReads.length, 0);
  assert.equal(h.listCalls(), 0, "the host's list has no task keys, and is not asked");
  assert.deepEqual(h.sessions(), [{ conv_key: "DOTHER:100.000009", session_id: "other-id" }]);
  assert.equal(h.turns()[0]?.failure_kind, "unknown");
  assert.equal(h.failureNotices().length, 1);
  assert.equal(
    h.failureNotices()[0],
    failedNotice(classifyTurnFailure(new Error(INSERT_ERROR)), { gaveUp: true }),
  );
});

test("a session that Paperclip refused once and then opens is sent to once, answered once, and nothing is called failed", async (t) => {
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    taskSessions: () => [],
    create: async (_taskKey, calls) => {
      if (calls === 1) throw new Error(INSERT_ERROR);
      return { sessionId: "session-1" };
    },
  });

  await h.ownerMessage("100.000001", "first question");

  assert.equal(h.turns()[0]?.status, "queued");
  assert.equal(h.turns()[0]?.attempts, 1);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.posts(), [queuedNotice(classifyTurnFailure(new Error(INSERT_ERROR)))]);
  assert.match(h.posts()[0] ?? "", /refused a write to "agent_task_sessions"/);

  await h.follow(() => h.turns()[0]?.status === "done");

  assert.equal(h.creates.length, 2);
  assert.deepEqual(
    h.sent.map((call) => call.sessionId),
    ["session-1"],
  );
  assert.deepEqual(
    h.sessions().map((row) => row.session_id),
    ["session-1"],
  );
  assert.equal(h.posts().filter((text) => text === "It is done.").length, 1);
  assert.deepEqual(h.failureNotices(), []);
  assert.equal(h.turns().length, 1);
});

test("a session that Paperclip never opens is tried again and then failed once, with the reason and without sending", async (t) => {
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    taskSessions: () => [],
    create: async () => {
      throw new Error(INSERT_ERROR);
    },
  });

  await h.ownerMessage("100.000001", "first question");
  await h.follow(() => h.turns()[0]?.status === "failed");

  assert.equal(h.creates.length, 1 + UNCLASSIFIED_RESENDS);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.sessions(), []);
  assert.equal(h.turns()[0]?.failure_kind, "unknown");
  assert.equal(h.failureNotices().length, 1);
  const notice = h.failureNotices()[0] ?? "";
  assert.match(notice, /^:x: I gave up on this message after retrying: /);
  assert.ok(notice.includes(REFUSED_DETAIL), notice);
  assert.equal(h.posts().filter((text) => text === "It is done.").length, 0);

  // Nothing more happens by itself.
  await h.gateway.followDueTurns({ all: true });
  await h.gateway.settled();
  assert.equal(h.creates.length, 1 + UNCLASSIFIED_RESENDS);
  assert.equal(h.failureNotices().length, 1);
});

test("of several sessions for the task key, the most recently updated is used, and other task keys are ignored", async (t) => {
  const convKey = "DOWNER:100.000002";
  const { h } = replacedSession(t, {
    overrides: { paperclipApiKey: "board-key" },
    taskSessions: () => [
      {
        id: "first-listed",
        taskKey: taskKeyOf(convKey),
        adapterType: "claude",
        updatedAt: "2026-12-01T00:00:00Z",
      },
      {
        id: "newest-of-another",
        taskKey: taskKeyOf("DELSE:1.0"),
        adapterType: "codex",
        updatedAt: "2026-12-09T09:00:00Z",
      },
      {
        id: "latest",
        taskKey: taskKeyOf(convKey),
        adapterType: "codex",
        updatedAt: "2026-12-08T00:00:00Z",
      },
      {
        id: "middle",
        taskKey: taskKeyOf(convKey),
        adapterType: "gemini",
        updatedAt: "2026-12-05T00:00:00Z",
      },
      { taskKey: taskKeyOf(convKey), updatedAt: "2026-12-09T08:00:00Z" },
    ],
  });

  await h.ownerMessage("100.000002", "a question");
  await h.follow(() => h.turns()[0]?.status === "done");

  assert.equal(h.sent.at(-1)?.sessionId, "latest");
  assert.deepEqual(h.sessions(), [{ conv_key: convKey, session_id: "latest" }]);
  assert.deepEqual(h.failureNotices(), []);
});

test("an unclassified database error is told apart from other unknown errors", () => {
  const write = classifyTurnFailure(new Error(INSERT_ERROR));
  assert.deepEqual(write, {
    kind: "unknown",
    resend: false,
    detail: REFUSED_DETAIL,
  });
  const read = classifyTurnFailure(
    new Error('Failed query: select "id", "task_key" from "agent_task_sessions" where "id" = $1'),
  );
  assert.equal(read.kind, "unknown");
  assert.equal(read.resend, false);
  assert.equal(read.detail, 'Paperclip\'s database refused a read of "agent_task_sessions"');
  for (const [statement, detail] of [
    ['update "agent_task_sessions" set "updated_at" = $1', 'a write to "agent_task_sessions"'],
    ['delete from "heartbeat_runs" where "id" = $1', 'a write to "heartbeat_runs"'],
    ['select * from "agents" where "id" = $1', 'a read of "agents"'],
  ] as const) {
    assert.equal(
      classifyTurnFailure(new Error(`Failed query: ${statement}`)).detail,
      `Paperclip's database refused ${detail}`,
    );
  }
  assert.deepEqual(classifyTurnFailure(new Error("something\nelse broke")), {
    kind: "unknown",
    resend: false,
    detail: "something else broke",
  });
  assert.equal(UNCLASSIFIED_RESENDS, 3);
});

test("an unknown failure after a run started is reported at once, and the message is not sent again", async (t) => {
  let runs = 0;
  const h = harness(t, {
    // No API key: a lost event stream ends the turn with the stream's own text.
    create: async () => ({ sessionId: "session-1" }),
  });
  // The run starts, then its stream reports an error nobody has classified.
  (h.gateway as unknown as { ctx: PluginContext }).ctx.agents.sessions.sendMessage = (async (
    sessionId: string,
    _companyId: string,
    options: { prompt: string; onEvent?: (event: AgentSessionEvent) => void },
  ) => {
    runs++;
    h.sent.push({ sessionId, prompt: options.prompt });
    setImmediate(() =>
      options.onEvent?.({
        sessionId,
        seq: 0,
        eventType: "error",
        stream: "system",
        message: "the stream broke in a way nobody has seen",
        payload: { reason: "delivery_unavailable" },
        runId: RUN,
      } as AgentSessionEvent),
    );
    return { runId: RUN };
  }) as never;

  await h.ownerMessage("100.000001", "first question");
  await h.follow(() => h.turns()[0]?.status === "failed");
  await h.gateway.followDueTurns({ all: true });
  await h.gateway.settled();

  assert.equal(runs, 1, "sent once");
  assert.equal(h.turns()[0]?.failure_kind, "unknown");
  assert.equal(h.turns()[0]?.run_id, RUN);
  assert.equal(h.turns()[0]?.attempts, 0);
  assert.equal(h.failureNotices().length, 1);
  assert.match(
    h.failureNotices()[0] ?? "",
    /^:x: I couldn't complete this: the stream broke in a way nobody has seen\. Reply here/,
  );
});
