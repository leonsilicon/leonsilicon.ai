import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSessionEvent, AgentSessions } from "#agent-sessions";
import type { LeonChannelAdapter, NanoclawHostApi } from "#nanoclaw-host-api";
import type { RunInfo } from "#paperclip-api";
import type { RunsApi } from "#runs-api";

/** The channel the gateway's conversations are sessions of. Its adapter is this module. */
export const LEON_CHANNEL = "leon-slack";

/** A reply the agent wrote, as NanoClaw delivered it to this channel. */
export interface DeliveredReply {
  runId: string | null;
  platformId: string;
  threadId: string | null;
  text: string;
  failureNotice: boolean;
  files: { filename: string; data: Buffer }[];
}

export interface NanoclawRunsOptions {
  host: NanoclawHostApi;
  agentGroupId: string;
  dataDir: string;
  log: (level: "info" | "warn" | "error", message: string) => void;
  /** How often a run's message is checked. */
  pollMs?: number;
  /** How long a finished message's replies are waited for. */
  deliveryWaitMs?: number;
  /** Called with each run that ends failed, after its error event (the provider switch). */
  onFailed?: (run: { runId: string; error: string; errorCode: string }) => void;
  /** Files the agent attached, and replies that belong to no run (a task, a late reply). */
  onStrayReply?: (reply: DeliveredReply) => void | Promise<void>;
  onFiles?: (reply: DeliveredReply) => void | Promise<void>;
  /**
   * The provider's own words for a failed run. NanoClaw's notice for a turn whose provider threw
   * is generic; the words (a usage limit and when it resets) are in the group's conversation
   * archive, and the gateway tells a usage limit from other failures by them.
   */
  explainFailure?: (failed: {
    platformId: string;
    threadId: string;
    startedAt: number;
  }) => Promise<string | undefined>;
}

interface RunRow {
  id: string;
  session_id: string;
  task_key: string;
  reason: string;
  message_id: string;
  status: string;
  final_text: string;
  error: string;
  error_code: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface SessionRow {
  task_key: string;
  session_id: string;
  messaging_group_id: string;
  platform_id: string;
  thread_id: string;
}

interface LiveRun {
  row: RunRow;
  session: SessionRow;
  replies: string[];
  failureNotice: string;
  onEvent?: (event: AgentSessionEvent) => void;
  seq: number;
  stopped: boolean;
  /** When the agent's container was first seen done with the message. */
  doneSeenAt?: number;
}

/** How the gateway knows a usage limit (turn-failures.ts). */
const PROVIDER_LIMIT = /usage limit|rate limit reached|quota (?:exceeded|exhausted)/i;

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function iso(seconds: number | null): Date | null {
  return seconds === null ? null : new Date(seconds);
}

function replyText(content: unknown): { text: string; failureNotice: boolean } {
  if (typeof content === "string") return { text: content, failureNotice: false };
  if (!content || typeof content !== "object") return { text: "", failureNotice: false };
  const record = content as Record<string, unknown>;
  const text =
    typeof record.text === "string"
      ? record.text
      : typeof record.markdown === "string"
        ? record.markdown
        : "";
  return { text, failureNotice: record.failureNotice === true };
}

/** `Slack conversation C123/1712345678.000100` → the channel and the thread key. */
function conversationOf(reason: string): { platformId: string; threadId: string } | null {
  const match = reason.match(/^Slack conversation (\S+)\/(\S+)$/);
  return match ? { platformId: match[1]!, threadId: match[2]! } : null;
}

/**
 * Paperclip's sessions and runs, on NanoClaw. A Paperclip session (one per Slack conversation,
 * named by a task key) is a NanoClaw session of the `leon-slack` channel: the Slack channel is
 * the messaging group, the conversation's thread key the thread. A run is one message the gateway
 * writes into that session. It runs while the agent's container works on the message, and ends
 * when NanoClaw has the message finished and every reply to it delivered here; the replies, joined,
 * are the run's final text, as Paperclip's `done` event carried it.
 *
 * Everything the gateway reads about runs comes from this layer's own record, so it is exact:
 * which message a run was started with, how it ended, which runs the agent has.
 */
export class NanoclawRuns implements RunsApi {
  readonly sessions: AgentSessions;
  readonly adapter: LeonChannelAdapter;
  private readonly db: DatabaseSync;
  private readonly live = new Map<string, LiveRun>();
  private readonly pollMs: number;
  private readonly deliveryWaitMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  private readonly opts: NanoclawRunsOptions;

  constructor(opts: NanoclawRunsOptions) {
    this.opts = opts;
    this.pollMs = opts.pollMs ?? 1_000;
    this.deliveryWaitMs = opts.deliveryWaitMs ?? 30_000;
    mkdirSync(opts.dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(opts.dataDir, "nanoclaw-runs.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        task_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        messaging_group_id TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_id ON sessions(session_id);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        message_id TEXT NOT NULL,
        status TEXT NOT NULL,
        final_text TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        error_code TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS runs_by_session ON runs(session_id, created_at);
    `);

    this.sessions = {
      create: (agentId, _companyId, createOpts) => this.createSession(agentId, createOpts ?? {}),
      sendMessage: (sessionId, _companyId, sendOpts) => this.send(sessionId, sendOpts),
    };

    const runs = this;
    this.adapter = {
      name: LEON_CHANNEL,
      channelType: LEON_CHANNEL,
      supportsThreads: true,
      async setup() {},
      async teardown() {},
      isConnected: () => true,
      async deliver(platformId, threadId, message) {
        return runs.delivered(platformId, threadId, message);
      },
    };
  }

  start(): void {
    // Runs this process started and did not see end are taken up again: the agent may still be
    // working on them, or have finished while the host was down.
    const open = this.db
      .prepare(`SELECT * FROM runs WHERE status IN ('queued', 'running') ORDER BY created_at`)
      .all() as unknown as RunRow[];
    for (const row of open) {
      const session = this.sessionById(row.session_id);
      if (!session) {
        this.finishRow(row.id, "failed", "", "its session is gone", "session_gone");
        continue;
      }
      this.live.set(row.id, {
        row,
        session,
        replies: [],
        failureNotice: "",
        seq: 0,
        stopped: false,
      });
    }
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.db.close();
  }

  available(): boolean {
    return true;
  }

  requestSelfReload(): boolean {
    // There is no plugin host to reload: the module lives and dies with NanoClaw.
    return false;
  }

  private sessionById(sessionId: string): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE session_id = ?`).get(sessionId) as
      | SessionRow
      | undefined;
  }

  private async createSession(
    agentId: string,
    createOpts: { taskKey?: string; reason?: string },
  ): Promise<{ sessionId: string }> {
    const taskKey = createOpts.taskKey || `adhoc:${randomUUID()}`;
    const conversation = conversationOf(createOpts.reason ?? "") ?? {
      platformId: "leon",
      threadId: taskKey,
    };
    const agentGroupId = agentId || this.opts.agentGroupId;
    const messagingGroupId = await this.opts.host.ensureConversation({
      channelType: LEON_CHANNEL,
      platformId: conversation.platformId,
      name: `Slack ${conversation.platformId}`,
      agentGroupId,
    });
    const { sessionId } = await this.opts.host.resolveSession({
      agentGroupId,
      messagingGroupId,
      threadId: conversation.threadId,
    });
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sessions(task_key, session_id, messaging_group_id, platform_id, thread_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskKey,
        sessionId,
        messagingGroupId,
        conversation.platformId,
        conversation.threadId,
        Date.now(),
      );
    return { sessionId };
  }

  private async send(
    sessionId: string,
    sendOpts: { prompt: string; reason?: string; onEvent?: (event: AgentSessionEvent) => void },
  ): Promise<{ runId: string }> {
    const session = this.sessionById(sessionId);
    if (!session || !(await this.opts.host.sessionExists(this.opts.agentGroupId, sessionId))) {
      // The gateway's host probe counts on this wording.
      throw new Error(`Session not found: ${sessionId}`);
    }
    const runId = randomUUID();
    const row: RunRow = {
      id: runId,
      session_id: sessionId,
      task_key: session.task_key,
      reason: sendOpts.reason ?? "",
      message_id: `leon-${runId}`,
      status: "queued",
      final_text: "",
      error: "",
      error_code: "",
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO runs(id, session_id, task_key, reason, message_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(row.id, row.session_id, row.task_key, row.reason, row.message_id, row.created_at);
    const run: LiveRun = {
      row,
      session,
      replies: [],
      failureNotice: "",
      onEvent: sendOpts.onEvent,
      seq: 0,
      stopped: false,
    };
    this.live.set(runId, run);
    try {
      await this.opts.host.writeMessage({
        agentGroupId: this.opts.agentGroupId,
        sessionId,
        messageId: row.message_id,
        channelType: LEON_CHANNEL,
        platformId: session.platform_id,
        threadId: session.thread_id,
        text: sendOpts.prompt,
        sender: "Slack",
        senderId: `${LEON_CHANNEL}:gateway`,
      });
      await this.opts.host.wake(this.opts.agentGroupId, sessionId);
    } catch (err) {
      this.live.delete(runId);
      this.finishRow(
        runId,
        "failed",
        "",
        err instanceof Error ? err.message : String(err),
        "send_failed",
      );
      throw err;
    }
    return { runId };
  }

  private emit(
    run: LiveRun,
    eventType: AgentSessionEvent["eventType"],
    message: string | null,
    payload: Record<string, unknown> | null = null,
  ): void {
    run.seq += 1;
    try {
      run.onEvent?.({
        sessionId: run.row.session_id,
        runId: run.row.id,
        seq: run.seq,
        eventType,
        stream: eventType === "chunk" ? "stdout" : "system",
        message,
        payload,
      });
    } catch (err) {
      this.opts.log("warn", `nanoclaw-runs: a run event handler threw: ${String(err)}`);
    }
  }

  /** How many runs are live now: sent and not yet ended. */
  liveCount(): number {
    return this.live.size;
  }

  private finishRow(
    runId: string,
    status: string,
    finalText: string,
    error: string,
    errorCode: string,
  ): void {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, final_text = ?, error = ?, error_code = ?, finished_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .run(status, finalText, error, errorCode, Date.now(), runId);
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const run of [...this.live.values()]) {
        await this.check(run).catch((err) =>
          this.opts.log("warn", `nanoclaw-runs: checking run ${run.row.id} failed: ${String(err)}`),
        );
      }
    } finally {
      this.polling = false;
    }
  }

  private async check(run: LiveRun): Promise<void> {
    const { host, agentGroupId } = this.opts;
    const state = await host.messageState(agentGroupId, run.row.session_id, run.row.message_id);
    if (state === "processing" && run.row.status === "queued") {
      run.row.status = "running";
      run.row.started_at = Date.now();
      this.db
        .prepare(
          `UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'`,
        )
        .run(run.row.started_at, run.row.id);
      this.emit(run, "status", "running", { status: "running" });
      return;
    }
    // "unknown": NanoClaw has the message done and its acknowledgement cleared. Its replies, and
    // a failure notice when it failed, were delivered here meanwhile.
    if (state === "pending" || state === "processing") return;

    // Replies are written before the message is marked done, and delivered by NanoClaw's own loop.
    run.doneSeenAt ??= Date.now();
    const undelivered = await host.undeliveredCount(agentGroupId, run.row.session_id);
    if (undelivered > 0 && Date.now() < run.doneSeenAt + this.deliveryWaitMs) return;
    run.row.finished_at = Date.now();

    this.live.delete(run.row.id);
    if (run.row.started_at === null) run.row.started_at = run.row.finished_at;
    const finalText = run.replies.join("\n\n").trim();
    if (state !== "failed" && !run.failureNotice) {
      this.finishRow(run.row.id, "succeeded", finalText, "", "");
      this.emit(run, "done", finalText || null, { status: "succeeded" });
      return;
    }
    const explained = await this.opts
      .explainFailure?.({
        platformId: run.session.platform_id,
        threadId: run.session.thread_id,
        startedAt: run.row.created_at,
      })
      .catch(() => undefined);
    const error = explained || run.failureNotice || "The agent's run failed.";
    const errorCode = PROVIDER_LIMIT.test(error)
      ? "provider_quota"
      : run.failureNotice
        ? "agent_error"
        : "run_failed";
    this.finishRow(run.row.id, "failed", "", error, errorCode);
    this.emit(run, "error", error, { status: "failed", error, errorCode });
    this.opts.onFailed?.({ runId: run.row.id, error, errorCode });
  }

  private runFor(platformId: string, threadId: string | null): LiveRun | undefined {
    let found: LiveRun | undefined;
    for (const run of this.live.values()) {
      if (run.session.platform_id !== platformId) continue;
      if (threadId !== null && run.session.thread_id !== threadId) continue;
      if (!found || run.row.created_at > found.row.created_at) found = run;
    }
    return found;
  }

  private async delivered(
    platformId: string,
    threadId: string | null,
    message: {
      kind: string;
      content: unknown;
      files?: { filename: string; data: Buffer }[];
      deliveryId?: string;
    },
  ): Promise<string | undefined> {
    const { text, failureNotice } = replyText(message.content);
    const run = this.runFor(platformId, threadId);
    const reply: DeliveredReply = {
      runId: run?.row.id ?? null,
      platformId,
      threadId,
      text,
      failureNotice,
      files: message.files ?? [],
    };
    if (reply.files.length > 0) await this.opts.onFiles?.(reply);
    if (!run) {
      if (text) await this.opts.onStrayReply?.(reply);
      return message.deliveryId ?? `leon-${randomUUID()}`;
    }
    if (failureNotice) run.failureNotice = text || "The agent's run failed.";
    else if (text) {
      run.replies.push(text);
      this.emit(run, "chunk", text);
    }
    return message.deliveryId ?? `leon-${randomUUID()}`;
  }

  /** The run that is running in a session now, for tool calls made from it. */
  currentRun(sessionId: string): string {
    let found: LiveRun | undefined;
    for (const run of this.live.values()) {
      if (run.row.session_id !== sessionId) continue;
      if (!found || run.row.created_at > found.row.created_at) found = run;
    }
    return found?.row.id ?? "";
  }

  private toRunInfo(row: RunRow): RunInfo {
    return {
      id: row.id,
      status: row.status,
      terminal: TERMINAL.has(row.status),
      succeeded: row.status === "succeeded",
      finalText: row.status === "succeeded" ? row.final_text : "",
      error: row.error,
      errorCode: row.error_code,
      retryOfRunId: "",
      scheduledRetryAt: null,
      createdAt: iso(row.created_at),
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
      taskKey: row.task_key,
      wakeReason: row.reason,
    };
  }

  async getRun(runId: string): Promise<RunInfo | null> {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId) as RunRow | undefined;
    return row ? this.toRunInfo(row) : null;
  }

  async startReasons(runId: string): Promise<string[] | null> {
    const row = this.db.prepare(`SELECT reason FROM runs WHERE id = ?`).get(runId) as
      | { reason: string }
      | undefined;
    return row?.reason ? [row.reason] : null;
  }

  async listRuns(_companyId: string, _agentId: string, limit = 200): Promise<RunInfo[] | null> {
    const rows = this.db
      .prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as unknown as RunRow[];
    return rows.map((row) => this.toRunInfo(row));
  }

  async findTaskSession(_agentId: string, taskKey: string): Promise<string | null> {
    const row = this.db
      .prepare(`SELECT session_id FROM sessions WHERE task_key = ?`)
      .get(taskKey) as { session_id: string } | undefined;
    return row?.session_id ?? "";
  }

  async cancelRun(runId: string): Promise<RunInfo | null | undefined> {
    const run = this.live.get(runId);
    if (!run) {
      const stored = await this.getRun(runId);
      return stored?.terminal ? stored : null;
    }
    run.stopped = true;
    this.live.delete(runId);
    try {
      await this.opts.host.cancelMessage(
        this.opts.agentGroupId,
        run.row.session_id,
        run.row.message_id,
      );
    } catch (err) {
      this.opts.log("warn", `nanoclaw-runs: stopping run ${runId} failed: ${String(err)}`);
      return undefined;
    }
    this.finishRow(runId, "cancelled", "", "stopped", "cancelled");
    this.emit(run, "error", "Run cancelled", {
      status: "cancelled",
      error: "stopped",
      errorCode: "cancelled",
    });
    return this.getRun(runId);
  }
}
