import {
  boundedRetryAt,
  type JsonObject,
  type SlackThread,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { BridgeFailure, InboxBackend, matchReceipt, Refusal } from "#backend";
import { hash, hourMs, prefix } from "#policy";
import { RelayStore, type RelayStorage } from "#store";
import type { RelayPorts } from "#ports";

export type JobKind =
  | "roster"
  | "dirty"
  | "mirror"
  | "forward"
  | "closing"
  | "flush"
  | "tool"
  | "wait"
  | "cards"
  | "box"
  | "prune";
export interface Job {
  kind: JobKind;
  scope: string;
  generation: number;
}

interface MatrixIntent {
  state: "pending" | "sent" | "failed" | "parked";
  generation: number;
  room: string;
  digest: string;
  eventId?: string;
  error?: string;
  at: number;
  attempts: number;
}

export interface Route {
  rosterId: string;
  name: string;
  roomId: string;
  thread: SlackThread;
  fromMs: number;
  beeperCursor: number;
  slackCursor: string;
  closing: boolean;
  kept?: string;
  problem?: string;
  forwardProblem?: string;
  lastSlackHint?: string;
}

export class RelayRuntime {
  readonly ports: RelayPorts;
  readonly store: RelayStore;
  readonly backend: InboxBackend;
  // Coalesces work in one incarnation. SQLite reservations remain authoritative after eviction.
  readonly running = new Set<string>();
  private arming = Promise.resolve();

  constructor(storage: RelayStorage, ports: RelayPorts) {
    this.ports = ports;
    this.store = new RelayStore(storage);
    this.backend = new InboxBackend(ports.inbox);
  }

  now() {
    return this.ports.clock.now();
  }

  get enabled() {
    return this.ports.enabled && this.store.get<boolean>("relay_meta", "enabled") === true;
  }

  get generation() {
    return this.store.get<number>("relay_meta", "generation") ?? -1;
  }

  async live(generation = this.generation): Promise<boolean> {
    if (!this.enabled || generation !== this.generation) return false;
    const mode = await this.ports.inbox.mode();
    return (
      this.enabled &&
      generation === this.generation &&
      mode.mode === "live" &&
      mode.generation === generation
    );
  }

  async checkLive(generation = this.generation) {
    if (!(await this.live(generation)))
      throw new Refusal("slack22grokbot is unavailable on this Beeper inbox");
  }

  schedule(kind: JobKind, scope: string, at: number, replace = false) {
    const id = JSON.stringify([kind, scope]);
    const generation = this.generation;
    if (replace) {
      this.store.put("jobs", id, { kind, scope, generation }, kind, at);
      return;
    }
    this.store.storage.exec(
      "INSERT INTO jobs VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at=MIN(jobs.at, excluded.at), value=excluded.value",
      id,
      kind,
      at,
      JSON.stringify({ kind, scope, generation }),
    );
  }

  defer(ms: number): number {
    return boundedRetryAt({ now: this.now(), fallbackMs: ms, maxMs: 86_400_000 });
  }

  async arm() {
    const next = this.arming
      .catch(() => {})
      .then(async () => {
        const [first] = this.store.rows<Job>("jobs", { limit: 1 });
        if (this.enabled && first) await this.store.storage.setAlarm(first.at);
        else await this.store.storage.deleteAlarm();
      });
    this.arming = next;
    await next;
  }

  report(reason: string, context?: JsonObject) {
    this.ports.report?.(reason, context);
  }

  route(id: string) {
    return this.store.get<Route>("route", id);
  }

  saveRoute(route: Route) {
    this.store.put("route", route.rosterId, route, route.roomId);
  }

  updateRoute(id: string, patch: Partial<Route>) {
    const route = this.route(id);
    if (route) this.saveRoute({ ...route, ...patch });
  }

  async lease(at: number, dueForCards: boolean, generation = this.generation) {
    if (at <= this.now()) return;
    if (!(await this.live(generation))) return;
    const activeUntil = Math.max(at, this.store.get<number>("relay_meta", "activeUntil") ?? 0);
    this.store.put("relay_meta", "activeUntil", activeUntil);
    if (dueForCards && this.ports.approvals) this.schedule("cards", "", this.now());
    await this.ports.inbox.requestSync({ reason: "grok", activeUntil });
  }

  budget() {
    const cutoff = this.now() - hourMs;
    const [row] = this.store.storage
      .exec(
        "SELECT sum(scope='sent') AS sent, sum(scope IN ('pending','parked')) AS reserved, sum(CASE WHEN json_extract(value, '$.urgentOver') THEN 1 ELSE 0 END) AS urgent, min(at) AS first FROM budget_send WHERE at > ? AND scope != 'failed'",
        cutoff,
      )
      .toArray();
    const extensions = this.store.storage
      .exec("SELECT count(*) AS n FROM budget_extension WHERE at > ?", cutoff)
      .toArray()[0];
    const used = Number(row.sent);
    const limit = 25 + 25 * Number(extensions.n);
    const reserved = Number(row.reserved);
    return {
      used,
      limit,
      reserved,
      urgentOver: Number(row.urgent),
      remaining: Math.max(0, limit - used - reserved),
      resetsInMinutes: row.first === null ? 0 : Math.ceil((Number(row.first) - cutoff) / 60_000),
    };
  }

  authorize(approvalId: string, words: string) {
    if (!words) return;
    const quote = words.trim();
    if (quote.length < 8)
      throw new Refusal("leon_approved_more must quote Leon's own words approving more messages");
    const now = this.now();
    if (this.budget().remaining > 0 || this.store.get("budget_extension", approvalId)) return;
    // Identical RPC retries never turn one authorization into another extension.
    this.store.put("budget_extension", approvalId, { quote: prefix(quote, 500) }, "", now);
  }

  async matrix(input: {
    key: string;
    room: string;
    text: string;
    generation: number;
    urgent?: boolean;
    budgeted: boolean;
    fresh: (reconciling: boolean) => Promise<void>;
    onReceipt?: (eventId: string) => void;
  }): Promise<string> {
    const id = "matrix:" + input.key;
    const digest = await hash(input.text);
    const existing = this.store.get<MatrixIntent>("operation", id);
    if (existing) {
      if (
        existing.room !== input.room ||
        existing.generation !== input.generation ||
        existing.digest !== digest
      )
        throw new Refusal("Grok send intent no longer matches this room or generation");
      if (existing.state === "sent" && existing.eventId) {
        this.store.atomic(() => input.onReceipt?.(existing.eventId!));
        return existing.eventId;
      }
      if (existing.state === "failed" || existing.state === "parked")
        throw new Refusal(existing.error);
      if (this.now() - existing.at >= 29 * 60_000 || existing.attempts >= 8) {
        this.store.atomic(() => {
          const error = "Grok send receipt is unresolved. Reconcile it before sending again.";
          this.store.put(
            "operation",
            id,
            { ...existing, text: undefined, state: "parked", error },
            "matrix-parked",
            existing.at,
          );
          const reservation = this.store.get("budget_send", id);
          if (reservation) this.store.put("budget_send", id, reservation, "parked", existing.at);
        });
        throw new Refusal("Grok send receipt is unresolved. Reconcile it before sending again.");
      }
    }
    const roomLock = "room:" + input.room;
    if (this.running.has(roomLock))
      throw new Error("Grok room has a send or retirement in progress");
    this.running.add(id);
    this.running.add(roomLock);
    const send = {
      roomId: input.room,
      text: input.text,
      idempotencyKey: input.key,
      expectedGeneration: input.generation,
    };
    const recordReceipt = (eventId: string) => {
      const now = this.now();
      this.store.atomic(() => {
        this.store.put(
          "operation",
          id,
          {
            state: "sent",
            generation: input.generation,
            room: input.room,
            digest,
            eventId,
            at: now,
            attempts: 0,
          } satisfies MatrixIntent,
          "matrix-sent",
          now,
        );
        const budget = this.store.get("budget_send", id);
        if (budget) this.store.put("budget_send", id, budget, "sent", now);
        if (input.budgeted) {
          this.store.put(
            "paperclip_sent",
            JSON.stringify([input.room, eventId]),
            true,
            input.room,
            now,
          );
          this.store.trimPaperclipSent();
        }
        input.onReceipt?.(eventId);
      });
      return eventId;
    };
    try {
      try {
        await input.fresh(Boolean(existing));
      } catch (error) {
        const receipt = existing ? await this.ports.sender.grokSendReceipt?.(send) : null;
        if (receipt) return recordReceipt(matchReceipt(receipt, input.room));
        throw error;
      }
      await this.checkLive(input.generation);
      const now = this.now();
      this.store.atomic(() => {
        const budget = this.budget();
        const urgentOver = Boolean(input.urgent && budget.remaining <= 0);
        if (!existing && input.budgeted) {
          if (budget.remaining <= 0 && (!urgentOver || budget.urgentOver >= 5))
            throw new Refusal("the hourly Grok budget is used up");
          this.store.put("budget_send", id, { urgentOver }, "pending", now);
        }
        this.store.put(
          "operation",
          id,
          {
            state: "pending",
            generation: input.generation,
            room: input.room,
            digest,
            at: existing?.at ?? now,
            attempts: (existing?.attempts ?? 0) + 1,
          } satisfies MatrixIntent,
          "matrix-pending",
          existing?.at ?? now,
        );
      });
      try {
        await this.ports.reserveSend?.(send);
        const eventId = matchReceipt(await this.ports.sender.sendGrok(send), input.room);
        return recordReceipt(eventId);
      } catch (error) {
        if (error instanceof BridgeFailure) {
          this.store.atomic(() => {
            this.store.put(
              "operation",
              id,
              {
                state: "failed",
                generation: input.generation,
                room: input.room,
                digest,
                error: error.message,
                at: now,
                attempts: 0,
              } satisfies MatrixIntent,
              "matrix-failed",
              now,
            );
            this.store.delete("budget_send", id);
          });
        }
        throw error;
      }
    } finally {
      this.running.delete(id);
      this.running.delete(roomLock);
    }
  }
}
