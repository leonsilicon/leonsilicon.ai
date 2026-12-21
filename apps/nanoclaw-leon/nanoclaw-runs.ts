import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSessionEvent, AgentSessions } from "#agent-sessions";
import type { LeonChannelAdapter, NanoclawHostApi } from "#nanoclaw-host-api";
import type { RunInfo } from "#paperclip-api";
import { ReplyOutbox, type OutboxSlack } from "#reply-outbox";
import type { RunsApi } from "#runs-api";

/** The channel the gateway's conversations are sessions of. Its adapter is this module. */
export const LEON_CHANNEL = "leon-slack";

/** Files the agent attached to a message, and the conversation they go to. */
export interface DeliveredFiles {
  platformId: string;
  threadId: string | null;
  files: { filename: string; data: Buffer }[];
}

export interface NanoclawRunsOptions {
  host: NanoclawHostApi;
  agentGroupId: string;
  dataDir: string;
  log: (level: "info" | "warn" | "error", message: string) => void;
  /** Where messages that answer no run are posted, once there is a client. */
  slack: () => OutboxSlack | null;
  ownerUserId: string;
  /** How often a run's message is checked. */
  pollMs?: number;
  /** How long a finished message's replies are waited for. NanoClaw tries one over several sweeps. */
  deliveryWaitMs?: number;
  /** How long after its last sign a finished run is held open: its replies are written after it. */
  settleMs?: number;
  /** A finished run that has said nothing is held open until its agent has been quiet this long. */
  quietMs?: number;
  /** But no longer than this. */
  silentCapMs?: number;
  /** How long a message NanoClaw does not have is waited for before its run is given up. */
  unknownGraceMs?: number;
  /** Called with each run that ends failed, after its error event (the provider switch). */
  onFailed?: (run: { runId: string; error: string; errorCode: string }) => void;
  /** Share the files of a message. Answers with those that could not be shared, and why. */
  onFiles?: (files: DeliveredFiles) => Promise<{ filename: string; reason: string }[]>;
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
  replies: { id: string; text: string }[];
  failureNotice: string;
  /** The agent has written something for this run: here, or in another conversation. */
  spoke: boolean;
  /** It answered another way: a tool of its posted in Slack, or took the task to someone. */
  acted: boolean;
  onEvent?: (event: AgentSessionEvent) => void;
  seq: number;
  /** Its message is on the way to NanoClaw, which does not know it yet. */
  sending: boolean;
  /** One check at a time: a slow one holds up its own run and no other. */
  checking?: Promise<void>;
  failedChecks: number;
  cancelling?: Promise<RunInfo | null | undefined>;
  /** When the agent was first seen done with the message. */
  doneSeenAt?: number;
  lastReplyAt?: number;
  unknownSince?: number;
}

/** How the gateway knows a usage limit (turn-failures.ts). */
const PROVIDER_LIMIT = /usage limit|rate limit reached|quota (?:exceeded|exhausted)/i;

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

/** A run that has not ended by now never will, and its conversation waits for it. */
const MAX_RUN_MS = 20 * 60 * 60_000;
/** How long an ended run is kept on record. */
const KEEP_RUNS_MS = 30 * 86_400_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
/** How long a stopping process waits for what still uses the database (Slack calls, mostly). */
const STOP_WAIT_MS = 20_000;
const NO_REPLY = "NO_REPLY";
const MESSAGE_PREFIX = "leon-";

function iso(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

/** The words of a card, for a channel that shows cards as text. */
function cardText(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.flatMap(cardText);
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  if (typeof record.url === "string") {
    const label = [record.label, record.text, record.title].find((v) => typeof v === "string");
    return [label ? `[${String(label)}](${record.url})` : record.url];
  }
  return ["title", "subtitle", "description", "text", "fields", "label", "value", "children"]
    .concat("actions")
    .flatMap((key) => cardText(record[key]));
}

interface OutboundContent {
  text: string;
  failureNotice: boolean;
  /** The delivery this one replaces. */
  edits?: string;
  /** What this channel cannot do, for the agent to be told. */
  unsupported?: string;
}

/** What a message NanoClaw delivers says (the shapes of the runner's `messages_out`). */
export function readOutbound(content: unknown): OutboundContent {
  if (typeof content === "string") return { text: content, failureNotice: false };
  if (!content || typeof content !== "object") return { text: "", failureNotice: false };
  const record = content as Record<string, unknown>;
  const said = [record.text, record.markdown].find((value) => typeof value === "string");
  const text = typeof said === "string" ? said : "";
  if (record.type === "ask_question") {
    return { text: "", failureNotice: false, unsupported: "question cards" };
  }
  if (record.type === "card") {
    const fallback = typeof record.fallbackText === "string" ? record.fallbackText.trim() : "";
    return { text: fallback || cardText(record.card).join("\n"), failureNotice: false };
  }
  // A reaction has no text, and is the gateway's to show.
  if (record.operation === "reaction") return { text: "", failureNotice: false };
  return {
    text,
    failureNotice: record.failureNotice === true,
    ...(record.operation === "edit" &&
      typeof record.messageId === "string" && { edits: record.messageId }),
  };
}

/**
 * A call the gateway waits for ends in a minute, with the words it knows such an answer by
 * (turn-failures.ts): it then looks for the run the call may still make, and sends nothing twice.
 */
const CALL_MS = 60_000;

function within<T>(call: "create" | "sendMessage", work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Worker→host call "agents.sessions.${call}" timed out`)),
        CALL_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
 * NanoClaw calls a message finished as its turn ends, before the turn's replies are written, and
 * asks the agent once more when it addressed its text to nobody. So a finished run is held open
 * for a moment, and one that has said nothing until its agent is quiet.
 *
 * A reply belongs to the run whose message it answers, which NanoClaw keeps with it. One that
 * answers no run that is still open (a scheduled task's, one that came late, one for another
 * conversation) goes to the outbox, which posts it where it was sent. Both are on disk before
 * NanoClaw is told that the reply was delivered, since it does not deliver one twice.
 *
 * Everything the gateway reads about runs comes from this layer's own record, so it is exact:
 * which message a run was started with, how it ended, which runs the agent has.
 */
export class NanoclawRuns implements RunsApi {
  readonly sessions: AgentSessions;
  readonly adapter: LeonChannelAdapter;
  private readonly db: DatabaseSync;
  private readonly live = new Map<string, LiveRun>();
  private readonly outbox: ReplyOutbox;
  private readonly pollMs: number;
  private readonly deliveryWaitMs: number;
  private readonly settleMs: number;
  private readonly quietMs: number;
  private readonly silentCapMs: number;
  private readonly unknownGraceMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private prunedAt = 0;
  /** What still uses the database. */
  private readonly work = new Set<Promise<unknown>>();
  /** Deliveries under way: NanoClaw offers one again that takes it too long. */
  private readonly delivering = new Map<string, Promise<string>>();

  private readonly opts: NanoclawRunsOptions;

  constructor(opts: NanoclawRunsOptions) {
    this.opts = opts;
    this.pollMs = opts.pollMs ?? 1_000;
    this.deliveryWaitMs = opts.deliveryWaitMs ?? 150_000;
    this.settleMs = opts.settleMs ?? 1_500;
    this.quietMs = opts.quietMs ?? 20_000;
    this.silentCapMs = opts.silentCapMs ?? 5 * 60_000;
    this.unknownGraceMs = opts.unknownGraceMs ?? 10_000;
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
      CREATE INDEX IF NOT EXISTS runs_by_age ON runs(created_at);
      CREATE TABLE IF NOT EXISTS replies (
        delivery_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        text TEXT NOT NULL,
        failure_notice INTEGER NOT NULL DEFAULT 0,
        elsewhere INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS replies_by_run ON replies(run_id);
    `);
    this.outbox = new ReplyOutbox({
      db: this.db,
      slack: opts.slack,
      ownerUserId: opts.ownerUserId,
      log: opts.log,
    });

    this.sessions = {
      create: (agentId, _companyId, createOpts) =>
        within("create", this.track(this.createSession(agentId, createOpts ?? {}))),
      sendMessage: (sessionId, _companyId, sendOpts) =>
        within("sendMessage", this.track(this.send(sessionId, sendOpts))),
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
        return runs.deliver(platformId, threadId, message);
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
      const run = this.openRun(row, session);
      const replies = this.db
        .prepare(`SELECT * FROM replies WHERE run_id = ? ORDER BY rowid`)
        .all(row.id) as unknown as {
        delivery_id: string;
        text: string;
        failure_notice: number;
        elsewhere: number;
      }[];
      for (const reply of replies) {
        if (reply.delivery_id === `tool:${row.id}`) {
          run.acted = true;
          continue;
        }
        run.spoke = true;
        if (reply.failure_notice) run.failureNotice = reply.text;
        else if (!reply.elsewhere) run.replies.push({ id: reply.delivery_id, text: reply.text });
      }
    }
    this.timer = setInterval(() => {
      // What a timer throws ends the whole host.
      try {
        this.tick();
      } catch (err) {
        this.opts.log("error", `nanoclaw-runs: ${errorText(err)}`);
      }
    }, this.pollMs);
    this.timer.unref?.();
  }

  /** Ends once nothing uses the database any more. Replies are refused from now on. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([this.outbox.stop(), ...this.work]),
      new Promise((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS))),
    ]);
    clearTimeout(timer);
    this.db.close();
  }

  private openRun(row: RunRow, session: SessionRow): LiveRun {
    const run: LiveRun = {
      row,
      session,
      replies: [],
      failureNotice: "",
      spoke: false,
      acted: false,
      seq: 0,
      sending: false,
      failedChecks: 0,
    };
    this.live.set(row.id, run);
    return run;
  }

  /** Keep the database open until this has ended. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    const done = () => this.work.delete(work);
    work.then(done, done);
    return work;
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
      message_id: `${MESSAGE_PREFIX}${runId}`,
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
    const run = this.openRun(row, session);
    run.onEvent = sendOpts.onEvent;
    run.sending = true;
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
    } catch (err) {
      // An error can come after the message was written, and then the agent will answer it.
      const state = await this.opts.host
        .messageState(this.opts.agentGroupId, sessionId, row.message_id)
        .catch(() => "unknown" as const);
      if (state === "unknown") {
        // Nothing came of it, and nothing is on record: the gateway looks for a run by its reason
        // before it sends a message again, and would take a failed one for the message's run.
        this.live.delete(runId);
        this.db.prepare(`DELETE FROM runs WHERE id = ?`).run(runId);
        throw err;
      }
      this.opts.log(
        "warn",
        `nanoclaw-runs: run ${runId} was sent with an error: ${errorText(err)}`,
      );
    } finally {
      run.sending = false;
    }
    // The message is in the session now. A container that does not start is NanoClaw's to start
    // again (its sweep), and the run then runs: to fail it here would have it asked twice.
    // Nor is it waited for: the run is there already, and its start can take a while.
    void this.track(
      this.opts.host
        .wake(this.opts.agentGroupId, sessionId)
        .catch((err: unknown) =>
          this.opts.log("warn", `nanoclaw-runs: waking ${sessionId} failed: ${errorText(err)}`),
        ),
    );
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

  private tick(): void {
    for (const run of this.live.values()) {
      if (run.checking || run.sending || run.cancelling) continue;
      run.checking = this.track(
        this.check(run).then(
          () => {
            run.failedChecks = 0;
          },
          (err: unknown) => {
            run.failedChecks += 1;
            // Said at the 1st, 2nd, 4th, 8th … failure in a row.
            if (Number.isInteger(Math.log2(run.failedChecks))) {
              this.opts.log(
                "warn",
                `nanoclaw-runs: checking run ${run.row.id} failed (${run.failedChecks} in a row): ${errorText(err)}`,
              );
            }
          },
        ),
      ).finally(() => {
        run.checking = undefined;
      });
    }
    void this.track(this.outbox.flush());
    if (Date.now() - this.prunedAt >= PRUNE_EVERY_MS) this.prune();
  }

  private prune(): void {
    this.prunedAt = Date.now();
    const before = this.prunedAt - KEEP_RUNS_MS;
    this.db.prepare(`DELETE FROM replies WHERE created_at < ?`).run(before);
    this.db
      .prepare(`DELETE FROM runs WHERE finished_at IS NOT NULL AND finished_at < ?`)
      .run(before);
    this.outbox.prune();
  }

  /** A run nobody stopped or ended while something was waited for. */
  private isOpen(run: LiveRun): boolean {
    return !this.stopped && !run.cancelling && this.live.get(run.row.id) === run;
  }

  private async check(run: LiveRun): Promise<void> {
    const { host, agentGroupId } = this.opts;
    const { session_id: sessionId, message_id: messageId } = run.row;
    const state = await host.messageState(agentGroupId, sessionId, messageId);
    if (!this.isOpen(run)) return;
    if (state !== "unknown") run.unknownSince = undefined;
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
    if (state === "pending" || state === "processing") {
      // NanoClaw takes a message up again whose container died.
      run.doneSeenAt = undefined;
      if (Date.now() - run.row.created_at < MAX_RUN_MS) return;
      await host.cancelMessage(agentGroupId, sessionId, messageId);
      if (!this.isOpen(run)) return;
      await this.end(run, { error: "The run had not finished after 20 hours", code: "timeout" });
      return;
    }
    if (state === "unknown") {
      run.unknownSince ??= Date.now();
      if (Date.now() - run.unknownSince < this.unknownGraceMs) return;
      await this.end(run, { error: "NanoClaw no longer has the message", code: "session_gone" });
      return;
    }

    run.doneSeenAt ??= Date.now();
    const lastSign = Math.max(run.doneSeenAt, run.lastReplyAt ?? 0);
    const undelivered = await host.undeliveredCount(agentGroupId, sessionId);
    if (!this.isOpen(run)) return;
    if (undelivered > 0 && Date.now() < lastSign + this.deliveryWaitMs) return;
    if (Date.now() < lastSign + this.settleMs) return;
    if (state === "completed" && !run.spoke && Date.now() < run.doneSeenAt + this.silentCapMs) {
      const activeAt = await host.lastActivity(agentGroupId, sessionId);
      if (!this.isOpen(run)) return;
      if (activeAt !== null && Date.now() < activeAt + this.quietMs) return;
    }
    await this.end(run, state === "failed" ? { error: "", code: "run_failed" } : undefined);
  }

  /**
   * The run's answer: what the agent said in its conversation. NO_REPLY when it said so, or
   * answered in another place. Empty when it said nothing at all.
   */
  private finalText(run: LiveRun): string {
    const texts = run.replies
      .map((reply) => reply.text.trim())
      .filter((text) => text && text !== NO_REPLY);
    return texts.length > 0 ? texts.join("\n\n") : run.spoke || run.acted ? NO_REPLY : "";
  }

  /** A tool of the agent's posted in Slack for this run, or handed its task to someone else. */
  noteActed(runId: string): void {
    const run = this.live.get(runId);
    if (!run || run.acted || this.stopped) return;
    run.acted = true;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO replies(delivery_id, run_id, text, elsewhere, created_at) VALUES (?, ?, '', 1, ?)`,
      )
      .run(`tool:${runId}`, runId, Date.now());
  }

  private async end(run: LiveRun, failed?: { error: string; code: string }): Promise<void> {
    const text = this.finalText(run);
    if (!failed && !run.failureNotice) {
      this.settle(run, "succeeded", text, "", "");
      this.emit(run, "done", text || null, { status: "succeeded" });
      return;
    }
    const explained = await this.opts
      .explainFailure?.({
        platformId: run.session.platform_id,
        threadId: run.session.thread_id,
        startedAt: run.row.created_at,
      })
      .catch(() => undefined);
    // Stopped by the owner while the reason was looked up: that is how it ends then.
    if (!this.isOpen(run)) return;
    const error = explained || run.failureNotice || failed?.error || "The agent's run failed.";
    const errorCode = PROVIDER_LIMIT.test(error)
      ? "provider_quota"
      : run.failureNotice
        ? "agent_error"
        : (failed?.code ?? "run_failed");
    // What the agent had said before it failed was sent, and is posted: a failed run has no answer
    // for the gateway to post it in.
    if (text && text !== NO_REPLY) {
      this.outbox.add({
        id: `run:${run.row.id}`,
        platformId: run.session.platform_id,
        threadId: run.session.thread_id,
        text,
      });
    }
    this.settle(run, "failed", "", error, errorCode);
    this.emit(run, "error", error, { status: "failed", error, errorCode });
    this.opts.onFailed?.({ runId: run.row.id, error, errorCode });
  }

  /** Record how a run ended. */
  private settle(
    run: LiveRun,
    status: string,
    finalText: string,
    error: string,
    errorCode: string,
  ): void {
    this.finishRow(run.row.id, status, finalText, error, errorCode);
    this.live.delete(run.row.id);
  }

  private async deliver(
    platformId: string,
    threadId: string | null,
    message: {
      kind: string;
      content: unknown;
      files?: { filename: string; data: Buffer }[];
      deliveryId?: string;
    },
  ): Promise<string> {
    // NanoClaw keeps what is refused here, and the next process is offered it again.
    if (this.stopped) throw new Error("leon is stopping");
    const id = message.deliveryId ?? `leon-${randomUUID()}`;
    const under = this.delivering.get(id);
    if (under) return under;
    const delivery = this.track(this.take(id, platformId, threadId, message)).finally(() =>
      this.delivering.delete(id),
    );
    this.delivering.set(id, delivery);
    return delivery;
  }

  private async take(
    id: string,
    platformId: string,
    threadId: string | null,
    message: { content: unknown; files?: { filename: string; data: Buffer }[] },
  ): Promise<string> {
    const content = readOutbound(message.content);
    if (content.unsupported) {
      // NanoClaw answers the tool call that sent it with the failure, so the agent is not left
      // waiting for an answer nobody can give.
      throw new Error(`This channel has no ${content.unsupported}: ask in a plain message instead`);
    }
    const { runId, run } = await this.runAnswered(id, platformId, threadId);
    const reply = { id, platformId, threadId, ...content };
    this.takeText(reply, runId, run);
    // After the text, which is safe by now however the files fare.
    if (message.files?.length) {
      const missed = await this.shareFiles({ platformId, threadId, files: message.files });
      if (missed.length > 0) {
        const names = missed.map((file) => `${file.filename} (${file.reason})`).join(", ");
        this.takeText(
          {
            ...reply,
            id: `${id}#files`,
            text: `I couldn't attach ${names}.`,
            failureNotice: false,
            edits: undefined,
          },
          runId,
          run && this.live.get(run.row.id),
        );
      } else if (run) {
        run.spoke = true;
        run.lastReplyAt = Date.now();
      }
    }
    return id;
  }

  private async shareFiles(files: DeliveredFiles): Promise<{ filename: string; reason: string }[]> {
    if (!this.opts.onFiles) return [];
    try {
      return await this.opts.onFiles(files);
    } catch (err) {
      return files.files.map(({ filename }) => ({ filename, reason: errorText(err) }));
    }
  }

  /** Give a message to the run it answers, or to the outbox when that run cannot have it. */
  private takeText(
    reply: {
      id: string;
      platformId: string;
      threadId: string | null;
      text: string;
      failureNotice: boolean;
      edits?: string;
    },
    runId: string | null,
    run: LiveRun | undefined,
  ): void {
    if (!reply.text.trim() && !reply.failureNotice) return;
    const session = run?.session ?? (runId ? this.sessionOfRun(runId) : undefined);
    const here =
      session !== undefined &&
      session.platform_id === reply.platformId &&
      (reply.threadId === null || reply.threadId === session.thread_id);
    if (runId && run) {
      if (here && reply.edits) {
        const edited = run.replies.find((earlier) => earlier.id === reply.edits);
        if (edited) {
          edited.text = reply.text;
          run.lastReplyAt = Date.now();
          this.db
            .prepare(`UPDATE replies SET text = ? WHERE delivery_id = ?`)
            .run(reply.text, edited.id);
          return;
        }
      }
      const text = reply.text.trim() ? reply.text : "The agent's run failed.";
      const taken = this.db
        .prepare(
          `INSERT OR IGNORE INTO replies(delivery_id, run_id, text, failure_notice, elsewhere, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(reply.id, runId, text, reply.failureNotice ? 1 : 0, here ? 0 : 1, Date.now());
      run.spoke = true;
      run.lastReplyAt = Date.now();
      if (here) {
        // Offered again after a restart: the run has it already.
        if (taken.changes === 0) return;
        if (reply.failureNotice) run.failureNotice = text;
        else {
          run.replies.push({ id: reply.id, text });
          this.emit(run, "chunk", text);
        }
        return;
      }
    } else if (runId && here) {
      const ended = this.runRow(runId);
      // Already in the answer the gateway has, when NanoClaw was not told in time.
      if (this.db.prepare(`SELECT 1 FROM replies WHERE delivery_id = ?`).get(reply.id)) return;
      if (ended?.status === "cancelled" || (ended?.status === "failed" && reply.failureNotice)) {
        this.opts.log(
          "info",
          `nanoclaw-runs: a late reply of run ${runId}, which ended ${ended.status}, is not posted`,
        );
        return;
      }
    }
    this.outbox.add(reply);
  }

  private runRow(runId: string): RunRow | undefined {
    return this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId) as RunRow | undefined;
  }

  private sessionOfRun(runId: string): SessionRow | undefined {
    const row = this.runRow(runId);
    return row && this.sessionById(row.session_id);
  }

  /**
   * The run a delivery answers, open or ended. NanoClaw keeps the message each reply answers. One
   * without (a tool wrote it before the turn was known) is of the open run of its session, and
   * one whose session is not known either, of the open run of exactly this conversation.
   */
  private async runAnswered(
    id: string,
    platformId: string,
    threadId: string | null,
  ): Promise<{ runId: string | null; run?: LiveRun }> {
    const target = await this.opts.host
      .replyTarget(this.opts.agentGroupId, id)
      .catch((err: unknown) => {
        this.opts.log("warn", `nanoclaw-runs: what ${id} answers is not known: ${errorText(err)}`);
        return null;
      });
    if (this.stopped) throw new Error("leon is stopping");
    if (target?.messageId) {
      // A message of this layer is named after its run. Any other is a task's.
      const row = target.messageId.startsWith(MESSAGE_PREFIX)
        ? this.runRow(target.messageId.slice(MESSAGE_PREFIX.length))
        : undefined;
      return { runId: row?.id ?? null, run: row && this.live.get(row.id) };
    }
    const run = this.newestOpen((open) =>
      target
        ? open.row.session_id === target.sessionId
        : open.session.platform_id === platformId && open.session.thread_id === threadId,
    );
    return { runId: run?.row.id ?? null, run };
  }

  private newestOpen(matches: (run: LiveRun) => boolean): LiveRun | undefined {
    let found: LiveRun | undefined;
    for (const run of this.live.values()) {
      if (matches(run) && (!found || run.row.created_at >= found.row.created_at)) found = run;
    }
    return found;
  }

  /** The run that is running in a session now, for tool calls made from it. */
  currentRun(sessionId: string): string {
    return this.newestOpen((run) => run.row.session_id === sessionId)?.row.id ?? "";
  }

  /** Messages Slack has yet to take, for status. */
  waitingPosts(): number {
    return this.stopped ? 0 : this.outbox.waiting();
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
    const row = this.runRow(runId);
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
    run.cancelling ??= this.track(this.cancel(run)).finally(() => {
      run.cancelling = undefined;
    });
    return run.cancelling;
  }

  /** Undefined when NanoClaw could not be asked: the run goes on, and can be stopped again. */
  private async cancel(run: LiveRun): Promise<RunInfo | null | undefined> {
    const { host, agentGroupId } = this.opts;
    const { id: runId, session_id: sessionId, message_id: messageId } = run.row;
    try {
      // One that has its answer already, and is only held open for more, keeps it.
      if (run.replies.length > 0 && !run.failureNotice) {
        const state = await host.messageState(agentGroupId, sessionId, messageId);
        if (state === "completed" && (await host.undeliveredCount(agentGroupId, sessionId)) === 0) {
          const text = this.finalText(run);
          this.settle(run, "succeeded", text, "", "");
          this.emit(run, "done", text || null, { status: "succeeded" });
          return this.getRun(runId);
        }
      }
      await host.cancelMessage(agentGroupId, sessionId, messageId);
    } catch (err) {
      this.opts.log("warn", `nanoclaw-runs: stopping run ${runId} failed: ${errorText(err)}`);
      return undefined;
    }
    this.settle(run, "cancelled", "", "stopped", "cancelled");
    this.emit(run, "error", "Run cancelled", {
      status: "cancelled",
      error: "stopped",
      errorCode: "cancelled",
    });
    return this.getRun(runId);
  }
}
