import { timingSafeEqual } from "node:crypto";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import {
  ahead,
  belowLimit,
  backedUp,
  beat,
  checking,
  emptyState,
  every,
  judged,
  neverSays,
  parseReport,
  recent,
  says,
  services,
  SERVICES_EVERY_MS,
  tick,
  type Judge,
  type MonitorState,
  type Outcome,
  type Probe,
  type ServiceProbe,
} from "#monitor";

export { BackupStore } from "#backup-store";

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
  /** Where the host's daily backup files are kept, away from the host: one BackupStore object. */
  BACKUPS?: DurableObjectNamespace;
  /** Bearer token the host's watchdog sends with each report. */
  PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN?: string;
  /** Bearer token that reads a backup file back. The host does not have it. */
  PAPERCLIP_WATCHDOG_RESTORE_TOKEN?: string;
  /** Paperclip's public health address. */
  PAPERCLIP_WATCHDOG_PROBE_URL?: string;
  /** Sent with the health checks of the services marked `asMonitor`. Without it they are asked as anyone. */
  PAPERCLIP_WATCHDOG_HEALTH_TOKEN?: string;
  /** The bot that writes to Leon, and Leon's user ID: a bot's message to a user ID is a DM. */
  SLACK_BOT_TOKEN?: string;
  SLACK_LEON_USER_ID?: string;
}

/** If the cron stops, the Durable Object's alarm still checks, this long after the last check. */
const BACKSTOP_MS = 10 * 60_000;
const OUTBOX_LIMIT = 20;
const REPORT_LIMIT = 4096;

interface Service {
  name: string;
  url: string;
  effect: string;
  /** Fields of the health check that count something that should never rise. One that is gone fails. */
  counts?: Record<string, string>;
  /** What else the answer must say, where `ok` or `up` alone proves too little. */
  judge?: Judge;
  /**
   * What the answer must not say of a service that still does its work, only worse. Such a rule
   * names what suffers itself, so `effect`, which is about the service being gone, is left out.
   */
  partial?: Judge;
  /** Fields of the answer that each say "ok" or why not: quoted to Leon when the check fails. */
  explains?: string[];
  /**
   * The check is asked with the monitor's health token, because the service says only `ok` or `up`
   * to anyone else once its relay setting is on (`apps/beeperd/SERVERLESS.md`).
   */
  asMonitor?: true;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * The services Paperclip's agent and its feeds rely on. Each answers its health check with `ok` or
 * `up`. Where that alone says only that the Worker runs, `judge` reads the rest of the answer.
 */
export const SERVICES: Service[] = [
  {
    name: "Slack Puppet",
    url: "https://slack-puppet.leonsilicon.ai/healthz",
    effect:
      "Without it the agent cannot post as you, and delegated agents cannot reply in their threads.",
    // It answers 200 with "unknown" when Slack could not be asked, and 503 only for a session Slack refused.
    judge: says("session", "ok", "its Slack session"),
    explains: ["session"],
    asMonitor: true,
  },
  {
    name: "The Linear–Slack sync",
    url: "https://linear-slack.leonsilicon.ai/healthz",
    effect:
      "It moves issue channels with their Linear status and starts issues when their date comes; see `GET /admin/status` on it for what failed.",
    counts: { dead: "jobs that failed for good" },
    // The build that runs reports how long its list of dead jobs is, and the list holds 20. The
    // build after it counts every death; it also reports `statuses`, which tells the two apart.
    partial: belowLimit(
      "dead",
      20,
      "jobs that failed for good",
      (body) => body.statuses === undefined,
    ),
    explains: ["bot", "session", "projects", "autolinear", "statuses", "webhook"],
    asMonitor: true,
  },
  {
    name: "AutoLinear",
    url: "https://autolinear.leonsilicon.ai/healthz",
    effect: "Without it your Slack messages get no Linear issue and no channel.",
    // `webhook` is Linear's webhook to the sync, which gives each new issue its channel. The sync
    // asks the same of itself; AutoLinear holds the same Linear key and asks it too.
    explains: ["token", "events", "session", "linear", "statuses", "webhook"],
  },
  {
    name: "DailyLinear",
    url: "https://dailylinear.leonsilicon.ai/healthz",
    effect: "Without it the day's Linear project and Slack channel are not created.",
    explains: ["session", "linear", "projects"],
  },
  {
    name: "Gmail2Slack",
    url: "https://gmail2slack.leonsilicon.ai/healthz",
    effect: "Without it new email is not mirrored into Slack, so the agent does not see it.",
    // Gmail's watch lasts seven days and is renewed daily. Two days of failed renewals leave five.
    judge: ahead("watchExpiresAt", 5 * DAY, "its Gmail watch", (body) => body.mode === "push"),
    partial: every(
      neverSays(
        "push",
        "missed",
        // Two hourly reads in a row found mail that no push had told of.
        "Gmail's push notices no longer arrive, so new email reaches Slack up to an hour late: it reads the mailbox every hour meanwhile (look at the Pub/Sub subscription that posts to it; it says `ok` again at the next push)",
      ),
      neverSays(
        "screener",
        "unavailable",
        // The field keeps the last call's outcome until the next email is screened.
        "its screener failed the last time an email came, so email since then is filed as flagged and wakes nobody (it says `ok` again once an email is screened)",
      ),
    ),
  },
  {
    name: "The feed waker",
    url: "https://feedwaker.leonsilicon.ai/healthz",
    effect:
      "Without it a message in a feed channel wakes no waiting issue and opens no case for a Watcher. When it is `openai` that fails: the Beeper feeds on the server are screened with the same key, and then post each message 15 minutes late, marked as flagged.",
    explains: ["settings", "linear", "statuses", "bot", "session", "openai"],
  },
  {
    name: "Grok Bot Admin",
    url: "https://grokbot-admin.leonsilicon.ai/healthz",
    effect: "Without it the agent cannot list, answer or delete Grok bots.",
    judge: says("session", "ok", "its Grok sign-in"),
    explains: ["session"],
    asMonitor: true,
  },
  {
    name: "grokbot22zami",
    url: "https://grokbot22zami.leonsilicon.ai/healthz",
    effect: "Without it a Grok bot's 1Password requests do not reach Zami.",
    // It reads Grok Bot every 30 s, and a minute after a failed read. Its answer is always 200.
    judge: recent("polled_at", 10 * MINUTE, "it last read Grok Bot"),
  },
  {
    name: "The Cronometer MCP",
    url: "https://cronometer.leonsilicon.ai/healthz",
    effect: "Without it the agent cannot read or write your food diary.",
    explains: ["server"],
  },
  {
    name: "The kvm-pilot MCP",
    url: "https://kvm-pilot.leonsilicon.ai/healthz",
    effect: "Without it the agent cannot reach the Mac mini through the KVM.",
    explains: ["server"],
  },
];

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

/** The part of a failing health check that says why: the first of its `explains` fields that is not "ok". */
function because(service: Service, body: Record<string, unknown> | null): string {
  for (const field of service.explains ?? []) {
    const said = body?.[field];
    if (typeof said === "string" && said !== "ok") return `, ${field}: ${said.slice(0, 120)}`;
  }
  return "";
}

/** Asks a service's health check. It passes when it answers 200 and `judged` finds nothing wrong in the answer. */
async function probeService(service: Service, healthToken?: string): Promise<ServiceProbe> {
  const result = (
    ok: boolean,
    detail: string,
    counts: ServiceProbe["counts"] = [],
    partial = false,
  ) => ({ name: service.name, effect: partial ? "" : service.effect, ok, detail, counts });
  try {
    const response = await fetch(service.url, {
      redirect: "manual",
      headers: {
        "User-Agent": "paperclip-watchdog/1.0",
        "Cache-Control": "no-cache",
        ...(service.asMonitor && healthToken ? { Authorization: `Bearer ${healthToken}` } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status !== 200)
      return result(false, `HTTP ${response.status}${because(service, body)}`);
    const { ok, detail, counts, partial } = judged(body, service, Date.now());
    return result(ok, detail, counts, partial);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return result(false, timedOut ? "no answer in 10 s" : "the connection failed");
  }
}

/**
 * The offsite store of the host's backup files (backup-store.ts). The host's token adds files and
 * lists the sets. Reading a set or a file back takes the restore token, which the host does not
 * have, so whoever takes over the host cannot read what it stored earlier.
 */
async function backups(request: Request, env: Env, path: string): Promise<Response> {
  const fromHost = authorized(request, env.PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN ?? "");
  const restoring = authorized(request, env.PAPERCLIP_WATCHDOG_RESTORE_TOKEN ?? "");
  const reads = request.method === "GET" && path !== "/backups";
  if (reads ? !restoring : !fromHost && !(restoring && request.method === "GET"))
    return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  if (!env.BACKUPS) return json({ error: "no backup store is configured" }, 503);
  const response = await env.BACKUPS.get(env.BACKUPS.idFromName("paperclip")).fetch(request);
  if (request.method === "POST" && response.ok) {
    const done = (await response.clone().json()) as { id?: unknown; bytes?: unknown };
    await stub(env).fetch(
      new Request("https://monitor/backup", {
        method: "POST",
        body: JSON.stringify({ id: done.id, bytes: done.bytes }),
      }),
    );
  }
  return response;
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
 * host cannot report itself. Every two minutes it also asks Paperclip's public address, and every
 * four the health checks of the services Paperclip relies on. /backups takes the host's daily
 * backup files and keeps them in a second Durable Object.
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
    if (path === "/backups" || path.startsWith("/backups/")) return backups(request, env, path);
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
    const { servicesCheckedAt } = await this.#load();
    const due =
      servicesCheckedAt === null || Date.now() - servicesCheckedAt >= SERVICES_EVERY_MS - 30_000;
    const [probe, probes] = await Promise.all([
      probeAddress(this.#env.PAPERCLIP_WATCHDOG_PROBE_URL),
      due
        ? Promise.all(
            SERVICES.map((service) =>
              probeService(service, this.#env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN),
            ),
          )
        : null,
    ]);
    await this.#change((state, now) => tick(state, probe, now));
    if (probes) await this.#change((state, now) => services(state, probes, now));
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
    if (path === "/backup") {
      const { id, bytes } = (await request.json()) as { id?: unknown; bytes?: unknown };
      if (typeof id !== "string" || typeof bytes !== "number") return json({ error: "bad" }, 400);
      await this.#change((state, now) => backedUp(state, id, bytes, now));
      await this.#deliver();
      return json({ ok: true });
    }
    if (path === "/status") {
      const state = await this.#load();
      const failing = Object.entries(state.services)
        .filter(([, service]) => service.failures > 0)
        .map(([name]) => name);
      return json({
        ok: true,
        armed: state.armedAt !== null,
        reporting: state.armedAt !== null && state.silence === null,
        lastReportSecondsAgo:
          state.lastBeatAt === null ? null : Math.round((Date.now() - state.lastBeatAt) / 1000),
        lastCheckSecondsAgo:
          state.lastTickAt === null ? null : Math.round((Date.now() - state.lastTickAt) / 1000),
        paused: state.lastBeat?.paused ?? false,
        // What the host's watchdog could not tell Leon itself, and whether its check fails.
        hostUnsent: state.mute?.unsent ?? 0,
        hostCheckFails: state.failing !== null,
        addressAnswers: state.probe.failures === 0,
        servicesChecked: Object.keys(state.services).length,
        servicesFailing: failing,
        lastBackup: state.backup && {
          id: state.backup.id,
          megabytes: Math.round(state.backup.bytes / 1024 / 1024),
          hoursAgo: Math.round((Date.now() - state.backup.at) / 3_600_000),
        },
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
