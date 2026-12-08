import { timingSafeEqual } from "node:crypto";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import {
  botClient,
  LinearClient,
  loadConfig,
  statusCheck,
} from "@-/ai.leonsilicon.services.slack22linear";
import { sessionClient } from "@-/ai.leonsilicon.services.slack-as-leon";
import {
  feedWakerAuthorization,
  Waker,
  WAKER_MODEL,
  type Delivery,
  type FeedMessage,
} from "@-/ai.leonsilicon.services.waker";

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
  SLACK_PAPERCLIP_USER_ID: string;
  SLACK_SESSION_TOKEN?: string;
  SLACK_SESSION_COOKIE?: string;
  [key: string]: unknown;
}

const encoder = new TextEncoder();

const SETTINGS = [
  "OPENAI_API_KEY",
  "LINEAR_API_KEY",
  "LINEAR_SYNC_ADMIN_TOKEN",
  "LINEAR_SYNC_SLACK_BOT_TOKEN",
  "SLACK_LEON_USER_ID",
  "SLACK_PAPERCLIP_USER_ID",
  "SYNC",
];
/** How long one answer of the health check is kept, so asking it often costs the services nothing. */
const HEALTH_KEPT_MS = 30_000;
const CHECK_MS = 8000;
let kept: { at: number; checks: Record<string, string> } | undefined;

/** One part's answer: "ok", or why not. A part that throws or hangs fails alone. */
async function answer(check: () => Promise<string>): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check(),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(`no answer in ${CHECK_MS / 1000} s`), CHECK_MS);
      }),
    ]);
  } catch (error) {
    return String(error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a message could be selected now, asked of each service a selection needs: Linear has the
 * team, the status issues wait in, the status a Watcher's case opens in and the Watcher project
 * status; Slack accepts the bot and, when there is one, Leon's session; OpenAI accepts the key and
 * has the model. Asking OpenAI for a model costs nothing, and says nothing about the allowance.
 */
async function health(env: Env, now: number): Promise<Record<string, string>> {
  const missing = SETTINGS.filter((name) => !env[name]);
  if (missing.length) return { settings: `missing: ${missing.join(", ")}` };
  if (kept && now - kept.at < HEALTH_KEPT_MS) return kept.checks;
  const config = loadConfig(env as Record<string, string | undefined>);
  const linear = new LinearClient(env.LINEAR_API_KEY);
  const session =
    env.SLACK_SESSION_TOKEN && env.SLACK_SESSION_COOKIE
      ? sessionClient({ token: env.SLACK_SESSION_TOKEN, cookie: env.SLACK_SESSION_COOKIE })
      : null;
  let statuses = "ok";
  const [inLinear, bot, inSession, openai] = await Promise.all([
    answer(async () => {
      const [team, projectStatuses] = await Promise.all([
        linear.team(config.teamKey),
        linear.projectStatuses(),
      ]);
      if (!team) return "no such team";
      statuses = statusCheck([config.triggerState, config.paperclipState], team.states);
      if (!projectStatuses.some((status) => status.name === config.watcherProjectStatus))
        statuses =
          statuses === "ok"
            ? `not in Linear: project status ${config.watcherProjectStatus}`
            : `${statuses}, project status ${config.watcherProjectStatus}`;
      return "ok";
    }),
    answer(async () => {
      await botClient(env.LINEAR_SYNC_SLACK_BOT_TOKEN)("auth.test");
      return "ok";
    }),
    session
      ? answer(async () => {
          await session("auth.test");
          return "ok";
        })
      : undefined,
    answer(async () => {
      const response = await fetch(`https://api.openai.com/v1/models/${WAKER_MODEL}`, {
        headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
        signal: AbortSignal.timeout(CHECK_MS),
      });
      if (response.ok) return "ok";
      return response.status === 404 ? `no model ${WAKER_MODEL}` : `HTTP ${response.status}`;
    }),
  ]);
  const checks: Record<string, string> = { settings: "ok", linear: inLinear };
  if (inLinear === "ok") checks.statuses = statuses;
  checks.bot = bot;
  if (inSession) checks.session = inSession;
  checks.openai = openai;
  kept = { at: now, checks };
  return checks;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/healthz") {
      const checks = await health(env, Date.now());
      const ok = Object.values(checks).every((value) => value === "ok");
      return Response.json({ ok, ...checks }, { status: ok ? 200 : 503 });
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
        paperclipState: config.paperclipState,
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
      paperclipUserId: config.paperclipUserId,
    });
    const selected = await waker.select(source, { askWatchers: true });
    // A Watcher's new case is opened here and not handed back. slack22linear applies what it is
    // handed, and the build of it that runs is its last released deploy, which can be older than
    // Linear's statuses: from 2026-12-08, when the status a case opens in was renamed, the build
    // of 2026-12-02 looked for the old name, gave each case up after six tries and said so
    // nowhere. This Worker is deployed with every push, so it opens the case under today's
    // names. The issue's ID comes from the Watcher and the message, so a selection that is asked
    // for again opens no second case.
    const handedBack: Delivery[] = [];
    for (const delivery of selected)
      if (delivery.kind === "spawn") await waker.deliver(source, delivery, false);
      else handedBack.push(delivery);
    return Response.json(handedBack);
  },
};
