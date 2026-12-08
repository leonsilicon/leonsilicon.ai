import {
  feedEvent,
  feedMessage,
  museRun,
  selectWithFeedWaker,
  Waker,
  type Delivery,
  type FeedMessage,
} from "@-/ai.leonsilicon.services.waker";
import {
  botClient,
  commandLine,
  deliverRelayWake,
  paperclipCommandContent,
  wakerLine,
  IssueMetadata,
  LINEAR_WEBHOOK_PATH,
  LinearClient,
  loadConfig,
  readRelayEventBody,
  readRetirementInput,
  relayWake,
  routineLink,
  Routines,
  statusCheck,
  statusesInUse,
  Store,
  Sync,
  verifyLegacySlack,
  verifyLinear,
  verifySlack,
  webhookCheck,
} from "@-/ai.leonsilicon.services.slack22linear";
import type {
  Adoption,
  Relay,
  SlackCall,
  SlackMessageEvent,
  SlackThreadWake,
  SlackThreadWakeSink,
  Sql,
  SqlValue,
  SyncConfig,
  WakerAsk,
} from "@-/ai.leonsilicon.services.slack22linear";
import { sessionClient } from "@-/ai.leonsilicon.services.slack-as-leon";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";

// Just the Durable Object surface used here. Cloudflare's full type packages redefine globals such
// as Response, which conflicts with the Node types this workspace compiles everything else against.
interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}
interface DurableObjectState {
  storage: {
    sql: {
      exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, SqlValue>[] };
    };
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
    transactionSync<T>(run: () => T): T;
  };
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface WakerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(time: number): Promise<void>;
}
interface WakerState {
  storage: WakerStorage & {
    transaction<T>(run: (transaction: WakerStorage) => Promise<T>): Promise<T>;
    deleteAll(): Promise<void>;
  };
}

interface Env {
  WAKER: DurableObjectNamespace;
  SYNC: DurableObjectNamespace;
  /** The Vite build of www/ (dist/www): this Worker's page is www/ai/leonsilicon/linear-slack/index.html. */
  ASSETS: Assets;
  /** Personal API key of the Linear account the sync acts as. */
  LINEAR_API_KEY: string;
  /** Signing secret of the Linear webhook. */
  LINEAR_WEBHOOK_SECRET: string;
  /** Bot token and signing secret of the slack22linear Slack app. */
  LINEAR_SYNC_SLACK_BOT_TOKEN: string;
  LINEAR_SYNC_SLACK_SIGNING_SECRET?: string;
  /** Relay delivery is gated by the configured Slack workspace and each private binding. */
  SLACK_RELAY_TEAM_ID?: string;
  SLACK_RELAY_ALLOW_CHALLENGE?: string;
  SLACK_RELAY_ALLOW_RETIREMENT?: string;
  SLACK22GROKBOT?: SlackThreadWakeSink;
  BEEPER_SLACK_EVENTS?: SlackThreadWakeSink;
  /** Bot token of the Autolinear Slack app, which asks Paperclip for commands. Optional. */
  AUTOLINEAR_SLACK_BOT_TOKEN?: string;
  /** Leon's Slack web session, for his sidebar sections. Optional: without it, sections are skipped. */
  SLACK_SESSION_TOKEN?: string;
  SLACK_SESSION_COOKIE?: string;
  /** Bearer token for /admin/* (backfill, tick, status). */
  LINEAR_SYNC_ADMIN_TOKEN: string;
  LINEAR_ISSUE_METADATA_TOKEN?: string;
  PAPERCLIP_WATCHDOG_HEALTH_TOKEN?: string;
  [key: string]: unknown;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, ...fields }));

const stub = (env: Env) => env.SYNC.get(env.SYNC.idFromName("sync"));
async function enqueueWaker(env: Env, event: Record<string, unknown>): Promise<void> {
  const response = await stub(env).fetch(
    new Request("https://sync/waker", { method: "POST", body: JSON.stringify(event) }),
  );
  if (!response.ok) throw new Error(`Waker enqueue failed: ${response.status}`);
}

const slackArchiveEvents = new Set([
  "channel_archive",
  "channel_unarchive",
  "group_archive",
  "group_unarchive",
]);

type SlackEventPayload = Record<string, unknown> & Partial<SlackMessageEvent>;

function relaySink(env: Env, relay: Relay): SlackThreadWakeSink | undefined {
  return relay === "grok" ? env.SLACK22GROKBOT : env.BEEPER_SLACK_EVENTS;
}

const relays = ["grok", "codex"] as const;
const relayKind = (kind: string): Relay | undefined =>
  kind === "relay-grok" ? "grok" : kind === "relay-codex" ? "codex" : undefined;

function relayWorkspace(env: Env): string | undefined {
  const team = env.SLACK_RELAY_TEAM_ID;
  return team && /^T[A-Z0-9]{1,63}$/.test(team) && relays.some((relay) => relaySink(env, relay))
    ? team
    : undefined;
}

async function enqueue(env: Env, id: string, kind: string, payload: unknown): Promise<void> {
  const response = await stub(env).fetch(
    new Request("https://sync/enqueue", {
      method: "POST",
      body: JSON.stringify({ id, kind, payload }),
    }),
  );
  if (!response.ok) throw new Error(`enqueue failed: ${response.status}`);
}

/**
 * Slack events worth queueing: people's messages and edits in channels, Paperclip's messages and edits
 * with a command for Autolinear or an answer for the Waker, and Paperclip's 👀, ✅ and ❌ on messages
 * (the sync checks where).
 */
function wantedSlackEvent(event: SlackEventPayload | undefined, config: SyncConfig): boolean {
  if (event?.type === "reaction_added")
    return (
      event.user === config.paperclipUserId &&
      (event.item as { type?: string } | undefined)?.type === "message" &&
      (event.reaction === config.paperclipAckReaction ||
        event.reaction === config.paperclipAnsweredReaction ||
        event.reaction === config.paperclipFailedReaction)
    );
  if (!event || event.type !== "message") return false;
  if (event.channel_type !== "channel" && event.channel_type !== "group") return false;
  const paperclipCommand = (message: Partial<SlackMessageEvent>) => {
    const content = paperclipCommandContent(message);
    return (
      content !== null &&
      (commandLine(content.text, config.autolinearUserId) !== null ||
        wakerLine(content.text) !== null)
    );
  };
  if (event.subtype === "message_changed") {
    // People's edits, and Paperclip's edits with a command (it can stream a reply by editing it).
    const edited = event.message;
    if (edited?.user === config.paperclipUserId) return paperclipCommand(edited);
    return !edited?.bot_id;
  }
  if (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast")
    return false;
  if (event.user === config.paperclipUserId) return paperclipCommand(event);
  return !event.bot_id;
}

const authorized = (request: Request, env: Env) =>
  Boolean(env.LINEAR_SYNC_ADMIN_TOKEN) &&
  request.headers.get("authorization") === `Bearer ${env.LINEAR_SYNC_ADMIN_TOKEN}`;

function metadataAuthorized(request: Request, token?: string): boolean {
  if (!token) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode(`Bearer ${token}`);
  const actual = encoder.encode(request.headers.get("authorization") ?? "");
  // Workers' native constant-time comparison, an extension to Web Crypto.
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  };
  return actual.length === expected.length && subtle.timingSafeEqual(actual, expected);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    const url = new URL(request.url);
    const now = Date.now();

    if (request.method === "GET" && url.pathname === "/healthz") {
      // With the relay on, the full answer goes to the admin token and the outside monitor's.
      if (
        relayWorkspace(env) &&
        !authorized(request, env) &&
        !metadataAuthorized(request, env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN)
      )
        return json({ ok: true, service: "linear-slack-sync" });
      const status = await (await stub(env).fetch(new Request("https://sync/health"))).json();
      return json(status, (status as { ok: boolean }).ok ? 200 : 503);
    }

    if (request.method === "POST" && url.pathname === "/slack/events") {
      const team = relayWorkspace(env);
      const body = team
        ? await readRelayEventBody(request).catch(() => undefined)
        : await request.text();
      if (body === undefined) return json({ error: "invalid event body" }, 400);
      if (body === null) return json({ error: "invalid event size" }, 413);
      const secret = env.LINEAR_SYNC_SLACK_SIGNING_SECRET;
      const timestamp = request.headers.get("x-slack-request-timestamp");
      const signed = () =>
        (team ? verifySlack : verifyLegacySlack)(
          secret ?? "",
          timestamp,
          request.headers.get("x-slack-signature"),
          body,
          now,
        );
      type Envelope = Record<string, unknown> & { event_id?: string; event?: SlackEventPayload };
      let payload: Envelope;
      if (team) {
        if (!secret) return json({ error: "not configured" }, 503);
        if (!(await signed())) return json({ error: "bad signature" }, 401);
        try {
          payload = JSON.parse(body) as Envelope;
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          return json({ error: "invalid event" }, 400);
        if (
          payload.type === "url_verification" &&
          (env.SLACK_RELAY_ALLOW_CHALLENGE !== "true" ||
            typeof payload.challenge !== "string" ||
            payload.challenge.length > 512)
        )
          return json({ error: "verification unavailable" }, 403);
      } else {
        payload = JSON.parse(body) as Envelope;
        if (secret && !(await signed())) return json({ error: "bad signature" }, 401);
      }
      if (payload.type === "url_verification") return json({ challenge: payload.challenge });
      if (!secret) return json({ error: "not configured" }, 503);
      const config = loadConfig(env as Record<string, string | undefined>);
      if (payload.type === "event_callback" && payload.event) {
        const { type, subtype } = payload.event;
        const event = payload.event;
        const feed = !payload.is_ext_shared_channel && feedEvent(event);
        const sync = slackArchiveEvents.has(String(type === "message" ? subtype : type))
          ? enqueue(env, `slack:${payload.event_id}`, "project-visibility", {})
          : wantedSlackEvent(payload.event, config)
            ? enqueue(env, `slack:${payload.event_id}`, "slack", payload.event)
            : undefined;
        const hint = team ? relayWake(payload, event, team) : null;
        if (hint) {
          const optional = Promise.allSettled(
            relays
              .filter((relay) => relay !== hint.skip)
              .map(async (relay) => {
                try {
                  if (await relaySink(env, relay)?.canReceiveSlack?.())
                    await enqueue(
                      env,
                      `relay:${relay}:${hint.wake.eventId}`,
                      `relay-${relay}`,
                      hint.wake,
                    );
                } catch (error) {
                  console.warn("Beeper Slack relay wake unavailable", {
                    relay,
                    eventId: hint.wake.eventId,
                  });
                  throw error;
                }
              }),
          );
          if (ctx) ctx.waitUntil(optional);
          else await optional;
        }
        await Promise.all([sync, feed ? enqueueWaker(env, event) : undefined]);
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === LINEAR_WEBHOOK_PATH) {
      const body = await request.text();
      if (
        !(await verifyLinear(
          env.LINEAR_WEBHOOK_SECRET,
          request.headers.get("linear-signature"),
          body,
          now,
        ))
      )
        return json({ error: "bad signature" }, 401);
      const payload = JSON.parse(body) as { type: string; action: string; data: { id: string } };
      if (payload.type === "Issue" || payload.type === "Comment" || payload.type === "Project") {
        const delivery =
          request.headers.get("linear-delivery") ??
          `${payload.type}:${payload.action}:${payload.data.id}:${now}`;
        await enqueue(env, `linear:${delivery}`, "linear", payload);
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname.startsWith("/admin/")) {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      const kind = url.pathname.slice("/admin/".length);
      if (kind !== "backfill" && kind !== "tick") return json({ error: "unknown action" }, 404);
      await enqueue(env, `${kind}:${now}`, kind, {});
      return json({ queued: kind });
    }

    if (
      request.method === "POST" &&
      url.pathname === "/matrix/issue-metadata/retirement" &&
      relayWorkspace(env) &&
      env.SLACK_RELAY_ALLOW_RETIREMENT === "true"
    ) {
      if (!metadataAuthorized(request, env.LINEAR_ISSUE_METADATA_TOKEN))
        return json({ error: "unauthorized" }, 401);
      return stub(env).fetch(new Request("https://sync/issue-metadata/retirement", request));
    }

    if (request.method === "GET" && url.pathname === "/matrix/issue-metadata") {
      if (!metadataAuthorized(request, env.LINEAR_ISSUE_METADATA_TOKEN))
        return json({ error: "unauthorized" }, 401);
      return stub(env).fetch(new Request("https://sync/issue-metadata"));
    }

    if (request.method === "GET" && url.pathname === "/admin/status") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      return stub(env).fetch(new Request("https://sync/status"));
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    const minute = new Date().toISOString().slice(0, 16);
    ctx.waitUntil(enqueue(env, `tick:${minute}`, "tick", {}));
  },
};

/**
 * The one place work happens: webhooks become rows in a SQLite queue, and an alarm drains it one
 * job at a time, retrying failures with backoff. Serial processing means two events for the same
 * issue can never both create a channel. Timers are delayed jobs in the same queue (an issue's next
 * start, stop or due time, the next midnight), so the alarm is always set for the earliest of them.
 */
export class SyncObject {
  readonly #state: DurableObjectState;
  readonly #env: Env;
  readonly #store: Store;
  readonly #issueMetadata: IssueMetadata;
  readonly #sql: Sql;
  #teamId?: string;
  #draining = false;
  readonly #feedChannels: Parameters<typeof feedMessage>[2] = new Map();
  /** The bot's Slack user ID, once `auth.test` has said it. */
  #botUserId: string | undefined;

  constructor(state: DurableObjectState, env: Env) {
    this.#state = state;
    this.#env = env;
    const sql: Sql = {
      exec: (query, ...params) => state.storage.sql.exec(query, ...params).toArray(),
    };
    this.#sql = sql;
    this.#store = new Store(sql);
    this.#issueMetadata = new IssueMetadata(sql);
  }

  #session(): SlackCall | null {
    const { SLACK_SESSION_TOKEN: token, SLACK_SESSION_COOKIE: cookie } = this.#env;
    return token && cookie ? sessionClient({ token, cookie }) : null;
  }

  #sync(): Sync {
    const config = loadConfig(this.#env as Record<string, string | undefined>);
    const linear = new LinearClient(this.#env.LINEAR_API_KEY);
    const env = this.#env;
    return new Sync({
      config,
      store: this.#store,
      issueMetadata: this.#issueMetadata,
      linear,
      routines: new Routines({ config, linear, sql: this.#sql, log }),
      bot: botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN),
      session: this.#session(),
      log,
      botUserId: this.#botUserId,
      autolinear: this.#env.AUTOLINEAR_SLACK_BOT_TOKEN
        ? botClient(this.#env.AUTOLINEAR_SLACK_BOT_TOKEN)
        : null,
      // A watcher's `@Waker wake`. Issue channels are read from this object's own store.
      waker: {
        answer: (ask, reply) =>
          wakerFor(env, config, linear, async (issueId) => {
            const issue = this.#store.issue(issueId);
            return issue && !issue.archived ? issue.channelId : null;
          }).answer(ask, reply),
      },
    });
  }

  async #schedule(): Promise<void> {
    const due = this.#store.nextDue();
    if (due === null) return;
    const current = await this.#state.storage.getAlarm();
    if (current === null || current > due)
      await this.#state.storage.setAlarm(Math.max(due, Date.now()));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/enqueue") {
      const job = (await request.json()) as { id: string; kind: string; payload: unknown };
      const relay = relayKind(job.kind);
      if (relay && (!relayWorkspace(this.#env) || !relaySink(this.#env, relay)))
        return json({ queued: false });
      const save = () => this.#store.enqueue(job.id, job.kind, job.payload, Date.now());
      const queued = relay ? this.#state.storage.transactionSync(save) : save();
      // Slack may retry after the row committed but the alarm or response failed.
      if (queued || relay) await this.#schedule();
      return json({ queued });
    }
    if (url.pathname === "/status") return json(this.#store.stats());
    if (request.method === "GET" && url.pathname === "/routine-channels") {
      const config = loadConfig(this.#env as Record<string, string | undefined>);
      const linear = new LinearClient(this.#env.LINEAR_API_KEY);
      const projects = await linear.projectsInStatus(config.teamKey, config.routineProjectStatus);
      const routes = new Map<string, string | null>();
      for (const project of projects) {
        const schedule = routineLink(project.content);
        if (schedule) routes.set(schedule, routes.has(schedule) ? null : project.slackChannelId);
      }
      return json({ channels: Object.fromEntries(routes) });
    }
    // Internal only, through the binding from AutoLinear or the signed Slack events handler.
    // `/autotrigger` is the route's name before the Waker (2026-11-28), for a rolling deploy.
    if (
      request.method === "POST" &&
      (url.pathname === "/waker" || url.pathname === "/autotrigger")
    ) {
      const raw = (await request.json()) as Record<string, unknown>;
      const event = feedEvent(raw);
      if (!event || this.#store.issueByChannel(event.channel)) return json({ queued: false });
      const reader = this.#session() ?? botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN);
      const source = await feedMessage(event, reader, this.#feedChannels);
      if (!source) return json({ queued: false });
      const run = museRun(source, raw, this.#env.SLACK_PAPERCLIP_USER_ID);
      if (run) source.museRun = run;
      const binding = this.#env.WAKER;
      const key = run
        ? `muse:${source.channel}:${run.scheduleId}:${run.runId}`
        : `${source.channel}:${source.ts}`;
      return binding.get(binding.idFromName(key)).fetch(
        new Request("https://waker/enqueue", {
          method: "POST",
          body: JSON.stringify(source),
        }),
      );
    }
    if (request.method === "POST" && url.pathname === "/waker-channel") {
      const { issueId } = (await request.json()) as { issueId: string };
      const issue = this.#store.issue(issueId);
      return json({ channel: issue && !issue.archived ? issue.channelId : null });
    }
    if (
      request.method === "POST" &&
      url.pathname === "/issue-metadata/retirement" &&
      relayWorkspace(this.#env) &&
      this.#env.SLACK_RELAY_ALLOW_RETIREMENT === "true"
    ) {
      const body = await readRetirementInput(request);
      if (!body) return json({ error: "invalid_channel" }, 400);
      if (body.team !== this.#env.SLACK_RELAY_TEAM_ID)
        return json({ error: "workspace_mismatch" }, 403);
      const { team_id } = await botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN)("auth.test");
      if (typeof team_id !== "string" || team_id !== body.team)
        return json({ error: "workspace_mismatch" }, 403);
      const mapped = this.#store.issueByChannel(body.channel);
      if (!mapped) return json({ statusType: null });
      const issue = await new LinearClient(this.#env.LINEAR_API_KEY).issue(mapped.issueId);
      if (
        !issue ||
        issue.id !== mapped.issueId ||
        this.#store.issueByChannel(body.channel)?.issueId !== mapped.issueId
      )
        return json({ statusType: null });
      return json({ statusType: issue.state.type });
    }
    if (url.pathname === "/issue-metadata") {
      if (!this.#teamId) {
        const { team_id } = await botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN)("auth.test");
        if (typeof team_id !== "string" || !/^T[A-Z0-9]+$/.test(team_id))
          return json({ error: "Slack workspace unavailable" }, 503);
        this.#teamId = team_id;
      }
      const closedProjectChannelIds = this.#store.projectVisibility();
      const projectAppearances = this.#store.projectAppearances();
      const header = JSON.stringify({
        teamId: this.#teamId,
        closedProjectChannelIds,
        projectAppearances,
      }).slice(0, -1);
      const body = `${header},"records":${this.#issueMetadata.snapshot()}}`;
      return new Response(body, {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    // autolinear's hand-over of a channel it opened, through its binding to this Durable Object
    // (the Worker above never routes a request here). Answers once the bot and Paperclip are in.
    if (url.pathname === "/adopt") {
      const adoption = (await request.json()) as Adoption;
      this.#botUserId ??= (await botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN)("auth.test"))
        .user_id as string;
      await this.#sync().adopt(adoption);
      await this.#schedule();
      return json({ ok: true });
    }
    if (url.pathname === "/health") {
      const checks: Record<string, string> = {};
      try {
        await botClient(this.#env.LINEAR_SYNC_SLACK_BOT_TOKEN)("auth.test");
        checks.bot = "ok";
      } catch (error) {
        checks.bot = String(error);
      }
      const session = this.#session();
      if (!session) checks.session = "missing";
      else
        try {
          await session("auth.test");
          checks.session = "ok";
        } catch (error) {
          checks.session = String(error);
        }
      // Project channels come from Linear's own Slack app: without it, no project gets a channel.
      try {
        const settings = await new LinearClient(this.#env.LINEAR_API_KEY).projectChannelSettings();
        checks.projects = settings
          ? "ok"
          : "off: connect Linear's Slack app and turn on Project channels";
      } catch (error) {
        checks.projects = String(error);
      }
      // Autolinear's bot asks Paperclip for its commands; its user ID must be the one Paperclip mentions.
      const autolinearToken = this.#env.AUTOLINEAR_SLACK_BOT_TOKEN;
      if (!autolinearToken) checks.autolinear = "missing";
      else
        try {
          const me = (await botClient(autolinearToken)("auth.test")).user_id;
          const config = loadConfig(this.#env as Record<string, string | undefined>);
          checks.autolinear =
            me === config.autolinearUserId ? "ok" : "AUTOLINEAR_BOT_USER_ID isn't its bot user";
        } catch (error) {
          checks.autolinear = String(error);
        }
      // A move into a status Linear lacks fails for good, so each one the sync uses must be there.
      try {
        const config = loadConfig(this.#env as Record<string, string | undefined>);
        const states = await new LinearClient(this.#env.LINEAR_API_KEY).states(config.teamKey);
        checks.statuses = statusCheck(statusesInUse(config), states);
      } catch (error) {
        checks.statuses = String(error);
      }
      try {
        checks.webhook = webhookCheck(await new LinearClient(this.#env.LINEAR_API_KEY).webhooks());
      } catch (error) {
        checks.webhook = String(error);
      }
      checks.waker = this.#env.LINEAR_SYNC_ADMIN_TOKEN ? "feedwaker" : "unconfigured";
      const { queued, deaths } = this.#store.stats();
      return json({
        ok:
          checks.bot === "ok" &&
          checks.session === "ok" &&
          checks.projects === "ok" &&
          checks.autolinear === "ok" &&
          checks.statuses === "ok" &&
          checks.webhook === "ok",
        ...checks,
        issueMetadata: this.#env.LINEAR_ISSUE_METADATA_TOKEN ? "matrix" : "unconfigured",
        queued,
        // Every death, not the rows of `dead`: the outside monitor reports this number rising.
        dead: deaths,
      });
    }
    return json({ error: "not found" }, 404);
  }

  async alarm(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      let sync = relayWorkspace(this.#env) ? undefined : this.#sync();
      const enabled = Boolean(relayWorkspace(this.#env));
      let relayCount = 0;
      let relayDeadline: number | undefined;
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        const now = Date.now();
        const legacy = enabled
          ? this.#store.dueJobs(now, 10, "legacy")
          : this.#store.dueJobs(now, 10);
        const optional =
          enabled && relayCount < 32 && (relayDeadline === undefined || now < relayDeadline)
            ? this.#store.dueJobs(now, 1, "relay")
            : [];
        const jobs = [...legacy, ...optional];
        if (!jobs.length) break;
        for (const job of jobs) {
          const relay = relayKind(job.kind);
          if (relay) {
            if (relayDeadline !== undefined && Date.now() >= relayDeadline) continue;
            relayCount++;
            if (relayDeadline === undefined) {
              const alarm = await this.#state.storage.getAlarm();
              if (alarm === null) await this.#state.storage.setAlarm(Date.now() + 60_000);
              relayDeadline = Date.now() + 15_000;
            }
          }
          try {
            if (relay) {
              const team = relayWorkspace(this.#env);
              const wake = JSON.parse(job.payload) as SlackThreadWake;
              const sink =
                team && wake.thread.team === team ? relaySink(this.#env, relay) : undefined;
              if (sink) await deliverRelayWake(sink, wake);
            } else {
              sync ??= this.#sync();
              await sync.run(job.kind, JSON.parse(job.payload));
            }
            this.#store.finish(job.id);
          } catch (error) {
            const reason = relay ? "relay delivery failed" : String(error);
            log("job_failed", {
              id: job.id,
              kind: job.kind,
              attempt: job.attempts + 1,
              error: reason,
            });
            this.#store.fail(job, reason, Date.now());
          }
        }
      }
    } finally {
      this.#draining = false;
      await this.#schedule();
    }
  }
}

/**
 * The Waker for one feed message or one watcher's answer. `channelFor` reads an issue's channel
 * from the sync's store: through the binding from the Waker's object, directly from the sync's own.
 */
function wakerFor(
  env: Env,
  config: SyncConfig,
  linear: LinearClient,
  channelFor: (issueId: string) => Promise<string | null>,
): Waker {
  return new Waker({
    linear,
    // Leon's Watcher projects: each new case they're for becomes an issue in them, and a watcher
    // the Waker isn't sure about is asked in its channel, through the sync's queue.
    watchers: {
      status: config.watcherProjectStatus,
      paperclipState: config.paperclipState,
      closedStateTypes: config.closedStateTypes,
      linear,
      ask: async (ask: WakerAsk) => {
        const response = await stub(env).fetch(
          new Request("https://sync/enqueue", {
            method: "POST",
            body: JSON.stringify({ id: `waker-ask:${ask.id}`, kind: "waker-ask", payload: ask }),
          }),
        );
        if (!response.ok) throw new Error(`Waker question enqueue failed: ${response.status}`);
      },
    },
    channelFor,
    session:
      env.SLACK_SESSION_TOKEN && env.SLACK_SESSION_COOKIE
        ? sessionClient({ token: env.SLACK_SESSION_TOKEN, cookie: env.SLACK_SESSION_COOKIE })
        : null,
    bot: botClient(env.LINEAR_SYNC_SLACK_BOT_TOKEN),
    paperclipUserId: config.paperclipUserId,
    teamKey: config.teamKey,
    state: config.triggerState,
    timeZone: config.timeZone,
  });
}

/**
 * A feed message's deliveries, done in order. `delivery` is the single delivery of a job saved before
 * the Waker could wake several watchers (2026-11-28).
 */
type WakerJob =
  | { source: FeedMessage; deliveries?: Delivery[]; delivered?: number; delivery?: Delivery }
  | "done";
const WAKER_KEEP_MS = 3 * 24 * 3600_000;

/** One alarm-backed run per source message, shared by both Slack subscriptions. */
export class WakerObject {
  readonly #storage: WakerState["storage"];
  readonly #env: Env;

  constructor(state: WakerState, env: Env) {
    this.#storage = state.storage;
    this.#env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const source = (await request.json()) as FeedMessage;
    const queued = await this.#storage.transaction(async (txn) => {
      if (await txn.get<WakerJob>("job")) return false;
      await txn.put("job", { source });
      await txn.setAlarm(Date.now());
      return true;
    });
    return json({ queued });
  }

  async alarm({ retryCount }: { retryCount: number }): Promise<void> {
    const job = await this.#storage.get<WakerJob>("job");
    if (job === "done") return this.#storage.deleteAll();
    if (!job) return;
    try {
      await this.#run(job);
    } catch (error) {
      log("waker_failed", {
        channel: job.source.channel,
        ts: job.source.ts,
        attempt: retryCount + 1,
        error: error instanceof Error ? error.name : "unknown",
        ...(error instanceof Error && "status" in error ? { status: error.status } : {}),
      });
      // Cloudflare retries a thrown alarm up to six times.
      if (retryCount < 6) throw new Error("Waker delivery failed");
    }
    await this.#storage.transaction(async (txn) => {
      await txn.put("job", "done");
      await txn.setAlarm(Date.now() + WAKER_KEEP_MS);
    });
  }

  async #run(job: Exclude<WakerJob, "done">): Promise<void> {
    const env = this.#env;
    const config = loadConfig(env as Record<string, string | undefined>);
    const linear = new LinearClient(env.LINEAR_API_KEY);
    const waker = wakerFor(env, config, linear, async (issueId) => {
      const response = await stub(env).fetch(
        new Request("https://sync/waker-channel", {
          method: "POST",
          body: JSON.stringify({ issueId }),
        }),
      );
      if (!response.ok) throw new Error(`Issue channel lookup failed: ${response.status}`);
      const { channel } = (await response.json()) as { channel: string | null };
      return channel;
    });
    const saved = job.deliveries ?? (job.delivery ? [job.delivery] : undefined);
    const resume = job.delivered ?? 0;
    let deliveries = saved;
    if (!deliveries) {
      deliveries = await selectWithFeedWaker(env.LINEAR_SYNC_ADMIN_TOKEN, job.source);
      if (!deliveries.length) return;
      for (const delivery of deliveries)
        if (!delivery.kind || delivery.kind === "notify") delivery.startedAt = Date.now();
      await this.#storage.put("job", { source: job.source, deliveries, delivered: 0 });
    }
    for (let index = resume; index < deliveries.length; index++) {
      await waker.deliver(job.source, deliveries[index]!, Boolean(saved) && index === resume);
      await this.#storage.put("job", { source: job.source, deliveries, delivered: index + 1 });
    }
  }
}
