import { setTimeout } from "node:timers/promises";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type {
  DurableObjectNamespace,
  DurableObjectState,
  ScheduledController,
} from "@cloudflare/workers-types/index.ts";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import {
  isRecord,
  readBoundedJson,
  systemClock,
  type BoxRepairRequest,
  type BrokerHeartbeat,
  type GrokSender,
  type GrokSendIntent,
  type GrokTool,
  type GrokToolInput,
  type InboxService,
  type JournalWake,
  type JournalWakeSink,
  type JsonObject,
  type JsonValue,
  type LegacyImportResult,
  type SlackMarker,
  type SlackThreadWake,
  type SlackThreadWakeSink,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  authorized,
  GrokRelayCore,
  Refusal,
  grokAdmin,
  linearIssues,
  retirementIssue,
  serveMcp,
  slackPuppet,
  type ApprovalRelay,
  type RelayBox,
  type RelayResolution,
} from "@-/ai.leonsilicon.services.slack22grokbot";
import {
  GrokSlackApprovals,
  approvalRoster,
  approvalSlack,
  type ApprovalStatePort,
} from "@-/ai.leonsilicon.services.grok-slack-approvals";
import { GrokApprovalStateObject } from "@-/ai.leonsilicon.services.grok-slack-approvals/worker";
import { boxEnrollmentHttp } from "@-/ai.leonsilicon.services.grok-box-repair";
import { GrokBoxRepair } from "@-/ai.leonsilicon.services.grok-box-repair/worker";

export { GrokApprovalStateObject, GrokBoxRepair };

interface ServiceFetcher {
  fetch(request: Request): Promise<Response>;
}
type ApprovalAdmin = ApprovalStatePort & {
  importLegacy(
    dataset: string,
    data: JsonValue,
    validateOnly?: boolean,
  ): Promise<LegacyImportResult>;
  abortLegacy(dataset: string): Promise<void>;
  exportLegacy(): Promise<JsonObject>;
};
/**
 * A Durable Object stub's RPC methods, each returning a promise. workers-types' own stub type
 * recurses too deep on `JsonObject`.
 */
type Stub<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};
interface RelayEnv {
  GROK_RELAY: { getByName(name: string): Stub<GrokRelay> };
  ASSETS?: Assets;
  BEEPER_INBOX?: InboxService & { maintenanceDue?(): Promise<boolean> };
  BEEPER_GROK_SENDER?: GrokSender;
  BEEPER_GROK_RESERVATIONS?: { reserveGrok(input: GrokSendIntent): Promise<void> };
  SLACK_PUPPET?: ServiceFetcher;
  GROK_ROSTER?: ServiceFetcher;
  LINEAR_METADATA?: ServiceFetcher;
  GROK_APPROVALS?: ApprovalRelay;
  GROK_BOX?: RelayBox;
  GROK_BOX_STATE?: DurableObjectNamespace<GrokBoxRepair>;
  APPROVAL_STATE?: { getByName(name: string): ApprovalAdmin };
  APPROVAL_SLACK?: ServiceFetcher;
  GROK_REPAIR_GATE?: { canWrite(): Promise<boolean> };
  GROK_BOX_ENROLLMENT_KEY?: string;
  GROK_ENROLL_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  SLACK22GROKBOT_TEAM_ID?: string;
  SLACK22GROKBOT_APP_ID?: string;
  SLACK22GROKBOT_SLACK_SIGNING_SECRET?: string;
  SLACK22GROKBOT_WORKER_BOT_TOKEN?: string;
  SLACK_LEON_USER_ID?: string;
  SLACK_PUPPET_MARKER_READ_TOKEN?: string;
  SLACK_PUPPET_GROK_MARKER_TOKEN?: string;
  SLACK22GROKBOT_MCP_TOKEN?: string;
  SLACK22GROKBOT_ADMIN_TOKEN?: string;
  SLACK22GROKBOT_BROWSER_APPROVALS?: string;
  SLACK22GROKBOT_REPAIR_TOKEN?: string;
  SLACK22GROKBOT_HEARTBEAT_TOKEN?: string;
  SLACK_PAPERCLIP_USER_ID?: string;
  SLACK_AS_LEON_PUBLIC_ORIGIN?: string;
  SLACK_PUPPET_GROK_RELAY_TOKEN?: string;
  GROK_BOT_ROSTER_PUBLIC_ORIGIN?: string;
  GROK_ROSTER_RELAY_TOKEN?: string;
  LINEAR_ISSUE_METADATA_TOKEN?: string;
  SLACK22LINEAR_PUBLIC_ORIGIN?: string;
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
const off = () => json({ error: "unavailable" }, 503);
const unauthorized = () => json({ error: "unauthorized" }, 401);
const enrollmentBearer =
  /^Bearer gbb-enroll-v1\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[a-f0-9]{64}$/;

async function preventCaching(result: Response | Promise<Response>) {
  const response = await result;
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

function relay(env: RelayEnv) {
  return env.GROK_RELAY.getByName("relay");
}

function upstream(
  binding: ServiceFetcher | undefined,
  origin: string | undefined,
  token: string | undefined,
) {
  return {
    origin: origin ?? "https://relay.internal",
    token: token ?? "",
    fetch: (request: Request) => {
      if (binding) return binding.fetch(request);
      if (origin && new URL(origin).protocol === "https:") return fetch(request);
      throw new Error("Grok relay upstream is not configured");
    },
  };
}

export class GrokRelay extends DurableObject<RelayEnv> {
  readonly #core: GrokRelayCore | undefined;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    if (!env.BEEPER_INBOX || !env.BEEPER_GROK_SENDER) return;
    const storage = ctx.storage;
    const slack = upstream(
      env.SLACK_PUPPET,
      env.SLACK_AS_LEON_PUBLIC_ORIGIN,
      env.SLACK_PUPPET_GROK_RELAY_TOKEN,
    );
    const roster = upstream(
      env.GROK_ROSTER,
      env.GROK_BOT_ROSTER_PUBLIC_ORIGIN,
      env.GROK_ROSTER_RELAY_TOKEN,
    );
    const linear = upstream(
      env.LINEAR_METADATA,
      env.SLACK22LINEAR_PUBLIC_ORIGIN ?? "https://linear-slack.leonsilicon.ai",
      env.LINEAR_ISSUE_METADATA_TOKEN,
    );
    this.#core = new GrokRelayCore(
      {
        exec: (sql, ...values) => storage.sql.exec(sql, ...values),
        transaction: (callback) => storage.transactionSync(callback),
        deleteAlarm: () => storage.deleteAlarm(),
        setAlarm: (at) => storage.setAlarm(at),
      },
      {
        clock: systemClock,
        inbox: env.BEEPER_INBOX,
        sender: env.BEEPER_GROK_SENDER,
        reserveSend: (input) => {
          if (!env.BEEPER_GROK_RESERVATIONS)
            throw new Error("Grok reservation binding unavailable");
          return env.BEEPER_GROK_RESERVATIONS.reserveGrok(input);
        },
        slack: slackPuppet({ ...slack, markerToken: env.SLACK_PUPPET_GROK_MARKER_TOKEN }),
        roster: grokAdmin(roster),
        issues: env.LINEAR_ISSUE_METADATA_TOKEN ? () => linearIssues(linear) : undefined,
        retirementIssue: env.LINEAR_ISSUE_METADATA_TOKEN
          ? (thread) => retirementIssue(linear, thread)
          : undefined,
        approvals: env.GROK_APPROVALS,
        browserApprovals:
          env.SLACK22GROKBOT_BROWSER_APPROVALS === undefined
            ? undefined
            : new Set(
                env.SLACK22GROKBOT_BROWSER_APPROVALS.split(/[\s,]+/).filter((id) =>
                  /^[0-9a-f]{64}$/.test(id),
                ),
              ),
        box: env.GROK_BOX ?? env.GROK_BOX_STATE?.getByName("repair"),
        paperclipUserId: env.SLACK_PAPERCLIP_USER_ID,
        team: env.SLACK22GROKBOT_TEAM_ID ?? "",
        enabled: Boolean(
          env.SLACK22GROKBOT_TEAM_ID &&
          slack.token &&
          roster.token &&
          (env.SLACK_PUPPET || env.SLACK_AS_LEON_PUBLIC_ORIGIN) &&
          (env.GROK_ROSTER || env.GROK_BOT_ROSTER_PUBLIC_ORIGIN),
        ),
        report: (reason, context) =>
          console.warn({ service: "slack22grokbot", reason, ...context }),
      },
    );
  }

  async journalChanged(wake: JournalWake) {
    return (await this.#core?.journalChanged(wake)) ?? "disabled";
  }
  async slackThreadChanged(wake: SlackThreadWake) {
    return (await this.#core?.slackThreadChanged(wake)) ?? "disabled";
  }
  async status() {
    return (
      this.#core?.status() ?? {
        running: false,
        generation: -1,
        active: 0,
        activeUntil: null,
        inFlight: 0,
        processing: false,
        unresolved: 0,
        routes: [],
      }
    );
  }
  async enable(enabled: boolean, generation: number) {
    if (!this.#core) throw new Error("Grok relay is unavailable");
    return this.#core.enable(enabled, generation);
  }
  async importLegacy(dataset: string, files: JsonObject, head: number, validateOnly = false) {
    return this.#core?.importLegacy(dataset, files, head, validateOnly) ?? "held";
  }
  async exportLegacy() {
    return this.#core?.exportLegacy() ?? {};
  }
  async abortLegacy(dataset: string) {
    this.#core?.abortLegacy(dataset);
  }
  async start<N extends GrokTool>(name: N, args: GrokToolInput[N], key?: string) {
    if (!this.#core)
      return {
        ok: false as const,
        error: {
          code: "slack22grokbot_error",
          message: "slack22grokbot is unavailable on this Beeper inbox",
        },
      };
    return this.#core.start(name, args, key);
  }
  async snapshot(key: string) {
    if (!this.#core) throw new Error("Grok relay is unavailable");
    return this.#core.snapshot(key);
  }
  inspectEffects() {
    return this.#core?.inspectEffects();
  }
  resolveEffect(input: RelayResolution, generation: number) {
    return this.#core?.resolveEffect(input, generation) ?? false;
  }
  async canWrite() {
    return (await this.#core?.runtime.live()) ?? false;
  }
  async repairRequest(input: BoxRepairRequest) {
    if (!this.#core) throw new Error("Grok relay is unavailable");
    return this.#core.repairRequest(input);
  }
  async repairStatus() {
    return (await this.#core?.repairStatus()) ?? null;
  }
  async heartbeat(input: BrokerHeartbeat) {
    if (!this.#core) throw new Error("Grok relay is unavailable");
    return this.#core.heartbeat(input);
  }
  async sendRepair(input: { idempotencyKey: string; text: string }) {
    if (!this.#core) throw new Error("Grok relay is unavailable");
    return this.#core.sendRepair(input);
  }
  async alarm() {
    await this.#core?.alarm();
  }
  async watchdog() {
    await this.#core?.watchdog();
  }
}

async function accountLive(env: RelayEnv) {
  return (await env.BEEPER_INBOX?.mode())?.mode === "live";
}

export class GrokJournalWakes extends WorkerEntrypoint<RelayEnv> implements JournalWakeSink {
  async journalChanged(wake: JournalWake) {
    if (!(await accountLive(this.env))) return "disabled" as const;
    return relay(this.env).journalChanged(wake);
  }
}

export class GrokService extends WorkerEntrypoint<RelayEnv> implements SlackThreadWakeSink {
  async canReceiveSlack() {
    return (await accountLive(this.env)) && (await relay(this.env).canWrite());
  }
  async slackThreadChanged(wake: SlackThreadWake) {
    if (!(await accountLive(this.env))) return "disabled" as const;
    return relay(this.env).slackThreadChanged(wake);
  }
}

export class GrokRepairGate extends WorkerEntrypoint<RelayEnv> {
  async canWrite() {
    return (await accountLive(this.env)) && (await relay(this.env).canWrite());
  }
}

export class GrokRepairHost extends WorkerEntrypoint<RelayEnv> {
  sendRepair(input: { idempotencyKey: string; text: string }) {
    return relay(this.env).sendRepair(input);
  }
}

export class GrokControls extends WorkerEntrypoint<RelayEnv> {
  async abortLegacy(dataset: string) {
    if (await relay(this.env).canWrite()) throw new Error("Grok must be fenced before abort");
    await this.env.APPROVAL_STATE?.getByName("approvals").abortLegacy(dataset);
    await this.env.GROK_BOX_STATE?.getByName("repair").abortLegacy(dataset);
    await relay(this.env).abortLegacy(dataset);
  }
  async importLegacy(
    dataset: string,
    files: JsonObject,
    head: number,
    validateOnly = false,
  ): Promise<LegacyImportResult> {
    const env = this.env;
    if (await relay(env).canWrite()) throw new Error("Grok must be fenced before import");
    const approvals = files["slack22grokbot/state/approvals.json"];
    const box = files["slack22grokbot/state/grok-box.json"];
    if (files["slack22grokbot/state/repair-request.json"]) return "held";
    if (approvals) {
      const state = env.APPROVAL_STATE?.getByName("approvals");
      if (!state || (await state.importLegacy(dataset, approvals, validateOnly)) === "held")
        return "held";
    }
    if (box) {
      const state = env.GROK_BOX_STATE?.getByName("repair");
      if (!state || (await state.importLegacy(dataset, box, validateOnly)) === "held")
        return "held";
    }
    return relay(env).importLegacy(dataset, files, head, validateOnly);
  }
  async exportLegacy(): Promise<JsonObject> {
    const env = this.env;
    // The approval and repair exports are JSON too, typed by their own shapes.
    const files: Record<string, unknown> = await relay(env).exportLegacy();
    if (env.APPROVAL_STATE && env.SLACK22GROKBOT_WORKER_BOT_TOKEN) {
      files["slack22grokbot/state/approvals.json"] =
        await env.APPROVAL_STATE.getByName("approvals").exportLegacy();
    }
    const box = await env.GROK_BOX_STATE?.getByName("repair").exportLegacy();
    if (box) files["slack22grokbot/state/grok-box.json"] = box;
    return files as JsonObject;
  }
  async status() {
    return { ...(await relay(this.env).status()), approvals: await this.#approvals() };
  }
  #approvals() {
    return this.env.SLACK22GROKBOT_WORKER_BOT_TOKEN
      ? this.env.APPROVAL_STATE?.getByName("approvals").status()
      : null;
  }
  async setEnabled(enabled: boolean, generation: number) {
    const status = await relay(this.env).enable(enabled, generation);
    const cards = await this.#approvals();
    const box = await this.env.GROK_BOX_STATE?.getByName("repair").setPaused(!enabled);
    return {
      ...status,
      approvals: cards,
      unresolved:
        status.unresolved +
        (cards?.unresolved ?? 0) +
        (cards?.inFlight ?? 0) +
        Number(box?.unresolved ?? false),
    };
  }
}

async function readMarker(env: RelayEnv, marker: SlackMarker) {
  if (!env.SLACK_PUPPET || !env.SLACK_PUPPET_MARKER_READ_TOKEN) return { uncertain: true as const };
  const response = await env.SLACK_PUPPET.fetch(
    new Request("https://slack-puppet.internal/internal/beeper/slack-marker", {
      method: "POST",
      headers: {
        authorization: "Bearer " + env.SLACK_PUPPET_MARKER_READ_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify(marker),
      signal: AbortSignal.timeout(5_000),
    }),
  );
  if (!response.ok) {
    await response.body?.cancel();
    return { uncertain: true as const };
  }
  const data = await readBoundedJson(response, 4096);
  if (isRecord(data) && typeof data.ts === "string") return { ts: data.ts };
  if (isRecord(data) && data.missing === true) return { missing: true as const };
  return { uncertain: true as const };
}

export class GrokApprovals extends WorkerEntrypoint<RelayEnv> implements ApprovalRelay {
  #controller() {
    const env = this.env;
    const {
      APPROVAL_STATE,
      SLACK22GROKBOT_TEAM_ID: team,
      SLACK22GROKBOT_APP_ID: app,
      SLACK_LEON_USER_ID: owner,
      SLACK22GROKBOT_SLACK_SIGNING_SECRET: signingSecret,
      SLACK22GROKBOT_WORKER_BOT_TOKEN: slackToken,
      GROK_ROSTER_RELAY_TOKEN: rosterToken,
    } = env;
    if (
      !APPROVAL_STATE ||
      !team ||
      !app ||
      !owner ||
      !signingSecret ||
      !slackToken ||
      !rosterToken ||
      !env.GROK_ROSTER ||
      !env.SLACK_PUPPET ||
      !env.SLACK_PUPPET_GROK_RELAY_TOKEN
    )
      return;
    return new GrokSlackApprovals({
      settings: { team, app, owner, signingSecret },
      clock: systemClock,
      state: APPROVAL_STATE.getByName("approvals"),
      roster: approvalRoster(
        upstream(env.GROK_ROSTER, env.GROK_BOT_ROSTER_PUBLIC_ORIGIN, rosterToken),
      ),
      slack: approvalSlack(upstream(env.APPROVAL_SLACK, "https://slack.com", slackToken)),
      requireActionVersion: true,
      taskDestination: async (channel, root) => {
        const puppet = slackPuppet(
          upstream(
            env.SLACK_PUPPET,
            env.SLACK_AS_LEON_PUBLIC_ORIGIN,
            env.SLACK_PUPPET_GROK_RELAY_TOKEN,
          ),
        );
        try {
          const page = await puppet.thread({ team, channel, root });
          return page.channel === channel && page.cursor === root && page.archived !== true;
        } catch (error) {
          if (error instanceof Refusal) return false;
          throw error;
        }
      },
      markers: { findMarker: (marker) => readMarker(env, marker) },
      canWrite: () => relay(env).canWrite(),
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
  }
  async tick(input: { activeUntil: number }) {
    return (await this.#controller()?.tick(input)) ?? { hot: false };
  }
  async interactivity(request: Request) {
    return this.#controller()?.interactivity(request) ?? off();
  }
}

function repairRequest(body: unknown): BoxRepairRequest | undefined {
  if (
    !isRecord(body) ||
    typeof body.id !== "string" ||
    !/^[\w.:-]{1,128}$/.test(body.id) ||
    typeof body.requestedAt !== "number" ||
    !Number.isSafeInteger(body.requestedAt) ||
    (body.callerProbe !== "healthy" && body.callerProbe !== "unreachable")
  )
    return undefined;
  if (body.detail !== undefined && (typeof body.detail !== "string" || body.detail.length > 500))
    return undefined;
  return {
    id: body.id,
    requestedAt: body.requestedAt,
    callerProbe: body.callerProbe,
    detail: body.detail,
  };
}

function heartbeat(body: unknown): BrokerHeartbeat | undefined {
  if (
    !isRecord(body) ||
    typeof body.brokerHealthy !== "boolean" ||
    (body.tailnet !== "online" && body.tailnet !== "offline" && body.tailnet !== "unknown") ||
    !isRecord(body.release)
  )
    return undefined;
  const { commit, upSha256, brokerSha256 } = body.release;
  if (
    typeof commit !== "string" ||
    typeof upSha256 !== "string" ||
    typeof brokerSha256 !== "string" ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !/^[a-f0-9]{64}$/.test(upSha256) ||
    !/^[a-f0-9]{64}$/.test(brokerSha256)
  )
    return undefined;
  return {
    brokerHealthy: body.brokerHealthy,
    tailnet: body.tailnet,
    release: { commit, upSha256, brokerSha256 },
  };
}

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/healthz" && request.method === "GET")
      return json({ service: "slack22grokbot", up: true });
    if (path === "/mcp")
      return preventCaching(
        serveMcp(request, {
          origin: url.origin,
          token: env.SLACK22GROKBOT_MCP_TOKEN,
          tools: {
            start: (name, args, key) => relay(env).start(name, args, key),
            snapshot: (key) => relay(env).snapshot(key),
          },
          pause: async (ms, signal) => {
            await setTimeout(ms, undefined, { signal });
          },
        }),
      );
    try {
      if (path === "/slack/interactivity" && request.method === "POST") {
        if (!env.GROK_APPROVALS) return off();
        return preventCaching(env.GROK_APPROVALS.interactivity(request));
      }
      if (path === "/box/enroll" && request.method === "POST") {
        if (!env.GROK_BOX_ENROLLMENT_KEY || !env.GROK_BOX_STATE) return off();
        if (!enrollmentBearer.test(request.headers.get("authorization") ?? ""))
          return json({ error: "invalid_enrollment" }, 403);
        const limit = await env.GROK_ENROLL_LIMIT?.limit({
          key: request.headers.get("cf-connecting-ip") ?? "unknown",
        });
        if (limit && !limit.success) return json({ error: "rate_limited" }, 429);
        if (!(await accountLive(env))) return off();
        const box = env.GROK_BOX_STATE.getByName("repair");
        return boxEnrollmentHttp(request, box);
      }
      if (path === "/admin/mode" && request.method === "PUT") {
        if (!(await authorized(request, env.SLACK22GROKBOT_ADMIN_TOKEN))) return unauthorized();
        const body = await readBoundedJson(request, 1024);
        if (
          !isRecord(body) ||
          typeof body.enabled !== "boolean" ||
          typeof body.expectedGeneration !== "number" ||
          !Number.isSafeInteger(body.expectedGeneration)
        ) {
          return json({ error: "invalid_mode" }, 400);
        }
        return json(await relay(env).enable(body.enabled, body.expectedGeneration));
      }
      if (path === "/admin/effects" && (request.method === "GET" || request.method === "POST")) {
        if (!(await authorized(request, env.SLACK22GROKBOT_ADMIN_TOKEN))) return unauthorized();
        const state = env.APPROVAL_STATE?.getByName("approvals");
        const host = relay(env);
        if (request.method === "GET")
          return json({
            relay: await host.inspectEffects(),
            approvals: await state?.inspectEffects(),
          });
        const input = await readBoundedJson(request, 2048);
        if (
          !isRecord(input) ||
          typeof input.id !== "string" ||
          !input.id ||
          typeof input.expectedGeneration !== "number" ||
          !Number.isSafeInteger(input.expectedGeneration)
        )
          return json({ error: "invalid_effect" }, 400);
        const status = await host.status();
        if (
          (await env.BEEPER_INBOX?.mode())?.mode !== "off" ||
          status.generation !== input.expectedGeneration ||
          status.running ||
          status.processing ||
          status.inFlight ||
          (await state?.status())?.inFlight
        )
          return json({ error: "effects_not_fenced" }, 409);
        let resolved: boolean | undefined;
        if (
          (input.kind === "approval-post" || input.kind === "approval-answer") &&
          typeof input.revision === "number" &&
          Number.isSafeInteger(input.revision)
        ) {
          if (
            input.kind === "approval-post" &&
            typeof input.startedAt === "number" &&
            (input.ts === null || typeof input.ts === "string")
          )
            resolved = await state?.resolveEffect(
              {
                kind: "post",
                key: input.id,
                revision: input.revision,
                startedAt: input.startedAt,
                ts: input.ts,
              },
              Date.now(),
            );
          if (
            input.kind === "approval-answer" &&
            typeof input.interaction === "string" &&
            typeof input.applied === "boolean"
          )
            resolved = await state?.resolveEffect(
              {
                kind: "answer",
                key: input.id,
                revision: input.revision,
                id: input.interaction,
                applied: input.applied,
              },
              Date.now(),
            );
        } else if (typeof input.proof === "string") {
          if (
            input.kind === "mirror" &&
            (input.ts === null ||
              (typeof input.ts === "string" && /^\d{1,16}\.\d{1,9}$/.test(input.ts)))
          )
            resolved = await host.resolveEffect(
              { kind: input.kind, id: input.id, proof: input.proof, ts: input.ts },
              input.expectedGeneration,
            );
          if (
            input.kind === "matrix" &&
            (input.eventId === null ||
              (typeof input.eventId === "string" && /^\$[^\s]{1,511}$/.test(input.eventId)))
          )
            resolved = await host.resolveEffect(
              { kind: input.kind, id: input.id, proof: input.proof, eventId: input.eventId },
              input.expectedGeneration,
            );
          if (input.kind === "retire" || input.kind === "launch")
            resolved = await host.resolveEffect(
              { kind: input.kind, id: input.id, proof: input.proof },
              input.expectedGeneration,
            );
        }
        return resolved
          ? json({ resolved })
          : json({ error: "effect_changed_or_unavailable" }, 409);
      }
      if (path === "/repair/status" && request.method === "GET") {
        if (!(await authorized(request, env.SLACK22GROKBOT_REPAIR_TOKEN))) return unauthorized();
        const status = await relay(env).repairStatus();
        return status ? json(status) : off();
      }
      if (path === "/repair/request" && request.method === "POST") {
        if (!(await authorized(request, env.SLACK22GROKBOT_REPAIR_TOKEN))) return unauthorized();
        if (!(await relay(env).canWrite())) return off();
        const input = repairRequest(await readBoundedJson(request, 4096));
        return input
          ? json(await relay(env).repairRequest(input))
          : json({ error: "invalid_repair_request" }, 400);
      }
      if (path === "/box/health" && request.method === "POST") {
        if (
          !env.GROK_BOX_STATE ||
          !env.SLACK22GROKBOT_REPAIR_TOKEN ||
          !env.SLACK22GROKBOT_HEARTBEAT_TOKEN ||
          env.SLACK22GROKBOT_REPAIR_TOKEN === env.SLACK22GROKBOT_HEARTBEAT_TOKEN
        )
          return off();
        const token = /^Bearer (gbb-heartbeat-v1\.[a-f0-9-]{36}\.[a-f0-9]{64})$/.exec(
          request.headers.get("authorization") ?? "",
        )?.[1];
        if (!token) return unauthorized();
        const limit = await env.GROK_ENROLL_LIMIT?.limit({
          key: `heartbeat:${request.headers.get("cf-connecting-ip") ?? "unknown"}`,
        });
        if (limit && !limit.success) return json({ error: "rate_limited" }, 429);
        if (!(await accountLive(env))) return off();
        const body = await readBoundedJson(request, 4096, 5_000);
        const input = heartbeat(body);
        if (
          !input ||
          !isRecord(body) ||
          typeof body.installation !== "string" ||
          !/^[a-f0-9-]{36}$/.test(body.installation) ||
          typeof body.sampledAt !== "number"
        )
          return Response.json({ error: "invalid_heartbeat" }, { status: 400 });
        const repair = env.GROK_BOX_STATE.getByName("repair");
        if (
          await repair.installationHeartbeat(token, {
            ...input,
            installation: body.installation,
            sampledAt: body.sampledAt,
          })
        )
          return new Response(null, { status: 204 });
        return (await repair.installationRetired(token, body.installation))
          ? new Response(null, { status: 410 })
          : unauthorized();
      }
    } catch {
      return off();
    }
    return (
      (env.ASSETS && (await serveSite(request, env.ASSETS))) ?? json({ error: "not_found" }, 404)
    );
  },
  async scheduled(_controller: ScheduledController, env: RelayEnv) {
    const inbox = env.BEEPER_INBOX;
    if (!inbox) return;
    const live = (await inbox.mode()).mode === "live";
    if (live || (await inbox.maintenanceDue?.())) await relay(env).watchdog();
  },
};
