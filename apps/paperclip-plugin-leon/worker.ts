import { AsyncLocalStorage } from "node:async_hooks";
import {
  definePlugin,
  runWorker,
  type PluginApiRequestInput,
  type PluginApiResponse,
  type PluginContext,
  type ToolResult,
  type ToolRunContext,
} from "@-/com.npmjs.paperclipai__plugin-sdk";
import { AutodeployService } from "#autodeploy";
import { BeeperAndGrokTools } from "#beeper-tools";
import { loadConfig, type LeonPluginConfig } from "#config";
import { API_ROUTE_KEYS, PLUGIN_ID, PLUGIN_VERSION, TOOL_NAMES } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import { GmailSender } from "#gmail-send";
import { GmailTools } from "#gmail-tools";
import { GrokBoxBrowserService } from "#grok-box-browser";
import manifest from "#manifest";
import { MuseService } from "#muse";
import { OrcaToolsService } from "#orca-tools";
import { SlackGateway } from "#slack-gateway";
import { OwnThreadReplyService } from "#slack-own-thread-reply";
import { Slack22OrcaService } from "#slack22orca";

interface Runtime {
  config: LeonPluginConfig;
  gateway: SlackGateway;
  dropbox: DropboxTaskMemoryService;
  gmail: GmailTools;
  gmailSend: GmailSender;
  ownThread: OwnThreadReplyService;
  muse: MuseService;
  slack22orca: Slack22OrcaService;
  grokBox: GrokBoxBrowserService;
  beeper: BeeperAndGrokTools;
  orca: OrcaToolsService;
  autodeploy: AutodeployService;
}

// Capture an empty AsyncLocalStorage snapshot at module load time (outside any host RPC
// invocation). Starting background services (WebSockets, intervals) inside runDetached()
// ensures proactive worker->host calls (like ctx.agents.sessions.create from Slack Socket
// Mode) do not carry an expired setup()/onConfigChanged() paperclipInvocationId and are
// authorized through Paperclip's proactiveCompanyScopes instead.
const runDetached = AsyncLocalStorage.snapshot();

let runtime: Runtime | null = null;
let runtimeFingerprint = "";
let pluginCtx: PluginContext | null = null;
let lifecycleChain: Promise<void> = Promise.resolve();

function configFingerprint(cfg: LeonPluginConfig): string {
  return JSON.stringify({
    ...cfg,
    slackAllowedUsers: [...cfg.slackAllowedUsers].sort(),
    disabledFeatures: [...cfg.disabledFeatures].sort(),
    autolinearSkipChannels: [...cfg.autolinearSkipChannels].sort(),
  });
}

function enqueueLifecycle(fn: () => Promise<void>): Promise<void> {
  const next = lifecycleChain.catch(() => {}).then(fn);
  lifecycleChain = next;
  return next;
}

function asToolResult(value: unknown): ToolResult {
  const rec =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : { value };
  return {
    content: JSON.stringify(value, null, 2),
    data: rec,
  };
}

function asObj(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}

async function startRuntime(
  ctx: PluginContext,
  overrideCfg?: Record<string, unknown>,
): Promise<Runtime> {
  const config = await loadConfig(ctx, overrideCfg);
  const log = (level: "info" | "warn" | "error", msg: string) => ctx.logger[level](msg);

  let museRef: MuseService | null = null;
  let orcaRelayRef: Slack22OrcaService | null = null;

  const gateway = new SlackGateway({
    ctx,
    config,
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

  const dropbox = new DropboxTaskMemoryService({ config, log });
  const gmail = new GmailTools(config);
  const gmailSend = new GmailSender(config, (runId) => gateway.ownerRequestActive(runId));
  const ownThread = new OwnThreadReplyService({ slack: gateway.slack, config, log });
  const muse = new MuseService({
    config,
    slack: gateway.slack,
    getActiveTurn: (runId) => gateway.getActiveSlackTurn(runId),
    log,
  });
  museRef = muse;

  const slack22orca = new Slack22OrcaService({
    config,
    slack: gateway.slack,
    getActiveTurn: (runId) => gateway.getActiveSlackTurn(runId),
    log,
  });
  orcaRelayRef = slack22orca;

  const grokBox = new GrokBoxBrowserService({ config, log });
  const beeper = new BeeperAndGrokTools({
    config,
    slack: gateway.slack,
    codexRelay: gateway.codexRelay,
    getActiveTurn: (runId) => gateway.getActiveSlackTurn(runId),
    log,
  });
  const orca = new OrcaToolsService(config);
  const autodeploy = new AutodeployService({ config, log });

  runDetached(() => {
    gateway.start();
    if (!config.disabledFeatures.has("paperclip22muse")) muse.start();
    if (!config.disabledFeatures.has("slack22orca")) slack22orca.start();
    if (!config.disabledFeatures.has("grok_box_browser")) grokBox.start();
  });

  log(
    "info",
    `${PLUGIN_ID} v${PLUGIN_VERSION} started (dataDir=${config.dataDir}, socketMode=${config.slackSocketModeEnabled})`,
  );

  return {
    config,
    gateway,
    dropbox,
    gmail,
    gmailSend,
    ownThread,
    muse,
    slack22orca,
    grokBox,
    beeper,
    orca,
    autodeploy,
  };
}

/**
 * Stop a runtime. Resolves once its gateway has recorded what was in flight (a reply being
 * posted, a run Paperclip was starting), which it waits a few seconds for at most: Paperclip gives
 * a worker ten seconds to shut down, and a runtime started in its place must find those on record.
 */
async function stopRuntime(rt: Runtime | null): Promise<void> {
  if (!rt) return;
  rt.grokBox.stop();
  rt.slack22orca.stop();
  // Muse's database stays open for the gateway's last writes to the task's card.
  await rt.gateway.stop();
  rt.muse.stop();
}

function registerTools(ctx: PluginContext): void {
  const reg = (
    name: string,
    description: string | null,
    handler: (params: Record<string, unknown>, runCtx: ToolRunContext) => Promise<unknown>,
  ) => {
    const definition =
      description === null
        ? manifest.tools?.find((tool) => tool.name === name)
        : { displayName: name, description, parametersSchema: { type: "object" } };
    if (!definition) throw new Error(`No declaration for plugin tool ${name}`);
    ctx.tools.register(name, definition, async (params, runCtx) => {
      if (!runtime) return asToolResult({ error: "leon plugin runtime not initialized" });
      try {
        return asToolResult(await handler(asObj(params), runCtx));
      } catch (err) {
        return asToolResult({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  reg(TOOL_NAMES.gmailSearch, null, (p, run) => runtime!.gmail.search(p, run));
  reg(TOOL_NAMES.gmailGetThread, null, (p, run) => runtime!.gmail.getThread(p, run));
  reg(TOOL_NAMES.gmailGetMessage, null, (p, run) => runtime!.gmail.getMessage(p, run));
  reg(TOOL_NAMES.gmailDownloadAttachment, null, (p, run) =>
    runtime!.gmail.downloadAttachment(p, run),
  );
  reg(TOOL_NAMES.gmailAttachToSlack, null, (p, run) => {
    const { gmail, gateway } = runtime!;
    return gateway.shareReplyFile(run.runId, gmail.attachmentRequest(p, run));
  });
  reg(TOOL_NAMES.gmailSend, null, (p, run) => runtime!.gmailSend.send(p, run));
  reg(TOOL_NAMES.gmailCreateDraft, null, (p, run) => runtime!.gmailSend.createDraft(p, run));

  // Dropbox Task Memory (4)
  reg(TOOL_NAMES.dropboxList, "List /Agents/Memory notes", () => runtime!.dropbox.list());
  reg(TOOL_NAMES.dropboxRead, "Read /Agents/Memory/<slug>.md", (p) =>
    runtime!.dropbox.read(String(p.slug ?? "")),
  );
  reg(TOOL_NAMES.dropboxWrite, "Write /Agents/Memory/<slug>.md", (p) =>
    runtime!.dropbox.write({
      slug: String(p.slug ?? ""),
      content: String(p.content ?? ""),
      mode: String(p.mode ?? ""),
      rev: typeof p.rev === "string" ? p.rev : undefined,
    }),
  );
  reg(TOOL_NAMES.dropboxMove, "Move /Agents/ file to /Agents/Memory/<slug>.md", (p) =>
    runtime!.dropbox.move({
      source_path: String(p.source_path ?? ""),
      slug: String(p.slug ?? ""),
    }),
  );

  // Slack Own Thread Reply (1)
  reg(TOOL_NAMES.slackReplyOwnThread, "Reply in own Slack thread", (p) =>
    runtime!.ownThread.execute({
      channel: String(p.channel ?? ""),
      thread_ts: String(p.thread_ts ?? ""),
      text: String(p.text ?? ""),
    }),
  );

  // Muse + Task Progress (10)
  reg(TOOL_NAMES.museHandoff, null, (p, run) =>
    runtime!.muse.handoff(
      {
        task: String(p.task ?? ""),
        channel: typeof p.channel === "string" ? p.channel : undefined,
        message_ts: typeof p.message_ts === "string" ? p.message_ts : undefined,
        thread_ts: typeof p.thread_ts === "string" ? p.thread_ts : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museSchedule, null, (p, run) =>
    runtime!.muse.schedule(
      {
        title: String(p.title ?? ""),
        when: typeof p.when === "string" ? p.when : undefined,
        schedule_id: typeof p.schedule_id === "string" ? p.schedule_id : undefined,
        channel: typeof p.channel === "string" ? p.channel : undefined,
        message_ts: typeof p.message_ts === "string" ? p.message_ts : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museReply, null, (p, run) =>
    runtime!.muse.reply(
      {
        text: String(p.text ?? ""),
        handoff: typeof p.handoff === "string" ? p.handoff : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museWait, null, (p, run) =>
    runtime!.muse.wait(
      {
        handoff: typeof p.handoff === "string" ? p.handoff : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museApprovals, "List pending Muse approvals", (p) =>
    runtime!.muse.approvals(typeof p.handoff === "string" ? p.handoff : undefined),
  );
  reg(TOOL_NAMES.museApprove, "Answer pending Muse approval", (p) =>
    runtime!.muse.approve({
      approval_id: String(p.approval_id ?? ""),
      decision: String(p.decision ?? ""),
      leon_confirmed: Boolean(p.leon_confirmed),
    }),
  );
  reg(TOOL_NAMES.museAppMethods, "Search Muse app methods", async (p) =>
    runtime!.muse.appMethods(typeof p.query === "string" ? p.query : ""),
  );
  reg(TOOL_NAMES.museApp, "Call Muse app method", (p) =>
    runtime!.muse.appCall({
      method: String(p.method ?? ""),
      params:
        typeof p.params === "object" && p.params !== null
          ? (p.params as Record<string, unknown>)
          : undefined,
      leon_confirmed: Boolean(p.leon_confirmed),
    }),
  );
  reg(TOOL_NAMES.museFile, "Download Muse file", (p) =>
    runtime!.muse.downloadFile(String(p.path ?? "")),
  );
  reg(TOOL_NAMES.slackTaskProgress, "Update Task Progress or post @Autolinear command", (p, run) =>
    runtime!.muse.slackTaskProgressTool(
      {
        quick_answer: typeof p.quick_answer === "string" ? p.quick_answer : undefined,
        summary: typeof p.summary === "string" ? p.summary : undefined,
        command: typeof p.command === "string" ? p.command : undefined,
        channel: typeof p.channel === "string" ? p.channel : undefined,
        thread_ts: typeof p.thread_ts === "string" ? p.thread_ts : undefined,
      },
      run.runId,
    ),
  );

  // Slack22Orca (1)
  reg(TOOL_NAMES.slack22orcaDelegate, "Delegate Slack task to Orca", (p, run) =>
    runtime!.slack22orca.delegateTool(
      {
        task: String(p.task ?? ""),
        repo: typeof p.repo === "string" ? p.repo : undefined,
        target: typeof p.target === "string" ? p.target : undefined,
        channel: typeof p.channel === "string" ? p.channel : undefined,
        thread_ts: typeof p.thread_ts === "string" ? p.thread_ts : undefined,
      },
      run.runId,
    ),
  );

  // Grok Box Browser (4)
  const browserScope = (p: Record<string, unknown>, runId: string) => {
    const task = typeof p.task === "string" ? p.task.trim() : "";
    const channelId = typeof p.channel_id === "string" ? p.channel_id.trim() : "";
    if (task || channelId) return { task, channel_id: channelId, run_id: runId };
    const turn = runtime!.gateway.getActiveSlackTurn(runId, false);
    return { task: turn?.channel_name, channel_id: turn?.chat_id, run_id: runId };
  };
  reg(TOOL_NAMES.grokBoxAction, null, (p, run) => {
    // A screenshot is posted in the request's Slack thread for Leon, never handed to the agent.
    if (p.action === "screenshot")
      return runtime!.gateway.shareReplyFile(
        run.runId,
        runtime!.grokBox.screenshotFile(
          {
            tab_id: typeof p.tab_id === "string" ? p.tab_id : undefined,
            caption: typeof p.caption === "string" ? p.caption : "",
          },
          browserScope(p, run.runId),
          () => runtime!.gateway.getActiveSlackTurn(run.runId, false) !== undefined,
        ),
        TOOL_NAMES.grokBoxAction,
      );
    return runtime!.grokBox.act(
      {
        action: typeof p.action === "string" ? p.action : "",
        tab_id: typeof p.tab_id === "string" ? p.tab_id : undefined,
        url: typeof p.url === "string" ? p.url : undefined,
        ref: typeof p.ref === "number" ? p.ref : undefined,
        selector: typeof p.selector === "string" ? p.selector : undefined,
        text: typeof p.text === "string" ? p.text : undefined,
        key: typeof p.key === "string" ? p.key : undefined,
        offset: typeof p.offset === "number" ? p.offset : undefined,
        site: typeof p.site === "string" ? p.site.trim() : undefined,
      },
      browserScope(p, run.runId),
    );
  });
  reg(TOOL_NAMES.grokBoxSession, null, (p, run) =>
    runtime!.grokBox.ensureSession(browserScope(p, run.runId)),
  );
  reg(TOOL_NAMES.grokBoxStatus, null, () => runtime!.grokBox.status());
  reg(TOOL_NAMES.grokBoxRetire, null, (p) => runtime!.grokBox.retire(String(p.task ?? "")));

  // Beeper Inbox (9)
  const beeperTools: [string, string][] = [
    [TOOL_NAMES.beeperListConversations, "list_conversations"],
    [TOOL_NAMES.beeperGetConversation, "get_conversation"],
    [TOOL_NAMES.beeperListMessages, "list_messages"],
    [TOOL_NAMES.beeperGetMessage, "get_message"],
    [TOOL_NAMES.beeperDownloadAttachment, "download_attachment"],
    [TOOL_NAMES.beeperSendMessage, "send_message"],
    [TOOL_NAMES.beeperSendFile, "send_file"],
    [TOOL_NAMES.beeperSendReaction, "send_reaction"],
    [TOOL_NAMES.beeperInboxStatus, "inbox_status"],
  ];
  for (const [toolName, beeperName] of beeperTools) {
    reg(toolName, `Beeper ${beeperName}`, (p, run) =>
      runtime!.beeper.callInboxTool(beeperName, p, run.runId),
    );
  }

  // Grok Bot Relay (4)
  const grokTools: [string, string][] = [
    [TOOL_NAMES.grokBots, "grok_bots"],
    [TOOL_NAMES.grokBotSend, "grok_bot_send"],
    [TOOL_NAMES.grokBotRead, "grok_bot_read"],
    [TOOL_NAMES.grokTaskComplete, "grok_task_complete"],
  ];
  for (const [toolName, grokName] of grokTools) {
    reg(toolName, `Grok ${grokName}`, (p, run) =>
      runtime!.beeper.callGrokTool(grokName, p, run.runId),
    );
  }

  // Orca Device CLI (3)
  reg(TOOL_NAMES.orcaCli, "Run Orca CLI", (p) =>
    runtime!.orca.runCli({
      args: Array.isArray(p.args) ? p.args.map(String) : [],
      environment: typeof p.environment === "string" ? p.environment : undefined,
      timeout_seconds: typeof p.timeout_seconds === "number" ? p.timeout_seconds : undefined,
    }),
  );
  reg(TOOL_NAMES.orcaGuide, "Orca device guide", () => runtime!.orca.guide());
  reg(TOOL_NAMES.orcaProjects, "List Orca repositories", (p) =>
    runtime!.orca.projects(typeof p.environment === "string" ? p.environment : undefined),
  );
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginCtx = ctx;
    registerTools(ctx);
    await enqueueLifecycle(async () => {
      await stopRuntime(runtime);
      runtime = await startRuntime(ctx);
      runtimeFingerprint = configFingerprint(runtime.config);
    });
  },

  async onConfigChanged(newConfig) {
    await enqueueLifecycle(async () => {
      if (!pluginCtx) return;
      const override =
        typeof newConfig === "object" && newConfig !== null
          ? (newConfig as Record<string, unknown>)
          : undefined;
      const candidate = await loadConfig(pluginCtx, override);
      const fp = configFingerprint(candidate);
      if (runtime && fp === runtimeFingerprint) {
        return;
      }
      await stopRuntime(runtime);
      runtime = await startRuntime(pluginCtx, override);
      runtimeFingerprint = fp;
    });
  },

  async onHealth() {
    if (!runtime) return { status: "degraded", message: "runtime not started" };
    const gateway = runtime.gateway.status();
    const problems = Array.isArray(gateway.problems) ? gateway.problems.map(String) : [];
    return {
      status: problems.length ? "degraded" : "ok",
      message: problems.length
        ? `${PLUGIN_ID} v${PLUGIN_VERSION}: ${problems.join("; ")}`
        : `${PLUGIN_ID} v${PLUGIN_VERSION} ready`,
      details: {
        gateway,
        dropboxConfigured: runtime.dropbox.available(),
        gmailConfigured: runtime.gmail.available(),
        gmailSendConfigured: runtime.gmailSend.available(),
        disabledFeatures: [...runtime.config.disabledFeatures],
      },
    };
  },

  async onApiRequest(input: PluginApiRequestInput): Promise<PluginApiResponse> {
    if (!runtime) return { status: 503, body: { error: "Plugin runtime not initialized" } };
    if (input.routeKey === API_ROUTE_KEYS.deployPost) {
      return runtime.autodeploy.handleDeployPost(input);
    }
    if (input.routeKey === API_ROUTE_KEYS.deployGet) {
      return runtime.autodeploy.handleDeployGet(input);
    }
    if (input.routeKey === API_ROUTE_KEYS.statusGet) {
      // What a watchdog polls: nothing here waits on another machine.
      if (input.query.brief) {
        return {
          status: 200,
          body: { plugin: PLUGIN_ID, version: PLUGIN_VERSION, gateway: runtime.gateway.status() },
        };
      }
      return {
        status: 200,
        body: {
          plugin: PLUGIN_ID,
          version: PLUGIN_VERSION,
          gateway: runtime.gateway.status(),
          dropboxConfigured: runtime.dropbox.available(),
          gmailConfigured: runtime.gmail.available(),
          gmailSendConfigured: runtime.gmailSend.available(),
          grokBox: await runtime.grokBox.status(),
          orca: await runtime.orca.guide(),
          disabledFeatures: [...runtime.config.disabledFeatures],
        },
      };
    }
    return { status: 404, body: { error: `Unknown routeKey: ${input.routeKey}` } };
  },

  async onShutdown() {
    await enqueueLifecycle(async () => {
      await stopRuntime(runtime);
      runtime = null;
      runtimeFingerprint = "";
    });
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
