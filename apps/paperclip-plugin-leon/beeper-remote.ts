import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord, type CodexRouteRequest } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  BeeperFiles,
  CodexRoutes,
  McpClient,
  RemoteEndpoint,
  RemoteError,
  codexReceiptMatches,
  localFileResult,
  toolValue,
} from "@-/ai.leonsilicon.services.beeper-mcp-client";
import {
  findAgentThread,
  openAgentThread,
  recoverAgentThread,
  type AgentLabel,
} from "#agent-threads";
import type { LeonPluginConfig } from "#config";
import type { SlackWebClient } from "#slack-client";
import type { SlackTurnContext } from "#slack-gateway";

const coordinatesError = "Use the task's Slack channel ID and its exact root timestamp.";
const keyPattern = /^[\w.:@!#+=-]{1,128}$/u;
const grokKeyPattern = /^[A-Za-z0-9._:-]{1,128}$/u;
const writes = new Set([
  "send_message",
  "send_file",
  "send_reaction",
  "grok_bot_send",
  "grok_task_complete",
]);

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function endpoint(url: string, token: string) {
  if (!url || !token)
    throw new RemoteError("Remote Beeper capability is not configured.", "bad_configuration");
  return new RemoteEndpoint(url, token);
}

/** Only the remote path uses this store. An unresolved Slack post keeps its reservation. */
class ThreadOpens {
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private withDb<T>(use: (db: DatabaseSync) => T): T {
    const dir = path.join(this.dataDir, "agent-threads");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const db = new DatabaseSync(path.join(dir, "remote-opens.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(`
        CREATE TABLE IF NOT EXISTS opens (key TEXT PRIMARY KEY, root TEXT);
        CREATE TABLE IF NOT EXISTS root_intent (intent TEXT PRIMARY KEY, key TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS codex_intent (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS grok_pending (intent TEXT PRIMARY KEY, key TEXT NOT NULL);
      `);
      return use(db);
    } finally {
      db.close();
    }
  }

  pendingGrok(intent: string, proposed: string): string {
    return this.withDb((db) => {
      db.prepare("INSERT OR IGNORE INTO grok_pending VALUES (?, ?)").run(intent, proposed);
      return String(db.prepare("SELECT key FROM grok_pending WHERE intent = ?").get(intent)?.key);
    });
  }

  settleGrok(intent: string, key: string): void {
    this.withDb((db) =>
      db.prepare("DELETE FROM grok_pending WHERE intent = ? AND key = ?").run(intent, key),
    );
  }

  bindCodex(key: string, args: Record<string, unknown>): void {
    const { slack_channel: _channel, slack_thread_ts: _root, ...send } = args;
    const identity = digest([send.room_id, key]);
    const payload = digest(Object.entries(send).sort(([a], [b]) => a.localeCompare(b)));
    this.withDb((db) => {
      db.prepare("INSERT OR IGNORE INTO codex_intent VALUES (?, ?)").run(identity, payload);
      if (
        db.prepare("SELECT payload FROM codex_intent WHERE key = ?").get(identity)?.payload !==
        payload
      ) {
        throw new RemoteError(
          "That Codex idempotency key already names a different send.",
          "conflict",
        );
      }
    });
  }

  async open(
    opening: { logical: string; key: string; operation: string },
    post: (key: string) => Promise<string>,
    recover: (key: string) => Promise<string | null>,
  ): Promise<string> {
    const { logical, key: proposed, operation } = opening;
    const { key, reserved } = this.withDb((db) => {
      db.exec("BEGIN IMMEDIATE");
      const existing = db.prepare("SELECT key FROM root_intent WHERE intent = ?").get(logical)?.key;
      const key = typeof existing === "string" ? existing : proposed;
      db.prepare("INSERT OR IGNORE INTO root_intent VALUES (?, ?)").run(logical, key);
      const inserted = db.prepare("INSERT OR IGNORE INTO opens (key) VALUES (?)").run(key).changes;
      const reserved = inserted
        ? null
        : db.prepare("SELECT root FROM opens WHERE key = ?").get(key);
      db.exec("COMMIT");
      return { key, reserved };
    });
    if (typeof reserved?.root === "string") return reserved.root;
    const read = () => recover(key).catch(() => null);
    const root = reserved ? await read() : await post(key).catch(read);
    if (!root)
      throw new RemoteError(
        `Slack thread opening is unresolved. Retry with idempotency key ${operation} to check its receipt (reservation ${key}).`,
        "unknown",
      );
    this.withDb((db) => db.prepare("UPDATE opens SET root = ? WHERE key = ?").run(root, key));
    return root;
  }
}

export class RemoteBeeperTools {
  private readonly remote: NonNullable<LeonPluginConfig["beeperRemote"]>;
  private readonly config: LeonPluginConfig;
  private readonly slack: SlackWebClient;
  private readonly getTurn: (runId?: string) => SlackTurnContext | undefined;
  private inbox?: McpClient;
  private grok?: McpClient;
  private readonly opens: ThreadOpens;

  constructor(
    remote: NonNullable<LeonPluginConfig["beeperRemote"]>,
    config: LeonPluginConfig,
    slack: SlackWebClient,
    getTurn: (runId?: string) => SlackTurnContext | undefined,
  ) {
    this.remote = remote;
    this.config = config;
    this.slack = slack;
    this.getTurn = getTurn;
    this.opens = new ThreadOpens(config.dataDir);
  }

  private async routeThread(
    agent: AgentLabel,
    args: Record<string, unknown>,
    key: string,
    runId?: string,
    onlyExisting = false,
  ) {
    const turn = this.getTurn(runId);
    const channel = args.slack_channel ?? turn?.chat_id;
    const source = args.slack_thread_ts ?? turn?.thread_id ?? turn?.message_id;
    if (
      typeof channel !== "string" ||
      !/^[CG][A-Z0-9]{1,63}$/.test(channel) ||
      typeof source !== "string" ||
      !/^[0-9]{1,16}\.[0-9]{6}$/.test(source) ||
      (turn?.chat_id && turn.chat_id !== channel)
    )
      throw new RemoteError(coordinatesError, "bad_argument");
    if (this.config.disabledFeatures.has("agent_threads") || !this.slack.token) {
      throw new RemoteError(
        "Agent thread routing needs the authenticated Slack app.",
        "unavailable",
      );
    }
    const { teamId: team } = await this.slack.authTest().catch(() => {
      throw new RemoteError("Could not verify the Slack workspace.");
    });
    if (!/^T[A-Z0-9]{1,63}$/.test(team) || (turn?.scope_id && turn.scope_id !== team)) {
      throw new RemoteError("Could not verify the Slack workspace.", "refused");
    }
    const existing = await findAgentThread(this.slack, channel, source, agent, true).catch(() => {
      throw new RemoteError("Could not read the dedicated Slack thread.");
    });
    if (onlyExisting && !existing) throw new RemoteError(coordinatesError, "bad_argument");
    const openKey = digest([team, channel, source, agent, key]);
    const logical = digest([
      team,
      channel,
      source,
      agent,
      Object.entries(args)
        .filter(([name]) => name !== "idempotency_key")
        .sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const root =
      existing ??
      (await this.opens.open(
        { logical, key: openKey, operation: key },
        (reserved) => openAgentThread(this.slack, team, channel, source, agent, reserved, true),
        (reserved) => recoverAgentThread(this.slack, team, channel, source, agent, reserved),
      ));
    return {
      team,
      channel,
      root,
      args: { ...args, slack_channel: channel, slack_thread_ts: root },
    };
  }

  private operationKey(tool: string, args: Record<string, unknown>, runId?: string): string {
    if (args.idempotency_key !== undefined) {
      const pattern = tool.startsWith("grok_") ? grokKeyPattern : keyPattern;
      if (typeof args.idempotency_key !== "string" || !pattern.test(args.idempotency_key)) {
        throw new RemoteError("Invalid idempotency key.", "bad_argument");
      }
      return args.idempotency_key;
    }
    // The Paperclip SDK supplies a run ID but no call ID. Repeated identical
    // invocations within that run share the send intent.
    return runId
      ? digest([runId, tool, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))])
      : randomUUID();
  }

  async call(
    service: "inbox" | "grok",
    tool: string,
    params: Record<string, unknown>,
    runId?: string,
  ): Promise<Record<string, unknown>> {
    try {
      if (
        ["slack_follow_up", "from_grok_relay", "fromGrokRelay", "upload_id"].some(
          (key) => key in params,
        )
      ) {
        throw new RemoteError("Internal relay and upload arguments are reserved.", "refused");
      }
      const key = writes.has(tool) ? this.operationKey(tool, params, runId) : undefined;
      if (service === "grok") {
        const client = (this.grok ??= new McpClient(
          endpoint(this.remote.grokUrl, this.remote.grokToken),
        ));
        const { idempotency_key: _key, ...publicArgs } = params;
        const routed =
          tool === "grok_bot_send" || tool === "grok_task_complete"
            ? await this.routeThread(
                "Grok Bot",
                publicArgs,
                key ?? "",
                runId,
                tool === "grok_task_complete",
              )
            : null;
        const args = routed?.args ?? publicArgs;
        if (!key || !routed) return toolValue(await client.callTool(tool, args, { key }));
        const intent = digest([
          this.remote.grokUrl,
          routed.team,
          tool,
          Object.entries(args).sort(([a], [b]) => a.localeCompare(b)),
          params.idempotency_key ?? null,
        ]);
        const operationKey = this.opens.pendingGrok(intent, key);
        let value: Record<string, unknown>;
        try {
          value = toolValue(await client.callTool(tool, args, { key: operationKey }));
        } catch (error) {
          if (
            error instanceof RemoteError &&
            error.status !== undefined &&
            error.status < 500 &&
            error.status !== 429
          ) {
            this.opens.settleGrok(intent, operationKey);
            throw error;
          }
          return {
            error: {
              code: "unknown",
              message:
                "The Grok outcome is unknown. Retry the same operation to check its receipt.",
              idempotency_key: operationKey,
            },
          };
        }
        if (isRecord(value.error) && ["pending", "unknown"].includes(String(value.error.code)))
          return { ...value, error: { ...value.error, idempotency_key: operationKey } };
        this.opens.settleGrok(intent, operationKey);
        return value;
      }

      const host = endpoint(this.remote.inboxUrl, this.remote.inboxToken);
      const client = (this.inbox ??= new McpClient(host));
      const files = new BeeperFiles(host, {
        downloads: path.resolve(this.config.dataDir, "beeper-downloads"),
        stateDir: path.resolve(this.config.beeperHome, "state"),
        credentials: path.resolve(this.config.dataDir, "env"),
      });
      let args = key ? { ...params, idempotency_key: key } : params;
      const hasSlack = "slack_channel" in args || "slack_thread_ts" in args;
      if (tool === "send_message" || tool === "send_file") {
        const conversation = toolValue(
          await client.callTool("get_conversation", { room_id: args.room_id }),
        );
        if (conversation.error) return conversation;
        if (typeof conversation.network !== "string" || conversation.room_id !== args.room_id) {
          throw new RemoteError("Could not verify the Beeper conversation.");
        }
        if (conversation.network === "grok") {
          throw new RemoteError(
            "Grok Bot requests must use grok_bot_send. Reply to an existing task bot in its Slack thread.",
            "refused",
          );
        }
        if (tool === "send_message") {
          if (conversation.network === "chatgpt") {
            if (!hasSlack) throw new RemoteError(coordinatesError, "bad_argument");
            return await this.sendCodex(host, client, args, key!, runId);
          }
          if (hasSlack)
            throw new RemoteError(
              "Slack coordinates are only for Silicon Dot handoffs.",
              "bad_argument",
            );
        }
      }
      let local: string | undefined;
      if (tool === "send_file") {
        const staged = await files.upload(args);
        args = staged.args;
        local = staged.path;
      }
      const value = toolValue(await client.callTool(tool, args, { key }));
      if (value.error || value.ok === false) return value;
      if (local) return localFileResult(value, local);
      if (tool === "download_attachment") return await files.download(value, params);
      return value;
    } catch (error) {
      if (error instanceof RemoteError)
        return { error: { code: error.code, message: error.message } };
      return {
        error: {
          code: "unavailable",
          message: "The remote Beeper operation could not be completed.",
        },
      };
    }
  }

  private async sendCodex(
    host: RemoteEndpoint,
    client: McpClient,
    args: Record<string, unknown>,
    key: string,
    runId?: string,
  ) {
    const routes = new CodexRoutes(endpoint(host.url.origin, this.remote.routeToken));
    this.opens.bindCodex(key, args);
    const thread = await this.routeThread("Codex", args, key, runId);
    const route: CodexRouteRequest = {
      team: thread.team,
      channel: thread.channel,
      root: thread.root,
      roomId: String(args.room_id),
      idempotencyKey: key,
    };
    const reservation = await routes.reserve(route);
    if (reservation.state === "ready") return { ...reservation.receipt };
    const result = toolValue(await client.callTool("send_message", thread.args, { key }));
    if (result.error || result.ok === false) return result;
    if (!codexReceiptMatches(result, route)) {
      throw new RemoteError("The send receipt does not match the reserved Codex route.", "unknown");
    }
    try {
      await routes.confirm(route, result);
      return result;
    } catch {
      // The relay can recover this exact initial receipt from the inbox ledger.
      return { ...result, route_pending: true };
    }
  }
}
