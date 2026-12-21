import os from "node:os";
import path from "node:path";
export const PLUGIN_ID = "leonsilicon.leon";
export const PLUGIN_VERSION = "1.0.0";

export const FEATURES = [
  "agent_threads",
  "autolinear",
  "dropbox_task_memory",
  "gmail",
  "gmail_send",
  "grok_box_browser",
  "paperclip22muse",
  "slack_always_react",
  "slack_as_leon_guard",
  "slack_auto_join",
  "slack_catch_up",
  "slack_flat_replies",
  "slack_lost_turns",
  "slack_own_thread_reply",
  "slack22orca",
  "beeper_tools",
  "orca_tools",
  "autodeploy",
] as const;

export type FeatureName = (typeof FEATURES)[number];

/**
 * Where the module and the daemons it supervises keep their state on the NanoClaw VM. Paperclip
 * kept them under /paperclip in its container; `LEON_HOME` moves them all (tests point it at a
 * temporary directory).
 */
export const LEON_HOME = process.env.LEON_HOME || path.join(os.homedir(), "leon");
export const DEFAULT_DATA_DIR = path.join(LEON_HOME, "data");
export const DEFAULT_BEEPER_HOME = path.join(LEON_HOME, "beeperd");
export const DEFAULT_BEEPER_BIN = path.join(DEFAULT_BEEPER_HOME, "bin", "beeperd");
export const DEFAULT_ORCA_DEVICE_DIR = path.join(LEON_HOME, "orca-device");
export const DEFAULT_ORCA_CLOUD_CLI = path.join(LEON_HOME, "orca", "bin", "orca");
export const DEFAULT_ORCA_DEVICE_CLI = path.join(DEFAULT_ORCA_DEVICE_DIR, "bin", "orca");
export const DEFAULT_ORCA_DEVICE_PROFILE = path.join(DEFAULT_ORCA_DEVICE_DIR, "data");
// Its own environment, which the deploy installs: what the Muse Gadget's happens to hold changes.
export const DEFAULT_MUSE_PYTHON_BIN = path.join(LEON_HOME, "museweb", ".venv", "bin", "python3");
export const DEFAULT_MUSE_MCP_URL = "http://127.0.0.1:7899/mcp";
export const DEFAULT_AUTOLINEAR_URL = "https://autolinear.leonsilicon.ai/intake";
export const DEFAULT_GROK_BOX_WAKE_URL = "https://grokbot-admin.leonsilicon.ai/sandbox/ensure";

export const GROK_BOX_ACTIONS = [
  "tabs",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "new_tab",
  "close_tab",
  "logins",
  "screenshot",
] as const;

export const TOOL_NAMES = {
  // dropbox_task_memory
  dropboxList: "dropbox_task_memory_list",
  dropboxRead: "dropbox_task_memory_read",
  dropboxWrite: "dropbox_task_memory_write",
  dropboxMove: "dropbox_task_memory_move",

  gmailSearch: "gmail_search",
  gmailGetThread: "gmail_get_thread",
  gmailGetMessage: "gmail_get_message",
  gmailDownloadAttachment: "gmail_download_attachment",
  gmailAttachToSlack: "gmail_attach_to_slack",
  gmailSend: "gmail_send",
  gmailCreateDraft: "gmail_create_draft",

  // slack_own_thread_reply
  slackReplyOwnThread: "slack_reply_own_thread",

  // paperclip22muse (10 tools)
  museHandoff: "muse_handoff",
  museSchedule: "muse_schedule",
  museReply: "muse_reply",
  museWait: "muse_wait",
  museApprovals: "muse_approvals",
  museApprove: "muse_approve",
  museAppMethods: "muse_app_methods",
  museApp: "muse_app",
  museFile: "muse_file",
  slackTaskProgress: "slack_task_progress",

  // slack22orca
  slack22orcaDelegate: "slack22orca_delegate",

  // grok_box_browser
  grokBoxAction: "grok_box_browser_action",
  grokBoxSession: "grok_box_browser_session",
  grokBoxStatus: "grok_box_browser_status",
  grokBoxRetire: "grok_box_browser_retire",

  // beeperd inbox (9 tools)
  beeperListConversations: "beeper_list_conversations",
  beeperGetConversation: "beeper_get_conversation",
  beeperListMessages: "beeper_list_messages",
  beeperGetMessage: "beeper_get_message",
  beeperDownloadAttachment: "beeper_download_attachment",
  beeperSendMessage: "beeper_send_message",
  beeperSendFile: "beeper_send_file",
  beeperSendReaction: "beeper_send_reaction",
  beeperInboxStatus: "beeper_inbox_status",

  // beeperd slack22grokbot (4 tools)
  grokBots: "grok_bots",
  grokBotSend: "grok_bot_send",
  grokBotRead: "grok_bot_read",
  grokTaskComplete: "grok_task_complete",

  // orca-device (3 tools)
  orcaCli: "orca_cli",
  orcaGuide: "orca_guide",
  orcaProjects: "orca_projects",
} as const;

export const API_ROUTE_KEYS = {
  deployPost: "deploy.post",
  deployGet: "deploy.get",
  statusGet: "status.get",
} as const;
