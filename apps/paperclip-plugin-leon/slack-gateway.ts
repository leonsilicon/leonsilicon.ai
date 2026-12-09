import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import {
  autolinear,
  paperclip22muse,
  slackAlwaysReact,
  slackAsLeonGuard,
  slackAutoJoin,
  slackFlatReplies,
} from "@-/ai.leonsilicon.configs.leon-policies";
import { attributedReply, CodexRelay, extractThreadReply, isCodexPost } from "#agent-threads";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID, TOOL_NAMES } from "#constants";
import { PaperclipApi } from "#paperclip-api";
import {
  CATCH_UP,
  findMissedMessages,
  lasting,
  type MissedMessage,
  missedNotice,
  tsMs,
} from "#slack-catch-up";
import {
  markdownToSlack,
  SlackFileShareUnconfirmedError,
  SlackSocketModeClient,
  SlackWebClient,
  splitSlackMrkdwn,
  type SlackFileShare,
  type SocketEnvelope,
} from "#slack-client";
import {
  classifyTurnFailure,
  failedNotice,
  FOLLOW_WINDOW_SECONDS,
  HOST_DISPOSED_MESSAGE,
  providerLimitHint,
  queuedNotice,
  RESEND_WINDOW_SECONDS,
  resendDelaySeconds,
  TurnRunError,
  waitingNotice,
  type TurnFailure,
} from "#turn-failures";

export interface SlackTurnContext {
  platform: "slack";
  user_id: string;
  scope_id: string;
  chat_id: string;
  channel_name: string;
  thread_id?: string;
  message_id: string;
  is_dm: boolean;
  is_issue_channel: boolean;
  is_agent_report: boolean;
  task_progress_ts?: string;
  is_top_level_follow_up?: boolean;
}

export interface SlackGatewayHooks {
  onMuseThreadReply?: (
    event: Record<string, unknown>,
    team: string,
    channel: string,
    root: string,
    ts: string,
    actor: string,
    text: string,
  ) => boolean;
  onOrcaThreadReply?: (
    event: Record<string, unknown>,
    team: string,
    channel: string,
    root: string,
    ts: string,
    actor: string,
    text: string,
  ) => boolean;
  onOrcaCommand?: (params: {
    team: string;
    channel: string;
    threadTs: string;
    messageTs: string;
    actor: string;
    rawArgs: string;
  }) => Promise<string | null>;
  onPeerReportEdit?: (channel: string, event: Record<string, unknown>) => Promise<void>;
  onStartTaskThread?: (turn: SlackTurnContext) => Promise<{
    progressTs?: string;
    needsPlan?: boolean;
    followUp?: boolean;
    taskThread?: boolean;
    existingHandoff?: {
      id: string;
      channel: string;
      root: string | null;
      actor: string;
      request: string;
    };
  }>;
  onTaskTurnFinished?: (
    turn: SlackTurnContext,
    finalText: string,
  ) => Promise<{ handled: boolean; postedTs?: string }>;
  /**
   * Show a notice on the Task Progress card while it has no answer, or clear it with null.
   * Resolves to whether the card is showing the notice.
   */
  onTaskTurnNotice?: (turn: SlackTurnContext, notice: string | null) => Promise<boolean>;
}

/** Timings the gateway runs on. Tests shorten them. */
export interface SlackGatewayTiming {
  /** How often an in-flight run is checked over Paperclip's REST API. */
  runPollMs: number;
  /** How long a stored terminal result waits for the run's own final event. */
  runEventGraceMs: number;
  /** How long a turn holds its conversation before the run is followed in the background. */
  inTurnCapMs: number;
  /** Without the REST API, how long a run may stay silent before its outcome counts as lost. */
  silentRunMs: number;
  /** How often queued and followed turns are checked. */
  followTickMs: number;
  /** How long after a run ends Paperclip may still create its retry. */
  retryAppearsWithinMs: number;
  /** How often the plugin host is probed, after the probes at startup. */
  hostProbeMs: number;
  /** When the plugin host is probed after startup. */
  startupProbesMs: number[];
  /** The least time between two "waiting" messages in one conversation. */
  waitingNoticeGapMs: number;
  /** How often a run being stopped for a redirect is checked until it has stopped. */
  redirectCheckMs: number;
}

const DEFAULT_TIMING: SlackGatewayTiming = {
  runPollMs: 10_000,
  runEventGraceMs: 3_000,
  inTurnCapMs: 45 * 60_000,
  silentRunMs: 30 * 60_000,
  followTickMs: 10_000,
  retryAppearsWithinMs: 45_000,
  // Host services are disposed when a worker is bounced, which the startup probes catch. The
  // later ones are a backstop, and each leaves an error line in Paperclip's log, so they are rare.
  hostProbeMs: 5 * 60_000,
  // Paperclip disposes a bounced worker's host services just after the worker starts.
  startupProbesMs: [3_000, 15_000],
  waitingNoticeGapMs: 30 * 60_000,
  redirectCheckMs: 1_000,
};

/** Everything a Slack turn needs to run, and to deliver its reply after a restart. */
interface SlackTurnRequest {
  convKey: string;
  turnContext: SlackTurnContext;
  fileReplyThread?: SlackReplyThread;
  event: Record<string, unknown>;
  initialFiles: unknown[];
  autolinearPrefix: string;
  replyFlat: boolean;
  reportRoute: string;
  trackReaction: boolean;
  /**
   * The owner's earlier messages in this conversation, oldest first, that waited while a turn
   * ran. This turn answers them together with its own message, in one reply.
   */
  earlier?: EarlierMessage[];
  /**
   * The received messages this turn answers, by their keys in `unsettled_messages`. They are
   * settled once the turn is on record. Not kept in a stored turn.
   */
  unsettled?: string[];
  /**
   * The keys the messages this turn answers were received under (`seen_messages`), which differ
   * from their channel and ts here when AutoLinear moved them. Held again after a redirect.
   */
  received?: string[];
  /** Its run was stopped because the owner sent a newer message, which takes it over. */
  interrupted?: boolean;
}

/** A message that waited for a turn and is answered by the turn of a later one. */
interface EarlierMessage {
  ts: string;
  text: string;
  trackReaction: boolean;
  /** A turn was answering it when the owner's newer message stopped that turn's run. */
  interrupted?: boolean;
}

/** The run a conversation's turn is waiting on. */
interface RunningTurn {
  runId: string;
  request: SlackTurnRequest;
  /** Stop the run so the owner's newer message takes over. False when Paperclip did not stop it. */
  redirect(): Promise<boolean>;
}

/** How the run a turn started has ended, as far as the turn itself waits for it. */
type RunResult =
  | { kind: "succeeded"; finalText: string }
  | { kind: "ended"; status: string; error: string; errorCode: string }
  // Still running when the turn stopped holding its conversation.
  | { kind: "detached" }
  // Stopped for the owner's newer message, whose turn answers this one's messages as well.
  | { kind: "redirected" };

interface TurnRow {
  turn_id: string;
  conv_key: string;
  channel: string;
  ts: string;
  started_at: number;
  status: string;
  run_id: string | null;
  payload: string | null;
  attempts: number;
  noticed: number;
  failure_kind: string | null;
  last_error: string | null;
}

/** `active_turns.noticed` bits: what the owner has been shown about a turn that isn't done. */
const NOTICED_REACTION = 1;
const NOTICED_MESSAGE = 2;
const NOTICED_CARD = 4;

/** A session ID no plugin session has. Sending to it tests the plugin host without waking an agent. */
const HOST_PROBE_SESSION_ID = "00000000-0000-4000-8000-000000000000";

const TURN_COLUMNS =
  "turn_id, conv_key, channel, ts, started_at, status, run_id, payload, attempts, noticed, failure_kind, last_error";

interface AutoJoinState {
  members: Record<string, string[]>;
  left: Record<string, string[]>;
}

interface SlackReplyThread {
  channel: string;
  threadTs: string;
}

interface ActiveSlackTurn {
  context: SlackTurnContext;
  fileReplyThread?: SlackReplyThread;
  fileShares: Map<string, Promise<SlackFileShare>>;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseTurnRequest(payload: string | null): SlackTurnRequest | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as Partial<SlackTurnRequest>;
    if (!parsed.convKey || !parsed.turnContext?.chat_id || !parsed.turnContext.message_id) {
      return null;
    }
    const earlier = (Array.isArray(parsed.earlier) ? parsed.earlier : [])
      .filter((message) => typeof message?.ts === "string" && typeof message.text === "string")
      .map((message) => ({
        ts: message.ts,
        text: message.text,
        trackReaction: Boolean(message.trackReaction),
        ...(message.interrupted === true && { interrupted: true }),
      }));
    return {
      convKey: parsed.convKey,
      turnContext: parsed.turnContext,
      fileReplyThread: parsed.fileReplyThread,
      event: parsed.event ?? {},
      initialFiles: Array.isArray(parsed.initialFiles) ? parsed.initialFiles : [],
      autolinearPrefix: parsed.autolinearPrefix ?? "",
      replyFlat: Boolean(parsed.replyFlat),
      reportRoute: parsed.reportRoute ?? "existing",
      trackReaction: Boolean(parsed.trackReaction),
      ...(earlier.length > 0 && { earlier }),
      ...(parsed.interrupted === true && { interrupted: true }),
      ...(Array.isArray(parsed.received) && {
        received: parsed.received.filter((key): key is string => typeof key === "string"),
      }),
    };
  } catch {
    return null;
  }
}

/** A Slack message's own text. */
function messageText(event: Record<string, unknown>): string {
  return typeof event.text === "string" ? event.text.trim() : "";
}

/**
 * One turn for messages that waited in the same conversation, oldest first: the turn of the
 * newest, which also carries the others' text, files and reactions.
 */
function joinTurns(waited: SlackTurnRequest[]): SlackTurnRequest {
  const ordered = waited.toSorted((a, b) =>
    a.turnContext.message_id.localeCompare(b.turnContext.message_id, "en", { numeric: true }),
  );
  const newest = ordered.at(-1);
  if (!newest) throw new Error("joinTurns needs at least one turn");
  if (ordered.length === 1) return newest;
  const earlier = ordered.slice(0, -1).flatMap((request) => [
    ...(request.earlier ?? []),
    {
      ts: request.turnContext.message_id,
      text: messageText(request.event),
      trackReaction: request.trackReaction,
      ...(request.interrupted && { interrupted: true }),
    },
  ]);
  const joined: SlackTurnRequest = {
    ...newest,
    initialFiles: ordered.flatMap((request) => request.initialFiles),
    autolinearPrefix: [...new Set(ordered.map((request) => request.autolinearPrefix))]
      .filter(Boolean)
      .join("\n\n"),
    earlier,
    unsettled: ordered.flatMap((request) => request.unsettled ?? []),
    received: ordered.flatMap((request) => request.received ?? []),
  };
  // What was interrupted is now among `earlier`.
  delete joined.interrupted;
  return joined;
}

/** What a turn says to the agent: its message, or each message it answers, oldest first. */
function turnText(request: SlackTurnRequest): string {
  const own = messageText(request.event);
  const earlier = request.earlier ?? [];
  if (!earlier.length) return own;
  const all = [...earlier, { ts: request.turnContext.message_id, text: own, interrupted: false }];
  return all
    .map(
      (message, i) =>
        `Message ${i + 1} of ${all.length} (ts=${message.ts}${message.interrupted ? "; you were answering it when a newer message stopped you" : ""}):\n${message.text || "(empty message)"}`,
    )
    .join("\n\n");
}

/** What the agent is told about a turn that answers several messages. */
function joinedTurnNote(request: SlackTurnRequest): string | null {
  const earlier = request.earlier ?? [];
  if (!earlier.length) {
    return request.interrupted
      ? "Your earlier run on this message was stopped before it replied. Some of what it did, such as tool calls and changes in other apps, may already have happened: check before repeating anything."
      : null;
  }
  const count = earlier.length + 1;
  const answer =
    "Answer them together in one reply. Where a later message changes or replaces an earlier one, follow the later one.";
  if (!earlier.some((message) => message.interrupted)) {
    return `These ${count} messages arrived while you were still answering an earlier one, and none of them has a reply yet. ${answer}`;
  }
  return `Your run on the messages marked below was stopped because the owner sent a newer message, so none of these ${count} messages has a reply yet. Some of what that run did, such as tool calls and changes in other apps, may already have happened: check before repeating anything. ${answer}`;
}

const UNSEEN_KEEP_MS = 120_000;
const MAX_SLACK_IMAGE_BYTES = 20 * 1024 * 1024;
const FILE_SHARE_WAIT_MS = 5_000; // Keep the first response inside the Tool Gateway timeout.
const LOST_TURN_NOTE =
  "[Notice: The previous Slack turn in this conversation was interrupted by a gateway restart. " +
  "Some of its tool calls or external side effects may already have happened. Check what was done " +
  "before repeating any action.]";

export class SlackGateway {
  readonly slack: SlackWebClient;
  readonly inviterSlack: SlackWebClient | null;
  readonly codexRelay: CodexRelay | null;
  private readonly ctx: PluginContext;
  private readonly config: LeonPluginConfig;
  private readonly hooks: SlackGatewayHooks;
  private readonly db: DatabaseSync;
  private readonly socket: SlackSocketModeClient | null;
  private readonly recentInbound = new Map<string, number>();
  private readonly processedTs = new Set<string>();
  private readonly activeTurnsByRun = new Map<string, ActiveSlackTurn>();
  private readonly activeTurnChats = new Map<string, number>();
  private readonly conversationChains = new Map<string, Promise<void>>();
  /** Messages waiting for their conversation's turn, in the order they arrived. */
  private readonly waitingTurns = new Map<string, SlackTurnRequest[]>();
  /** The run each conversation's turn waits on, while that turn holds the conversation. */
  private readonly runningTurns = new Map<string, RunningTurn>();
  private readonly autoJoinStatePath: string;
  private autoJoinState: AutoJoinState = { members: {}, left: {} };
  private autoJoinTimer: ReturnType<typeof setInterval> | null = null;
  private turnsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private mostRecentTurn: SlackTurnContext | undefined;
  private settledLostTurnsCount = 0;
  private forgottenAtBootCount = 0;
  private readonly api: PaperclipApi;
  private readonly timing: SlackGatewayTiming;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private followTimer: ReturnType<typeof setInterval> | null = null;
  private hostProbeTimer: ReturnType<typeof setInterval> | null = null;
  private followBusy = false;
  private stopped = false;
  private closed = false;
  /** Ends each wait for a run that is still in flight. */
  private readonly runWaits = new Set<(reason: Error) => void>();
  /** Whether Paperclip accepts messages from this worker. A bounced worker can be left unable to. */
  private hostState: "unknown" | "ok" | "disposed" = "unknown";
  private hostCheckedAt = 0;
  private selfReloadRequestedAt = 0;
  private lastTurn: { at: number; ok: boolean; kind?: string } | null = null;
  private consecutiveFailures = 0;
  private readonly lastWaitingNoticeAt = new Map<string, number>();
  private readonly startedAt = Date.now();
  private catchUpTimer: ReturnType<typeof setInterval> | null = null;
  private catchUpBusy = false;
  /** The missed messages being handled, each until its turn ends. */
  private readonly catchUpHandling = new Set<Promise<void>>();
  private lastCatchUp: Record<string, unknown> | null = null;

  constructor(opts: {
    ctx: PluginContext;
    config: LeonPluginConfig;
    hooks: SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
  }) {
    this.ctx = opts.ctx;
    this.config = opts.config;
    this.hooks = opts.hooks;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.api = new PaperclipApi({
      baseUrl: opts.config.paperclipApiUrl,
      apiKey: opts.config.paperclipApiKey,
    });
    this.slack = new SlackWebClient(opts.config.slackBotToken);
    this.inviterSlack = opts.config.slackAutoJoinUserToken
      ? new SlackWebClient(opts.config.slackAutoJoinUserToken)
      : null;

    mkdirSync(opts.config.dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(opts.config.dataDir, "slack-gateway.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS slack_sessions (
        conv_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS active_turns (
        turn_id TEXT PRIMARY KEY,
        conv_key TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_recovery_notes (
        conv_key TEXT PRIMARY KEY,
        settled_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen_messages (
        message_key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS unsettled_messages (
        message_key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gateway_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // A turn outlives the worker that started it: its request is kept so it can be sent again, and
    // its run so the reply can still be delivered.
    const turnColumns = new Set(
      (this.db.prepare("PRAGMA table_info(active_turns)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    for (const [name, definition] of [
      ["run_id", "TEXT"],
      ["payload", "TEXT"],
      ["attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["next_check_at", "INTEGER"],
      ["noticed", "INTEGER NOT NULL DEFAULT 0"],
      ["failure_kind", "TEXT"],
      ["last_error", "TEXT"],
      ["updated_at", "INTEGER"],
    ] as const) {
      if (!turnColumns.has(name)) {
        this.db.exec(`ALTER TABLE active_turns ADD COLUMN ${name} ${definition}`);
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS active_turns_status ON active_turns(status)");

    const autoJoinDir = path.join(opts.config.dataDir, "slack-auto-join");
    mkdirSync(autoJoinDir, { recursive: true, mode: 0o700 });
    this.autoJoinStatePath = path.join(autoJoinDir, "state.json");
    this.loadAutoJoinState();

    this.codexRelay =
      !opts.config.beeperRemote && !this.isDisabled("agent_threads")
        ? new CodexRelay({
            dataDir: opts.config.dataDir,
            beeperBin: opts.config.beeperBin,
            beeperHome: opts.config.beeperHome,
            log: (level, msg) => this.log(level, msg),
          })
        : null;

    if (
      opts.config.slackSocketModeEnabled &&
      opts.config.slackBotToken &&
      opts.config.slackAppToken
    ) {
      this.socket = new SlackSocketModeClient({
        appToken: opts.config.slackAppToken,
        onEnvelope: (env) => this.handleEnvelope(env),
        // Slack sends again what it sent during a short gap. Reading the history just after that
        // finds the rest.
        onConnected: () => this.later(3_000, () => void this.catchUp({ urgent: true })),
        log: (level, msg) => this.log(level, msg),
      });
    } else {
      this.socket = null;
    }
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    this.ctx.logger[level](msg);
  }

  isDisabled(feature: string): boolean {
    return this.config.disabledFeatures.has(feature.replaceAll("-", "_"));
  }

  status(): Record<string, unknown> {
    const count = (status: string): number =>
      this.stopped
        ? 0
        : (
            this.db
              .prepare("SELECT COUNT(*) AS n FROM active_turns WHERE status = ?")
              .get(status) as { n: number }
          ).n;
    const iso = (at: number): string | null => (at ? new Date(at).toISOString() : null);
    const problems: string[] = [];
    if (this.hostState === "disposed") {
      problems.push("Paperclip no longer accepts messages from this worker; reload the plugin");
    }
    const socketDownMs = this.socket?.disconnectedSince
      ? Date.now() - this.socket.disconnectedSince
      : 0;
    if (socketDownMs > 90_000) {
      problems.push(
        `Slack Socket Mode has been disconnected for ${Math.round(socketDownMs / 1000)}s`,
      );
    }
    return {
      healthy: problems.length === 0,
      problems,
      slackConfigured: Boolean(this.config.slackBotToken),
      socketModeEnabled: this.config.slackSocketModeEnabled,
      socketConnected: this.socket?.connected ?? false,
      socketConnectedAt: iso(this.socket?.connectedAt ?? 0),
      socketReconnects: this.socket?.reconnects ?? 0,
      lastSlackEventAt: iso(this.socket?.lastEnvelopeAt ?? 0),
      hostState: this.hostState,
      hostCheckedAt: iso(this.hostCheckedAt),
      selfReloadRequestedAt: iso(this.selfReloadRequestedAt),
      paperclipApiConfigured: this.api.available(),
      startedAt: iso(this.startedAt),
      activeTurns: this.activeTurnsByRun.size,
      queuedTurns: count("queued"),
      followedTurns: count("following"),
      lastTurn: this.lastTurn && { ...this.lastTurn, at: iso(this.lastTurn.at) },
      lastCatchUp: this.lastCatchUp,
      consecutiveFailures: this.consecutiveFailures,
      providerLimit: this.getState("provider_limit"),
      settledLostTurnsAtBoot: this.settledLostTurnsCount,
      unsettledMessagesAtBoot: this.forgottenAtBootCount,
      codexRelayRunning: Boolean(this.codexRelay),
    };
  }

  getActiveSlackTurn(runId?: string, useMostRecent = true): SlackTurnContext | undefined {
    return (
      (runId ? this.activeTurnsByRun.get(runId)?.context : undefined) ??
      (useMostRecent ? this.mostRecentTurn : undefined)
    );
  }

  async shareReplyFile(
    runId: string,
    request: { key: string; read: () => Promise<{ filename: string; bytes: Buffer<ArrayBuffer> }> },
  ) {
    const turn = this.activeTurnsByRun.get(runId);
    const thread = turn?.fileReplyThread;
    if (!thread) throw new Error("File sharing requires an active Slack request from the owner");

    let share = turn.fileShares.get(request.key);
    if (!share) {
      share = request.read().then((file) => {
        if (this.activeTurnsByRun.get(runId) !== turn)
          throw new Error("The Slack request ended before the file could be shared");
        return this.slack.uploadThreadFile(thread.channel, thread.threadTs, file);
      });
      turn.fileShares.set(request.key, share);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        share,
        new Promise<{ status: "pending"; note: string }>((resolve) => {
          timer = setTimeout(() => {
            resolve({
              status: "pending",
              note: `Call ${TOOL_NAMES.gmailAttachToSlack} again with the same arguments to check delivery.`,
            });
          }, FILE_SHARE_WAIT_MS);
        }),
      ]);
    } catch (err) {
      if (
        !(err instanceof SlackFileShareUnconfirmedError) &&
        turn.fileShares.get(request.key) === share
      )
        turn.fileShares.delete(request.key);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  start(): void {
    this.stopped = false;
    // slack_lost_turns: pick up the turns a previous worker left unfinished
    if (!this.isDisabled("slack_lost_turns")) {
      this.settleTurnsAtBoot();
      this.forgetUnsettledMessages();
    }
    this.db.prepare("DELETE FROM seen_messages WHERE seen_at < ?").run(nowSeconds() - 14 * 86_400);
    // A new worker has a fresh plugin host, so queued messages need not wait out their backoff.
    this.db
      .prepare("UPDATE active_turns SET next_check_at = ? WHERE status = 'queued'")
      .run(nowSeconds());
    this.codexRelay?.start();

    if (this.socket) {
      this.socket.start();
      this.catchUpTimer = setInterval(() => void this.catchUp(), CATCH_UP.everyMs);
      this.catchUpTimer.unref?.();
    } else {
      this.log(
        "info",
        "slack-gateway: Socket Mode disabled (slackSocketModeEnabled=false); tools & HTTP APIs ready",
      );
    }

    this.followTimer = setInterval(() => void this.followDueTurns(), this.timing.followTickMs);
    this.followTimer.unref?.();
    this.later(1_000, () => void this.followDueTurns());

    if (this.config.companyId) {
      for (const delayMs of this.timing.startupProbesMs) {
        this.later(delayMs, () => void this.probeHost());
      }
      this.hostProbeTimer = setInterval(() => void this.probeHost(), this.timing.hostProbeMs);
      this.hostProbeTimer.unref?.();
    }

    if (
      this.config.slackSocketModeEnabled &&
      this.config.slackBotToken &&
      !this.isDisabled("slack_auto_join")
    ) {
      void this.sweepAutoJoin();
      this.autoJoinTimer = setInterval(
        () => void this.sweepAutoJoin(),
        this.config.slackAutoJoinIntervalSec * 1000,
      );
    }

    if (this.config.autolinearToken && !this.isDisabled("paperclip22muse")) {
      this.turnsHeartbeatTimer = setInterval(() => void this.reportActiveTurns(), 60_000);
    }
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopped = true;
    for (const abort of this.runWaits) abort(new Error("Slack gateway stopped"));
    this.runWaits.clear();
    this.socket?.stop();
    this.codexRelay?.stop();
    if (this.autoJoinTimer) clearInterval(this.autoJoinTimer);
    if (this.turnsHeartbeatTimer) clearInterval(this.turnsHeartbeatTimer);
    if (this.followTimer) clearInterval(this.followTimer);
    if (this.hostProbeTimer) clearInterval(this.hostProbeTimer);
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    // Turns still running stay recorded as such; the next worker picks them up.
    this.db.close();
  }

  /** Resolves once the turns started so far have finished. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.catchUpHandling);
    await Promise.allSettled(this.conversationChains.values());
  }

  private later(delayMs: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) run();
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private getTurn(turnId: string): TurnRow | undefined {
    if (this.stopped) return undefined;
    return this.db
      .prepare(`SELECT ${TURN_COLUMNS} FROM active_turns WHERE turn_id = ?`)
      .get(turnId) as TurnRow | undefined;
  }

  private setTurn(turnId: string, fields: Record<string, string | number | null>): void {
    if (this.stopped) return;
    const names = Object.keys(fields);
    this.db
      .prepare(
        `UPDATE active_turns SET ${names.map((name) => `${name} = ?`).join(", ")}, updated_at = ? WHERE turn_id = ?`,
      )
      .run(...names.map((name) => fields[name] ?? null), nowSeconds(), turnId);
  }

  private getState(key: string): Record<string, unknown> | null {
    if (this.stopped) return null;
    const row = this.db.prepare("SELECT value FROM gateway_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private setState(key: string, value: Record<string, unknown> | null): void {
    if (this.stopped) return;
    if (value === null) {
      this.db.prepare("DELETE FROM gateway_state WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare("INSERT OR REPLACE INTO gateway_state(key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, JSON.stringify(value), nowSeconds());
  }

  /**
   * A turn recorded as running belonged to a worker that is gone. If its run was started, the run
   * kept going and its reply is delivered when it ends. If no run was started, nothing has acted
   * and the message is sent again. Otherwise the conversation is told a turn was interrupted.
   */
  private settleTurnsAtBoot(): void {
    const stale = this.db
      .prepare(`SELECT ${TURN_COLUMNS} FROM active_turns WHERE status = 'running'`)
      .all() as unknown as TurnRow[];
    if (!stale.length) return;
    const now = nowSeconds();
    for (const row of stale) {
      const request = parseTurnRequest(row.payload);
      const where = `${row.turn_id} (${row.channel}/${row.ts})`;
      if (request && row.run_id && this.api.available()) {
        this.setTurn(row.turn_id, { status: "following", next_check_at: now });
        this.log("info", `slack-lost-turns: following run ${row.run_id} of Slack turn ${where}`);
        continue;
      }
      if (request && !row.run_id) {
        this.setTurn(row.turn_id, {
          status: "queued",
          next_check_at: now,
          failure_kind: "host_unavailable",
          last_error: "the gateway restarted before the agent was started",
        });
        this.log("info", `slack-lost-turns: sending Slack turn ${where} again`);
        continue;
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pending_recovery_notes(conv_key, settled_at) VALUES (?, ?)",
        )
        .run(row.conv_key, now);
      if (request) {
        this.later(0, () => {
          void this.failTurn(
            row.turn_id,
            request,
            {
              kind: "outcome_unknown",
              resend: false,
              detail: "the gateway restarted while the agent was working",
            },
            { status: "interrupted" },
          );
        });
      } else {
        this.setTurn(row.turn_id, { status: "interrupted" });
      }
      this.log("info", `slack-lost-turns: lost Slack turn ${where} settled as interrupted`);
    }
    this.settledLostTurnsCount = stale.length;
  }

  private pendingRecoveryNote(convKey: string): string | null {
    const row = this.db
      .prepare("SELECT settled_at FROM pending_recovery_notes WHERE conv_key = ?")
      .get(convKey);
    return row ? LOST_TURN_NOTE : null;
  }

  /** Record a Slack message as received. False when it already was, e.g. redelivered after a restart. */
  private firstSighting(messageKey: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO seen_messages(message_key, seen_at) VALUES (?, ?)")
      .run(messageKey, nowSeconds());
    return Number(result.changes) > 0;
  }

  /**
   * A received message is only in this worker's memory until its turn is on record: while the
   * handler works out what to do with it, and while it waits for a running turn in its
   * conversation. It is written down for that time, so a worker that ends then does not lose it.
   * False when another delivery of the same message already holds it.
   */
  private holdUnsettled(messageKey: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO unsettled_messages(message_key, seen_at) VALUES (?, ?)")
      .run(messageKey, nowSeconds());
    return Number(result.changes) > 0;
  }

  /** The message has a turn on record, or the handler let it go: nothing is left to lose. */
  private settle(messageKeys: string[]): void {
    for (const key of messageKeys) {
      this.db.prepare("DELETE FROM unsettled_messages WHERE message_key = ?").run(key);
    }
  }

  /**
   * What the last worker received and never settled is forgotten, as if it had not arrived: the
   * read of Slack's history that follows a start then finds each one and handles it, or lists it
   * for the owner when it is too old to act on. That read starts where the last one ended, so the
   * end is moved back before the oldest of them.
   */
  private forgetUnsettledMessages(): void {
    const rows = this.db.prepare("SELECT message_key FROM unsettled_messages").all() as {
      message_key: string;
    }[];
    if (!rows.length) return;
    let oldest = Number.POSITIVE_INFINITY;
    for (const { message_key: key } of rows) {
      this.db.prepare("DELETE FROM seen_messages WHERE message_key = ?").run(key);
      const sentAt = tsMs(key.slice(key.lastIndexOf(":") + 1));
      if (sentAt > 0) oldest = Math.min(oldest, sentAt);
    }
    this.db.prepare("DELETE FROM unsettled_messages").run();
    const through = Number(this.getState("catch_up")?.through ?? 0);
    if (through && oldest < through) this.setState("catch_up", { through: oldest - 1 });
    this.forgottenAtBootCount = rows.length;
    this.log(
      "info",
      `slack-gateway: reading again ${rows.length} message(s) the last worker received and had not started`,
    );
  }

  /**
   * Find the Slack messages this gateway never received and handle them: at the start, after an
   * outage, and every half hour in case a connection lost events without closing. A message less
   * than two hours old is handled as if it had just arrived. An older one is listed for the owner
   * once, because an instruction that old may no longer be wanted.
   */
  async catchUp(
    opts: { urgent?: boolean; now?: number; pause?: (ms: number) => Promise<void> } = {},
  ): Promise<void> {
    if (this.stopped || this.catchUpBusy || this.isDisabled("slack_catch_up")) return;
    if (!this.config.slackBotToken) return;
    const now = opts.now ?? Date.now();
    const through = Number(this.getState("catch_up")?.through ?? 0);
    if (!through) {
      // Nothing is known about the time before the first run, so it starts from now.
      this.setState("catch_up", { through: now });
      return;
    }
    this.catchUpBusy = true;
    const since = Math.max(through - CATCH_UP.overlapMs, now - CATCH_UP.lookBackMs);
    const pause =
      opts.pause ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.()));
    try {
      const identity = await this.slack.authTest();
      const missed = await findMissedMessages({
        call: (method, params) => this.slack.call(method, params),
        since,
        paceMs: opts.urgent ? CATCH_UP.catchingUpPaceMs : CATCH_UP.routinePaceMs,
        pause,
        stopped: () => this.stopped,
      });
      if (this.stopped) return;
      let fromPeople = 0;
      let fromBots = 0;
      let deferred = 0;
      const old: MissedMessage[] = [];
      for (const message of missed.messages) {
        const key = `${message.channel}:${message.ts}`;
        if (this.hasSeen(key) || this.processedTs.has(key)) continue;
        if (message.event.user === identity.userId) continue;
        if (now - tsMs(message.ts) > CATCH_UP.actWithinMs) {
          if (this.wouldListen(message)) old.push(message);
          continue;
        }
        if (
          message.fromPerson
            ? fromPeople >= CATCH_UP.maxActedFromPeople
            : fromBots >= CATCH_UP.maxActedFromBots
        ) {
          deferred++;
          continue;
        }
        if (message.fromPerson) fromPeople++;
        else fromBots++;
        this.log(
          "info",
          `slack-catch-up: handling missed message ${message.channel}/${message.ts}`,
        );
        const handling = this.handleSlackMessage(message.event, identity.teamId)
          .catch((err: unknown) => {
            this.log(
              "error",
              `slack-catch-up: ${message.channel}/${message.ts}: ${errorText(err)}`,
            );
          })
          .finally(() => this.catchUpHandling.delete(handling));
        this.catchUpHandling.add(handling);
        await pause(200);
        if (this.stopped) return;
      }
      let unreported = false;
      if (old.length) {
        if (await this.reportMissed(old)) {
          // Listed once: a later read finds them recorded and leaves them alone.
          for (const message of old) this.firstSighting(`${message.channel}:${message.ts}`);
        } else {
          unreported = true;
        }
      }
      // What was put off or could not be reported is still unrecorded, and a conversation Slack
      // failed to return may hold more. The time stays uncovered, so the next read finds it again.
      // A failure that keeps coming back does not hold the time forever.
      const failed = missed.incomplete.filter((entry) => !lasting(entry));
      const reread = failed.length > 0 && now - through < CATCH_UP.holdMs;
      if (!deferred && !unreported && !reread) this.setState("catch_up", { through: now });
      this.lastCatchUp = {
        at: new Date().toISOString(),
        since: new Date(since).toISOString(),
        conversations: missed.conversations,
        handled: fromPeople + fromBots,
        listed: old.length,
        deferred,
        incomplete: missed.incomplete.slice(0, 5),
      };
      if (fromPeople + fromBots + old.length + deferred + failed.length) {
        this.log(
          "info",
          `slack-catch-up: since ${new Date(since).toISOString()}: handled ${fromPeople + fromBots}, listed ${old.length}, deferred ${deferred}, not read ${failed.join(", ") || "none"}`,
        );
      }
      if (deferred) this.later(5 * 60_000, () => void this.catchUp({ urgent: true }));
    } catch (err) {
      // The time stays uncovered, so the next read covers it again.
      if (!this.stopped) {
        this.lastCatchUp = { at: new Date().toISOString(), error: errorText(err) };
        this.log("warn", `slack-catch-up: ${errorText(err)}`);
      }
    } finally {
      this.catchUpBusy = false;
    }
  }

  private hasSeen(messageKey: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM seen_messages WHERE message_key = ?").get(messageKey),
    );
  }

  /** Whether a missed message came from someone this gateway answers. */
  private wouldListen(message: MissedMessage): boolean {
    if (!message.fromPerson) return false;
    const sender = typeof message.event.user === "string" ? message.event.user : "";
    if (this.config.slackAllowedUsers.size > 0 && !this.config.slackAllowedUsers.has(sender)) {
      return false;
    }
    if (this.isDisabled("slack_as_leon_guard")) return true;
    return slackAsLeonGuard.prefilter(message.event, message.event).action !== "drop";
  }

  /** Tell the owner which missed messages were too old to act on. False when Slack refused. */
  private async reportMissed(old: MissedMessage[]): Promise<boolean> {
    const owner = this.config.slackOwnerUserId;
    if (!owner) return true;
    const opened = await this.slack.call("conversations.open", { users: owner });
    const dm = (opened.channel as { id?: string } | undefined)?.id;
    if (!opened.ok || !dm) {
      this.log(
        "warn",
        `slack-catch-up: could not open the owner's DM (${opened.error ?? "no id"})`,
      );
      return false;
    }
    const listed = old.slice(-CATCH_UP.maxListed);
    const posted = await this.slack.postMessage({
      channel: dm,
      text: missedNotice(listed, old.length - listed.length),
    });
    if (!posted.ok) {
      this.log("warn", `slack-catch-up: could not post the notice (${posted.error ?? "unknown"})`);
    }
    return Boolean(posted.ok);
  }

  /** Run a turn after the turns already waiting in its conversation. */
  private enqueueTurn(convKey: string, run: () => Promise<void>): Promise<void> {
    const prev = this.conversationChains.get(convKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this.conversationChains.set(convKey, next);
    void next
      .catch(() => {})
      .then(() => {
        if (this.conversationChains.get(convKey) === next) this.conversationChains.delete(convKey);
      });
    return next;
  }

  async reportActiveTurns(): Promise<void> {
    if (!this.config.autolinearToken || this.stopped) return;
    const now = Date.now();
    const runningChats: string[] = [];
    for (const [chat, seenAt] of this.activeTurnChats.entries()) {
      if (now - seenAt > 600_000) {
        this.activeTurnChats.delete(chat);
      } else {
        runningChats.push(chat);
      }
    }
    // A message that is queued, or waiting on Paperclip's own retry, is still this gateway's to
    // answer. Reporting it keeps Autolinear from asking for the turn to be picked up again.
    const waiting = this.db
      .prepare("SELECT DISTINCT channel FROM active_turns WHERE status IN ('queued', 'following')")
      .all() as { channel: string }[];
    for (const { channel } of waiting) {
      if (!runningChats.includes(channel)) runningChats.push(channel);
    }
    const base = this.config.autolinearUrl.replace(/\/intake\/?$/, "");
    try {
      await fetch(`${base}/turns`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.autolinearToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ chats: runningChats }),
      });
    } catch {
      // non-fatal heartbeat
    }
  }

  private loadAutoJoinState(): void {
    try {
      if (existsSync(this.autoJoinStatePath)) {
        const parsed = JSON.parse(
          readFileSync(this.autoJoinStatePath, "utf8"),
        ) as Partial<AutoJoinState>;
        this.autoJoinState = {
          members: parsed.members ?? {},
          left: parsed.left ?? {},
        };
      }
    } catch {
      this.autoJoinState = { members: {}, left: {} };
    }
  }

  private saveAutoJoinState(): void {
    try {
      writeFileSync(this.autoJoinStatePath, JSON.stringify(this.autoJoinState, null, 2), {
        mode: 0o600,
      });
    } catch {
      // ignore persistence failure
    }
  }

  async sweepAutoJoin(): Promise<void> {
    if (this.isDisabled("slack_auto_join") || !this.config.slackBotToken) return;
    try {
      const id = await this.slack.authTest();
      const team = id.teamId;
      const botId = id.userId;
      const members = new Set(this.autoJoinState.members[team] ?? []);
      const left = new Set(this.autoJoinState.left[team] ?? []);
      const before = [...members];

      const botChannels = await this.listChannels(this.slack, "public_channel,private_channel");
      let botIdx = 0;

      let inviterTeamCache: string | undefined;
      let privateChannels: Record<string, unknown>[] = [];
      let privIdx = 0;

      if (this.inviterSlack) {
        try {
          const inv = await this.inviterSlack.authTest();
          inviterTeamCache = inv.teamId;
          privateChannels = await this.listUserPrivateChannels(this.inviterSlack);
        } catch {
          inviterTeamCache = undefined;
        }
      }

      await slackAutoJoin.sweepTeam(
        {
          nextBotChannel: async () => botChannels[botIdx++],
          nextPrivateChannel: async () => privateChannels[privIdx++],
          inviterTeam: async () => inviterTeamCache,
          seenMember: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
          seenNonMember: async (chId) =>
            slackAutoJoin.shouldRejoin(members.has(chId), left.has(chId)),
          join: async (chId, name) => {
            const res = await this.slack.call("conversations.join", { channel: chId });
            const outcome = slackAutoJoin.membershipResult(
              "join",
              res.error ?? "",
              res.warning ?? "",
            );
            if (outcome === "joined" || outcome === "alreadyJoined") {
              this.log("info", `slack-auto-join: joined #${name || chId}`);
              return true;
            }
            return false;
          },
          invite: async (chId, name) => {
            if (!this.inviterSlack) return false;
            const res = await this.inviterSlack.call("conversations.invite", {
              channel: chId,
              users: botId,
            });
            const outcome = slackAutoJoin.membershipResult(
              "invite",
              res.error ?? "",
              res.warning ?? "",
            );
            if (outcome === "joined" || outcome === "alreadyInvited") {
              this.log("info", `slack-auto-join: invited to private #${name || chId}`);
              return true;
            }
            return false;
          },
          noteLeft: async (chId, name) => {
            members.delete(chId);
            left.add(chId);
            this.log("info", `slack-auto-join: staying out of #${name || chId} (removed)`);
          },
          joined: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
          invited: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
        },
        team,
        botId,
        before,
      );

      this.autoJoinState.members[team] = [...members];
      this.autoJoinState.left[team] = [...left];
      this.saveAutoJoinState();
    } catch (err) {
      this.log(
        "warn",
        `slack-auto-join: sweep failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  private async listChannels(
    client: SlackWebClient,
    types: string,
  ): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const res = await client.call("conversations.list", {
        types,
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      const list = Array.isArray(res.channels) ? (res.channels as Record<string, unknown>[]) : [];
      out.push(...list);
      const next = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next) break;
      cursor = next;
    }
    return out;
  }

  private async listUserPrivateChannels(
    client: SlackWebClient,
  ): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const res = await client.call("users.conversations", {
        types: "private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      const list = Array.isArray(res.channels) ? (res.channels as Record<string, unknown>[]) : [];
      out.push(...list);
      const next = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next) break;
      cursor = next;
    }
    return out;
  }

  async handleEnvelope(envelope: SocketEnvelope): Promise<void> {
    if (envelope.type !== "events_api" || !envelope.payload) return;
    const body = envelope.payload;

    // 1. Instant slack_auto_join on channel_created / channel_unarchive
    if (!this.isDisabled("slack_auto_join")) {
      const chEvt = slackAutoJoin.channelEvent(
        body as Parameters<typeof slackAutoJoin.channelEvent>[0],
      );
      if (chEvt?.id) {
        const res = await this.slack.call("conversations.join", { channel: chEvt.id });
        if (res.ok) {
          this.log("info", `slack-auto-join: joined #${chEvt.name || chEvt.id}`);
        }
        return;
      }
    }

    const event = body.event as Record<string, unknown> | undefined;
    if (!event) return;
    const teamId = String(body.team_id ?? event.team ?? "");

    if (event.type === "message" || event.type === "app_mention") {
      await this.handleSlackMessage(event, teamId);
    }
  }

  async handleSlackMessage(rawEvent: Record<string, unknown>, teamId: string): Promise<void> {
    const held: string[] = [];
    await this.handleSlackEvent(rawEvent, teamId, held);
    // The handler let the message go without a turn. One that waits for a turn is not in `held`
    // any more: its request carries the key, and the record of the turn that takes it settles it.
    // A message whose handling failed stays held, and so does one a stopping worker was still
    // working out: the next worker reads both again.
    if (!this.stopped) this.settle(held);
  }

  private async handleSlackEvent(
    rawEvent: Record<string, unknown>,
    teamId: string,
    held: string[],
  ): Promise<void> {
    const id = await this.slack.authTest().catch(() => ({
      userId: "",
      botId: "",
      teamId,
    }));
    const team = teamId || id.teamId;
    const subtype = typeof rawEvent.subtype === "string" ? rawEvent.subtype : undefined;

    // Handle message_changed edits: dedup unfurl edits & forward edited agent peer reports
    let event: Record<string, unknown> = { ...rawEvent };
    if (subtype === "message_changed") {
      const inner = rawEvent.message as Record<string, unknown> | undefined;
      if (!inner) return;
      const channel = String(rawEvent.channel ?? "");
      const edited: Record<string, unknown> = {
        ...inner,
        channel,
        channel_type: rawEvent.channel_type,
        _slack_changed_event_ts: String(rawEvent.event_ts ?? rawEvent.ts ?? ""),
      };
      if (!this.isDisabled("slack_as_leon_guard")) {
        const decision = slackAsLeonGuard.prefilter(rawEvent, edited);
        if (decision.action === "label" && this.hooks.onPeerReportEdit) {
          await this.hooks.onPeerReportEdit(channel, edited);
          return;
        }
      }
      // Ignore unfurl / regular edits to messages we already received
      return;
    }

    if (subtype && !["bot_message", "thread_broadcast", "file_share"].includes(subtype)) {
      return;
    }

    const channel = String(event.channel ?? "");
    const ts = String(event.ts ?? "");
    if (!channel || !ts) return;

    // Dedup app_mention + message duplicate delivery
    const dedupKey = `${channel}:${ts}`;
    const now = Date.now();
    if (this.processedTs.has(dedupKey)) return;
    const seenAt = this.recentInbound.get(dedupKey);
    if (seenAt && now - seenAt < UNSEEN_KEEP_MS) return;
    this.recentInbound.set(dedupKey, now);
    for (const [k, t] of this.recentInbound) {
      if (now - t > UNSEEN_KEEP_MS) this.recentInbound.delete(k);
    }
    // A worker that stopped while this waited records nothing: the next one finds the message
    // in Slack's history, as one that never arrived.
    if (this.stopped) return;
    // Slack redelivers an event it saw no acknowledgement for, which a restart can cause.
    // It is held before it counts as seen: a worker that ends between the two leaves a message
    // the next one reads again, not one that is seen and nowhere else.
    const holding = this.holdUnsettled(dedupKey);
    if (!this.firstSighting(dedupKey)) {
      if (holding) this.settle([dedupKey]);
      return;
    }
    held.push(dedupKey);

    // 2. Capture replies in tracked agent threads (Codex, Muse, Orca) before mention/bot filters
    const reply = extractThreadReply(event, team);
    if (reply) {
      if (this.codexRelay && !isCodexPost(event)) {
        const ownBot = reply.actor === id.userId;
        const text = attributedReply(
          event,
          reply.actor,
          reply.text,
          this.config.slackOwnerUserId,
          ownBot,
        );
        if (this.codexRelay.enqueue(reply.team, reply.channel, reply.root, reply.ts, text)) {
          return;
        }
      }
      if (
        this.hooks.onMuseThreadReply &&
        this.hooks.onMuseThreadReply(
          event,
          reply.team,
          reply.channel,
          reply.root,
          reply.ts,
          reply.actor,
          reply.text,
        )
      ) {
        return;
      }
      if (
        this.hooks.onOrcaThreadReply &&
        this.hooks.onOrcaThreadReply(
          event,
          reply.team,
          reply.channel,
          reply.root,
          reply.ts,
          reply.actor,
          reply.text,
        )
      ) {
        return;
      }
    }

    // 3. Drop our own bot echoes
    if (event.user === id.userId || (id.botId && event.bot_id === id.botId)) {
      return;
    }

    // 4. slack_as_leon_guard: drop Paperclip's and autolinear's posts as Leon; label agent reports
    let isAgentReport = false;
    if (!this.isDisabled("slack_as_leon_guard")) {
      const decision = slackAsLeonGuard.prefilter(event, event);
      if (decision.action === "drop") {
        return;
      }
      if (decision.action === "label") {
        isAgentReport = true;
        if (decision.label?.text) event.text = decision.label.text;
        event._paperclip_force_process = true;
      }
    }

    // 5. Enforce allowed users / bots
    const sender = String(event.user ?? "");
    const isBot = Boolean(event.bot_id || event.app_id);
    const mentionedBot = Boolean(id.userId) && String(event.text ?? "").includes(`<@${id.userId}>`);
    if (!isAgentReport) {
      if (isBot) {
        const isAutolinearBot =
          Boolean(this.config.autolinearBotUserId) && sender === this.config.autolinearBotUserId;
        if (!isAutolinearBot && !mentionedBot) return;
      } else if (
        this.config.slackAllowedUsers.size > 0 &&
        !this.config.slackAllowedUsers.has(sender)
      ) {
        return;
      }
    }

    // 6. !orca direct command
    const rawText = String(event.text ?? "").trim();
    const cleanedCmd = id.userId ? rawText.replaceAll(`<@${id.userId}>`, "").trim() : rawText;
    if (
      !this.isDisabled("slack22orca") &&
      /^!orca(?:\s|$)/i.test(cleanedCmd) &&
      this.hooks.onOrcaCommand
    ) {
      const threadTs = String(event.thread_ts ?? ts);
      const replyText = await this.hooks.onOrcaCommand({
        team,
        channel,
        threadTs,
        messageTs: ts,
        actor: sender,
        rawArgs: cleanedCmd.replace(/^!orca\s*/i, ""),
      });
      if (replyText) {
        await this.slack.postMessage({ channel, thread_ts: threadTs, text: replyText });
      }
      return;
    }

    // A mention can arrive before the message event that includes its files.
    let initialFiles = Array.isArray(event.files) ? event.files : [];
    if (event.type === "app_mention" && !initialFiles.length) {
      const threadTs =
        typeof event.thread_ts === "string" && event.thread_ts !== ts ? event.thread_ts : undefined;
      const lookup = await this.slack.call(
        threadTs ? "conversations.replies" : "conversations.history",
        {
          channel,
          ...(threadTs && { ts: threadTs }),
          oldest: ts,
          latest: ts,
          inclusive: true,
          limit: 1,
        },
      );
      const message = Array.isArray(lookup.messages)
        ? lookup.messages.find((candidate: { ts?: string } | null) => candidate?.ts === ts)
        : undefined;
      if (Array.isArray(message?.files)) {
        initialFiles = message.files;
        event.files = initialFiles;
      }
    }

    // 7. autolinear intake for Leon's DM / #project-* / #watcher-* messages
    // Keep Gmail attachments in the original request thread if AutoLinear moves the task.
    const originalThreadTs =
      typeof event.thread_ts === "string" && event.thread_ts ? event.thread_ts : ts;
    const fileReplyThread =
      sender && !isBot && !isAgentReport && sender === this.config.slackOwnerUserId
        ? { channel, threadTs: originalThreadTs }
        : undefined;
    let targetChannel = channel;
    let targetTs = ts;
    let targetChannelName = await this.slack.resolveChannelName(channel);
    let autolinearPrefix = "";

    if (
      !this.isDisabled("autolinear") &&
      this.config.autolinearToken &&
      !this.config.autolinearSkipChannels.has(channel) &&
      autolinear.canMove(event, sender, this.config.slackOwnerUserId, cleanedCmd.startsWith("!")) &&
      autolinear.intakeChannel(channel, targetChannelName)
    ) {
      const intakeResult = await this.runAutolinearIntake(event, channel, ts, targetChannelName);
      if (intakeResult) {
        this.log(
          "info",
          `autolinear: moved ${channel}/${ts} -> #${intakeResult.channel.name} (${intakeResult.issue.identifier})`,
        );
        targetChannel = intakeResult.channel.id;
        targetTs = intakeResult.ts;
        targetChannelName = intakeResult.channel.name;
        this.slack.cacheChannelName(targetChannel, targetChannelName);
        this.processedTs.add(`${targetChannel}:${targetTs}`);
        // The copy is this same message, so a later read of the history must not take it for new.
        this.firstSighting(`${targetChannel}:${targetTs}`);
        event = autolinear.copiedMessage(event, intakeResult, channel, ts, ["thread_ts", "blocks"]);
        autolinearPrefix = autolinear.issueNote(intakeResult);
      }
    }

    const isDm = targetChannel.startsWith("D") || event.channel_type === "im";
    const inIssue = autolinear.issueChannel(targetChannelName, this.config.autolinearChannelPrefix);

    // 8. slack_always_react: 👀 on every accepted non-agent-report message
    const trackReaction =
      !this.isDisabled("slack_always_react") &&
      slackAlwaysReact.shouldTrack(event, targetTs, true, true);
    if (trackReaction) {
      await this.slack.addReaction(targetChannel, targetTs, "eyes");
    }

    // 9. Determine reply anchoring (slack_flat_replies + slack_as_leon_guard reportRoute)
    const reportRoute = !this.isDisabled("slack_as_leon_guard")
      ? slackAsLeonGuard.reportRoute(event, targetTs, isDm, false)
      : "existing";
    const replyFlat =
      !this.isDisabled("slack_flat_replies") &&
      reportRoute === "existing" &&
      slackFlatReplies.shouldReplyFlat(
        event,
        targetTs,
        isDm,
        () => isBot,
        this.config.autolinearBotUserId,
      );

    const threadId =
      event.thread_ts && event.thread_ts !== targetTs ? String(event.thread_ts) : undefined;
    const convKey = replyFlat ? `${targetChannel}:top` : `${targetChannel}:${threadId ?? targetTs}`;

    const turnContext: SlackTurnContext = {
      platform: "slack",
      user_id: sender,
      scope_id: team,
      chat_id: targetChannel,
      channel_name: targetChannelName,
      thread_id: threadId,
      message_id: targetTs,
      is_dm: isDm,
      is_issue_channel: inIssue,
      is_agent_report: isAgentReport,
    };

    // A conversation runs one turn at a time. The owner's message stops the owner's turn that is
    // running (a redirect), and the next turn answers both. Other messages that arrive while a
    // turn runs wait, and the owner's are answered together by the next turn.
    const request: SlackTurnRequest = {
      convKey,
      turnContext,
      fileReplyThread,
      event,
      initialFiles,
      autolinearPrefix,
      replyFlat,
      reportRoute,
      trackReaction,
      unsettled: [dedupKey],
      received: [dedupKey],
    };
    const waiting = this.waitingTurns.get(convKey) ?? [];
    waiting.push(request);
    this.waitingTurns.set(convKey, waiting);
    // The request speaks for the message from here, however long it waits and whichever turn
    // takes it, also after a redirect put it back among the waiting.
    held.length = 0;
    this.redirectRunningTurn(convKey, request);
    await this.enqueueTurn(convKey, async () => {
      // A worker that is stopping starts no turn. What waits stays unsettled, and the next
      // worker reads it again.
      if (this.stopped) return;
      const request = this.takeWaitingTurn(convKey);
      if (request) await this.executePaperclipTurn(request);
    });
  }

  /**
   * The next turn of a conversation: the message that has waited longest, joined by the owner's
   * messages that came after it. Anyone else's message, and an agent's report, gets a turn of
   * its own. Null when an earlier turn already took every waiting message.
   */
  private takeWaitingTurn(convKey: string): SlackTurnRequest | null {
    const waiting = this.waitingTurns.get(convKey) ?? [];
    const joinable = (request: SlackTurnRequest) => this.isOwnersOwn(request);
    const [first] = waiting;
    if (!first) return null;
    let count = 1;
    if (joinable(first)) {
      for (const request of waiting.slice(1)) {
        if (!joinable(request)) break;
        count++;
      }
    }
    const taken = waiting.splice(0, count);
    if (!waiting.length) this.waitingTurns.delete(convKey);
    if (taken.length > 1) {
      this.log(
        "info",
        `slack-gateway: answering ${taken.length} waiting messages in ${convKey} in one turn`,
      );
    }
    return joinTurns(taken);
  }

  /** A message the owner wrote, not an agent's report relayed in the owner's name. */
  private isOwnersOwn(request: SlackTurnRequest): boolean {
    return (
      Boolean(this.config.slackOwnerUserId) &&
      request.turnContext.user_id === this.config.slackOwnerUserId &&
      !request.turnContext.is_agent_report &&
      request.reportRoute === "existing"
    );
  }

  /**
   * Stop the owner's running turn in this conversation when the owner sends a newer message, as
   * Hermes did, so the agent turns to it at once instead of finishing first. The stopped turn's
   * messages go first in the next turn, which answers them and every message that waited.
   * Anyone else's message, or the owner's while someone else's turn runs, waits instead.
   */
  private redirectRunningTurn(convKey: string, incoming: SlackTurnRequest): void {
    const running = this.runningTurns.get(convKey);
    if (!running || this.isDisabled("slack_redirect") || !this.isOwnersOwn(running.request)) return;
    const waiting = this.waitingTurns.get(convKey) ?? [];
    // The next turn takes the stopped messages and all waiting ones only when all are the owner's.
    if (!waiting.every((request) => this.isOwnersOwn(request))) return;
    // A message older than the turn's own, such as one the history read finds late, waits.
    const newest = running.request.turnContext.message_id;
    if (incoming.turnContext.message_id.localeCompare(newest, "en", { numeric: true }) <= 0) {
      return;
    }
    void running
      .redirect()
      .then((stopped) => {
        this.log(
          stopped ? "info" : "warn",
          stopped
            ? `slack-gateway: redirecting run ${running.runId} in ${convKey} to a newer message`
            : `slack-gateway: run ${running.runId} in ${convKey} was not stopped (it ended first, or Paperclip refused); the newer message waits for it`,
        );
      })
      .catch((err: unknown) => {
        this.log("warn", `slack-gateway: redirect in ${convKey} failed: ${errorText(err)}`);
      });
  }

  /**
   * Put a stopped turn's messages first among those waiting, for the turn that takes over. They
   * are held again, as when they arrived, until that turn is on record: a worker that ends in
   * between leaves them for the next one's read of Slack's history, not lost.
   */
  private requeueRedirected(request: SlackTurnRequest): void {
    const { chat_id: channel, message_id: ts } = request.turnContext;
    const keys = request.received?.length
      ? request.received
      : [
          `${channel}:${ts}`,
          ...(request.earlier ?? []).map((message) => `${channel}:${message.ts}`),
        ];
    for (const key of keys) this.holdUnsettled(key);
    const waiting = this.waitingTurns.get(request.convKey) ?? [];
    waiting.unshift({
      ...request,
      unsettled: [...new Set([...(request.unsettled ?? []), ...keys])],
      interrupted: true,
      ...(request.earlier && {
        earlier: request.earlier.map((message) => ({ ...message, interrupted: true })),
      }),
    });
    this.waitingTurns.set(request.convKey, waiting);
  }

  private async runAutolinearIntake(
    event: Record<string, unknown>,
    channel: string,
    ts: string,
    channelName: string,
  ): Promise<{
    source?: string;
    issue: { identifier: string; url: string };
    channel: { id: string; name: string };
    ts: string;
  } | null> {
    const payload = autolinear.intakePayload(event, channel, ts, channelName);
    const outcome = await autolinear.requestIntake({
      post: async () => {
        try {
          const res = await fetch(this.config.autolinearUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.config.autolinearToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(25_000),
          });
          const body = (await res.json().catch(() => undefined)) as
            | {
                ok?: boolean;
                error?: string;
                skipped?: string;
                source?: string;
                issue: { identifier: string; url: string };
                channel: { id: string; name: string };
                ts: string;
              }
            | undefined;
          return { status: res.status, body };
        } catch {
          return { status: 0 };
        }
      },
      retry: () => new Promise((r) => setTimeout(r, 1500)),
    });
    if (outcome.accepted) return outcome.accepted;
    if (outcome.error) this.log("warn", `autolinear: ${outcome.error}`);
    else if (outcome.skipped)
      this.log("info", `autolinear: skipped ${channel}/${ts} (${outcome.skipped})`);
    return null;
  }

  private async getOrCreatePaperclipSession(
    convKey: string,
    channel: string,
    threadKey: string,
    forceNew = false,
  ): Promise<string> {
    if (!forceNew) {
      const existing = this.db
        .prepare("SELECT session_id FROM slack_sessions WHERE conv_key = ?")
        .get(convKey) as { session_id?: string } | undefined;
      if (existing?.session_id) return existing.session_id;
    }

    const session = await this.ctx.agents.sessions.create(
      this.config.agentId,
      this.config.companyId,
      {
        taskKey: `plugin:${PLUGIN_ID}:session:slack:${convKey}`,
        reason: `Slack conversation ${channel}/${threadKey}`,
      },
    );
    this.db
      .prepare(
        "INSERT OR REPLACE INTO slack_sessions(conv_key, session_id, channel, thread_key, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(convKey, session.sessionId, channel, threadKey, Math.floor(Date.now() / 1000));
    return session.sessionId;
  }

  private async executePaperclipTurn(
    request: SlackTurnRequest,
    resume?: { turnId: string; attempt: number },
  ): Promise<void> {
    const { convKey, turnContext, fileReplyThread, event, initialFiles, autolinearPrefix } =
      request;
    const { reportRoute } = request;
    const { chat_id: channel, message_id: ts, thread_id: threadTs } = turnContext;
    const attempt = resume?.attempt ?? 0;
    const turnId = resume?.turnId ?? `${convKey}:${ts}:${Date.now()}`;

    if (!this.config.companyId || !this.config.agentId) {
      this.log("error", "slack-gateway: companyId or agentId not configured");
      if (resume) {
        this.setTurn(turnId, { status: "failed", payload: null, last_error: "not configured" });
      }
      // Nothing answers it, here or after a restart.
      this.settle(request.unsettled ?? []);
      await this.setReaction(request, "failed");
      return;
    }

    if (resume) {
      this.setTurn(turnId, { status: "running", next_check_at: null });
    } else {
      // The keys are for this worker only, not part of the stored turn.
      const unsettled = request.unsettled ?? [];
      delete request.unsettled;
      this.db
        .prepare(
          "INSERT OR REPLACE INTO active_turns(turn_id, conv_key, channel, ts, started_at, status, payload, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
        )
        .run(turnId, convKey, channel, ts, nowSeconds(), JSON.stringify(request), nowSeconds());
      // From here the turn's row is what a later worker goes by.
      this.settle(unsettled);
    }
    this.activeTurnChats.set(channel, Date.now());
    this.mostRecentTurn = turnContext;

    let runId = "";
    let followed = false;
    let imageDir: string | undefined;
    try {
      // Optional paperclip22muse Task Progress opening / routing metadata
      let taskProgressInfo:
        | Awaited<ReturnType<NonNullable<SlackGatewayHooks["onStartTaskThread"]>>>
        | undefined;
      if (this.hooks.onStartTaskThread) {
        taskProgressInfo = await this.hooks.onStartTaskThread(turnContext);
        turnContext.task_progress_ts = taskProgressInfo.progressTs;
        turnContext.is_top_level_follow_up = taskProgressInfo.followUp;
      }

      // Build the complete turn prompt from every context block
      const contextBlocks: string[] = [];
      const recovery = this.pendingRecoveryNote(convKey);
      if (recovery) contextBlocks.push(recovery);
      if (autolinearPrefix) contextBlocks.push(autolinearPrefix);

      if (!this.isDisabled("autolinear")) {
        const applied = autolinear.applyPrompt(
          undefined,
          turnContext.is_issue_channel,
          event,
          this.config.autolinearBotUserId,
        );
        if (applied.prompt) contextBlocks.push(applied.prompt);
      }

      if (reportRoute !== "existing" && threadTs) {
        contextBlocks.push(slackAsLeonGuard.reportPrompt(reportRoute, threadTs));
      }

      if (fileReplyThread && this.config.gmail && !this.isDisabled("gmail")) {
        contextBlocks.push(
          `When Leon explicitly asks you to attach a Gmail file here, call ${TOOL_NAMES.gmailAttachToSlack} with the message ID and attachment number from ${TOOL_NAMES.gmailGetMessage}. It shares the file in the original Slack request thread. Wait for a file_id before confirming delivery.`,
        );
      }

      if (this.config.gmail && !this.isDisabled("gmail")) {
        contextBlocks.push(
          `For an exhaustive Gmail search, use ${TOOL_NAMES.gmailSearch} with query variants that cover the requested scope. Include spam and trash unless the user limits the scope. Follow next_cursor as cursor with identical search options until it is null, including on empty pages. If a cursor was redacted or expired, restart that query without a cursor and deduplicate by message ID. If pagination still fails, retry the search in nonoverlapping date ranges. Read all relevant body pages with ${TOOL_NAMES.gmailGetMessage}, then use ${TOOL_NAMES.gmailDownloadAttachment} and inspect the local files for relevant attachments. Continue through recoverable failures. Report the queries and coverage, including any messages or attachments you could not review.`,
        );
      }

      if (!this.isDisabled("grok_box_browser")) {
        contextBlocks.push(
          `For browser work, use ${TOOL_NAMES.grokBoxAction} to drive Chrome on Grok Bot's cloud computer. Omit task and channel_id to use this Slack task's browser profile. Start with navigate or tabs, then snapshot for page content. Use ${TOOL_NAMES.grokBotSend} for a dedicated Grok task bot when sign-in assistance is needed. After Grok Bot saves the login, use a fresh task name such as paperclip-leon-532-after-sign-in on each browser call to use the new profile.`,
        );
      }

      if (!this.isDisabled("paperclip22muse") && this.config.slackOwnerUserId) {
        const guide = paperclip22muse.guideForTurn(
          turnContext,
          this.config.slackOwnerUserId,
          taskProgressInfo?.existingHandoff,
          taskProgressInfo?.needsPlan,
          taskProgressInfo?.followUp,
          taskProgressInfo?.taskThread,
        );
        if (guide.context) contextBlocks.push(guide.context);
      }

      const sourceLine = [
        `Source: slack channel=${channel} (#${turnContext.channel_name})`,
        `ts=${ts}`,
        threadTs ? `thread=${threadTs}` : null,
        `user=${turnContext.user_id}`,
      ]
        .filter(Boolean)
        .join(" ");

      const joinedNote = joinedTurnNote(request);
      if (joinedNote) contextBlocks.push(joinedNote);

      const text = turnText(request);
      const images: string[] = [];
      let unreadableImages = 0;
      let imageBytesLeft = MAX_SLACK_IMAGE_BYTES;
      for (const file of initialFiles) {
        try {
          const image = await this.slack.downloadImage(file, imageBytesLeft);
          if (!image) continue;
          imageDir ??= await mkdtemp(path.join(tmpdir(), "paperclip-slack-images-"));
          const imagePath = path.join(imageDir, `image-${images.length + 1}.${image.extension}`);
          await writeFile(imagePath, image.bytes, { mode: 0o600 });
          images.push(imagePath);
          imageBytesLeft -= image.bytes.length;
        } catch {
          unreadableImages++;
        }
      }
      if (images.length) {
        contextBlocks.push(
          [
            "Images attached to the original Slack message are available at these local paths. Inspect them with the image-viewing tool before answering.",
            ...images,
          ].join("\n"),
        );
      }
      if (unreadableImages) {
        this.log(
          "warn",
          `slack-gateway: ${unreadableImages} image attachment(s) unavailable in ${channel}/${ts}`,
        );
        contextBlocks.push(
          `${unreadableImages} Slack image attachment(s) could not be loaded. If needed to answer, ask the user to reattach the image.`,
        );
      }
      const prompt = [sourceLine, ...contextBlocks, "---", text || "(empty message)"].join("\n\n");

      const run = (forceNewSession: boolean): Promise<RunResult> =>
        this.sendAndAwaitRun({
          request,
          prompt,
          forceNewSession,
          onRunStarted: (startedRunId) => {
            runId = startedRunId;
            this.activeTurnsByRun.set(startedRunId, {
              context: turnContext,
              fileReplyThread,
              fileShares: new Map(),
            });
            // Kept with the turn's final context, so the reply can be delivered after a restart.
            this.setTurn(turnId, { run_id: startedRunId, payload: JSON.stringify(request) });
            if (recovery && !this.stopped) {
              this.db.prepare("DELETE FROM pending_recovery_notes WHERE conv_key = ?").run(convKey);
            }
          },
        });

      let result: RunResult;
      try {
        result = await run(false);
      } catch (err) {
        if (!errorText(err).includes("Session not found")) throw err;
        this.db.prepare("DELETE FROM slack_sessions WHERE conv_key = ?").run(convKey);
        result = await run(true);
      }

      if (result.kind === "succeeded") {
        await this.deliverReply(request, result.finalText);
        await this.completeTurn(turnId, request, runId);
      } else if (result.kind === "redirected") {
        // Nothing to tell: the owner's newer message takes this turn's messages into its own.
        // They are held again before this row stops speaking for them.
        this.requeueRedirected(request);
        this.setTurn(turnId, { status: "redirected", payload: null, next_check_at: null });
      } else if (result.kind === "detached" || this.api.available()) {
        // Still running, or ended without success, which Paperclip often retries by itself. The
        // follower takes the run from here, and this conversation is free for the next message.
        this.setTurn(turnId, { status: "following", next_check_at: nowSeconds() });
        followed = true;
      } else {
        throw new TurnRunError(result.status, {
          errorCode: result.errorCode,
          runError: result.error,
        });
      }
    } catch (err) {
      // A stopped gateway leaves the turn recorded as running, for the next worker to pick up.
      if (!this.stopped) {
        const failure = classifyTurnFailure(err);
        this.log("error", `slack-gateway: turn failed in ${channel}/${ts}: ${errorText(err)}`);
        if (failure.kind === "host_unavailable") this.noteHostDisposed();
        try {
          if (failure.resend && !runId) await this.queueTurn(turnId, request, failure, attempt);
          else await this.failTurn(turnId, request, failure);
        } catch (settleErr) {
          this.log(
            "error",
            `slack-gateway: could not settle turn ${turnId}: ${errorText(settleErr)}`,
          );
        }
      }
    } finally {
      if (runId && !followed) this.activeTurnsByRun.delete(runId);
      this.activeTurnChats.delete(channel);
      if (imageDir) {
        await rm(imageDir, { recursive: true, force: true }).catch(() => {
          this.log("warn", "slack-gateway: could not clean up temporary image attachments");
        });
      }
    }
    if (followed) void this.followDueTurns();
  }

  /**
   * Send the prompt and wait for the run it starts. The run's own events are the fast path. Its
   * stored status is read as well, so a lost event stream cannot lose the reply.
   */
  private async sendAndAwaitRun(opts: {
    request: SlackTurnRequest;
    prompt: string;
    forceNewSession: boolean;
    onRunStarted: (runId: string) => void;
  }): Promise<RunResult> {
    const { convKey, turnContext, replyFlat } = opts.request;
    const { chat_id: channel, message_id: ts, thread_id: threadTs } = turnContext;
    const sessionId = await this.getOrCreatePaperclipSession(
      convKey,
      channel,
      threadTs ?? (replyFlat ? "top" : ts),
      opts.forceNewSession,
    );

    return new Promise<RunResult>((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      let runId = "";
      let lastSignalAt = startedAt;
      let polling = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let redirecting: Promise<boolean> | undefined;
      let redirectAsked = false;
      // Events can arrive before sendMessage returns the run they belong to.
      const early: AgentSessionEvent[] = [];

      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(graceTimer);
        this.runWaits.delete(abort);
        if (this.runningTurns.get(convKey)?.runId === runId) this.runningTurns.delete(convKey);
        settle();
      };
      /** A run that ended cancelled after a redirect was asked for was stopped by it. */
      const redirected = (status: string) => redirectAsked && status === "cancelled";
      const abort = (reason: Error) => finish(() => reject(reason));
      this.runWaits.add(abort);

      const onRunEvent = (ev: AgentSessionEvent) => {
        // A session has one listener, and an earlier run of it can still be reporting.
        if (settled || ev.runId !== runId) return;
        lastSignalAt = Date.now();
        this.activeTurnChats.set(channel, lastSignalAt);
        if (ev.eventType === "done") {
          finish(() => resolve({ kind: "succeeded", finalText: (ev.message ?? "").trim() }));
          return;
        }
        if (ev.eventType !== "error") return;
        const payload = ev.payload ?? {};
        if (payload.reason === "delivery_unavailable" || typeof payload.status !== "string") {
          // Paperclip stopped forwarding events; the run itself may be fine.
          if (!this.api.available()) {
            finish(() => reject(new Error(ev.message ?? "Run event delivery unavailable")));
          }
          return;
        }
        const status = payload.status;
        if (redirected(status)) {
          finish(() => resolve({ kind: "redirected" }));
          return;
        }
        finish(() =>
          resolve({
            kind: "ended",
            status,
            error: typeof payload.error === "string" ? payload.error : "",
            errorCode: typeof payload.errorCode === "string" ? payload.errorCode : "",
          }),
        );
      };

      const poll = async () => {
        if (settled || polling || !runId) return;
        polling = true;
        try {
          const stored = this.api.available() ? await this.api.getRun(runId) : null;
          if (settled) return;
          if (!stored) {
            if (Date.now() - lastSignalAt >= this.timing.silentRunMs) {
              finish(() =>
                reject(new Error("Paperclip agent turn timed out: the run went silent")),
              );
            }
            return;
          }
          lastSignalAt = Date.now();
          if (stored.terminal) {
            // The run's final event normally arrives first with the same result.
            graceTimer ??= setTimeout(() => {
              finish(() =>
                resolve(
                  stored.succeeded
                    ? { kind: "succeeded", finalText: stored.finalText }
                    : redirected(stored.status)
                      ? { kind: "redirected" }
                      : {
                          kind: "ended",
                          status: stored.status,
                          error: stored.error,
                          errorCode: stored.errorCode,
                        },
                ),
              );
            }, this.timing.runEventGraceMs);
          } else if (Date.now() - startedAt >= this.timing.inTurnCapMs) {
            finish(() => resolve({ kind: "detached" }));
          }
        } finally {
          polling = false;
        }
      };
      const pollTimer = setInterval(() => void poll(), this.timing.runPollMs);

      void this.ctx.agents.sessions
        .sendMessage(sessionId, this.config.companyId, {
          prompt: opts.prompt,
          reason: `Slack message in #${turnContext.channel_name}`,
          onEvent: (ev: AgentSessionEvent) => {
            if (runId) onRunEvent(ev);
            else early.push(ev);
          },
        })
        .then((sent) => {
          if (settled) return;
          runId = sent.runId;
          opts.onRunStarted(runId);
          this.runningTurns.set(convKey, {
            runId,
            request: opts.request,
            redirect: () =>
              (redirecting ??= this.stopForRedirect(runId, poll, (asked) => {
                redirectAsked = asked;
                // Refused: the run goes on, and a later message may ask again.
                if (!asked) redirecting = undefined;
              })),
          });
          for (const ev of early.splice(0)) onRunEvent(ev);
        })
        .catch((err: unknown) => {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        });
    });
  }

  /**
   * Ask Paperclip to stop a run for a redirect, then check it until it has stopped, so the next
   * turn's message is not taken into a run that is still ending. A run that finished first keeps
   * its reply. True when the run ended cancelled; false when Paperclip refused, the run finished
   * first, or it had not stopped after a minute (its turn then ends however the run does).
   */
  private async stopForRedirect(
    runId: string,
    check: () => Promise<void>,
    asked: (asked: boolean) => void,
  ): Promise<boolean> {
    // Marked first: the run's final event can arrive before Paperclip answers the request.
    asked(true);
    let run = await this.api.cancelRun(runId);
    if (!run) {
      asked(false);
      return false;
    }
    for (let step = 0; step < 60 && !run?.terminal && !this.stopped; step++) {
      await new Promise((resolve) => setTimeout(resolve, this.timing.redirectCheckMs));
      run = await this.api.getRun(runId);
    }
    // The turn ends through its own check, which also waits for the run's final event.
    await check();
    return run?.status === "cancelled";
  }

  private async postReliably(params: {
    channel: string;
    text: string;
    thread_ts?: string;
  }): Promise<void> {
    let res = await this.slack.postMessage(params);
    for (let retry = 0; retry < 3 && !res.ok; retry++) {
      if (res.error !== "ratelimited" && !res.requestFailed) break;
      const waitMs = Math.min(30_000, (Number(res.retryAfter) || 2 ** retry) * 1000);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      res = await this.slack.postMessage(params);
    }
    if (!res.ok) {
      this.log(
        "warn",
        `slack-gateway: could not post in ${params.channel} (${res.error ?? "unknown error"})`,
      );
    }
  }

  /** Where a turn's reply goes: the request's thread, or the channel for flat replies. */
  private replyThread(request: SlackTurnRequest): string | undefined {
    const { message_id: ts, thread_id: threadTs } = request.turnContext;
    return request.replyFlat ? undefined : (threadTs ?? ts);
  }

  private async deliverReply(request: SlackTurnRequest, finalText: string): Promise<void> {
    const trimmed = finalText.trim();
    if (!trimmed || trimmed === "NO_REPLY") return;
    if (this.hooks.onTaskTurnFinished) {
      const outcome = await this.hooks.onTaskTurnFinished(request.turnContext, trimmed);
      if (outcome.handled) return;
    }
    for (const chunk of splitSlackMrkdwn(markdownToSlack(trimmed))) {
      await this.postReliably({
        channel: request.turnContext.chat_id,
        thread_ts: this.replyThread(request),
        text: chunk,
      });
    }
  }

  private async setReaction(
    request: SlackTurnRequest,
    state: "waiting" | "done" | "failed",
    noticed = 0,
  ): Promise<void> {
    const { chat_id: channel, message_id: own } = request.turnContext;
    // Every message the turn answers shows how it went.
    const messages = [
      ...(request.earlier ?? []).filter((message) => message.trackReaction).map(({ ts }) => ts),
      ...(request.trackReaction ? [own] : []),
    ];
    for (const ts of messages) {
      if (state === "waiting") {
        await this.slack.addReaction(channel, ts, "hourglass_flowing_sand");
        continue;
      }
      await this.slack.removeReaction(channel, ts, "eyes");
      if (noticed & NOTICED_REACTION) {
        await this.slack.removeReaction(channel, ts, "hourglass_flowing_sand");
      }
      await this.slack.addReaction(channel, ts, state === "done" ? "white_check_mark" : "x");
    }
  }

  /**
   * Tell the owner that a turn is waiting or has failed. A waiting notice goes on the Task
   * Progress card when it can, and at most once per conversation in a while. A final failure is
   * always a message, so Slack notifies. Turns from anyone else get the reaction only.
   */
  private async noticeTurn(
    turnId: string,
    request: SlackTurnRequest,
    text: string,
    final: boolean,
  ): Promise<void> {
    let noticed = this.getTurn(turnId)?.noticed ?? 0;
    try {
      if (!final && !(noticed & NOTICED_REACTION)) {
        await this.setReaction(request, "waiting");
        noticed |= NOTICED_REACTION;
      }
      const turn = request.turnContext;
      const owner = this.config.slackOwnerUserId;
      if (!owner || turn.user_id !== owner || turn.is_agent_report) return;

      let onCard = false;
      if (this.hooks.onTaskTurnNotice) {
        onCard = await this.hooks.onTaskTurnNotice(turn, text).catch(() => false);
        if (onCard) noticed |= NOTICED_CARD;
      }
      const lastWaiting = this.lastWaitingNoticeAt.get(request.convKey) ?? 0;
      const recentlyTold = Date.now() - lastWaiting < this.timing.waitingNoticeGapMs;
      if (final || (!onCard && !recentlyTold)) {
        await this.postReliably({
          channel: turn.chat_id,
          thread_ts: this.replyThread(request),
          text,
        });
        noticed |= NOTICED_MESSAGE;
      }
      if (!final) this.lastWaitingNoticeAt.set(request.convKey, Date.now());
    } catch (err) {
      this.log("warn", `slack-gateway: could not post a notice for ${turnId}: ${errorText(err)}`);
    } finally {
      this.setTurn(turnId, { noticed });
    }
  }

  private recordTurn(ok: boolean, kind?: string): void {
    this.lastTurn = { at: Date.now(), ok, ...(kind ? { kind } : {}) };
    this.consecutiveFailures = ok ? 0 : this.consecutiveFailures + 1;
  }

  private noteProviderLimit(hint?: string): void {
    const now = new Date().toISOString();
    const known = this.getState("provider_limit");
    this.setState("provider_limit", {
      since: typeof known?.since === "string" ? known.since : now,
      lastSeenAt: now,
      hint: hint ?? (typeof known?.hint === "string" ? known.hint : null),
    });
  }

  private async completeTurn(
    turnId: string,
    request: SlackTurnRequest,
    runId: string,
  ): Promise<void> {
    const noticed = this.getTurn(turnId)?.noticed ?? 0;
    this.setTurn(turnId, { status: "done", payload: null, next_check_at: null });
    if (runId) this.activeTurnsByRun.delete(runId);
    this.recordTurn(true);
    // A run that succeeds shows the provider is serving the agent again.
    if (this.getState("provider_limit")) this.setState("provider_limit", null);
    if (noticed & NOTICED_CARD) {
      await this.hooks.onTaskTurnNotice?.(request.turnContext, null).catch(() => false);
    }
    await this.setReaction(request, "done", noticed);
  }

  private async failTurn(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
    opts: { gaveUp?: boolean; status?: "failed" | "interrupted" } = {},
  ): Promise<void> {
    if (this.stopped) return;
    this.setTurn(turnId, {
      status: opts.status ?? "failed",
      payload: null,
      next_check_at: null,
      failure_kind: failure.kind,
      last_error: failure.detail,
    });
    this.recordTurn(false, failure.kind);
    if (failure.kind === "provider_limit") this.noteProviderLimit(failure.providerHint);
    if (failure.kind === "outcome_unknown") {
      // The next message in this conversation is told that some work may already be done.
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pending_recovery_notes(conv_key, settled_at) VALUES (?, ?)",
        )
        .run(request.convKey, nowSeconds());
    }
    await this.noticeTurn(turnId, request, failedNotice(failure, { gaveUp: opts.gaveUp }), true);
    await this.setReaction(request, "failed", this.getTurn(turnId)?.noticed ?? 0);
  }

  /** Keep a message Paperclip refused before any run existed, to send it again shortly. */
  private async queueTurn(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
    attempt: number,
  ): Promise<void> {
    const row = this.getTurn(turnId);
    if (!row) return;
    if (nowSeconds() - row.started_at > RESEND_WINDOW_SECONDS) {
      await this.failTurn(turnId, request, failure, { gaveUp: true });
      return;
    }
    this.setTurn(turnId, {
      status: "queued",
      attempts: attempt + 1,
      next_check_at: nowSeconds() + resendDelaySeconds(attempt),
      failure_kind: failure.kind,
      last_error: failure.detail,
    });
    this.recordTurn(false, failure.kind);
    if (!(row.noticed & (NOTICED_MESSAGE | NOTICED_CARD))) {
      await this.noticeTurn(turnId, request, queuedNotice(failure), false);
    }
  }

  /**
   * Send the queued messages that are due, and check the runs being followed. `all` treats
   * every one of them as due.
   */
  async followDueTurns(opts: { all?: boolean } = {}): Promise<void> {
    if (this.stopped || this.followBusy) return;
    this.followBusy = true;
    try {
      const due = this.db
        .prepare(
          `SELECT ${TURN_COLUMNS} FROM active_turns WHERE status IN ('queued', 'following') AND (? = 1 OR next_check_at IS NULL OR next_check_at <= ?) ORDER BY started_at, turn_id`,
        )
        .all(opts.all ? 1 : 0, nowSeconds()) as unknown as TurnRow[];
      for (const row of due) {
        if (this.stopped) return;
        try {
          if (row.status === "queued") this.resendQueuedTurn(row);
          else await this.followTurn(row);
        } catch (err) {
          this.log("warn", `slack-gateway: could not check turn ${row.turn_id}: ${errorText(err)}`);
          this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 30 });
        }
      }
    } finally {
      this.followBusy = false;
    }
  }

  private resendQueuedTurn(row: TurnRow): void {
    const request = parseTurnRequest(row.payload);
    if (!request) {
      this.setTurn(row.turn_id, { status: "failed", payload: null, last_error: "request lost" });
      return;
    }
    // Marked running at once, so the next check does not send it twice.
    this.setTurn(row.turn_id, { status: "running", next_check_at: null });
    void this.enqueueTurn(request.convKey, async () => {
      if (nowSeconds() - row.started_at > RESEND_WINDOW_SECONDS) {
        await this.failTurn(
          row.turn_id,
          request,
          {
            kind: "host_unavailable",
            resend: false,
            detail: row.last_error || "Paperclip did not accept it",
          },
          { gaveUp: true },
        );
        return;
      }
      await this.executePaperclipTurn(request, { turnId: row.turn_id, attempt: row.attempts });
    }).catch((err: unknown) => {
      this.log("error", `slack-gateway: resending ${row.turn_id} failed: ${errorText(err)}`);
    });
  }

  private trackFollowedRun(runId: string, request: SlackTurnRequest): void {
    // The run's tool calls find their Slack request through this.
    if (this.activeTurnsByRun.has(runId)) return;
    this.activeTurnsByRun.set(runId, {
      context: request.turnContext,
      fileReplyThread: request.fileReplyThread,
      fileShares: new Map(),
    });
  }

  /**
   * Check the run a turn is waiting on. When it has succeeded, deliver its reply. When it ended
   * otherwise, move to the run Paperclip started to retry it, or report the failure if there is
   * none.
   */
  private async followTurn(row: TurnRow): Promise<void> {
    const request = parseTurnRequest(row.payload);
    const runId = row.run_id ?? "";
    if (!request || !runId) {
      this.setTurn(row.turn_id, {
        status: "failed",
        payload: null,
        last_error: "nothing to follow",
      });
      return;
    }
    const ageSeconds = nowSeconds() - row.started_at;
    const lose = async (detail: string) => {
      this.activeTurnsByRun.delete(runId);
      await this.failTurn(row.turn_id, request, { kind: "outcome_unknown", resend: false, detail });
    };

    const run = await this.api.getRun(runId);
    if (this.stopped) return;
    if (!run) {
      if (!this.api.available() || ageSeconds > FOLLOW_WINDOW_SECONDS) {
        await lose("I could not read the run's result from Paperclip");
      } else {
        this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 30 });
      }
      return;
    }
    this.trackFollowedRun(runId, request);
    const now = Date.now();

    if (!run.terminal) {
      if (ageSeconds > FOLLOW_WINDOW_SECONDS) {
        await lose("the run had not finished after a day");
        return;
      }
      const retryAt = run.scheduledRetryAt?.getTime() ?? 0;
      const waitMs =
        run.status === "scheduled_retry" && retryAt > now
          ? Math.min(retryAt - now + 2_000, 5 * 60_000)
          : this.timing.followTickMs;
      if (run.status === "running") this.activeTurnChats.set(request.turnContext.chat_id, now);
      this.setTurn(row.turn_id, { next_check_at: nowSeconds() + Math.ceil(waitMs / 1000) });
      return;
    }

    if (run.succeeded) {
      try {
        await this.deliverReply(request, run.finalText);
        await this.completeTurn(row.turn_id, request, runId);
      } catch (err) {
        this.activeTurnsByRun.delete(runId);
        await this.failTurn(row.turn_id, request, classifyTurnFailure(err));
      }
      return;
    }

    const failure = classifyTurnFailure(
      new TurnRunError(run.status, { errorCode: run.errorCode, runError: run.error }),
    );
    const recent = await this.api.listRuns(this.config.companyId, this.config.agentId);
    if (this.stopped) return;
    if (failure.kind === "provider_limit") {
      // A run refused while the limit is known carries no provider message; the run that hit
      // the limit does.
      const hit = recent?.find((other) => other.errorCode === "provider_quota" && other.error);
      failure.providerHint ??= hit ? providerLimitHint(hit.errorCode, hit.error) : undefined;
      this.noteProviderLimit(failure.providerHint);
    }

    const retry = recent?.find((other) => other.retryOfRunId === run.id);
    if (retry) {
      this.activeTurnsByRun.delete(runId);
      this.trackFollowedRun(retry.id, request);
      this.setTurn(row.turn_id, {
        run_id: retry.id,
        next_check_at: nowSeconds(),
        failure_kind: failure.kind,
        last_error: failure.detail,
      });
      this.log(
        "info",
        `slack-gateway: run ${run.id} ended ${run.status}; following Paperclip's retry ${retry.id}`,
      );
      // A retry seconds away needs no announcement. One that waits does.
      const retryAt = retry.scheduledRetryAt;
      const waits =
        retry.status === "scheduled_retry" && retryAt && retryAt.getTime() - now > 90_000;
      if (waits && !(row.noticed & (NOTICED_MESSAGE | NOTICED_CARD))) {
        await this.noticeTurn(row.turn_id, request, waitingNotice(failure, retryAt), false);
      }
      return;
    }

    // Paperclip creates a retry within seconds of the run ending. Until then, none may yet exist.
    const endedAt = run.finishedAt?.getTime() ?? now;
    if (recent === null || now - endedAt < this.timing.retryAppearsWithinMs) {
      this.setTurn(row.turn_id, { next_check_at: nowSeconds() + (recent === null ? 30 : 5) });
      return;
    }
    this.activeTurnsByRun.delete(runId);
    await this.failTurn(row.turn_id, request, failure);
  }

  /**
   * Ask Paperclip whether it still accepts messages from this worker. After Paperclip bounces a
   * worker (a crash, or a changed plugin file) it disposes the host services the worker keeps
   * using, and every message is refused until the plugin is reloaded. Sending to a session that
   * cannot exist tells the two states apart without waking an agent.
   */
  async probeHost(): Promise<"ok" | "disposed" | "unknown"> {
    if (this.stopped || !this.config.companyId) return this.hostState;
    let state: "ok" | "disposed" | "unknown" = "unknown";
    try {
      await this.ctx.agents.sessions.sendMessage(HOST_PROBE_SESSION_ID, this.config.companyId, {
        prompt: "plugin host probe",
        reason: "plugin host probe",
      });
    } catch (err) {
      const message = errorText(err);
      if (message.includes("Session not found")) state = "ok";
      else if (message.includes(HOST_DISPOSED_MESSAGE)) state = "disposed";
    }
    if (this.stopped) return state;
    if (state === "disposed") {
      this.noteHostDisposed();
    } else {
      this.hostCheckedAt = Date.now();
      if (state === "ok") this.hostState = "ok";
    }
    return state;
  }

  private noteHostDisposed(): void {
    if (this.hostState !== "disposed") {
      this.log(
        "error",
        "slack-gateway: Paperclip disposed this worker's host services; no agent can start until the plugin is reloaded",
      );
    }
    this.hostState = "disposed";
    this.hostCheckedAt = Date.now();
    const asked = this.api.requestSelfReload({
      pluginKey: PLUGIN_ID,
      dataDir: this.config.dataDir,
      reason: "host services disposed",
    });
    if (asked) {
      this.selfReloadRequestedAt = Date.now();
      this.log("warn", "slack-gateway: asked Paperclip to reload the plugin");
    }
  }
}
