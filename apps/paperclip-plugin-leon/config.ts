import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { GmailCredentials } from "@-/ai.leonsilicon.services.gmail2slack";
import type { PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import {
  DEFAULT_AUTOLINEAR_URL,
  DEFAULT_BEEPER_BIN,
  DEFAULT_DATA_DIR,
  DEFAULT_GROK_BOX_WAKE_URL,
  DEFAULT_MUSE_MCP_URL,
  DEFAULT_ORCA_CLOUD_CLI,
  DEFAULT_ORCA_DEVICE_CLI,
  DEFAULT_ORCA_DEVICE_DIR,
  DEFAULT_ORCA_DEVICE_PROFILE,
} from "#constants";

export interface LeonPluginConfig {
  companyId: string;
  agentId: string;
  dataDir: string;
  disabledFeatures: Set<string>;
  slackSocketModeEnabled: boolean;
  slackBotToken: string;
  slackAppToken: string;
  slackAllowedUsers: Set<string>;
  slackOwnerUserId: string;
  slackAutoJoinUserToken: string;
  slackAutoJoinIntervalSec: number;
  slackOwnThreadMaxPerHour: number;
  slackOwnThreadChannels: string[];
  autolinearToken: string;
  autolinearUrl: string;
  autolinearChannelPrefix: string;
  autolinearSkipChannels: Set<string>;
  autolinearBotUserId: string;
  dropboxRefreshToken: string;
  dropboxAppKey: string;
  gmail?: GmailCredentials;
  /** A separate grant with `gmail.compose`, for gmail_send and gmail_create_draft. */
  gmailSend?: GmailCredentials;
  museMcpUrl: string;
  museMcpSecret: string;
  slack22museBotToken: string;
  musePythonBin: string;
  museWebScript: string;
  museRoutesJson: string;
  slack22orcaBotToken: string;
  slack22orcaUserId: string;
  slack22orcaCloudCli: string;
  slack22orcaDeviceCli: string;
  slack22orcaDeviceProfile: string;
  slack22orcaMacbook: string;
  slack22orcaMini: string;
  slack22orcaRepo: string;
  grokBoxToken: string;
  grokBoxHost: string;
  grokBoxPort: number;
  grokBoxLocalPort: number;
  grokBoxTailscaleBin: string;
  grokBoxTailscaleSocket: string;
  grokBoxWakeToken: string;
  grokBoxWakeUrl: string;
  linearApiKey: string;
  beeperBin: string;
  beeperHome: string;
  beeperRemote?: {
    inboxUrl: string;
    inboxToken: string;
    grokUrl: string;
    grokToken: string;
    routeToken: string;
    repairUrl: string;
    repairToken: string;
  };
  orcaDeviceDir: string;
  autodeployToken: string;
  paperclipApiUrl: string;
  /** A board API key of an instance admin. Reads run results and reloads the plugin. */
  paperclipApiKey: string;
}

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function parseCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseDisabledFeatures(raw: string): Set<string> {
  return new Set(parseCsv(raw).map((name) => name.replaceAll("-", "_")));
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(lower)) return true;
    if (["0", "false", "no", "off"].includes(lower)) return false;
  }
  return fallback;
}

async function resolveMaybeSecret(ctx: PluginContext, raw: string): Promise<string> {
  if (!raw) return "";
  if (raw.startsWith("secret:")) {
    const ref = raw.slice("secret:".length).trim();
    if (!ref) return "";
    try {
      return await ctx.secrets.resolve(ref);
    } catch {
      return "";
    }
  }
  return raw;
}

export async function loadConfig(
  ctx: PluginContext,
  overrideCfg?: Record<string, unknown>,
): Promise<LeonPluginConfig> {
  const bootstrapDataDir =
    asString(overrideCfg?.dataDir) ||
    asString(process.env.LEON_PLUGIN_DATA_DIR) ||
    DEFAULT_DATA_DIR;
  const bootstrapEnv = parseEnvFile(path.join(bootstrapDataDir, "env"));
  const bootstrapCompanyId =
    asString(overrideCfg?.companyId) ||
    asString(bootstrapEnv.LEON_PAPERCLIP_COMPANY_ID) ||
    asString(process.env.LEON_PAPERCLIP_COMPANY_ID);

  let rawCfg: Record<string, unknown> = overrideCfg ?? {};
  if (!overrideCfg) {
    try {
      const resolved = await ctx.config.get(bootstrapCompanyId || undefined);
      if (resolved && typeof resolved === "object") {
        rawCfg = resolved as Record<string, unknown>;
      }
    } catch {
      rawCfg = {};
    }
  }
  const dataDir =
    asString(rawCfg.dataDir) || asString(process.env.LEON_PLUGIN_DATA_DIR) || DEFAULT_DATA_DIR;
  const envFile =
    dataDir === bootstrapDataDir ? bootstrapEnv : parseEnvFile(path.join(dataDir, "env"));

  const pick = (cfgKey: string, ...envKeys: string[]): string => {
    const fromCfg = asString(rawCfg[cfgKey]);
    if (fromCfg) return fromCfg;
    for (const key of envKeys) {
      const fromFile = asString(envFile[key]);
      if (fromFile) return fromFile;
      const fromEnv = asString(process.env[key]);
      if (fromEnv) return fromEnv;
    }
    return "";
  };

  const secret = async (cfgKey: string, ...envKeys: string[]): Promise<string> =>
    resolveMaybeSecret(ctx, pick(cfgKey, ...envKeys));

  const owner = await secret(
    "slackOwnerUserId",
    "AUTOLINEAR_USER_ID",
    "PAPERCLIP22MUSE_SLACK_USER_ID",
    "SLACK_LEON_USER_ID",
  );
  const allowedRaw = pick("slackAllowedUsers", "SLACK_ALLOWED_USERS");
  const autolinearBotUserId = pick("autolinearBotUserId", "AUTOLINEAR_BOT_USER_ID");
  const allowed = new Set<string>(parseCsv(allowedRaw));
  if (owner) allowed.add(owner);
  if (autolinearBotUserId) allowed.add(autolinearBotUserId);

  const disabledRaw = [
    asString(rawCfg.disabledFeatures),
    asString(envFile.LEON_PLUGIN_DISABLED),
    asString(process.env.LEON_PLUGIN_DISABLED),
  ]
    .filter(Boolean)
    .join(",");

  const socketRaw =
    rawCfg.slackSocketModeEnabled ??
    envFile.LEON_SLACK_SOCKET_MODE ??
    process.env.LEON_SLACK_SOCKET_MODE;

  const beeperHome = pick("beeperHome", "BEEPERD_HOME") || "/paperclip/beeperd";
  const orcaDeviceDir = pick("orcaDeviceDir", "ORCA_DEVICE_HOME") || DEFAULT_ORCA_DEVICE_DIR;
  const tailscaleDir = path.join(orcaDeviceDir, "tailscale");
  const remote = asBool(
    rawCfg.beeperRemoteMcp ?? envFile.BEEPER_REMOTE_MCP ?? process.env.BEEPER_REMOTE_MCP,
    false,
  );
  const grokBoxWakeToken =
    (await secret("grokBoxWakeToken", "GROK_BOX_WAKE_TOKEN", "GROK_BOT_ROSTER_MCP_TOKEN")) ||
    (!remote &&
      parseEnvFile(path.join(beeperHome, "slack22grokbot", "slack22grokbot.env"))
        .GROK_BOT_ROSTER_MCP_TOKEN) ||
    "";
  const gmail = {
    clientId: await secret("gmailClientId", "GMAIL_FEED_GOOGLE_CLIENT_ID"),
    clientSecret: await secret("gmailClientSecret", "GMAIL_FEED_GOOGLE_CLIENT_SECRET"),
    refreshToken: await secret("gmailRefreshToken", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN"),
  };
  const gmailSend = {
    clientId: (await secret("gmailSendClientId", "GMAIL_SEND_GOOGLE_CLIENT_ID")) || gmail.clientId,
    clientSecret:
      (await secret("gmailSendClientSecret", "GMAIL_SEND_GOOGLE_CLIENT_SECRET")) ||
      gmail.clientSecret,
    refreshToken: await secret("gmailSendRefreshToken", "GMAIL_SEND_GOOGLE_REFRESH_TOKEN"),
  };

  return {
    companyId: pick("companyId", "LEON_PAPERCLIP_COMPANY_ID"),
    agentId: pick("agentId", "LEON_PAPERCLIP_AGENT_ID"),
    dataDir,
    disabledFeatures: parseDisabledFeatures(disabledRaw),
    slackSocketModeEnabled: asBool(socketRaw, false),
    slackBotToken: await secret("slackBotToken", "SLACK_BOT_TOKEN"),
    slackAppToken: await secret("slackAppToken", "SLACK_APP_TOKEN"),
    slackAllowedUsers: allowed,
    slackOwnerUserId: owner,
    slackAutoJoinUserToken: await secret("slackAutoJoinUserToken", "SLACK_AUTO_JOIN_USER_TOKEN"),
    slackAutoJoinIntervalSec: Math.max(
      15,
      asNumber(pick("slackAutoJoinIntervalSec", "SLACK_AUTO_JOIN_INTERVAL"), 60),
    ),
    slackOwnThreadMaxPerHour: Math.max(
      1,
      asNumber(pick("slackOwnThreadMaxPerHour", "SLACK_OWN_THREAD_MAX_PER_HOUR"), 4),
    ),
    slackOwnThreadChannels: parseCsv(pick("slackOwnThreadChannels", "SLACK_OWN_THREAD_CHANNELS")),
    autolinearToken: await secret("autolinearToken", "AUTOLINEAR_TOKEN"),
    autolinearUrl:
      pick("autolinearUrl", "AUTOLINEAR_URL", "PAPERCLIP22MUSE_AUTOLINEAR_URL") ||
      DEFAULT_AUTOLINEAR_URL,
    autolinearChannelPrefix: pick("autolinearChannelPrefix", "AUTOLINEAR_CHANNEL_PREFIX") || "leon",
    autolinearSkipChannels: new Set(
      parseCsv(pick("autolinearSkipChannels", "AUTOLINEAR_SKIP_CHANNELS")),
    ),
    autolinearBotUserId,
    dropboxRefreshToken: await secret("dropboxRefreshToken", "DROPBOX_TASK_MEMORY_REFRESH_TOKEN"),
    dropboxAppKey: await secret("dropboxAppKey", "DROPBOX_TASK_MEMORY_APP_KEY"),
    gmail: gmail.clientId && gmail.clientSecret && gmail.refreshToken ? gmail : undefined,
    gmailSend:
      gmailSend.clientId && gmailSend.clientSecret && gmailSend.refreshToken
        ? gmailSend
        : undefined,
    museMcpUrl: pick("museMcpUrl", "PAPERCLIP22MUSE_MCP_URL") || DEFAULT_MUSE_MCP_URL,
    museMcpSecret: await secret("museMcpSecret", "PAPERCLIP22MUSE_MCP_SECRET"),
    slack22museBotToken: await secret("slack22museBotToken", "SLACK22MUSE_BOT_TOKEN"),
    musePythonBin:
      pick("musePythonBin", "PAPERCLIP22MUSE_PYTHON_BIN") ||
      "/paperclip/muse-gadget/.venv/bin/python3",
    museWebScript:
      pick("museWebScript", "PAPERCLIP22MUSE_WEB_SCRIPT") || path.join(dataDir, "museweb.py"),
    museRoutesJson:
      pick("museRoutesJson", "PAPERCLIP22MUSE_ROUTES_JSON") ||
      path.join(dataDir, "muse-routes.json"),
    slack22orcaBotToken: await secret("slack22orcaBotToken", "SLACK22ORCA_BOT_TOKEN"),
    slack22orcaUserId: pick("slack22orcaUserId", "SLACK22ORCA_USER_ID") || owner,
    slack22orcaCloudCli:
      pick("slack22orcaCloudCli", "SLACK22ORCA_CLOUD_CLI") || DEFAULT_ORCA_CLOUD_CLI,
    slack22orcaDeviceCli:
      pick("slack22orcaDeviceCli", "SLACK22ORCA_DEVICE_CLI") || DEFAULT_ORCA_DEVICE_CLI,
    slack22orcaDeviceProfile:
      pick("slack22orcaDeviceProfile", "SLACK22ORCA_DEVICE_PROFILE") || DEFAULT_ORCA_DEVICE_PROFILE,
    slack22orcaMacbook: pick("slack22orcaMacbook", "SLACK22ORCA_MACBOOK") || "MacBook",
    slack22orcaMini: pick("slack22orcaMini", "SLACK22ORCA_MINI") || "Mac mini",
    slack22orcaRepo: pick("slack22orcaRepo", "SLACK22ORCA_REPO") || "leonsilicon.ai",
    grokBoxToken: await secret("grokBoxToken", "GROK_BOX_BROWSER_TOKEN"),
    grokBoxHost: pick("grokBoxHost", "GROK_BOX_BROWSER_HOST") || "grok-box",
    grokBoxPort: asNumber(pick("grokBoxPort", "GROK_BOX_BROWSER_PORT"), 9400),
    grokBoxLocalPort: asNumber(pick("grokBoxLocalPort", "GROK_BOX_BROWSER_LOCAL_PORT"), 19400),
    grokBoxTailscaleBin:
      pick("grokBoxTailscaleBin", "GROK_BOX_TAILSCALE") ||
      path.join(tailscaleDir, "bin", "tailscale"),
    grokBoxTailscaleSocket:
      pick("grokBoxTailscaleSocket", "GROK_BOX_TAILSCALE_SOCKET") ||
      path.join(tailscaleDir, "tailscaled.sock"),
    grokBoxWakeToken,
    grokBoxWakeUrl: pick("grokBoxWakeUrl", "GROK_BOX_WAKE_URL") || DEFAULT_GROK_BOX_WAKE_URL,
    linearApiKey: await secret("linearApiKey", "LINEAR_API_KEY"),
    beeperBin: pick("beeperBin", "SLACK22CODEX_BEEPER_BIN", "BEEPERD_BIN") || DEFAULT_BEEPER_BIN,
    beeperHome,
    beeperRemote: remote
      ? {
          inboxUrl: pick("beeperInboxMcpUrl", "BEEPER_INBOX_MCP_URL"),
          inboxToken: await secret("beeperInboxMcpToken", "BEEPER_INBOX_MCP_TOKEN"),
          grokUrl: pick("grokMcpUrl", "SLACK22GROKBOT_MCP_URL"),
          grokToken: await secret("grokMcpToken", "SLACK22GROKBOT_MCP_TOKEN"),
          routeToken: await secret("beeperCodexRouteToken", "BEEPER_CODEX_ROUTE_TOKEN"),
          repairUrl: pick("grokRepairUrl", "SLACK22GROKBOT_REPAIR_URL"),
          repairToken: await secret("grokRepairToken", "SLACK22GROKBOT_REPAIR_TOKEN"),
        }
      : undefined,
    orcaDeviceDir,
    autodeployToken: await secret("autodeployToken", "AUTODEPLOY_TOKEN"),
    paperclipApiUrl: pick("paperclipApiUrl", "PAPERCLIP_API_URL") || "http://127.0.0.1:3100",
    paperclipApiKey: await secret("paperclipApiKey", "LEON_PAPERCLIP_API_KEY"),
  };
}
