import {
  boundedRetryAt,
  isDeadline,
  LegacyMigrationHold,
  isRecord,
  settleAlarm,
  type BoxRepairRequest,
  type BoxRepairStatus,
  type BrokerHeartbeat,
  type BrokerRelease,
  type Clock,
  type GrokAdmin,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { RelayBox, RepairHost } from "@-/ai.leonsilicon.services.slack22grokbot";
import {
  type Enrollment,
  enrollmentBearer,
  equalSecret,
  httpsOrigin,
  repairMessage,
  sameRelease,
  setupCommand,
  upkeepBlock,
  validRelease,
} from "#bootstrap";
import { BoxStore, type BoxStorage } from "#store";

const healthMs = 60_000;
const wakeMs = 30_000;
const verifyMs = 5 * 60_000;
const retryMs = 5 * 60_000;
const upkeepMs = 30 * 60_000;
const repairMs = 60 * 60_000;
const enrollmentMs = 15 * 60_000;
const requestMs = 24 * 60 * 60_000;
const ledgerMs = 30 * requestMs;
const initialStatus: BoxRepairStatus = { repairAt: null, failures: 0, result: null, detail: null };

interface Episode {
  id: string;
  requestedAt: number;
  callerProbe: BoxRepairRequest["callerProbe"];
  phase: "probe" | "verify" | "wake-repair" | "wake-verify" | "send" | "parked";
  dueAt: number;
  wakeAt?: number;
  wakeUntil?: number;
  awake?: boolean;
  wakeAttempts?: number;
  grant?: Enrollment;
  attempts?: number;
}

export type { RepairHost };

export interface BoxRepairOptions {
  clock: Clock;
  release: BrokerRelease;
  origin: string;
  brokerToken: string;
  heartbeatToken: string;
  enrollmentKey: string;
  scopedHeartbeat?: boolean;
  roster: Pick<GrokAdmin, "wakeSandbox">;
  host: RepairHost;
  canWrite(): Promise<boolean>;
  tailnet?: {
    unregistered(): Promise<boolean>;
    mintJoinKey(check: () => Promise<boolean>): Promise<string | undefined>;
  };
  report?(reason: string, context: { episode?: string; failures?: number }): void;
}

const healthy = (proof?: BrokerHeartbeat) =>
  proof?.brokerHealthy === true && proof.tailnet === "online";

function refused(error: unknown) {
  if (!(error instanceof Error)) return undefined;
  if (error.message.startsWith("Grok Bot is busy:")) {
    const reason = error.message.slice("Grok Bot is busy: ".length);
    return new Set(["waiting for a reply", "replied recently", "acknowledged recently"]).has(reason)
      ? error.message
      : "Grok Bot is busy";
  }
  if (error.message === "the hourly Grok budget is used up") return error.message;
  if (error.message === "slack22grokbot is unavailable on this Beeper inbox") return error.message;
  return undefined;
}

export class GrokBoxRepairCore implements RelayBox {
  readonly #store: BoxStore;
  readonly #options: BoxRepairOptions;
  #running: Promise<{ nextAt: number | null }> | undefined;
  #arming = Promise.resolve();

  constructor(storage: BoxStorage, options: BoxRepairOptions) {
    if (!validRelease(options.release)) throw new Error("Invalid Grok box release pin");
    httpsOrigin(options.origin);
    if (
      !options.brokerToken ||
      !options.heartbeatToken ||
      options.enrollmentKey.length < 32 ||
      new Set([options.brokerToken, options.heartbeatToken, options.enrollmentKey]).size !== 3
    )
      throw new Error("Missing or overlapping Grok box credentials");
    this.#store = new BoxStore(storage);
    this.#options = { ...options, release: { ...options.release } };
  }

  #now() {
    return this.#options.clock.now();
  }

  #at(delay: number) {
    return boundedRetryAt({ now: this.#now(), fallbackMs: delay, maxMs: ledgerMs });
  }

  #episode() {
    return this.#store.get<Episode>("episode");
  }

  #proof(since = 0) {
    const proof = this.#store.get<BrokerHeartbeat & { at: number }>("heartbeat");
    if (
      proof &&
      proof.at >= since &&
      this.#now() - proof.at < healthMs &&
      sameRelease(proof.release, this.#options.release)
    )
      return proof;
    return undefined;
  }

  #status() {
    return this.#store.get<BoxRepairStatus>("status") ?? { ...initialStatus };
  }

  status() {
    return Promise.resolve(this.#status());
  }

  importLegacy(dataset: string, input: unknown, validateOnly = false) {
    if (this.#running) throw new Error("Box state is busy");
    if (!isRecord(input)) throw new LegacyMigrationHold("Invalid legacy box state");
    const prior = this.#store.get<string>("legacyDataset");
    if (prior === dataset) return;
    if (prior || this.#episode() || this.#store.get("status"))
      throw new LegacyMigrationHold("Reconcile existing box state first");
    const { repairAt, failures, result, detail, verifyAt, retryAt, upkeepAt } = input;
    if (
      result !== undefined &&
      result !== null &&
      result !== "ok" &&
      result !== "sent" &&
      result !== "skipped" &&
      result !== "failed"
    )
      throw new LegacyMigrationHold("Unresolved legacy box result");
    if (result === "sent" && (!isDeadline(verifyAt) || !verifyAt))
      throw new LegacyMigrationHold("Missing legacy box verification deadline");
    if (validateOnly) return;
    this.#store.storage.transactionSync(() => {
      const sent = isDeadline(repairAt) && repairAt > 0 ? repairAt : null;
      this.#store.put("status", {
        repairAt: sent,
        failures: isDeadline(failures) ? failures : 0,
        result: result ?? null,
        detail: typeof detail === "string" ? detail.slice(0, 500) : null,
      });
      if (isDeadline(upkeepAt) && upkeepAt > 0) this.#store.put("upkeepAt", upkeepAt);
      const verify = isDeadline(verifyAt) && verifyAt > 0;
      if (verify || (isDeadline(retryAt) && retryAt > 0))
        this.#store.put("episode", {
          id: "legacy-" + dataset,
          requestedAt: sent ?? this.#now(),
          callerProbe: "unreachable",
          phase: verify ? "verify" : "probe",
          dueAt: verify ? verifyAt : retryAt,
        });
      this.#store.put("legacyDataset", dataset);
    });
  }

  exportLegacy() {
    const episode = this.#episode();
    if (this.#running || episode?.phase === "send" || episode?.phase === "parked")
      throw new Error("Reconcile box delivery before reverse export");
    if (!episode && !this.#store.get("status") && !this.#store.get("upkeepAt")) return null;
    const status = this.#status();
    const verifying = episode?.phase === "verify" || episode?.phase === "wake-verify";
    return {
      ...status,
      upkeepAt: this.#store.get<number>("upkeepAt") ?? 0,
      verifyAt: verifying ? episode.dueAt : 0,
      retryAt: episode && !verifying ? episode.dueAt : 0,
    };
  }

  async abortLegacy(dataset: string) {
    if (this.#running) throw new Error("Box state is busy");
    if (this.#store.get<string>("legacyDataset") !== dataset) return;
    this.#store.storage.transactionSync(() => {
      for (const key of ["status", "upkeepAt", "episode", "legacyDataset"]) this.#store.remove(key);
    });
    await this.#arm();
  }

  #nextAt() {
    if (this.#store.get<boolean>("relayPaused")) return null;
    const episode = this.#episode();
    return episode && episode.phase !== "parked" ? episode.dueAt : null;
  }

  #arm(recover = false) {
    this.#arming = this.#arming
      .catch(() => {})
      .then(async () => {
        const at = this.#nextAt();
        await settleAlarm(
          this.#store.storage,
          at === null
            ? { kind: "idle" }
            : { kind: "scheduled", at: recover ? Math.max(at, this.#at(15_000)) : at },
        );
      });
    return this.#arming;
  }

  async #canWrite() {
    if (this.#store.get<boolean>("relayPaused")) return false;
    try {
      return await this.#options.canWrite();
    } catch {
      this.#options.report?.("grok-box-write-gate-unavailable", {});
      return false;
    }
  }

  async setPaused(paused: boolean) {
    this.#store.put("relayPaused", paused);
    await this.#arm();
    const episode = this.#episode();
    return {
      unresolved: Boolean(
        this.#running || episode?.phase === "send" || episode?.phase === "parked",
      ),
    };
  }

  async request(input: BoxRepairRequest) {
    const { id, requestedAt, callerProbe } = input;
    if (
      !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id) ||
      !isDeadline(requestedAt) ||
      requestedAt > this.#at(healthMs) ||
      !["healthy", "unreachable"].includes(callerProbe)
    )
      throw new TypeError("Invalid Grok repair request");
    const fingerprint = JSON.stringify([requestedAt, callerProbe]);
    const prior = this.#store.lookup<string>("request", id);
    if (prior !== undefined && prior !== fingerprint)
      throw new TypeError("Conflicting repair request ID");
    if (prior === undefined && requestedAt >= this.#now() - requestMs) {
      if (!(await this.#canWrite())) throw new Error("Grok box repair fenced");
      this.#store.storage.transactionSync(() => {
        const raced = this.#store.lookup<string>("request", id);
        if (raced !== undefined) {
          if (raced !== fingerprint) throw new TypeError("Conflicting repair request ID");
          return;
        }
        this.#store.prune(this.#now());
        this.#store.remember("request", id, this.#at(ledgerMs), fingerprint);
        const { repairAt } = this.#status();
        const episode = this.#episode();
        if (repairAt !== null && requestedAt <= repairAt) return;
        const next: Episode = {
          id: crypto.randomUUID(),
          requestedAt,
          callerProbe,
          phase: "probe",
          dueAt: repairAt === null ? this.#now() : Math.max(this.#now(), repairAt + repairMs),
        };
        if (!episode) this.#store.put("episode", next);
        // Requests before the first send coalesce into that send. A later request may
        // schedule one more episode, after verification and the hourly limit.
        else if (
          episode.phase !== "parked" &&
          repairAt !== null &&
          (episode.phase === "verify" || episode.phase === "wake-verify")
        )
          this.#store.put("queued", next);
      });
    }
    await this.#arm();
    return this.#status();
  }

  async installationHeartbeat(
    token: string,
    input: BrokerHeartbeat & { installation: string; sampledAt: number },
  ): Promise<boolean> {
    const active = this.#store.get<{ id: string; installedAt: number; lastSampleAt: number }>(
      "installation",
    );
    const { installation, sampledAt } = input;
    if (
      !active ||
      active.id !== installation ||
      !isDeadline(sampledAt) ||
      sampledAt < active.installedAt ||
      sampledAt <= active.lastSampleAt ||
      sampledAt > this.#now() ||
      this.#now() - sampledAt >= healthMs ||
      !(await equalSecret(token, await this.#installationToken(installation))) ||
      !(await this.#canWrite())
    )
      return false;
    const current = this.#store.get<typeof active>("installation");
    if (!current || current.id !== active.id || sampledAt <= current.lastSampleAt) return false;
    this.#validateHeartbeat(input);
    this.#store.storage.transactionSync(() => {
      this.#store.put("installation", { ...current, lastSampleAt: sampledAt });
      this.#recordHeartbeat(input, sampledAt);
    });
    await this.#arm();
    return true;
  }

  async installationRetired(token: string, installation: string): Promise<boolean> {
    if (!(await equalSecret(token, await this.#installationToken(installation)))) return false;
    return this.#store.get<{ id: string }>("installation")?.id !== installation;
  }

  async #installationToken(id: string): Promise<string> {
    const { release, origin } = this.#options;
    return (
      await enrollmentBearer(
        { id, release, origin, expiresAt: 0, used: true },
        this.#options.heartbeatToken,
      )
    ).replace("gbb-enroll-v1.", "gbb-heartbeat-v1.");
  }

  async heartbeat(input: BrokerHeartbeat) {
    if (this.#options.scopedHeartbeat)
      throw new TypeError("Grok box heartbeat requires an installation");
    this.#validateHeartbeat(input);
    this.#recordHeartbeat(input, this.#now());
    await this.#arm();
  }

  #validateHeartbeat(input: BrokerHeartbeat) {
    if (
      !sameRelease(input.release, this.#options.release) ||
      typeof input.brokerHealthy !== "boolean" ||
      !["online", "offline", "unknown"].includes(input.tailnet)
    )
      throw new TypeError("Invalid Grok box heartbeat proof");
  }

  #recordHeartbeat(input: BrokerHeartbeat, sampledAt: number) {
    this.#store.put("heartbeat", {
      release: this.#options.release,
      brokerHealthy: input.brokerHealthy,
      tailnet: input.tailnet,
      at: sampledAt,
    });
    const episode = this.#episode();
    if (episode?.wakeAt !== undefined && sampledAt >= episode.wakeAt && healthy(input)) {
      this.#store.put("episode", { ...episode, dueAt: this.#now() });
    }
  }

  #newGrant(): Enrollment {
    const grant = {
      id: crypto.randomUUID(),
      origin: this.#options.origin,
      release: this.#options.release,
      expiresAt: this.#at(enrollmentMs),
      used: false,
    };
    this.#store.put("currentGrant", grant.id);
    this.#store.remember("grant", grant.id, grant.expiresAt, grant);
    return grant;
  }

  async #command(grant: Enrollment) {
    return setupCommand(grant, await enrollmentBearer(grant, this.#options.enrollmentKey));
  }

  async beforeSend(operationId: string) {
    const reference = await this.reserveUpkeep(operationId);
    return reference ? ((await this.renderUpkeep(reference)) ?? "") : "";
  }

  async reserveUpkeep(operationId: string): Promise<string | null> {
    if (!operationId || operationId.length > 512) throw new TypeError("Invalid relay operation ID");
    if (!(await this.#canWrite())) return null;
    const grant = this.#store.lookup<Enrollment | null>("upkeep", operationId);
    if (grant !== undefined) return grant?.id ?? null;
    const selected = this.#store.storage.transactionSync(() => {
      const raced = this.#store.lookup<Enrollment | null>("upkeep", operationId);
      if (raced !== undefined) return raced;
      this.#store.prune(this.#now());
      const asked = this.#store.get<number>("upkeepAt");
      const episode = this.#episode();
      const next =
        !episode &&
        !healthy(this.#proof()) &&
        (asked === undefined || this.#now() - asked >= upkeepMs)
          ? this.#newGrant()
          : null;
      if (next) this.#store.put("upkeepAt", this.#now());
      this.#store.remember("upkeep", operationId, this.#at(ledgerMs), next);
      return next;
    });
    return selected?.id ?? null;
  }

  async renderUpkeep(reference: string): Promise<string | null> {
    if (!(await this.#canWrite())) return null;
    const grant = this.#store.lookup<Enrollment>("grant", reference);
    return grant && this.#grantCurrent(grant) ? upkeepBlock(await this.#command(grant)) : null;
  }

  #finish(status: BoxRepairStatus) {
    this.#store.storage.transactionSync(() => {
      const queued = this.#store.get<Episode>("queued");
      this.#store.put("status", status);
      this.#store.remove("queued");
      if (queued) this.#store.put("episode", queued);
      else this.#store.remove("episode");
    });
  }

  #success(episode: Episode) {
    this.#finish({
      ...this.#status(),
      failures: 0,
      result: "ok",
      detail:
        episode.callerProbe === "unreachable" && this.#now() - episode.requestedAt < healthMs
          ? "The broker is online. The caller could not reach it over Tailscale."
          : null,
    });
    this.#options.report?.("grok-box-healthy", { episode: episode.id });
  }

  async #wake(episode: Episode, verifying: boolean) {
    const wakeAt = this.#now();
    const attempts = (episode.wakeAttempts ?? 0) + 1;
    const next = this.#at(Math.min(5_000 * 2 ** Math.min(attempts - 1, 6), retryMs));
    this.#store.put("episode", {
      ...episode,
      phase: verifying ? "wake-verify" : "wake-repair",
      wakeAt,
      wakeUntil: undefined,
      awake: false,
      wakeAttempts: attempts,
      dueAt: next,
    });
    await this.#arm();
    if (!(await this.#canWrite())) {
      this.#store.put("episode", { ...episode, dueAt: this.#at(retryMs) });
      return;
    }
    try {
      const { runState } = await this.#options.roster.wakeSandbox();
      if (runState === "RUNNING" || runState === "SAND_BOX_RUN_STATE_RUNNING") {
        const current = this.#episode();
        const wakeUntil = this.#at(wakeMs);
        if (current?.id === episode.id)
          this.#store.put("episode", {
            ...current,
            awake: true,
            wakeAttempts: 0,
            wakeUntil,
            dueAt: current.dueAt <= this.#now() ? current.dueAt : wakeUntil,
          });
      }
    } catch {
      this.#options.report?.("grok-box-wake-unconfirmed", { episode: episode.id });
    }
  }

  #failureDetail(episode: Episode, proof?: BrokerHeartbeat) {
    if (proof?.tailnet === "offline") return "The broker reports that the box is off the tailnet.";
    if (proof && !proof.brokerHealthy) return "The box reported an unhealthy broker.";
    if (episode.awake && !proof) return "The sandbox is awake and the broker heartbeat is missing.";
    return "The Worker could not verify broker and tailnet health.";
  }

  async #send(episode: Episode) {
    if (!(await this.#canWrite())) {
      this.#store.put("episode", { ...episode, dueAt: this.#at(retryMs) });
      return;
    }
    if (!episode.attempts && healthy(this.#proof())) {
      this.#success(episode);
      return;
    }
    const next = this.#store.storage.transactionSync(() => {
      const grant = episode.grant ?? this.#newGrant();
      if (grant.expiresAt <= this.#now() || (episode.attempts ?? 0) >= 3) return undefined;
      const reserved: Episode = {
        ...episode,
        phase: "send",
        wakeAt: undefined,
        wakeUntil: undefined,
        grant,
        attempts: (episode.attempts ?? 0) + 1,
        dueAt: this.#at(retryMs),
      };
      this.#store.put("episode", reserved);
      return reserved;
    });
    if (!next) {
      this.#store.storage.transactionSync(() => {
        this.#store.put("episode", { ...episode, phase: "parked" });
        this.#store.put("status", {
          ...this.#status(),
          result: "failed",
          detail: "The repair delivery is unresolved. Ask Leon to reconcile it.",
        });
      });
      this.#options.report?.("grok-box-repair-parked", { episode: episode.id });
      return;
    }
    await this.#arm();
    const text = repairMessage(await this.#command(next.grant!));
    if (!(await this.#canWrite())) return;
    if (!episode.attempts && healthy(this.#proof())) {
      this.#success(episode);
      return;
    }

    const status = this.#status();
    try {
      const receipt = await this.#options.host.sendRepair({
        idempotencyKey: "box-repair:" + episode.id,
        text,
      });
      if (!receipt.eventId) throw new Error("Missing Grok repair receipt");
    } catch (error) {
      const detail = refused(error);
      // Only a known pre-send refusal on a first attempt proves that this key is still
      // unreserved. Otherwise preserve the exact same key and payload for reconciliation.
      if (detail && next.attempts === 1) {
        this.#store.storage.transactionSync(() => {
          this.#store.put("episode", {
            ...episode,
            phase: "probe",
            wakeAt: undefined,
            wakeUntil: undefined,
            grant: undefined,
            attempts: undefined,
            dueAt: this.#at(retryMs),
          });
          this.#store.put("status", { ...status, result: "skipped", detail });
        });
      } else this.#options.report?.("grok-box-delivery-unconfirmed", { episode: episode.id });
      return;
    }
    this.#store.storage.transactionSync(() => {
      const repairAt = this.#now();
      this.#store.put("status", {
        repairAt,
        failures: status.failures,
        result: "sent",
        detail: null,
      });
      this.#store.put("episode", { ...next, phase: "verify", dueAt: this.#at(verifyMs) });
    });
    this.#options.report?.("grok-box-repair-sent", { episode: episode.id });
  }

  async #step() {
    this.#store.prune(this.#now());
    const episode = this.#episode();
    if (!episode || episode.phase === "parked" || episode.dueAt > this.#now()) return;
    if (!(await this.#canWrite())) {
      this.#store.put("episode", { ...episode, dueAt: this.#at(retryMs) });
      return;
    }
    if (episode.phase === "send") {
      await this.#send(episode);
      return;
    }
    const proof = this.#proof();
    const localHealthy =
      episode.phase === "probe" &&
      episode.callerProbe === "healthy" &&
      this.#now() - episode.requestedAt < healthMs;
    if (
      localHealthy ||
      healthy(
        episode.wakeAt === undefined
          ? this.#options.scopedHeartbeat
            ? this.#proof(episode.requestedAt)
            : proof
          : this.#proof(episode.wakeAt),
      )
    ) {
      this.#success(episode);
      return;
    }
    if (episode.wakeUntil !== undefined && episode.wakeUntil > this.#now()) {
      this.#store.put("episode", { ...episode, dueAt: episode.wakeUntil });
      return;
    }
    if ((episode.phase === "wake-repair" || episode.phase === "wake-verify") && !episode.awake) {
      await this.#wake(episode, episode.phase === "wake-verify");
      return;
    }
    switch (episode.phase) {
      case "probe":
      case "verify":
        await this.#wake(episode, episode.phase === "verify");
        return;
      case "wake-repair":
        await this.#send(episode);
        return;
      case "wake-verify": {
        const status = this.#status();
        const failures = status.failures + 1;
        this.#finish({
          ...status,
          failures,
          result: "failed",
          detail: this.#failureDetail(episode, proof),
        });
        this.#options.report?.("grok-box-verification-failed", { episode: episode.id, failures });
      }
    }
  }

  tick() {
    this.#running ??= (async () => {
      try {
        if (this.#nextAt() !== null) await this.#arm(true);
        await this.#step();
      } finally {
        await this.#arm();
      }
      return { nextAt: this.#nextAt() };
    })().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async redeem(bearer: string, release: BrokerRelease) {
    const id = /^gbb-enroll-v1\.([a-f0-9-]{36})\.[a-f0-9]{64}$/.exec(bearer)?.[1];
    if (!id || !sameRelease(release, this.#options.release)) return null;
    const grant = this.#store.lookup<Enrollment>("grant", id);
    if (
      !grant ||
      grant.used ||
      !this.#grantCurrent(grant) ||
      !sameRelease(release, grant.release) ||
      grant.origin !== this.#options.origin ||
      !(await equalSecret(bearer, await enrollmentBearer(grant, this.#options.enrollmentKey))) ||
      !(await this.#canWrite())
    )
      return null;
    const consumed = this.#store.storage.transactionSync(() => {
      const current = this.#store.lookup<Enrollment>("grant", id);
      if (!current || current.used || !this.#grantCurrent(current)) return false;
      this.#store.remember("grant", id, current.expiresAt, { ...current, used: true });
      return true;
    });
    if (!consumed) return null;
    let joinKey: string | undefined;
    const { tailnet } = this.#options;
    if (tailnet) {
      try {
        const proof = this.#proof();
        const offline = proof?.tailnet === "offline" || (!proof && (await tailnet.unregistered()));
        if (offline) {
          joinKey = await tailnet.mintJoinKey(async () => {
            if (!(await this.#canWrite()) || !this.#grantCurrent(grant)) return false;
            const current = this.#proof();
            if (current && current.tailnet !== "offline") return false;
            // Auth key creation has no idempotent retry/readback. Reserve the one-hour
            // key lifetime before the POST. Lost responses leave this reservation intact.
            const until = this.#store.get<number>("joinKeyUntil");
            if (until !== undefined && until > this.#now()) return false;
            this.#store.put("joinKeyUntil", this.#at(repairMs));
            return true;
          });
        }
      } catch {
        this.#options.report?.("grok-box-join-key-unavailable", {});
      }
    }
    if (!(await this.#canWrite()) || !this.#grantCurrent(grant)) return null;
    const installation = this.#options.scopedHeartbeat ? grant.id : undefined;
    const token = installation
      ? await this.#installationToken(installation)
      : this.#options.heartbeatToken;
    if (installation) {
      const active = this.#store.get<{ issuedAt: number }>("installation");
      if (active && active.issuedAt >= grant.expiresAt) return null;
      this.#store.storage.transactionSync(() => {
        this.#store.put("installation", {
          id: installation,
          issuedAt: grant.expiresAt,
          installedAt: this.#now(),
          lastSampleAt: 0,
        });
        this.#store.remove("heartbeat");
      });
    }
    return {
      brokerToken: this.#options.brokerToken,
      heartbeat: {
        release: this.#options.release,
        token,
        ...(installation ? { installation } : {}),
        url: this.#options.origin + "/box/health",
      },
      ...(joinKey ? { joinKey } : {}),
    };
  }

  #grantCurrent(grant: Enrollment): boolean {
    return (
      grant.expiresAt > this.#now() &&
      (this.#store.get<string>("currentGrant") ?? grant.id) === grant.id
    );
  }
}
