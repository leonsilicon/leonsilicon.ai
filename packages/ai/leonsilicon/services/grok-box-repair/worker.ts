// oxlint-disable-next-line flatcap/no-undeclared-dependencies -- workerd provides this built-in module to the Worker entrypoint.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import type { RelayBox } from "@-/ai.leonsilicon.services.slack22grokbot";
import {
  isRecord,
  importLegacyState,
  systemClock,
  type BoxRepairRequest,
  type BrokerHeartbeat,
  type BrokerRelease,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { readBoxResponse, releaseFromJson } from "#http";
import { GrokBoxRepairCore, type RepairHost } from "#repair";
import { tailscale } from "#tailscale";

interface BoxEnv {
  GROK_REPAIR_HOST?: RepairHost;
  GROK_REPAIR_GATE?: { canWrite(): Promise<boolean> };
  GROK_ROSTER?: { fetch(request: Request): Promise<Response> };
  GROK_BOT_ROSTER_PUBLIC_ORIGIN?: string;
  GROK_ROSTER_RELAY_TOKEN?: string;
  GROK_BOX_RELEASE_JSON?: string;
  SLACK22GROKBOT_PUBLIC_ORIGIN?: string;
  SLACK22GROKBOT_HEARTBEAT_TOKEN?: string;
  GROK_BOX_BROWSER_TOKEN?: string;
  GROK_BOX_ENROLLMENT_KEY?: string;
  GROK_BOX_TS_OAUTH_CLIENT_ID?: string;
  GROK_BOX_TS_OAUTH_CLIENT_SECRET?: string;
  GROK_BOX_TS_DEVICE_READ_CLIENT_ID?: string;
  GROK_BOX_TS_DEVICE_READ_CLIENT_SECRET?: string;
  GROK_BOX_BROWSER_HOST?: string;
}

export class GrokBoxRepair extends DurableObject<BoxEnv> implements RelayBox {
  readonly #core?: GrokBoxRepairCore;

  constructor(ctx: DurableObjectState, env: BoxEnv) {
    super(ctx, env);
    const roster = env.GROK_ROSTER;
    const origin = env.GROK_BOT_ROSTER_PUBLIC_ORIGIN;
    const token = env.GROK_ROSTER_RELAY_TOKEN;
    const gate = env.GROK_REPAIR_GATE;
    const host = env.GROK_REPAIR_HOST;
    if (
      !roster ||
      !origin ||
      !token ||
      !gate ||
      !host ||
      !env.GROK_BOX_RELEASE_JSON ||
      !env.SLACK22GROKBOT_PUBLIC_ORIGIN ||
      !env.GROK_BOX_BROWSER_TOKEN ||
      !env.SLACK22GROKBOT_HEARTBEAT_TOKEN ||
      !env.GROK_BOX_ENROLLMENT_KEY
    )
      return;
    this.#core = new GrokBoxRepairCore(ctx.storage, {
      clock: systemClock,
      host,
      canWrite: () => gate.canWrite(),
      release: releaseFromJson(JSON.parse(env.GROK_BOX_RELEASE_JSON)),
      origin: env.SLACK22GROKBOT_PUBLIC_ORIGIN,
      brokerToken: env.GROK_BOX_BROWSER_TOKEN,
      heartbeatToken: env.SLACK22GROKBOT_HEARTBEAT_TOKEN,
      scopedHeartbeat: true,
      enrollmentKey: env.GROK_BOX_ENROLLMENT_KEY,
      roster: {
        async wakeSandbox() {
          const request = new Request(new URL("/sandbox/ensure", origin), {
            method: "POST",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: "{}",
            redirect: "error",
            signal: AbortSignal.timeout(8_000),
          });
          const response = await roster.fetch(request);
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("Sandbox wake failed");
          }
          const body = await readBoxResponse(response, 4096);
          if (!isRecord(body) || typeof body.runState !== "string")
            throw new Error("Missing sandbox run state");
          return { runState: body.runState };
        },
      },
      tailnet: tailscale({
        hostname: env.GROK_BOX_BROWSER_HOST ?? "grok-box",
        mint:
          env.GROK_BOX_TS_OAUTH_CLIENT_ID && env.GROK_BOX_TS_OAUTH_CLIENT_SECRET
            ? {
                clientId: env.GROK_BOX_TS_OAUTH_CLIENT_ID,
                clientSecret: env.GROK_BOX_TS_OAUTH_CLIENT_SECRET,
              }
            : undefined,
        read:
          env.GROK_BOX_TS_DEVICE_READ_CLIENT_ID && env.GROK_BOX_TS_DEVICE_READ_CLIENT_SECRET
            ? {
                clientId: env.GROK_BOX_TS_DEVICE_READ_CLIENT_ID,
                clientSecret: env.GROK_BOX_TS_DEVICE_READ_CLIENT_SECRET,
              }
            : undefined,
      }),
      report: (reason, context) => console.log({ reason, ...context }),
    });
  }

  request(input: BoxRepairRequest) {
    if (!this.#core) throw new Error("Grok box repair unavailable");
    return this.#core.request(input);
  }

  status() {
    return (
      this.#core?.status() ??
      Promise.resolve({ repairAt: null, failures: 0, result: null, detail: null })
    );
  }

  async importLegacy(dataset: string, input: unknown, validateOnly = false) {
    const core = this.#core;
    if (!core) return "held" as const;
    return importLegacyState(() => core.importLegacy(dataset, input, validateOnly));
  }

  async exportLegacy() {
    return this.#core?.exportLegacy() ?? null;
  }
  async abortLegacy(dataset: string) {
    await this.#core?.abortLegacy(dataset);
  }
  async setPaused(paused: boolean) {
    return this.#core?.setPaused(paused) ?? { unresolved: false };
  }

  heartbeat(input: BrokerHeartbeat) {
    if (!this.#core) throw new Error("Grok box repair unavailable");
    return this.#core.heartbeat(input);
  }

  installationHeartbeat(
    token: string,
    input: BrokerHeartbeat & { installation: string; sampledAt: number },
  ) {
    return this.#core?.installationHeartbeat(token, input) ?? Promise.resolve(false);
  }

  installationRetired(token: string, installation: string) {
    return this.#core?.installationRetired(token, installation) ?? Promise.resolve(false);
  }

  reserveUpkeep(operationId: string) {
    return this.#core?.reserveUpkeep(operationId) ?? Promise.resolve(null);
  }

  renderUpkeep(reference: string) {
    return this.#core?.renderUpkeep(reference) ?? Promise.resolve(null);
  }

  beforeSend(operationId: string) {
    return this.#core?.beforeSend(operationId) ?? Promise.resolve("");
  }

  tick() {
    return this.#core?.tick() ?? Promise.resolve({ nextAt: null });
  }

  async alarm() {
    if (this.#core) await this.#core.tick();
    else await this.ctx.storage.deleteAlarm();
  }

  redeem(bearer: string, release: BrokerRelease) {
    if (!this.#core) throw new Error("Grok box enrollment unavailable");
    return this.#core.redeem(bearer, release);
  }
}
