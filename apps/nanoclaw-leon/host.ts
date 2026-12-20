import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import { BeeperAndGrokTools } from "#beeper-tools";
import { loadConfig, type LeonPluginConfig } from "#config";
import { PLUGIN_VERSION } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import { GmailSender } from "#gmail-send";
import { GmailTools } from "#gmail-tools";
import { GrokBoxBrowserService } from "#grok-box-browser";
import { MuseService } from "#muse";
import { HOST_API_VERSION, type NanoclawHostApi } from "#nanoclaw-host-api";
import { OutsideMonitor } from "#outside-monitor";
import { ProviderFailover } from "#provider-failover";
import { LEON_CHANNEL, NanoclawRuns, type DeliveredReply } from "#nanoclaw-runs";
import { OrcaToolsService } from "#orca-tools";
import type { SlackApiResponse } from "#slack-client";
import { SlackGateway } from "#slack-gateway";
import { OwnThreadReplyService } from "#slack-own-thread-reply";
import { Slack22OrcaService } from "#slack22orca";
import { ToolServer } from "#tool-server";
import { buildTools, type ToolServices } from "#tools";

/** The name of the agent plugin whose MCP server reaches the tool server. */
export const PLUGIN_NAME = "leon";

export interface LeonHost {
  /** The `leon-slack` channel adapter, for NanoClaw to deliver the agent's replies to. */
  channel: NanoclawRuns["adapter"];
  config: LeonPluginConfig;
  services: ToolServices;
  runs: NanoclawRuns;
  status(): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

/** A Slack thread key of the gateway ("top" for a channel's top level) as a `thread_ts`. */
function threadTsOf(threadId: string | null): string | undefined {
  return threadId && /^\d+\.\d+$/.test(threadId) ? threadId : undefined;
}

/**
 * The provider's error for a failed turn, from the group's conversation archive
 * (`groups/<folder>/conversations/*.md`): the newest archive written since the run started whose
 * last exchange is of this conversation and ended in an error. NanoClaw's own notice for such a
 * turn is generic.
 */
export async function archivedProviderError(
  conversationsDir: string,
  failed: { platformId: string; startedAt: number },
): Promise<string | undefined> {
  const names = await readdir(conversationsDir).catch(() => [] as string[]);
  const recent: { file: string; mtime: number }[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(conversationsDir, name);
    const info = await stat(file).catch(() => null);
    if (info && info.mtimeMs >= failed.startedAt - 2_000)
      recent.push({ file, mtime: info.mtimeMs });
  }
  recent.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of recent.slice(0, 10)) {
    const text = await readFile(file, "utf8").catch(() => "");
    const last = text.slice(text.lastIndexOf("Archived: "));
    if (!/Status: error/.test(last.split("\n", 1)[0] ?? "")) continue;
    if (!last.includes(`:${LEON_CHANNEL}:${failed.platformId}"`)) continue;
    const error = last.match(/\*\*Assistant\*\*: Error: ([^\n]+)/)?.[1]?.trim();
    if (error) return error;
  }
  return undefined;
}

/**
 * The Slack channel the agent posts its updates for Leon in (an email that woke it, a scheduled
 * task's result), found or created, with Leon invited, and given to the agent as the destination
 * named after the channel (`<message to="feed-nanoclaw">`). Without it the agent had only the
 * destinations of the channels it had worked in, and posted such updates in one of those.
 */
export async function ensureFeedChannel(opts: {
  slack: { call(method: string, params?: Record<string, unknown>): Promise<SlackApiResponse> };
  host: Pick<NanoclawHostApi, "ensureConversation">;
  agentGroupId: string;
  name: string;
  ownerUserId: string;
}): Promise<string> {
  const { slack, name } = opts;
  let channel: { id: string; member: boolean } | null = null;
  let cursor = "";
  do {
    const res = await slack.call("conversations.list", {
      types: "public_channel,private_channel",
      exclude_archived: true,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    if (!res.ok) throw new Error(`conversations.list: ${String(res.error)}`);
    const list = (res.channels ?? []) as { id: string; name: string; is_member?: boolean }[];
    const found = list.find((c) => c.name === name);
    if (found) channel = { id: found.id, member: Boolean(found.is_member) };
    cursor = String(
      (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor ?? "",
    );
  } while (!channel && cursor);

  if (!channel) {
    const res = await slack.call("conversations.create", { name });
    const id = (res.channel as { id?: string } | undefined)?.id;
    if (!res.ok || !id) throw new Error(`conversations.create #${name}: ${String(res.error)}`);
    channel = { id, member: true };
    if (opts.ownerUserId) {
      const invited = await slack.call("conversations.invite", {
        channel: id,
        users: opts.ownerUserId,
      });
      if (!invited.ok) throw new Error(`conversations.invite #${name}: ${String(invited.error)}`);
    }
  } else if (!channel.member) {
    const res = await slack.call("conversations.join", { channel: channel.id });
    if (!res.ok) throw new Error(`conversations.join #${name}: ${String(res.error)}`);
  }

  await opts.host.ensureConversation({
    channelType: LEON_CHANNEL,
    platformId: channel.id,
    name: `#${name}`,
    agentGroupId: opts.agentGroupId,
    localName: name,
  });
  return channel.id;
}

/**
 * Start everything the Paperclip plugin ran, inside NanoClaw's host process: the Slack gateway
 * with all its policies, the services behind the agent's tools, and the tool server the `leon`
 * plugin's MCP server calls. Called by the fork's `src/modules/leon/index.ts`.
 */
export async function startLeon(host: NanoclawHostApi): Promise<LeonHost> {
  if (host.version !== HOST_API_VERSION) {
    throw new Error(
      `leon: built for host API v${String(HOST_API_VERSION)}, NanoClaw gives v${String(host.version)}`,
    );
  }
  const config = await loadConfig();
  const log = (level: "info" | "warn" | "error", message: string) => host.log(level, message);

  const groupRef = config.agentId || process.env.LEON_AGENT_GROUP || "leon";
  const group = await host.findAgentGroup(groupRef);
  if (!group) throw new Error(`leon: no NanoClaw agent group ${groupRef}`);
  config.agentId = group.id;

  let gatewayRef: SlackGateway | null = null;
  const postStray = async (reply: DeliveredReply) => {
    // A reply that belongs to no run of the gateway: a scheduled task's, or one the agent wrote
    // after its run ended. It goes to the conversation it was written in.
    const slack = gatewayRef?.slack;
    if (!slack || !reply.text) return;
    const res = await slack.postMessage({
      channel: reply.platformId,
      text: reply.text,
      thread_ts: threadTsOf(reply.threadId),
    });
    if (!res.ok) log("warn", `leon: posting a reply outside a run failed: ${String(res.error)}`);
  };
  const shareFiles = async (reply: DeliveredReply) => {
    const slack = gatewayRef?.slack;
    if (!slack) return;
    for (const file of reply.files) {
      await slack
        .uploadThreadFile(reply.platformId, threadTsOf(reply.threadId) ?? "", {
          filename: file.filename,
          bytes: Buffer.from(file.data),
        })
        .catch((err) => log("warn", `leon: sharing ${file.filename} failed: ${String(err)}`));
    }
  };

  // Assigned once the run layer exists; a run cannot fail before then.
  let failover: ProviderFailover | null = null;
  const runs = new NanoclawRuns({
    host,
    agentGroupId: group.id,
    dataDir: config.dataDir,
    log,
    onStrayReply: postStray,
    onFiles: shareFiles,
    onFailed: (run) => void failover?.runFailed(run),
    explainFailure: async (failed) => {
      // The archive is written as the turn ends; give it a moment.
      const dir = path.join(host.groupDir(group.id), "conversations");
      return (
        (await archivedProviderError(dir, failed)) ??
        (await new Promise((resolve) => setTimeout(resolve, 1_500)).then(() =>
          archivedProviderError(dir, failed),
        ))
      );
    },
  });

  const ctx: PluginContext = {
    agents: { sessions: runs.sessions },
    logger: {
      info: (m) => host.log("info", m),
      warn: (m) => host.log("warn", m),
      error: (m) => host.log("error", m),
      debug: (m) => host.log("debug", m),
    },
  };

  let museRef: MuseService | null = null;
  let orcaRelayRef: Slack22OrcaService | null = null;
  const gateway = new SlackGateway({
    ctx,
    config,
    api: runs,
    hooks: {
      onMuseThreadReply: (event, team, channel, root, ts, actor, text) =>
        museRef?.receiveSlackReply(event, team, channel, root, ts, actor, text) ?? false,
      onOrcaThreadReply: (event, team, channel, root, ts, actor, text) =>
        orcaRelayRef?.receiveSlackReply(event, team, channel, root, ts, actor, text) ?? false,
      onOrcaCommand: (params) => orcaRelayRef?.handleCommand(params) ?? Promise.resolve(null),
      onPeerReportEdit: (channel, event) =>
        museRef?.onPeerReportEdit(channel, event) ?? Promise.resolve(),
      onStartTaskThread: (turn) => museRef?.onStartTaskThread(turn) ?? Promise.resolve({}),
      onTaskTurnFinished: (turn, finalText, opts) =>
        museRef?.onTaskTurnFinished(turn, finalText, opts) ?? Promise.resolve({ handled: false }),
      onTaskTurnNotice: (turn, notice) =>
        museRef?.onTaskTurnNotice(turn, notice) ?? Promise.resolve(false),
    },
  });
  gatewayRef = gateway;

  const getActiveTurn = (runId?: string) => gateway.getActiveSlackTurn(runId);
  const muse = new MuseService({ config, slack: gateway.slack, getActiveTurn, log });
  museRef = muse;
  const slack22orca = new Slack22OrcaService({ config, slack: gateway.slack, getActiveTurn, log });
  orcaRelayRef = slack22orca;
  const services: ToolServices = {
    gateway,
    dropbox: new DropboxTaskMemoryService({ config, log }),
    gmail: new GmailTools(config),
    gmailSend: new GmailSender(config, (runId) => gateway.ownerRequestActive(runId)),
    ownThread: new OwnThreadReplyService({ slack: gateway.slack, config, log }),
    muse,
    slack22orca,
    grokBox: new GrokBoxBrowserService({ config, log }),
    beeper: new BeeperAndGrokTools({
      config,
      slack: gateway.slack,
      codexRelay: gateway.codexRelay,
      getActiveTurn,
      log,
    }),
    orca: new OrcaToolsService(config),
  };
  const tools = buildTools(services);

  const toolServer = new ToolServer({
    host: process.env.LEON_TOOLS_HOST || "172.17.0.1",
    port: Number(process.env.LEON_TOOLS_PORT || 7911),
    tools: () => tools,
    runOf: (sessionId) => runs.currentRun(sessionId),
    agentGroupId: group.id,
    log,
  });
  await toolServer.start();
  toolServer.writeHostFile(path.join(host.groupDir(group.id), "plugin-data", PLUGIN_NAME));

  runs.start();
  gateway.start();
  if (config.slackBotToken) {
    await ensureFeedChannel({
      slack: gateway.slack,
      host,
      agentGroupId: group.id,
      name: config.feedChannel,
      ownerUserId: config.slackOwnerUserId,
    }).catch((err) => log("error", `leon: the #${config.feedChannel} destination: ${String(err)}`));
  }
  if (!config.disabledFeatures.has("paperclip22muse")) muse.start();
  if (!config.disabledFeatures.has("slack22orca")) slack22orca.start();
  if (!config.disabledFeatures.has("grok_box_browser")) services.grokBox.start();

  // The provider switch: off until a backup provider is named (LEON_FAILOVER=claude).
  if (config.failoverProvider) {
    failover = new ProviderFailover({
      agentGroupId: group.id,
      backup: config.failoverProvider,
      timeZone: config.timeZone,
      dataDir: config.dataDir,
      log,
      setProvider: (id, provider) => host.setProvider(id, provider),
      getProvider: (id) => host.getProvider(id),
      busy: () => runs.liveCount() > 0,
      notify: async (text) => {
        const slack = gatewayRef?.slack;
        if (!slack || !config.slackOwnerUserId) return;
        await slack.postMessage({ channel: config.slackOwnerUserId, text });
      },
    });
    failover.start();
  }

  // What the Paperclip watchdog did for the outside monitor: off until the token is set at cutover.
  const monitor = config.monitorToken
    ? new OutsideMonitor({
        url: config.monitorUrl,
        token: config.monitorToken,
        dataDir: config.dataDir,
        log,
        problems: () => (gateway.status().healthy ? [] : ["slack-gateway"]),
      })
    : null;
  monitor?.start();

  const status = async (): Promise<Record<string, unknown>> => ({
    module: "leon",
    version: PLUGIN_VERSION,
    agentGroup: group.folder,
    provider: await host.getProvider(group.id).catch(() => null),
    gateway: gateway.status(),
    dropboxConfigured: services.dropbox.available(),
    gmailConfigured: services.gmail.available(),
    gmailSendConfigured: services.gmailSend.available(),
    disabledFeatures: [...config.disabledFeatures],
    failover: failover ? { backup: config.failoverProvider, ...failover.state() } : null,
    outsideMonitor: monitor
      ? { ...monitor.status(), lastBackup: await monitor.lastBackup() }
      : null,
  });

  // NanoClaw routes /webhook/<one segment>.
  host.registerWebhook("leon-status", async (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await status()));
  });

  // Sends a backup set now (POST), answering how it went.
  host.registerWebhook("leon-backup", async (req, res) => {
    const answer = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") return answer(405, { error: "POST to send a backup set now" });
    if (!monitor) return answer(409, { error: "LEON_MONITOR_TOKEN is not set" });
    answer(200, await monitor.backup());
  });

  // A smoke test of the agent without Slack: one prompt through the same sessions and runs the
  // gateway uses, answered with how the run ended. NanoClaw's webhook server listens on 127.0.0.1,
  // which agent containers cannot reach.
  host.registerWebhook("leon-turn", async (req, res) => {
    const answer = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") return answer(405, { error: "POST a JSON {prompt}" });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let prompt = "";
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { prompt?: unknown };
      if (typeof body.prompt === "string") prompt = body.prompt;
    } catch {
      return answer(400, { error: "body is not JSON" });
    }
    if (!prompt) return answer(400, { error: "no prompt" });
    const turn = `smoke-${Date.now()}`;
    const { sessionId } = await runs.sessions.create(group.id, config.companyId, {
      taskKey: `leon:smoke:${turn}`,
      reason: `Slack conversation leon-smoke/${turn}`,
    });
    const ended = new Promise<AgentSessionEvent>((resolve) => {
      void runs.sessions.sendMessage(sessionId, config.companyId, {
        prompt,
        reason: `smoke test ${turn}`,
        onEvent: (event) => {
          if (event.eventType === "done" || event.eventType === "error") resolve(event);
        },
      });
    });
    const event = await Promise.race([
      ended,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10 * 60_000).unref()),
    ]);
    if (!event) return answer(504, { sessionId, error: "no end within 10 minutes" });
    answer(200, { sessionId, run: await runs.getRun(event.runId), event });
  });

  log(
    "info",
    `leon v${PLUGIN_VERSION} started for agent group ${group.folder} (dataDir=${config.dataDir})`,
  );

  return {
    channel: runs.adapter,
    config,
    services,
    runs,
    status,
    async stop() {
      monitor?.stop();
      failover?.stop();
      services.grokBox.stop();
      slack22orca.stop();
      await gateway.stop();
      muse.stop();
      await toolServer.stop();
      runs.stop();
    },
  };
}
