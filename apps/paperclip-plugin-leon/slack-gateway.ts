import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import {
  autolinear,
  hermes22muse,
  slackAlwaysReact,
  slackAsLeonGuard,
  slackAutoJoin,
  slackFlatReplies,
} from "@-/ai.leonsilicon.configs.leon-policies";
import { attributedReply, CodexRelay, extractThreadReply, isCodexPost } from "#agent-threads";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID, TOOL_NAMES } from "#constants";
import {
  markdownToSlack,
  SlackFileShareUnconfirmedError,
  SlackSocketModeClient,
  SlackWebClient,
  splitSlackMrkdwn,
  type SlackFileShare,
  type SocketEnvelope,
} from "#slack-client";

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
}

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
  private readonly autoJoinStatePath: string;
  private autoJoinState: AutoJoinState = { members: {}, left: {} };
  private autoJoinTimer: ReturnType<typeof setInterval> | null = null;
  private turnsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private mostRecentTurn: SlackTurnContext | undefined;
  private settledLostTurnsCount = 0;

  constructor(opts: { ctx: PluginContext; config: LeonPluginConfig; hooks: SlackGatewayHooks }) {
    this.ctx = opts.ctx;
    this.config = opts.config;
    this.hooks = opts.hooks;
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
    `);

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
    return {
      slackConfigured: Boolean(this.config.slackBotToken),
      socketModeEnabled: this.config.slackSocketModeEnabled,
      socketConnected: this.socket?.connected ?? false,
      activeTurns: this.activeTurnsByRun.size,
      settledLostTurnsAtBoot: this.settledLostTurnsCount,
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
    // slack_lost_turns: settle any interrupted turns left over from a prior crash/restart
    if (!this.isDisabled("slack_lost_turns")) {
      this.settleInterruptedTurnsAtBoot();
    }
    this.codexRelay?.start();

    if (this.socket) {
      this.socket.start();
    } else {
      this.log(
        "info",
        "slack-gateway: Socket Mode disabled (slackSocketModeEnabled=false); tools & HTTP APIs ready",
      );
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

    if (this.config.autolinearToken && !this.isDisabled("hermes22muse")) {
      this.turnsHeartbeatTimer = setInterval(() => void this.reportActiveTurns(), 60_000);
    }
  }

  stop(): void {
    this.socket?.stop();
    this.codexRelay?.stop();
    if (this.autoJoinTimer) clearInterval(this.autoJoinTimer);
    if (this.turnsHeartbeatTimer) clearInterval(this.turnsHeartbeatTimer);
    this.db.close();
  }

  private settleInterruptedTurnsAtBoot(): void {
    const stale = this.db
      .prepare("SELECT turn_id, conv_key, channel, ts FROM active_turns WHERE status = 'running'")
      .all() as { turn_id: string; conv_key: string; channel: string; ts: string }[];
    if (!stale.length) return;
    const now = Math.floor(Date.now() / 1000);
    for (const row of stale) {
      this.db
        .prepare("UPDATE active_turns SET status = 'interrupted' WHERE turn_id = ?")
        .run(row.turn_id);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pending_recovery_notes(conv_key, settled_at) VALUES (?, ?)",
        )
        .run(row.conv_key, now);
      this.log(
        "info",
        `slack-lost-turns: lost Slack turn ${row.turn_id} (${row.channel}/${row.ts}) settled as interrupted`,
      );
    }
    this.settledLostTurnsCount = stale.length;
  }

  private consumeRecoveryNote(convKey: string): string | null {
    const row = this.db
      .prepare("SELECT settled_at FROM pending_recovery_notes WHERE conv_key = ?")
      .get(convKey);
    if (!row) return null;
    this.db.prepare("DELETE FROM pending_recovery_notes WHERE conv_key = ?").run(convKey);
    return LOST_TURN_NOTE;
  }

  private async reportActiveTurns(): Promise<void> {
    if (!this.config.autolinearToken) return;
    const now = Date.now();
    const runningChats: string[] = [];
    for (const [chat, seenAt] of this.activeTurnChats.entries()) {
      if (now - seenAt > 600_000) {
        this.activeTurnChats.delete(chat);
      } else {
        runningChats.push(chat);
      }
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

    // 4. slack_as_leon_guard: drop Hermes/autolinear posts as Leon; label Grok/Codex agent reports
    let isAgentReport = false;
    if (!this.isDisabled("slack_as_leon_guard")) {
      const decision = slackAsLeonGuard.prefilter(event, event);
      if (decision.action === "drop") {
        return;
      }
      if (decision.action === "label") {
        isAgentReport = true;
        if (decision.label?.text) event.text = decision.label.text;
        event._hermes_force_process = true;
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

    // Serialize turns per Slack conversation cleanly
    const prev = this.conversationChains.get(convKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        this.executePaperclipTurn({
          convKey,
          turnContext,
          fileReplyThread,
          event,
          initialFiles,
          autolinearPrefix,
          replyFlat,
          reportRoute,
          trackReaction,
        }),
      );
    this.conversationChains.set(convKey, next);
    await next;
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

  private async executePaperclipTurn(opts: {
    convKey: string;
    turnContext: SlackTurnContext;
    fileReplyThread?: SlackReplyThread;
    event: Record<string, unknown>;
    initialFiles: unknown[];
    autolinearPrefix: string;
    replyFlat: boolean;
    reportRoute: string;
    trackReaction: boolean;
  }): Promise<void> {
    const {
      convKey,
      turnContext,
      fileReplyThread,
      event,
      initialFiles,
      autolinearPrefix,
      replyFlat,
      reportRoute,
      trackReaction,
    } = opts;
    const { chat_id: channel, message_id: ts, thread_id: threadTs } = turnContext;

    if (!this.config.companyId || !this.config.agentId) {
      this.log("error", "slack-gateway: companyId or agentId not configured");
      if (trackReaction) {
        await this.slack.removeReaction(channel, ts, "eyes");
        await this.slack.addReaction(channel, ts, "x");
      }
      return;
    }

    const turnId = `${convKey}:${ts}:${Date.now()}`;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO active_turns(turn_id, conv_key, channel, ts, started_at, status) VALUES (?, ?, ?, ?, ?, 'running')",
      )
      .run(turnId, convKey, channel, ts, Math.floor(Date.now() / 1000));
    this.activeTurnChats.set(channel, Date.now());
    this.mostRecentTurn = turnContext;

    let succeeded = false;
    let activeRunId = "";
    let imageDir: string | undefined;
    try {
      // Optional hermes22muse Task Progress opening / routing metadata
      let taskProgressInfo:
        | Awaited<ReturnType<NonNullable<SlackGatewayHooks["onStartTaskThread"]>>>
        | undefined;
      if (this.hooks.onStartTaskThread) {
        taskProgressInfo = await this.hooks.onStartTaskThread(turnContext);
        turnContext.task_progress_ts = taskProgressInfo.progressTs;
        turnContext.is_top_level_follow_up = taskProgressInfo.followUp;
      }

      // Build complete turn prompt preserving all Hermes context blocks
      const contextBlocks: string[] = [];
      const recovery = this.consumeRecoveryNote(convKey);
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

      if (!this.isDisabled("hermes22muse") && this.config.slackOwnerUserId) {
        const guide = hermes22muse.guideForTurn(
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

      const messageText = String(event.text ?? "").trim();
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
      const prompt = [sourceLine, ...contextBlocks, "---", messageText || "(empty message)"].join(
        "\n\n",
      );

      const sendOnce = async (forceNew: boolean): Promise<string> => {
        const sessionId = await this.getOrCreatePaperclipSession(
          convKey,
          channel,
          threadTs ?? (replyFlat ? "top" : ts),
          forceNew,
        );

        return new Promise<string>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            if (activeRunId) this.activeTurnsByRun.delete(activeRunId);
            fn();
          };
          const watchdog = setTimeout(() => {
            finish(() => reject(new Error("Paperclip agent turn timed out after 10m")));
          }, 600_000);

          void this.ctx.agents.sessions
            .sendMessage(sessionId, this.config.companyId, {
              prompt,
              reason: `Slack message in #${turnContext.channel_name}`,
              onEvent: (ev: AgentSessionEvent) => {
                this.activeTurnChats.set(channel, Date.now());
                if (ev.eventType === "done") {
                  finish(() => resolve((ev.message ?? "").trim()));
                } else if (ev.eventType === "error") {
                  finish(() => reject(new Error(ev.message ?? "Paperclip agent run failed")));
                }
              },
            })
            .then((sent) => {
              if (settled) return;
              activeRunId = sent.runId;
              this.activeTurnsByRun.set(sent.runId, {
                context: turnContext,
                fileReplyThread,
                fileShares: new Map(),
              });
            })
            .catch((err) => {
              finish(() => reject(err));
            });
        });
      };

      let finalText: string;
      try {
        finalText = await sendOnce(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Session not found")) {
          this.db.prepare("DELETE FROM slack_sessions WHERE conv_key = ?").run(convKey);
          finalText = await sendOnce(true);
        } else {
          throw err;
        }
      }

      succeeded = true;
      const trimmed = finalText.trim();
      if (trimmed && trimmed !== "NO_REPLY") {
        let handledByProgress = false;
        if (this.hooks.onTaskTurnFinished) {
          const outcome = await this.hooks.onTaskTurnFinished(turnContext, trimmed);
          handledByProgress = outcome.handled;
        }
        if (!handledByProgress) {
          const replyThreadTs = replyFlat ? undefined : (threadTs ?? ts);
          const chunks = splitSlackMrkdwn(markdownToSlack(trimmed));
          for (const chunk of chunks) {
            await this.slack.postMessage({
              channel,
              thread_ts: replyThreadTs,
              text: chunk,
            });
          }
        }
      }
    } catch (err) {
      this.log(
        "error",
        `slack-gateway: turn failed in ${channel}/${ts}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (activeRunId) this.activeTurnsByRun.delete(activeRunId);
      this.activeTurnChats.delete(channel);
      if (imageDir) {
        await rm(imageDir, { recursive: true, force: true }).catch(() => {
          this.log("warn", "slack-gateway: could not clean up temporary image attachments");
        });
      }
      this.db
        .prepare("UPDATE active_turns SET status = ? WHERE turn_id = ?")
        .run(succeeded ? "done" : "failed", turnId);
      if (trackReaction) {
        await this.slack.removeReaction(channel, ts, "eyes");
        await this.slack.addReaction(channel, ts, succeeded ? "white_check_mark" : "x");
      }
    }
  }
}
