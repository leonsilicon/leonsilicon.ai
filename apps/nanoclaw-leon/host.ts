import path from "node:path";
import type { PluginContext } from "#agent-sessions";
import { BeeperAndGrokTools } from "#beeper-tools";
import { loadConfig, type LeonPluginConfig } from "#config";
import { PLUGIN_VERSION } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import { GmailSender } from "#gmail-send";
import { GmailTools } from "#gmail-tools";
import { GrokBoxBrowserService } from "#grok-box-browser";
import { MuseService } from "#muse";
import { HOST_API_VERSION, type NanoclawHostApi } from "#nanoclaw-host-api";
import { NanoclawRuns, type DeliveredReply } from "#nanoclaw-runs";
import { OrcaToolsService } from "#orca-tools";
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

  const runs = new NanoclawRuns({
    host,
    agentGroupId: group.id,
    dataDir: config.dataDir,
    log,
    onStrayReply: postStray,
    onFiles: shareFiles,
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
  if (!config.disabledFeatures.has("paperclip22muse")) muse.start();
  if (!config.disabledFeatures.has("slack22orca")) slack22orca.start();
  if (!config.disabledFeatures.has("grok_box_browser")) services.grokBox.start();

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
  });

  host.registerWebhook("leon/status", async (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await status()));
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
      services.grokBox.stop();
      slack22orca.stop();
      await gateway.stop();
      muse.stop();
      await toolServer.stop();
      runs.stop();
    },
  };
}
