import {
  beeperDataRetention,
  importLegacyState,
  type GrokTool,
  type GrokToolInput,
  type JournalWake,
  type JsonObject,
  type SlackThread,
  type SlackThreadWake,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { importLegacy, exportLegacy, resumeLegacyQueue } from "#legacy";
import { taskName, validChannel, validSlackTs } from "#policy";
import type { RelayPorts } from "#ports";
import { RelayRoutes, type Mirror } from "#routes";
import { type Job, RelayRuntime } from "#runtime";
import type { RelayStorage } from "#store";
import { RelayTools, type ToolSnapshot } from "#tools";

export type RelayResolution =
  | { kind: "mirror"; id: string; proof: string; ts: string | null }
  | { kind: "retire" | "launch"; id: string; proof: string }
  | { kind: "matrix"; id: string; proof: string; eventId: string | null };

interface LaunchReceipt {
  id: string;
  thread: SlackThread;
  eventId: string;
  at: number;
}

const launchWait = 10 * 60_000;

export class GrokRelayCore {
  readonly runtime: RelayRuntime;
  readonly routes: RelayRoutes;
  readonly tools: RelayTools;
  private processing = false;

  constructor(storage: RelayStorage, ports: RelayPorts) {
    this.runtime = new RelayRuntime(storage, ports);
    this.routes = new RelayRoutes(this.runtime);
    this.tools = new RelayTools(this.runtime, this.routes);
  }

  get store() {
    return this.runtime.store;
  }
  get ports() {
    return this.runtime.ports;
  }
  now() {
    return this.runtime.now();
  }

  importLegacy(dataset: string, files: JsonObject, head: number, validateOnly = false) {
    if (this.runtime.enabled || this.processing || this.runtime.running.size)
      throw new Error("Grok relay must be fenced before migration");
    return importLegacyState(() =>
      importLegacy(this.store, dataset, files, this.ports.team, head, this.now(), validateOnly),
    );
  }

  abortLegacy(dataset: string) {
    if (this.runtime.enabled || this.processing || this.runtime.running.size)
      throw new Error("Grok must be fenced before aborting migration");
    if (this.store.get("relay_meta", "legacyDataset") !== dataset) return;
    this.store.atomic(() => {
      for (const table of [
        "route",
        "retired",
        "mirror",
        "outbox",
        "budget_send",
        "budget_extension",
        "paperclip_sent",
      ])
        this.store.storage.exec("DELETE FROM " + table);
      this.store.delete("relay_meta", "start");
      this.store.delete("relay_meta", "legacyDataset");
    });
  }

  exportLegacy() {
    if (
      this.runtime.enabled ||
      this.processing ||
      this.runtime.running.size ||
      this.status().unresolved ||
      this.store.count("operation", "batch-pending")
    )
      throw new Error("Reconcile Grok effects before reverse export");
    return exportLegacy(this.store);
  }

  async enable(enabled: boolean, expectedGeneration: number) {
    const old = this.runtime.generation;
    if (expectedGeneration < old) throw new Error("Grok relay generation has advanced");
    const epoch = (this.store.get<number>("relay_meta", "modeEpoch") ?? 0) + 1;
    this.store.put("relay_meta", "modeEpoch", epoch);
    if (!enabled) {
      // Stop new local reservations even when the account service is unavailable.
      this.store.put("relay_meta", "enabled", false);
      await this.runtime.arm();
      return this.status();
    }
    if (!this.runtime.enabled && (this.processing || this.runtime.running.size)) {
      throw new Error("The Grok relay is still settling in-flight work");
    }
    const mode = await this.ports.inbox.mode();
    if (mode.generation !== expectedGeneration || !this.ports.enabled || mode.mode !== "live") {
      throw new Error("Grok relay mode or credentials do not match");
    }
    if (
      old !== -1 &&
      old !== mode.generation &&
      (this.runtime.enabled ||
        this.status().unresolved ||
        this.store.rows("outbox", { limit: 1 }).length ||
        this.store.count("operation", "batch-pending") ||
        this.store.count("operation", "tool-pending") ||
        this.store.count("operation", "tool-wait"))
    ) {
      throw new Error("Grok relay generation requires an explicit migrated checkpoint");
    }
    const head = !this.store.get("relay_meta", "start")
      ? await this.ports.inbox.journalHead()
      : undefined;
    if (head && head.generation !== mode.generation)
      throw new Error("Grok journal generation changed");
    if (this.store.get<number>("relay_meta", "modeEpoch") !== epoch)
      throw new Error("Grok relay mode changed");
    this.store.atomic(() => {
      this.store.put("relay_meta", "generation", mode.generation);
      this.store.put("relay_meta", "enabled", true);
      if (head) this.store.put("relay_meta", "start", { at: this.now(), head: head.head });
      this.runtime.schedule("roster", "", this.now());
      this.runtime.schedule("prune", "", this.runtime.defer(86_400_000));
      if (this.ports.approvals) this.runtime.schedule("cards", "", this.now());
      if (this.ports.box) this.runtime.schedule("box", "", this.now());
      for (const room of resumeLegacyQueue(this.store, mode.generation))
        this.runtime.schedule("flush", room, this.now());
      for (const route of this.routes.all()) {
        this.runtime.schedule("mirror", route.rosterId, this.now());
        this.runtime.schedule("forward", route.rosterId, this.now());
        if (route.closing) this.runtime.schedule("closing", route.rosterId, this.now());
      }
    });
    await this.runtime.arm();
    return this.status();
  }

  async journalChanged(wake: JournalWake): Promise<"accepted" | "disabled" | "superseded"> {
    if (!this.runtime.enabled) return "disabled";
    if (wake.version !== 1 || wake.generation !== this.runtime.generation) return "superseded";
    if (!Number.isSafeInteger(wake.head) || wake.head < 0)
      throw new Error("Invalid Grok journal watermark");
    const now = this.now();
    this.store.atomic(() => {
      const current = this.store.get<{ head: number; directory: number }>(
        "relay_meta",
        "watermark",
      );
      const directory = wake.directoryRevision > (current?.directory ?? 0);
      if (directory) this.runtime.schedule("roster", "", now);
      if (directory || !current || wake.head > current.head) {
        this.store.put("relay_meta", "watermark", {
          head: Math.max(wake.head, current?.head ?? 0),
          directory: Math.max(wake.directoryRevision, current?.directory ?? 0),
        });
      }
      if (!current || wake.head > current.head) {
        const first = this.store.get<number>("relay_meta", "firstDirty") ?? now;
        this.store.put("relay_meta", "firstDirty", first);
        this.runtime.schedule("dirty", "", Math.min(first + 3_000, now + 1_500), true);
        for (const waiter of this.store.rows("operation", { scope: "tool-wait", limit: 32 })) {
          this.runtime.schedule("wait", waiter.id, now);
        }
      }
    });
    await this.runtime.arm();
    return "accepted";
  }

  async slackThreadChanged(wake: SlackThreadWake): Promise<"accepted" | "disabled"> {
    if (!this.runtime.enabled) return "disabled";
    if (
      wake.thread.team !== this.ports.team ||
      !validChannel(wake.thread.channel) ||
      !validSlackTs(wake.thread.root) ||
      !validSlackTs(wake.ts)
    )
      return "disabled";
    const route = this.routes.find(wake.thread);
    if (
      route &&
      wake.ts > route.slackCursor &&
      (!route.lastSlackHint || wake.ts > route.lastSlackHint)
    ) {
      this.store.atomic(() => {
        this.runtime.updateRoute(route.rosterId, { lastSlackHint: wake.ts });
        this.runtime.schedule("forward", route.rosterId, this.now());
      });
    }
    await this.runtime.arm();
    return "accepted";
  }

  status() {
    return {
      running: this.runtime.enabled,
      generation: this.runtime.generation,
      active: this.routes.all().length,
      activeUntil: this.store.get<number>("relay_meta", "activeUntil") ?? null,
      inFlight: this.runtime.running.size,
      processing: this.processing,
      unresolved:
        this.store.count("operation", "matrix-pending") +
        this.store.count("operation", "matrix-parked") +
        this.store.count("operation", "roster-pending") +
        this.store.count("operation", "queue-quarantine") +
        Number(
          this.store.storage
            .exec("SELECT count(*) AS n FROM mirror WHERE json_extract(value, '$.slackTs') IS NULL")
            .toArray()[0].n,
        ),
      routes: this.routes.all().map((route) => ({
        rosterId: route.rosterId,
        roomId: route.roomId,
        beeperCursor: route.beeperCursor,
        slackCursor: route.slackCursor,
        closing: route.closing,
        kept: route.kept ?? null,
        problem: route.problem ?? null,
        forwardProblem: route.forwardProblem ?? null,
      })),
    };
  }

  start<N extends GrokTool>(name: N, args: GrokToolInput[N], key?: string): Promise<ToolSnapshot> {
    return this.tools.start(name, { ...args }, key);
  }

  snapshot(key: string) {
    return this.tools.snapshot(key);
  }

  inspectEffects() {
    return {
      mirrors: this.store
        .rows<Mirror>("mirror", { limit: 100 })
        .flatMap(({ id, value }) =>
          !value.slackTs ? [{ id, proof: value.attemptDigest, since: value.started }] : [],
        ),
      matrix: (["matrix-pending", "matrix-parked"] as const).flatMap((scope) =>
        this.store
          .rows<{ digest: string; room: string }>("operation", { scope, limit: 100 })
          .map(({ id, value }) => ({ id, proof: value.digest, room: value.room })),
      ),
      retirements: this.store
        .rows("operation", { scope: "roster-pending", limit: 100 })
        .map(({ id, at }) => ({ id, proof: String(at) })),
      launches: this.store.storage
        .exec("SELECT id, value FROM relay_meta WHERE id LIKE 'launch-receipt:%' LIMIT 100")
        .toArray()
        .map((entry) => {
          const value = JSON.parse(String(entry.value)) as LaunchReceipt;
          return {
            id: String(entry.id),
            proof: value.eventId,
            thread: value.thread,
            overdue: this.now() - value.at >= launchWait,
          };
        }),
    };
  }

  async resolveEffect(input: RelayResolution, generation: number): Promise<boolean> {
    const fenced = () =>
      !this.runtime.enabled &&
      !this.processing &&
      !this.runtime.running.size &&
      this.runtime.generation === generation;
    if (!fenced()) return false;
    if (input.kind === "mirror") {
      const pending = this.store.get<Mirror>("mirror", input.id);
      if (!pending || pending.slackTs || pending.attemptDigest !== input.proof) return false;
      const [rosterId] = JSON.parse(input.id) as string[];
      const route = this.runtime.route(rosterId);
      if (!route || input.ts === route.thread.root) return false;
      if (input.ts)
        this.store.put(
          "mirror",
          input.id,
          { ...pending, slackTs: input.ts, digest: pending.attemptDigest, parked: false },
          rosterId,
        );
      else this.store.delete("mirror", input.id);
      return true;
    }
    if (input.kind === "matrix") {
      const scope = this.store.storage
        .exec("SELECT scope FROM operation WHERE id=?", input.id)
        .toArray()[0]?.scope;
      const record = this.store.get<{
        digest: string;
        room: string;
        generation: number;
        at: number;
        attempts: number;
      }>("operation", input.id);
      if (
        (scope !== "matrix-parked" && scope !== "matrix-pending") ||
        !record ||
        record.digest !== input.proof
      )
        return false;
      this.store.atomic(() => {
        this.store.put(
          "operation",
          input.id,
          {
            digest: record.digest,
            room: record.room,
            generation: record.generation,
            at: record.at,
            attempts: record.attempts,
            ...(input.eventId
              ? { state: "sent", eventId: input.eventId }
              : { state: "failed", error: "Operator verified absence of the original send" }),
          },
          input.eventId ? "matrix-sent" : "matrix-failed",
          record.at,
        );
        const budget = this.store.get("budget_send", input.id);
        if (input.eventId && budget)
          this.store.put("budget_send", input.id, budget, "sent", record.at);
        else this.store.delete("budget_send", input.id);
      });
      return true;
    }
    if (input.kind === "retire") {
      const pending = this.store
        .rows("operation", { scope: "roster-pending", limit: 100 })
        .find(({ id, at }) => id === input.id && String(at) === input.proof);
      if (!pending) return false;
      this.store.delete("operation", input.id);
      return true;
    }
    if (!input.id.startsWith("launch-receipt:")) return false;
    const launch = this.store.get<LaunchReceipt>("relay_meta", input.id);
    if (!launch || launch.eventId !== input.proof || this.now() - launch.at < launchWait)
      return false;
    const found = (await this.ports.roster.list()).some(
      (bot) => bot.name === taskName(launch.thread),
    );
    const claim = "launch:" + input.id.slice("launch-receipt:".length);
    if (
      found ||
      this.routes.find(launch.thread) ||
      !fenced() ||
      this.store.get("relay_meta", claim) !== launch.id
    )
      return false;
    this.store.atomic(() => {
      this.store.delete("relay_meta", claim);
      this.store.delete("relay_meta", input.id);
    });
    return true;
  }

  async repairRequest(input: Parameters<NonNullable<RelayPorts["box"]>["request"]>[0]) {
    await this.runtime.checkLive();
    if (!this.ports.box) throw new Error("Grok box repair is unavailable");
    const result = await this.ports.box.request(input);
    this.runtime.schedule("box", "", this.now());
    await this.runtime.arm();
    return result;
  }

  repairStatus() {
    return this.ports.box?.status() ?? null;
  }

  async heartbeat(input: Parameters<NonNullable<RelayPorts["box"]>["heartbeat"]>[0]) {
    await this.runtime.checkLive();
    if (!this.ports.box) throw new Error("Grok box repair is unavailable");
    await this.ports.box.heartbeat(input);
    this.runtime.schedule("box", "", this.now());
    await this.runtime.arm();
  }

  sendRepair(input: Parameters<RelayTools["repair"]>[0]) {
    return this.tools.repair(input);
  }

  async run(job: Job, deadline: number) {
    switch (job.kind) {
      case "roster":
        return this.routes.reconcile(job.generation);
      case "mirror":
        return this.routes.mirror(job.scope, job.generation, false, deadline);
      case "forward":
        return this.routes.forward(job.scope, job.generation, deadline);
      case "closing":
        return this.routes.closing(job.scope, job.generation);
      case "flush":
        return this.tools.flush(job.scope, job.generation, deadline);
      case "tool":
        return this.tools.run(job.scope, job.generation);
      case "wait":
        return this.tools.wait(job.scope);
      case "dirty":
        this.store.atomic(() => {
          this.store.delete("relay_meta", "firstDirty");
          for (const route of this.routes.all())
            this.runtime.schedule("mirror", route.rosterId, this.now());
        });
        return;
      case "cards": {
        const at = this.store.get<number>("relay_meta", "activeUntil") ?? 0;
        const result = await this.ports.approvals?.tick({ activeUntil: at });
        if (result)
          this.runtime.schedule(
            "cards",
            "",
            this.runtime.defer(result.hot || at > this.now() ? 4_000 : 20_000),
          );
        return;
      }
      case "box": {
        const result = await this.ports.box?.tick();
        if (result?.nextAt !== null && result?.nextAt !== undefined) {
          const delay = result.nextAt - this.now();
          this.runtime.schedule(
            "box",
            "",
            this.runtime.defer(Number.isFinite(delay) ? Math.max(1_000, delay) : 60_000),
          );
        }
        return;
      }
      case "prune":
        this.store.prune("budget_send", this.now() - 86_400_000);
        this.store.prune("budget_extension", this.now() - 86_400_000);
        this.store.trimPaperclipSent();
        this.runtime.schedule(
          "prune",
          "",
          this.runtime.defer(this.tools.expireToolResults() ? 100 : 86_400_000),
        );
        return;
    }
  }

  async alarm() {
    if (this.processing) return;
    this.processing = true;
    try {
      const deadline = this.now() + 20_000;
      // Recover a process loss between selecting a job and committing its next state.
      await this.runtime.arm();
      const due = this.store.rows<Job>("jobs", { through: this.now(), limit: 12 });
      for (const row of due) {
        if (!this.runtime.enabled || this.now() >= deadline) break;
        if (this.store.deadline("jobs", row.id) !== row.at) continue;
        const job = row.value;
        if (job.generation !== this.runtime.generation) {
          this.store.delete("jobs", row.id);
          continue;
        }
        const retry =
          job.kind === "closing"
            ? 120_000
            : job.kind === "tool" || job.kind === "wait"
              ? 3_000
              : 15_000;
        const recoveryId = "running:" + JSON.stringify([job.kind, job.scope]);
        this.store.atomic(() => {
          this.store.delete("jobs", row.id);
          this.store.put("jobs", recoveryId, job, row.scope, this.runtime.defer(retry));
        });
        await this.runtime.arm();
        try {
          if (!(await this.runtime.live(job.generation))) continue;
          await this.run(job, deadline);
          this.store.delete("jobs", recoveryId);
        } catch {
          this.runtime.report("grok-job-retry", { kind: job.kind });
          if (job.kind === "mirror" && this.runtime.route(job.scope)?.problem !== "journal-gap") {
            this.runtime.updateRoute(job.scope, { problem: "mirror-pending" });
          }
          if (job.kind === "forward" && !this.runtime.route(job.scope)?.forwardProblem) {
            this.runtime.updateRoute(job.scope, { forwardProblem: "forward-pending" });
          }
        }
      }
    } finally {
      this.processing = false;
      await this.runtime.arm();
    }
  }

  async watchdog() {
    if (!this.processing && !this.runtime.running.size)
      this.store.expirePayloads(this.now() - beeperDataRetention.journalMs);
    await this.runtime.arm();
  }
}
