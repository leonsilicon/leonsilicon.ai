import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import {
  extractBeeperReceipt,
  getOrOpenAgentThread,
  type AgentLabel,
  type CodexRelay,
} from "#agent-threads";
import type { AgentFiles } from "#agent-files";
import { childEnv } from "#child-env";
import { RemoteBeeperTools } from "#beeper-remote";
import type { LeonPluginConfig } from "#config";
import type { SlackWebClient } from "#slack-client";
import type { SlackTurnContext } from "#slack-gateway";

const execFileAsync = promisify(execFile);

/** beeperd's answer to a download, with the file where the agent can open it. */
export async function handDownload(agentFiles: AgentFiles, result: unknown): Promise<unknown> {
  const saved = (result as { path?: unknown } | null)?.path;
  if (typeof saved !== "string") return result;
  return {
    ...(result as Record<string, unknown>),
    path: await agentFiles.give(saved, "beeper"),
    note: "Open it with your file or vision tools at this path. It is removed after two weeks.",
  };
}

export class BeeperAndGrokTools {
  private readonly config: LeonPluginConfig;
  private readonly slack: SlackWebClient;
  private readonly codexRelay: CodexRelay | null;
  private readonly getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly remote?: RemoteBeeperTools;

  constructor(opts: {
    config: LeonPluginConfig;
    slack: SlackWebClient;
    codexRelay: CodexRelay | null;
    getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.slack = opts.slack;
    this.codexRelay = opts.codexRelay;
    this.getActiveTurn = opts.getActiveTurn;
    this.log = opts.log;
    if (opts.config.beeperRemote) {
      this.remote = new RemoteBeeperTools(
        opts.config.beeperRemote,
        opts.config,
        opts.slack,
        opts.getActiveTurn,
      );
    }
  }

  private async runBeeper(args: string[]): Promise<unknown> {
    if (!existsSync(this.config.beeperBin)) {
      return {
        error: `beeperd binary not found at ${this.config.beeperBin}. Deploy beeperd on the Paperclip host first.`,
      };
    }
    try {
      const { stdout } = await execFileAsync(this.config.beeperBin, args, {
        env: childEnv({ BEEPERD_HOME: this.config.beeperHome }),
        timeout: 175_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const text = stdout.trim();
      if (!text) return { ok: true };
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || String(err)).trim();
      return { error: `beeperd failed: ${detail.slice(0, 1000)}` };
    }
  }

  private async routeAgentThread(
    agent: AgentLabel,
    params: Record<string, unknown>,
    runId?: string,
  ): Promise<
    | { ok: true; params: Record<string, unknown>; channel: string; root: string }
    | { ok: false; error: string }
  > {
    const turn = this.getActiveTurn(runId);
    const channel =
      (typeof params.slack_channel === "string" && params.slack_channel) || turn?.chat_id || "";
    const source =
      (typeof params.slack_thread_ts === "string" && params.slack_thread_ts) ||
      turn?.thread_id ||
      turn?.message_id ||
      "";
    if (!channel || !source) {
      return {
        ok: false,
        error: "Use the task's Slack channel ID and its exact root timestamp.",
      };
    }
    if (this.config.disabledFeatures.has("agent_threads") || !this.slack.token) {
      return {
        ok: true,
        params: { ...params, slack_channel: channel, slack_thread_ts: source },
        channel,
        root: source,
      };
    }
    try {
      const id = await this.slack.authTest();
      const team = turn?.scope_id || id.teamId;
      const root = await getOrOpenAgentThread(
        this.slack,
        team,
        channel,
        source,
        agent,
        randomUUID(),
      );
      if (agent === "Codex" && this.codexRelay && typeof params.room_id === "string") {
        if (!this.codexRelay.route(team, channel, root, params.room_id)) {
          return {
            ok: false,
            error: "That Codex conversation is already bound to another Beeper chat.",
          };
        }
      }
      return {
        ok: true,
        params: { ...params, slack_channel: channel, slack_thread_ts: root },
        channel,
        root,
      };
    } catch (err) {
      this.log(
        "warn",
        `agent-threads: could not open ${agent} thread in ${channel}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        error: `Could not open the ${agent} Slack conversation. Check channel access.`,
      };
    }
  }

  async callInboxTool(
    toolName: string,
    params: Record<string, unknown>,
    runId?: string,
  ): Promise<unknown> {
    if (this.remote) return this.remote.call("inbox", toolName, params, runId);
    let effectiveParams = params;
    const { agentFiles } = this.config;
    if (agentFiles && toolName === "send_file") {
      try {
        effectiveParams = { ...params, path: await agentFiles.toHost(String(params.path ?? "")) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    const isCodexHandoff =
      toolName === "send_message" &&
      Boolean(params.room_id) &&
      ("slack_channel" in params || "slack_thread_ts" in params);

    if (isCodexHandoff) {
      const routed = await this.routeAgentThread("Codex", params, runId);
      if (!routed.ok) return { error: routed.error };
      effectiveParams = routed.params;
    }

    const result = await this.runBeeper(["tool", toolName, JSON.stringify(effectiveParams)]);
    if (agentFiles && toolName === "download_attachment") {
      return handDownload(agentFiles, result);
    }

    if (isCodexHandoff && this.codexRelay && typeof effectiveParams.room_id === "string") {
      const channel = String(effectiveParams.slack_channel ?? "");
      const root = String(effectiveParams.slack_thread_ts ?? "");
      const rec = extractBeeperReceipt(result);
      if (rec.slack_identifier === `slack:${channel}/${root}` && rec.event_id) {
        this.codexRelay.accepted(channel, root, effectiveParams.room_id);
      }
    }
    return result;
  }

  async callGrokTool(
    toolName: string,
    params: Record<string, unknown>,
    runId?: string,
  ): Promise<unknown> {
    if (this.remote) return this.remote.call("grok", toolName, params, runId);
    let effectiveParams = params;
    if (toolName === "grok_bot_send") {
      const routed = await this.routeAgentThread("Grok Bot", params, runId);
      if (!routed.ok) return { error: routed.error };
      effectiveParams = routed.params;
    }
    return this.runBeeper([
      "extension",
      "slack22grokbot",
      toolName,
      JSON.stringify(effectiveParams),
    ]);
  }
}
