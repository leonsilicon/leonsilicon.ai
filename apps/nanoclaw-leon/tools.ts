import type { ToolRunContext } from "#agent-sessions";
import type { BeeperAndGrokTools } from "#beeper-tools";
import { TOOL_NAMES } from "#constants";
import type { DropboxTaskMemoryService } from "#dropbox-task-memory";
import type { GmailSender } from "#gmail-send";
import type { GmailTools } from "#gmail-tools";
import type { GrokBoxBrowserService } from "#grok-box-browser";
import type { MuseService } from "#muse";
import type { OrcaToolsService } from "#orca-tools";
import type { SlackGateway } from "#slack-gateway";
import type { OwnThreadReplyService } from "#slack-own-thread-reply";
import type { Slack22OrcaService } from "#slack22orca";
import { TOOL_DECLARATIONS, type ToolDeclaration } from "#tools-manifest";

/** The services tool handlers call. */
export interface ToolServices {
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
}

export type ToolHandler = (
  params: Record<string, unknown>,
  run: ToolRunContext,
) => Promise<unknown>;

export interface RegisteredTool {
  declaration: ToolDeclaration;
  handler: ToolHandler;
}

/**
 * Every tool the Paperclip plugin gave the agent, with the same handlers. The plugin's MCP server
 * (`plugin/leon/server.ts`) lists them for the agent and forwards each call here.
 */
export function buildTools(rt: ToolServices): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const reg = (
    name: string,
    description: string | null,
    handler: (params: Record<string, unknown>, run: ToolRunContext) => Promise<unknown>,
  ) => {
    // Paperclip showed the agent the manifest's declaration; a handler's own words are a fallback.
    const declaration =
      TOOL_DECLARATIONS.find((tool) => tool.name === name) ??
      (description === null
        ? undefined
        : { name, displayName: name, description, parametersSchema: { type: "object" } });
    if (!declaration) throw new Error(`No declaration for tool ${name}`);
    tools.set(name, { declaration, handler });
  };

  reg(TOOL_NAMES.gmailSearch, null, (p, run) => rt.gmail.search(p, run));
  reg(TOOL_NAMES.gmailGetThread, null, (p, run) => rt.gmail.getThread(p, run));
  reg(TOOL_NAMES.gmailGetMessage, null, (p, run) => rt.gmail.getMessage(p, run));
  reg(TOOL_NAMES.gmailDownloadAttachment, null, (p, run) => rt.gmail.downloadAttachment(p, run));
  reg(TOOL_NAMES.gmailAttachToSlack, null, (p, run) => {
    const { gmail, gateway } = rt;
    return gateway.shareReplyFile(run.runId, gmail.attachmentRequest(p, run));
  });
  reg(TOOL_NAMES.gmailSend, null, (p, run) => rt.gmailSend.send(p, run));
  reg(TOOL_NAMES.gmailCreateDraft, null, (p, run) => rt.gmailSend.createDraft(p, run));

  // Dropbox Task Memory (4)
  reg(TOOL_NAMES.dropboxList, "List /Agents/Memory notes", () => rt.dropbox.list());
  reg(TOOL_NAMES.dropboxRead, "Read /Agents/Memory/<slug>.md", (p) =>
    rt.dropbox.read(String(p.slug ?? "")),
  );
  reg(TOOL_NAMES.dropboxWrite, "Write /Agents/Memory/<slug>.md", (p) =>
    rt.dropbox.write({
      slug: String(p.slug ?? ""),
      content: String(p.content ?? ""),
      mode: String(p.mode ?? ""),
      rev: typeof p.rev === "string" ? p.rev : undefined,
    }),
  );
  reg(TOOL_NAMES.dropboxMove, "Move /Agents/ file to /Agents/Memory/<slug>.md", (p) =>
    rt.dropbox.move({
      source_path: String(p.source_path ?? ""),
      slug: String(p.slug ?? ""),
    }),
  );

  // Slack Own Thread Reply (1)
  reg(TOOL_NAMES.slackReplyOwnThread, "Reply in own Slack thread", (p) =>
    rt.ownThread.execute({
      channel: String(p.channel ?? ""),
      thread_ts: String(p.thread_ts ?? ""),
      text: String(p.text ?? ""),
    }),
  );

  // Muse + Task Progress (10)
  reg(TOOL_NAMES.museHandoff, null, (p, run) =>
    rt.muse.handoff(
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
    rt.muse.schedule(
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
    rt.muse.reply(
      {
        text: String(p.text ?? ""),
        handoff: typeof p.handoff === "string" ? p.handoff : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museWait, null, (p, run) =>
    rt.muse.wait(
      {
        handoff: typeof p.handoff === "string" ? p.handoff : undefined,
        wait_seconds: typeof p.wait_seconds === "number" ? p.wait_seconds : undefined,
      },
      run.runId,
    ),
  );
  reg(TOOL_NAMES.museApprovals, "List pending Muse approvals", (p) =>
    rt.muse.approvals(typeof p.handoff === "string" ? p.handoff : undefined),
  );
  reg(TOOL_NAMES.museApprove, "Answer pending Muse approval", (p) =>
    rt.muse.approve({
      approval_id: String(p.approval_id ?? ""),
      decision: String(p.decision ?? ""),
      leon_confirmed: p.leon_confirmed === true,
    }),
  );
  reg(TOOL_NAMES.museAppMethods, "Search Muse app methods", async (p) =>
    rt.muse.appMethods(typeof p.query === "string" ? p.query : ""),
  );
  reg(TOOL_NAMES.museApp, "Call Muse app method", (p) =>
    rt.muse.appCall({
      method: String(p.method ?? ""),
      params:
        typeof p.params === "object" && p.params !== null
          ? (p.params as Record<string, unknown>)
          : undefined,
      leon_confirmed: p.leon_confirmed === true,
    }),
  );
  reg(TOOL_NAMES.museFile, "Download Muse file", (p) => rt.muse.downloadFile(String(p.path ?? "")));
  reg(TOOL_NAMES.slackTaskProgress, "Update Task Progress or post @Autolinear command", (p, run) =>
    rt.muse.slackTaskProgressTool(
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
    rt.slack22orca.delegateTool(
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
    const turn = rt.gateway.getActiveSlackTurn(runId, false);
    return { task: turn?.channel_name, channel_id: turn?.chat_id, run_id: runId };
  };
  reg(TOOL_NAMES.grokBoxAction, null, (p, run) => {
    // A screenshot is posted in the request's Slack thread for Leon, never handed to the agent.
    if (p.action === "screenshot")
      return rt.gateway.shareReplyFile(
        run.runId,
        rt.grokBox.screenshotFile(
          {
            tab_id: typeof p.tab_id === "string" ? p.tab_id : undefined,
            caption: typeof p.caption === "string" ? p.caption : "",
          },
          browserScope(p, run.runId),
          () => rt.gateway.getActiveSlackTurn(run.runId, false) !== undefined,
        ),
        TOOL_NAMES.grokBoxAction,
      );
    return rt.grokBox.act(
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
    rt.grokBox.ensureSession(browserScope(p, run.runId)),
  );
  reg(TOOL_NAMES.grokBoxStatus, null, () => rt.grokBox.status());
  reg(TOOL_NAMES.grokBoxRetire, null, (p) => rt.grokBox.retire(String(p.task ?? "")));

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
      rt.beeper.callInboxTool(beeperName, p, run.runId),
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
    reg(toolName, `Grok ${grokName}`, (p, run) => rt.beeper.callGrokTool(grokName, p, run.runId));
  }

  // Orca Device CLI (3)
  reg(TOOL_NAMES.orcaCli, "Run Orca CLI", (p) =>
    rt.orca.runCli({
      args: Array.isArray(p.args) ? p.args.map(String) : [],
      environment: typeof p.environment === "string" ? p.environment : undefined,
      timeout_seconds: typeof p.timeout_seconds === "number" ? p.timeout_seconds : undefined,
    }),
  );
  reg(TOOL_NAMES.orcaGuide, "Orca device guide", () => rt.orca.guide());
  reg(TOOL_NAMES.orcaProjects, "List Orca repositories", (p) =>
    rt.orca.projects(typeof p.environment === "string" ? p.environment : undefined),
  );

  return tools;
}
