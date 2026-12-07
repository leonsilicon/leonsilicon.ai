import { timingSafeEqual } from "node:crypto";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import {
  beat,
  checking,
  emptyState,
  parseReport,
  tick,
  type MonitorState,
  type Outcome,
  type Probe,
} from "#monitor";

// Just the Durable Object surface used here. Cloudflare's full type packages redefine globals such
// as Response, which conflicts with the Node types this workspace compiles everything else against.
interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}
export interface DurableObjectState {
  storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    setAlarm(time: number): Promise<void>;
  };
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  /** The Vite build of www/ (dist/www): this Worker's page is www/ai/leonsilicon/paperclip-watchdog/index.html. */
  ASSETS: Assets;
  MONITOR: DurableObjectNamespace;
  /** Bearer token the host's watchdog sends with each report. */
  PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN?: string;
  /** Paperclip's public health address. */
  PAPERCLIP_WATCHDOG_PROBE_URL?: string;
  /** The bot that writes to Leon, and Leon's user ID: a bot's message to a user ID is a DM. */
  SLACK_BOT_TOKEN?: string;
  SLACK_LEON_USER_ID?: string;
}

/** If the cron stops, the Durable Object's alarm still checks, this long after the last check. */
const BACKSTOP_MS = 10 * 60_000;
const OUTBOX_LIMIT = 20;
const REPORT_LIMIT = 4096;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

const stub = (env: Env) => env.MONITOR.get(env.MONITOR.idFromName("paperclip"));

function authorized(request: Request, token: string): boolean {
  const [scheme, presented = ""] = (request.headers.get("Authorization") ?? "").split(" ", 2);
  if (token.length < 32 || scheme?.toLowerCase() !== "bearer") return false;
  const a = new TextEncoder().encode(presented.trim());
  const b = new TextEncoder().encode(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Asks Paperclip's public address whether it is up. Null when there is no address to ask. */
async function probeAddress(url: string | undefined): Promise<Probe | null> {
  if (!url) return null;
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "paperclip-watchdog/1.0", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) return { ok: false, detail: `HTTP ${response.status}` };
    const body = (await response.json().catch(() => null)) as { status?: unknown } | null;
    return body?.status === "ok"
      ? { ok: true, detail: "" }
      : { ok: false, detail: "its health check does not say ok" };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { ok: false, detail: timedOut ? "no answer in 15 s" : "the connection failed" };
  }
}

/** Sends Leon a message. Returns null when Slack took it, else why not. */
async function postToSlack(env: Env, text: string): Promise<string | null> {
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_LEON_USER_ID) return "not configured";
  try {
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: env.SLACK_LEON_USER_ID,
        text: `*Paperclip outside monitor*\n${text}`,
        unfurl_links: false,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
    } | null;
    return body?.ok ? null : (body?.error ?? `HTTP ${response.status}`);
  } catch {
    return "Slack is unreachable";
  }
}

/**
 * The outside half of the Paperclip watchdog. The watchdog on the Paperclip host reports to /beat
 * once a minute, and this Worker tells Leon in Slack when the reports stop: the one failure the
 * host cannot report itself. Every two minutes it also asks Paperclip's public address.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/healthz") {
      const configured = Boolean(
        env.MONITOR &&
        env.PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN &&
        env.SLACK_BOT_TOKEN &&
        env.SLACK_LEON_USER_ID,
      );
      if (!configured) return json({ ok: false }, 503);
      return stub(env).fetch(new Request("https://monitor/status"));
    }
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    if (request.method === "POST" && path === "/beat") {
      if (!authorized(request, env.PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN ?? ""))
        return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
      const report = await request.text();
      if (report.length > REPORT_LIMIT) return json({ error: "too large" }, 413);
      return stub(env).fetch(new Request("https://monitor/beat", { method: "POST", body: report }));
    }
    return json({ error: "not found" }, 404);
  },

  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(stub(env).fetch(new Request("https://monitor/tick", { method: "POST" })));
  },
};

/** Keeps what the monitor knows, and the messages Slack has not taken yet. */
export class MonitorObject {
  readonly #state: DurableObjectState;
  readonly #env: Env;
  #sending: Promise<void> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.#state = state;
    this.#env = env;
  }

  async #load(): Promise<MonitorState> {
    const stored = (await this.#state.storage.get("state")) as Partial<MonitorState> | undefined;
    return { ...emptyState(), ...stored };
  }

  /** Applies a rule and queues its messages. Only storage is awaited, so nothing runs in between. */
  async #change(rule: (state: MonitorState, now: number) => Outcome): Promise<void> {
    const { state, messages } = rule(await this.#load(), Date.now());
    state.outbox = [...state.outbox, ...messages].slice(-OUTBOX_LIMIT);
    await this.#state.storage.put("state", state);
  }

  /** Sends the queued messages in order, one sender at a time. A failure waits for the next check. */
  #deliver(): Promise<void> {
    this.#sending = this.#sending.then(async () => {
      for (;;) {
        const text = (await this.#load()).outbox[0];
        if (text === undefined) return;
        const error = await postToSlack(this.#env, text);
        // A report or a check may have queued more while Slack answered.
        const state = await this.#load();
        state.slackError = error;
        if (!error && state.outbox[0] === text) state.outbox = state.outbox.slice(1);
        await this.#state.storage.put("state", state);
        if (error) {
          console.error(JSON.stringify({ level: "error", message: "Slack refused", error }));
          return;
        }
      }
    });
    return this.#sending;
  }

  async #tick(): Promise<void> {
    const probe = await probeAddress(this.#env.PAPERCLIP_WATCHDOG_PROBE_URL);
    await this.#change((state, now) => tick(state, probe, now));
    await this.#state.storage.setAlarm(Date.now() + BACKSTOP_MS);
    await this.#deliver();
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/beat") {
      const report = parseReport(await request.text());
      await this.#change((state, now) => beat(state, report, now));
      await this.#deliver();
      const state = await this.#load();
      // The host's watchdog reports a monitor that cannot write to Leon or has stopped checking.
      return json({
        ok: true,
        slack: state.slackError ?? "ok",
        checking: checking(state, Date.now()),
      });
    }
    if (path === "/tick") {
      await this.#tick();
      return json({ ok: true });
    }
    if (path === "/status") {
      const state = await this.#load();
      return json({
        ok: true,
        armed: state.armedAt !== null,
        reporting: state.armedAt !== null && state.silence === null,
        lastReportSecondsAgo:
          state.lastBeatAt === null ? null : Math.round((Date.now() - state.lastBeatAt) / 1000),
        lastCheckSecondsAgo:
          state.lastTickAt === null ? null : Math.round((Date.now() - state.lastTickAt) / 1000),
        paused: state.lastBeat?.paused ?? false,
        addressAnswers: state.probe.failures === 0,
        unsent: state.outbox.length,
        slack: state.slackError ?? "ok",
      });
    }
    return json({ error: "not found" }, 404);
  }

  /** The backstop: runs a check only when the cron has not run one lately. */
  async alarm(): Promise<void> {
    const { lastTickAt } = await this.#load();
    if (lastTickAt === null || Date.now() - lastTickAt >= BACKSTOP_MS / 2) await this.#tick();
    else await this.#state.storage.setAlarm(Date.now() + BACKSTOP_MS);
  }
}
