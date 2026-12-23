import { mkdir, readdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import { BeeperAndGrokTools } from "#beeper-tools";
import { loadConfig, type LeonPluginConfig } from "#config";
import { AgentFiles, DOWNLOAD_KINDS } from "#agent-files";
import { PLUGIN_VERSION, TOOL_NAMES } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import { GmailSender } from "#gmail-send";
import { GmailTools } from "#gmail-tools";
import { GrokBoxBrowserService } from "#grok-box-browser";
import { MuseService } from "#muse";
import { ADDED_MEMBERS, HOST_API_VERSION, type NanoclawHostApi } from "#nanoclaw-host-api";
import { OutsideMonitor } from "#outside-monitor";
import { ProviderFailover } from "#provider-failover";
import { LEON_CHANNEL, NanoclawRuns, type DeliveredFiles } from "#nanoclaw-runs";
import { OrcaToolsService } from "#orca-tools";
import { threadTsOf } from "#reply-outbox";
import { SlackFileShareUnconfirmedError, type SlackApiResponse } from "#slack-client";
import { SlackGateway } from "#slack-gateway";
import { SLACK_IMAGES_DIR } from "#slack-images";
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

/** Docker's bridge: this host, as the agent's container reaches it. */
const TOOLS_HOST = process.env.LEON_TOOLS_HOST || "172.17.0.1";

/** Tools that show Leon something in Slack, or take his task to someone who does. */
const ANSWERING_TOOLS = new Set<string>([
  TOOL_NAMES.slackTaskProgress,
  TOOL_NAMES.slackReplyOwnThread,
  TOOL_NAMES.gmailAttachToSlack,
  TOOL_NAMES.museHandoff,
  TOOL_NAMES.museReply,
  TOOL_NAMES.slack22orcaDelegate,
  TOOL_NAMES.grokBotSend,
  TOOL_NAMES.beeperSendMessage,
  TOOL_NAMES.beeperSendFile,
]);

/** How long the files of one message are tried. NanoClaw gives a delivery a minute. */
const FILE_TRIES_MS = 40_000;
/** The feed channel is looked for again after this long while Slack does not give it. */
const FEED_RETRY_MS = 5 * 60_000;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Slack's attachments were kept in the module's own data, which the agent cannot open. They move
 * to the agent's folder once, so that what earlier turns were sent can be opened after all.
 */
async function moveAttachments(dataDir: string, filesDir: string): Promise<void> {
  const from = path.join(dataDir, SLACK_IMAGES_DIR);
  const to = path.join(filesDir, SLACK_IMAGES_DIR);
  if (!(await stat(from).catch(() => null)) || (await stat(to).catch(() => null))) return;
  await mkdir(filesDir, { recursive: true, mode: 0o700 });
  await rename(from, to);
}

/** Share files in a conversation, trying again while Slack is away. Those it did not take. */
export async function shareFiles(
  slack: Pick<SlackGateway["slack"], "uploadThreadFile">,
  { platformId, threadId, files }: DeliveredFiles,
  opts: { triesMs?: number; pauseMs?: number } = {},
): Promise<{ filename: string; reason: string }[]> {
  const end = Date.now() + (opts.triesMs ?? FILE_TRIES_MS);
  const missed: { filename: string; reason: string }[] = [];
  for (const file of files) {
    for (let pause = opts.pauseMs ?? 1_000; ; pause *= 2) {
      try {
        await slack.uploadThreadFile(platformId, threadTsOf(threadId) ?? "", {
          filename: file.filename,
          bytes: Buffer.from(file.data),
        });
        break;
      } catch (err) {
        // Slack may have shared it: a second try could show it twice.
        const unsure = err instanceof SlackFileShareUnconfirmedError;
        if (unsure || file.data.length === 0 || Date.now() + pause > end) {
          missed.push({ filename: file.filename, reason: errorText(err) });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }
  return missed;
}

/**
 * The provider's error for a failed turn, from the group's conversation archive
 * (`groups/<folder>/conversations/*.md`): the newest archive written since the run started whose
 * last exchange is of this conversation and ended in an error. NanoClaw's own notice for such a
 * turn is generic.
 *
 * The archive names the conversation as the agent was shown it: by its destination
 * (`slack-<channel id>`, or `localName` for one that has its own), or by its address when it has none.
 */
export async function archivedProviderError(
  conversationsDir: string,
  failed: { platformId: string; startedAt: number; localName?: string },
): Promise<string | undefined> {
  const from = [
    `slack-${failed.platformId.toLowerCase()}`,
    `unknown:${LEON_CHANNEL}:${failed.platformId}`,
    ...(failed.localName ? [failed.localName] : []),
  ].map((name) => ` from="${name}"`);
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
    if (!from.some((name) => last.includes(name))) continue;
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
  const missing = ADDED_MEMBERS.filter((member) => host[member] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `leon: NanoClaw's src/modules/leon is older than this bundle (no ${missing.join(", ")}): update the fork there first`,
    );
  }
  const config = await loadConfig();
  const log = (level: "info" | "warn" | "error", message: string) => host.log(level, message);

  const groupRef = config.agentId || process.env.LEON_AGENT_GROUP || "leon";
  const group = await host.findAgentGroup(groupRef);
  if (!group) throw new Error(`leon: no NanoClaw agent group ${groupRef}`);
  config.agentId = group.id;
  config.agentFiles = new AgentFiles(host.groupDir(group.id));
  config.grokBoxAgentHost = TOOLS_HOST;
  await moveAttachments(config.dataDir, config.agentFiles.dir).catch((err: unknown) =>
    log("warn", `leon: earlier Slack attachments stay out of the agent's reach: ${errorText(err)}`),
  );

  let gatewayRef: SlackGateway | null = null;
  // Assigned once the run layer exists; a run cannot fail before then.
  let failover: ProviderFailover | null = null;
  // Known once Slack has answered.
  let feedChannelId = "";
  const runs = new NanoclawRuns({
    host,
    agentGroupId: group.id,
    dataDir: config.dataDir,
    log,
    slack: () => (config.slackBotToken ? (gatewayRef?.slack ?? null) : null),
    ownerUserId: config.slackOwnerUserId,
    onFiles: async (files) => {
      const slack = gatewayRef?.slack;
      if (!slack) throw new Error("Slack is not connected yet");
      const missed = await shareFiles(slack, files);
      for (const { filename, reason } of missed) {
        log("warn", `leon: sharing ${filename} failed: ${reason}`);
      }
      return missed;
    },
    onFailed: (run) => void failover?.runFailed(run),
    explainFailure: async ({ platformId, startedAt }) => {
      const dir = path.join(host.groupDir(group.id), "conversations");
      const localName = platformId === feedChannelId ? config.feedChannel : undefined;
      const look = () => archivedProviderError(dir, { platformId, startedAt, localName });
      // The archive is written as the turn ends; give it a moment.
      return (
        (await look()) ??
        (await new Promise((resolve) => setTimeout(resolve, 1_500)).then(() => look()))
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
    // A run that failed is not tried again by anyone but the gateway.
    timing: { retryAppearsWithinMs: 0 },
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

  // Of the run that calls, and no other: a scheduled task has no Slack conversation, and must not
  // act in the one that happened to be last.
  const getActiveTurn = (runId?: string) => gateway.getActiveSlackTurn(runId, false);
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
    host: TOOLS_HOST,
    port: Number(process.env.LEON_TOOLS_PORT || 7911),
    tools: () => tools,
    runOf: (sessionId) => runs.currentRun(sessionId),
    onCalled: (tool, runId) => {
      if (ANSWERING_TOOLS.has(tool)) runs.noteActed(runId);
    },
    agentGroupId: group.id,
    log,
  });
  await toolServer.start();
  toolServer.writeHostFile(path.join(host.groupDir(group.id), "plugin-data", PLUGIN_NAME));

  let stopped = false;
  let feedTimer: ReturnType<typeof setTimeout> | undefined;
  const pruneDownloads = () =>
    void config.agentFiles
      ?.prune(DOWNLOAD_KINDS)
      .catch((err: unknown) => log("warn", `leon: pruning downloads failed: ${errorText(err)}`));
  const pruneTimer = setInterval(pruneDownloads, 24 * 60 * 60_000);
  pruneTimer.unref();
  pruneDownloads();
  const findFeedChannel = async (): Promise<void> => {
    try {
      feedChannelId = await ensureFeedChannel({
        slack: gateway.slack,
        host,
        agentGroupId: group.id,
        name: config.feedChannel,
        ownerUserId: config.slackOwnerUserId,
      });
    } catch (err) {
      log("error", `leon: the #${config.feedChannel} destination: ${errorText(err)}`);
      if (stopped) return;
      feedTimer = setTimeout(() => void findFeedChannel(), FEED_RETRY_MS);
      feedTimer.unref();
    }
  };

  // Replies to runs of the last process can come at once. Messages to the agent wait until
  // NanoClaw has taken up the containers that still run, which it does after this returns.
  runs.start();
  const begin = () => {
    if (stopped) return;
    const start = (name: string, part: () => void) => {
      try {
        part();
      } catch (err) {
        log("error", `leon: ${name} did not start: ${errorText(err)}`);
      }
    };
    start("the Slack gateway", () => gateway.start());
    if (config.slackBotToken) void findFeedChannel();
    if (!config.disabledFeatures.has("paperclip22muse")) start("Muse", () => muse.start());
    if (!config.disabledFeatures.has("slack22orca")) start("Orca", () => slack22orca.start());
    if (!config.disabledFeatures.has("grok_box_browser")) {
      start("the Grok box browser", () => services.grokBox.start());
    }
    failover?.start();
  };

  // The provider switch: off until a backup provider is named (LEON_FAILOVER=claude).
  if (config.failoverProvider) {
    failover = new ProviderFailover({
      agentGroupId: group.id,
      backup: config.failoverProvider,
      backupModel: config.failoverModel,
      timeZone: config.timeZone,
      dataDir: config.dataDir,
      log,
      setProvider: (id, provider, model) => host.setProvider(id, provider, model),
      getProvider: (id) => host.getProvider(id),
      busy: () => runs.liveCount() > 0,
      notify: async (text) => {
        const slack = gatewayRef?.slack;
        if (!slack || !config.slackOwnerUserId) return;
        await slack.postMessage({ channel: config.slackOwnerUserId, text });
      },
    });
  }

  // What the Paperclip watchdog did for the outside monitor: off until the token is set at cutover.
  const monitor = config.monitorToken
    ? new OutsideMonitor({
        url: config.monitorUrl,
        token: config.monitorToken,
        dataDir: config.dataDir,
        log,
        problems: () => [
          ...(gateway.status().healthy ? [] : ["slack-gateway"]),
          // Without it the agent has none of its Slack, Gmail, Beeper, Muse and Orca tools.
          ...(toolServer.listening ? [] : ["leon-tools"]),
        ],
      })
    : null;
  monitor?.start();

  const status = async (): Promise<Record<string, unknown>> => ({
    module: "leon",
    version: PLUGIN_VERSION,
    agentGroup: group.folder,
    provider: await host.getProvider(group.id).catch(() => null),
    gateway: gateway.status(),
    toolServerListening: toolServer.listening,
    liveRuns: runs.liveCount(),
    postsWaiting: runs.waitingPosts(),
    museProblems: muse.troubles(),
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
    const body = JSON.stringify(await status());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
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
    if (req.method !== "POST") {
      return answer(405, { error: "POST a JSON {prompt, conversation?}" });
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let prompt = "";
    // The same name again is the next message of one conversation.
    let conversation = "";
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        prompt?: unknown;
        conversation?: unknown;
      };
      if (typeof body.prompt === "string") prompt = body.prompt;
      if (typeof body.conversation === "string") conversation = body.conversation;
    } catch {
      return answer(400, { error: "body is not JSON" });
    }
    if (!prompt) return answer(400, { error: "no prompt" });
    const turn = conversation.replace(/[^\w-]/g, "") || `smoke-${Date.now()}`;
    const { sessionId } = await runs.sessions.create(group.id, config.companyId, {
      taskKey: `leon:smoke:${turn}`,
      reason: `Slack conversation leon-smoke/${turn}`,
    });
    const ended = new Promise<AgentSessionEvent>((resolve, reject) => {
      runs.sessions
        .sendMessage(sessionId, config.companyId, {
          prompt,
          reason: `smoke test ${turn}`,
          onEvent: (event) => {
            if (event.eventType === "done" || event.eventType === "error") resolve(event);
          },
        })
        .catch(reject);
    });
    let event: AgentSessionEvent | null;
    try {
      event = await Promise.race([
        ended,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 10 * 60_000).unref()),
      ]);
    } catch (err) {
      return answer(502, { sessionId, error: errorText(err) });
    }
    if (!event) return answer(504, { sessionId, error: "no end within 10 minutes" });
    answer(200, { sessionId, run: await runs.getRun(event.runId), event });
  });

  log(
    "info",
    `leon v${PLUGIN_VERSION} started for agent group ${group.folder} (dataDir=${config.dataDir})`,
  );

  void host.ready.then(begin, (err: unknown) => {
    log("error", `leon: NanoClaw did not say it is ready: ${errorText(err)}`);
    begin();
  });

  return {
    channel: runs.adapter,
    config,
    services,
    runs,
    status,
    async stop() {
      stopped = true;
      clearTimeout(feedTimer);
      clearInterval(pruneTimer);
      // One part that fails to stop keeps none of the others from it.
      const parts: [string, () => unknown][] = [
        ["the outside monitor", () => monitor?.stop()],
        ["the provider switch", () => failover?.stop()],
        ["the Grok box browser", () => services.grokBox.stop()],
        ["Gmail sending", () => services.gmailSend.stop()],
        ["Orca", () => slack22orca.stop()],
        ["the Slack gateway", () => gateway.stop()],
        ["Muse", () => muse.stop()],
        ["the tool server", () => toolServer.stop()],
        ["the run layer", () => runs.stop()],
      ];
      for (const [name, stop] of parts) {
        try {
          await stop();
        } catch (err) {
          log("error", `leon: stopping ${name} failed: ${errorText(err)}`);
        }
      }
    },
  };
}
