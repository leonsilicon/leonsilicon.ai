import { timingSafeEqual } from "node:crypto";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import { botClient, LinearClient, loadConfig } from "@-/ai.leonsilicon.services.slack22linear";
import { sessionClient } from "@-/ai.leonsilicon.services.slack-as-leon";
import { feedWakerAuthorization, Waker, type FeedMessage } from "@-/ai.leonsilicon.services.waker";

interface Env {
  ASSETS: Assets;
  SYNC: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  LINEAR_API_KEY: string;
  LINEAR_SYNC_ADMIN_TOKEN: string;
  LINEAR_SYNC_SLACK_BOT_TOKEN: string;
  OPENAI_API_KEY: string;
  SLACK_LEON_USER_ID: string;
  SLACK_HERMES_USER_ID: string;
  SLACK_SESSION_TOKEN?: string;
  SLACK_SESSION_COOKIE?: string;
  [key: string]: unknown;
}

const encoder = new TextEncoder();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/healthz") {
      const ok = Boolean(
        env.OPENAI_API_KEY &&
        env.LINEAR_API_KEY &&
        env.LINEAR_SYNC_ADMIN_TOKEN &&
        env.LINEAR_SYNC_SLACK_BOT_TOKEN &&
        env.SLACK_LEON_USER_ID &&
        env.SLACK_HERMES_USER_ID &&
        env.SYNC,
      );
      return Response.json({ ok }, { status: ok ? 200 : 503 });
    }
    if (request.method !== "POST" || path !== "/select")
      return Response.json({ error: "not found" }, { status: 404 });

    const auth = request.headers.get("authorization") ?? "";
    if (
      !env.LINEAR_SYNC_ADMIN_TOKEN ||
      !/^Bearer [0-9a-f]{64}$/.test(auth) ||
      !timingSafeEqual(
        encoder.encode(auth),
        encoder.encode(await feedWakerAuthorization(env.LINEAR_SYNC_ADMIN_TOKEN)),
      )
    )
      return Response.json({ error: "unauthorized" }, { status: 401 });

    // Only the signed Slack receivers in slack22linear and AutoLinear enqueue source messages.
    const source = (await request.json().catch(() => null)) as FeedMessage | null;
    if (
      !source ||
      typeof source.name !== "string" ||
      !/^feed-[a-z0-9_-]+$/.test(source.name) ||
      typeof source.text !== "string" ||
      !/^[CG][A-Z0-9]{6,}$/.test(source.channel) ||
      !/^\d{10}\.\d{6}$/.test(source.ts) ||
      !Array.isArray(source.files) ||
      (source.threadTs !== null && !/^\d{10}\.\d{6}$/.test(source.threadTs))
    )
      return Response.json({ error: "invalid feed message" }, { status: 400 });

    const config = loadConfig(env as Record<string, string | undefined>);
    const linear = new LinearClient(env.LINEAR_API_KEY);
    const waker = new Waker({
      apiKey: env.OPENAI_API_KEY,
      linear,
      watchers: {
        status: config.watcherProjectStatus,
        hermesState: config.hermesState,
        closedStateTypes: config.closedStateTypes,
        linear,
      },
      channelFor: async (issueId) => {
        const sync = env.SYNC.get(env.SYNC.idFromName("sync"));
        const response = await sync.fetch(
          new Request("https://sync/waker-channel", {
            method: "POST",
            body: JSON.stringify({ issueId }),
          }),
        );
        if (!response.ok) throw new Error(`Issue channel lookup failed: ${response.status}`);
        const { channel } = (await response.json()) as { channel: string | null };
        return channel;
      },
      session:
        env.SLACK_SESSION_TOKEN && env.SLACK_SESSION_COOKIE
          ? sessionClient({ token: env.SLACK_SESSION_TOKEN, cookie: env.SLACK_SESSION_COOKIE })
          : null,
      bot: botClient(env.LINEAR_SYNC_SLACK_BOT_TOKEN),
      teamKey: config.teamKey,
      state: config.triggerState,
      timeZone: config.timeZone,
      hermesUserId: config.hermesUserId,
    });
    return Response.json(await waker.select(source, { askWatchers: true }));
  },
};
