import {
  botClient,
  createHandler,
  createPrivateSlackReads,
  loadConfig,
  privateSessionClient,
  sessionClient,
  SlackAsLeon,
} from "@-/ai.leonsilicon.services.slack-as-leon";
import type { RateStore } from "@-/ai.leonsilicon.services.slack-as-leon";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";

// Just the KV surface used here. Cloudflare's full type packages redefine globals such as Response,
// which conflicts with the Node types this workspace compiles everything else against.
interface KVNamespace {
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  list(options: { prefix: string }): Promise<{ keys: { name: string }[] }>;
}

interface Env {
  /** The Vite build of www/ (dist/www): this Worker's page is www/ai/leonsilicon/slack-as-leon/index.html. */
  ASSETS: Assets;
  /** One key per post, expiring after an hour: the hourly limits (`post:` Paperclip, `grok:` Grok bots, `codex:` Codex sessions). */
  RATE: KVNamespace;
  SLACK_AS_LEON_MCP_TOKEN: string;
  SLACK_SESSION_TOKEN: string;
  SLACK_SESSION_COOKIE: string;
  SLACK_AS_LEON_PUBLIC_ORIGIN?: string;
  SLACK_AS_LEON_MAX_PER_HOUR?: string;
  SLACK_AS_LEON_BLOCKED_USERS?: string;
  SLACK_AS_LEON_GROK_TOKEN?: string;
  SLACK_AS_LEON_GROK_MAX_PER_HOUR?: string;
  SLACK_AS_LEON_CODEX_TOKEN?: string;
  SLACK_AS_LEON_CODEX_MAX_PER_HOUR?: string;
  SLACK22GROK_BOT_TOKEN?: string;
  SLACK22CODEX_BOT_TOKEN?: string;
  SLACK_PAPERCLIP_USER_ID?: string;
  SLACK_PUPPET_RELAY_TEAM?: string;
  SLACK_PUPPET_CODEX_TEAM?: string;
  SLACK_PUPPET_CODEX_READ_TOKEN?: string;
  SLACK_PUPPET_CODEX_APP_USERS?: string;
  SLACK_PUPPET_MARKER_READ_TOKEN?: string;
  SLACK_PUPPET_GROK_MARKER_TOKEN?: string;
  SLACK_PUPPET_GROK_RELAY_TOKEN?: string;
  PAPERCLIP_WATCHDOG_HEALTH_TOKEN?: string;
  SLACK_PUPPET_GROK_THREAD_PINS?: string;
  SLACK_PUPPET_MARKER_CHANNELS?: string;
  SLACK_PUPPET_MARKER_WRITERS?: string;
}

function kvRateStore(kv: KVNamespace, prefix = "post"): RateStore {
  return {
    count: async (sinceMs) =>
      (await kv.list({ prefix: `${prefix}:` })).keys.filter(
        (key) => Number(key.name.split(":")[1]) >= sinceMs,
      ).length,
    add: (atMs, id) => kv.put(`${prefix}:${atMs}:${id}`, "1", { expirationTtl: 3900 }),
  };
}

let handler: ((request: Request) => Promise<Response>) | undefined;

function build(env: Env): (request: Request) => Promise<Response> {
  const { ASSETS: _assets, RATE, ...vars } = env;
  const config = loadConfig(vars);
  const service = new SlackAsLeon(config, sessionClient(config.session), kvRateStore(RATE), {
    grokRate: kvRateStore(RATE, "grok"),
    codexRate: kvRateStore(RATE, "codex"),
    botWriters: {
      grok: env.SLACK22GROK_BOT_TOKEN ? botClient(env.SLACK22GROK_BOT_TOKEN) : undefined,
      codex: env.SLACK22CODEX_BOT_TOKEN ? botClient(env.SLACK22CODEX_BOT_TOKEN) : undefined,
    },
    paperclipUserId: env.SLACK_PAPERCLIP_USER_ID,
    relayTeam: env.SLACK_PUPPET_RELAY_TEAM,
  });
  return createHandler(
    {
      ...config,
      grokMarkerToken: env.SLACK_PUPPET_GROK_MARKER_TOKEN,
      grokRelayToken: env.SLACK_PUPPET_GROK_RELAY_TOKEN,
      healthToken: env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN,
      grokThreads: new Set(
        env.SLACK_PUPPET_GROK_THREAD_PINS?.split(",")
          .map((pin) => pin.trim())
          .filter(Boolean),
      ),
    },
    service,
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    if (env.SLACK_PUPPET_CODEX_READ_TOKEN || env.SLACK_PUPPET_MARKER_READ_TOKEN) {
      const legacyTokens = [
        env.SLACK_AS_LEON_MCP_TOKEN,
        env.SLACK_AS_LEON_GROK_TOKEN?.trim(),
        env.SLACK_AS_LEON_CODEX_TOKEN?.trim(),
      ];
      const scoped = (token?: string) => (legacyTokens.includes(token) ? undefined : token);
      const reads = createPrivateSlackReads(
        {
          team: env.SLACK_PUPPET_CODEX_TEAM,
          codexToken: scoped(env.SLACK_PUPPET_CODEX_READ_TOKEN),
          codexAppUsers: env.SLACK_PUPPET_CODEX_APP_USERS,
          markerToken: scoped(env.SLACK_PUPPET_MARKER_READ_TOKEN),
          markerChannels: env.SLACK_PUPPET_MARKER_CHANNELS,
          markerWriters: env.SLACK_PUPPET_MARKER_WRITERS,
        },
        () =>
          privateSessionClient({
            token: env.SLACK_SESSION_TOKEN,
            cookie: env.SLACK_SESSION_COOKIE,
          }),
      );
      const read = await reads(request);
      if (read) return read;
    }
    handler ??= build(env);
    return handler(request);
  },
};
