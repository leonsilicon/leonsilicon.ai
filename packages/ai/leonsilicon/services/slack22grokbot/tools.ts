import type {
  GrokMessage,
  GrokTool,
  GrokToolOutput,
  SlackThread,
  ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { beeperDataRetention } from "@-/ai.leonsilicon.services.beeper-contracts";
import { BridgeFailure, journalMessage, Refusal, type Bot } from "#backend";
import {
  busy,
  compose,
  guardBot,
  hash,
  hotLease,
  iso,
  maxQueueAge,
  maxText,
  ordered,
  parseThread,
  prefix,
  taskName,
  identifier,
  type ChatMessage,
  type QueueItem,
} from "#policy";
import type { RelayRoutes } from "#routes";
import type { Stored } from "#store";
import type { RelayRuntime, Route } from "#runtime";

type Value = GrokToolOutput[GrokTool];
type ToolReply =
  | { ok: true; value: Value }
  | { ok: false; error: { code: string; message: string } };
export type ToolSnapshot = { pending: true } | ToolReply;
interface SendArgs {
  bot: string;
  text: string;
  wait: number;
  urgent: boolean;
  justification: string;
  approval: string;
  thread: SlackThread;
}
interface Plan {
  target: Bot;
  asked: string;
  item: QueueItem;
  routeId?: string;
  baseline: string | null;
  cursor: number;
  sentAt: number;
  key: string;
  text: string;
  upkeep?: string;
}
interface ToolIntent {
  fingerprint: string;
  generation: number;
  attempts: number;
  args?: SendArgs | SlackThread;
  name: "grok_bot_send" | "grok_task_complete";
  plan?: Plan;
  reply?: ReplyWindow;
  result?: ToolReply;
  started: number;
}
interface ReplyWindow {
  target: Bot;
  asked: string;
  thread: SlackThread;
  baseline: string | null;
  cursor: number;
  expires: number;
  quietUntil: number;
  sentAt: number;
  seconds: number;
  eventId: string;
  messages: ChatMessage[];
}
interface PendingItem extends QueueItem {
  generation: number;
  bot: Bot;
  holdUntil?: number;
}

const queuedNote =
  "Queued: it will go out merged with any other queued messages as one message when the bot finishes its current reply. Read replies later with grok_bot_read. Do not resend.";
const completionNote =
  "The task bot stays until its issue is Done and the issue's Slack channel is archived, then it is deleted without another call. Until then, follow-ups in this Slack thread still reach it.";
const cursorPattern = /^\d{13,}:[^\n\r\u2028\u2029]+$/;

export const toolError = (message: string, code = "slack22grokbot_error"): ToolResult<never> => ({
  ok: false,
  error: { code, message },
});
const ok = <T>(value: T): ToolResult<T> => ({ ok: true, value });
const asText = (value: unknown) => (typeof value === "string" ? value : "");
const asNumber = (value: unknown) =>
  value === null || ["boolean", "string", "number"].includes(typeof value) ? Number(value) : NaN;

export class RelayTools {
  readonly runtime: RelayRuntime;
  readonly routes: RelayRoutes;

  constructor(runtime: RelayRuntime, routes: RelayRoutes) {
    this.runtime = runtime;
    this.routes = routes;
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

  async bots() {
    const bots = (await this.routes.availableBots()).map((bot) => {
      const queued = this.store.count("outbox", bot.chatID);
      return { ...bot, ...(queued ? { queued } : {}) };
    });
    return ok({ ok: true, bots } satisfies GrokToolOutput["grok_bots"]);
  }

  shape(messages: ChatMessage[], bot: Bot): GrokMessage[] {
    return messages.map((message) => ({
      from: message.isSender
        ? this.store.get("paperclip_sent", JSON.stringify([bot.chatID, message.id]))
          ? "Paperclip (as Leon)"
          : "Leon"
        : bot.name,
      text: message.text,
      timestamp: message.timestamp,
      sortKey: message.sortKey,
      ...(message.type ? { type: message.type } : {}),
    }));
  }

  async read(args: Record<string, unknown>) {
    const bot = await this.routes.resolve(asText(args.bot));
    const limit = args.limit === undefined ? 10 : asNumber(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 30)
      throw new Refusal("limit must be 1-30");
    const after = args.after === undefined || args.after === null ? undefined : asText(args.after);
    if (after !== undefined && !cursorPattern.test(after))
      throw new Refusal("after must be a cursor returned by grok_bot_send or grok_bot_read");
    const messages = this.shape(await this.runtime.backend.read(bot.chatID, limit, after), bot);
    const queued = this.store
      .rows<PendingItem>("outbox", { scope: bot.chatID, limit: 100 })
      .map(({ value }) => ({
        preview: prefix(value.text, 160),
        ageSeconds: Math.round((this.now() - Date.parse(value.at)) / 1_000),
      }));
    return ok({
      ok: true,
      bot: bot.name,
      messages,
      cursor: messages.at(-1)?.sortKey ?? after ?? null,
      ...(queued.length
        ? { queued, queuedNote: "Queued messages go out together when the bot finishes." }
        : {}),
    } satisfies GrokToolOutput["grok_bot_read"]);
  }

  args(name: ToolIntent["name"], args: Record<string, unknown>): SendArgs | SlackThread {
    if (name === "grok_task_complete")
      return parseThread(this.ports.team, args.slack_channel, args.slack_thread_ts);
    const text = asText(args.text);
    if (!text.trim()) throw new Refusal("text is required");
    if (text.length > maxText) throw new Refusal("text must be under 8000 characters");
    const wait = args.wait_seconds === undefined ? 90 : asNumber(args.wait_seconds);
    if (!Number.isFinite(wait) || wait < 0 || wait > 150)
      throw new Refusal("wait_seconds must be 0-150");
    const thread = parseThread(this.ports.team, args.slack_channel, args.slack_thread_ts);
    return {
      thread,
      text: text.trim(),
      wait,
      bot: asText(args.bot),
      urgent: args.urgent === true,
      justification: asText(args.needs_bot_because),
      approval: asText(args.leon_approved_more),
    };
  }

  async start(name: GrokTool, args: Record<string, unknown>, key?: string): Promise<ToolSnapshot> {
    try {
      if (name === "grok_bots" || name === "grok_bot_read")
        await this.runtime.checkLive(this.runtime.generation);
      if (name === "grok_bots") return await this.bots();
      if (name === "grok_bot_read") return await this.read(args);
      if (name !== "grok_bot_send" && name !== "grok_task_complete")
        throw new Refusal("Unknown tool " + name);
      const parsed = this.args(name, args);
      if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
        throw new Refusal("A stable Idempotency-Key header is required");
      const [id, fingerprint] = await Promise.all([
        this.id(key),
        hash(JSON.stringify([name, parsed])),
      ]);
      const previous = this.store.get<ToolIntent>("operation", id);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new Refusal("Idempotency-Key already names a different Grok tool call");
        await this.runtime.arm();
        return previous.result ?? { pending: true };
      }
      const generation = this.runtime.generation;
      await this.runtime.checkLive(generation);
      // The mode RPC yielded. Another caller may already have reserved the same key.
      const concurrent = this.store.get<ToolIntent>("operation", id);
      if (concurrent) {
        if (concurrent.fingerprint !== fingerprint)
          throw new Refusal("Idempotency-Key already names a different Grok tool call");
        await this.runtime.arm();
        return concurrent.result ?? { pending: true };
      }
      const started = this.now();
      this.store.atomic(() => {
        this.store.put(
          "operation",
          id,
          {
            name,
            args: parsed,
            fingerprint,
            generation,
            started,
            attempts: 0,
          } satisfies ToolIntent,
          "tool-pending",
          started,
        );
        this.runtime.schedule("tool", id, started);
      });
      await this.runtime.arm();
      return { pending: true };
    } catch (error) {
      if (error instanceof Refusal) return toolError(error.message);
      // A rejected alarm registration can be retried with the same intent key.
      throw error;
    }
  }

  id(key: string) {
    return hash(key).then((digest) => "tool:" + digest);
  }

  async snapshot(key: string): Promise<ToolSnapshot> {
    const op = this.store.get<ToolIntent>("operation", await this.id(key));
    return op?.result ?? (op ? { pending: true } : toolError("Unknown Grok tool operation"));
  }

  answer(target: Bot, asked: string, thread: SlackThread) {
    return {
      ok: true as const,
      bot: target.name,
      slack_identifier: identifier(thread),
      task_bot: taskName(thread),
      ...(target.name !== asked ? { redirected_from: asked } : {}),
    };
  }

  finish(id: string, op: ToolIntent, result: ToolReply) {
    this.store.put(
      "operation",
      id,
      { ...op, args: undefined, plan: undefined, reply: undefined, result },
      "tool-done",
      this.now(),
    );
  }

  expireToolResults() {
    const through = this.now() - beeperDataRetention.journalMs;
    const expired = this.store.rows<ToolIntent>("operation", {
      scope: "tool-done",
      through,
      limit: 25,
    });
    this.store.atomic(() => {
      for (const row of expired) {
        this.store.put(
          "operation",
          row.id,
          {
            fingerprint: row.value.fingerprint,
            generation: row.value.generation,
            name: row.value.name,
            started: row.value.started,
            attempts: row.value.attempts,
            result: toolError(
              "The cached Grok result has expired. Read the task before sending again.",
            ),
          },
          "tool-expired",
          row.at,
        );
      }
    });
    return expired.length === 25;
  }

  budgetError() {
    const budget = this.runtime.budget();
    return (
      `Hourly budget reached: ${budget.used} of ${budget.limit} relayed Grok bot messages in the last hour (frees up in about ${budget.resetsInMinutes} min). ` +
      "Grok usage is limited, so Leon wants to be asked before more go out. Ask Leon in Slack (his DM or the task thread) whether to keep going, " +
      "Do not retry until he answers. " +
      "If he says yes, call grok_bot_send again with leon_approved_more set to his exact words; that allows 25 more this hour."
    );
  }

  async checkBrowserApproval(thread: SlackThread, text: string) {
    const policy = this.ports.browserApprovals;
    if (
      policy &&
      !policy.has(await hash(JSON.stringify([thread.team, thread.channel, thread.root, text])))
    )
      throw new Refusal("This browser assignment needs Leon's explicit approval before launch");
  }

  async plan(id: string, op: ToolIntent, args: SendArgs): Promise<Plan | undefined> {
    const { thread, page } = await this.routes.root(args.thread);
    if (page.archived) throw new Refusal("The task's Slack channel is archived");
    const asked = await this.routes.resolve(args.bot);
    guardBot(asked.name, args.justification);
    const route = await this.routes.match(thread, page, op.generation, true);
    if (
      (!route && asked.name.startsWith("Task slack:")) ||
      (asked.name.startsWith("Task slack:") && asked.name !== taskName(thread))
    ) {
      throw new Refusal("This Grok task bot belongs to a different Slack thread");
    }
    if (!route) await this.checkBrowserApproval(thread, args.text);
    if (!route && asked.name !== "Grok Bot")
      throw new Refusal("New browser assignments must launch through the primary Grok Bot");
    const target = route ? { name: route.name, chatID: route.roomId, lastActivity: null } : asked;
    await this.runtime.lease(this.runtime.defer(hotLease), false, op.generation);
    const { messages, windowed } = await this.runtime.backend.recent(target.chatID, this.now());
    const baseline = messages.at(-1)?.sortKey ?? null;
    const state = busy(messages, this.now(), windowed);
    const cursor = (await this.ports.inbox.journalHead()).head;
    await this.runtime.checkLive(op.generation);
    const at = this.nextQueueTime(target.chatID);
    const item: QueueItem = { thread, text: args.text, at: iso(at), followUp: Boolean(route) };
    this.runtime.authorize(id, args.approval);
    const budget = this.runtime.budget();
    if (budget.remaining <= 0 && !(args.urgent && budget.urgentOver < 5))
      throw new Refusal(this.budgetError());
    const pending = this.store.count("outbox", target.chatID);
    const claimed = !route && this.store.get<string>("relay_meta", "launch:" + identifier(thread));
    if (
      claimed ||
      (!args.urgent && (state.busy || pending || this.runtime.running.has("room:" + target.chatID)))
    ) {
      if (pending >= 100) throw new Refusal("The Grok bot queue is full");
      this.store.atomic(() => {
        this.store.put(
          "outbox",
          id,
          { ...item, bot: target, generation: op.generation },
          target.chatID,
          at,
        );
        this.runtime.schedule("flush", target.chatID, this.runtime.defer(10_000));
        this.finish(
          id,
          op,
          ok({
            ...this.answer(target, asked.name, thread),
            queued: true,
            position: pending + 1,
            reason: claimed
              ? "the task bot is still being created"
              : pending
                ? pending + " earlier message(s) are already queued for this bot"
                : state.busy
                  ? state.reason
                  : "an earlier message is in flight",
            cursor: baseline,
            note: queuedNote,
          }),
        );
      });
      return undefined;
    }
    const key = "send-" + id.slice(5, 45);
    const text = compose([item], true);
    const upkeep = await this.reserveUpkeep(key, item.followUp);
    const plan = {
      target,
      asked: asked.name,
      item,
      baseline,
      cursor,
      sentAt: this.now(),
      key,
      text,
      routeId: route?.rosterId,
      upkeep,
    };
    await this.runtime.checkLive(op.generation);
    this.store.atomic(() => {
      this.claim(item, id);
      this.store.put("operation", id, { ...op, plan }, "tool-pending", op.started);
    });
    return plan;
  }

  nextQueueTime(room: string) {
    const id = "queue-time:" + room;
    const at = Math.max(this.now(), (this.store.get<number>("relay_meta", id) ?? -1) + 1);
    this.store.put("relay_meta", id, at);
    return at;
  }

  claim(item: QueueItem, id: string) {
    if (item.followUp) return;
    const slot = "launch:" + identifier(item.thread);
    const claimed = this.store.get<string>("relay_meta", slot);
    if (claimed && claimed !== id)
      throw new Refusal("A Grok task bot is already being created for this Slack thread");
    this.store.put("relay_meta", slot, id, "", this.now());
  }

  releaseClaim(item: QueueItem, id: string) {
    if (item.followUp) return;
    const slot = "launch:" + identifier(item.thread);
    if (this.store.get<string>("relay_meta", slot) === id) {
      this.store.delete("relay_meta", slot);
      this.store.delete("relay_meta", "launch-receipt:" + identifier(item.thread));
    }
  }

  private markLaunchReceipt(item: QueueItem, id: string, eventId: string) {
    if (item.followUp) return;
    const key = identifier(item.thread);
    if (this.store.get<string>("relay_meta", "launch:" + key) === id)
      this.store.put("relay_meta", "launch-receipt:" + key, {
        id,
        eventId,
        thread: item.thread,
        at: this.now(),
      });
  }

  async fresh(
    item: QueueItem,
    room: Bot,
    routeId: string | undefined,
    generation: number,
    reconciling: boolean,
  ) {
    const { thread, page } = await this.routes.root(item.thread);
    if (page.archived) throw new Refusal("The task's Slack channel is archived");
    if (routeId) {
      const route = this.runtime.route(routeId);
      if (!route || route.roomId !== room.chatID)
        throw new Refusal("The Grok task route has changed");
      await this.routes.fresh(route, generation);
      return;
    }
    if (!reconciling) await this.checkBrowserApproval(thread, item.text);
    const existing = reconciling ? undefined : await this.routes.match(thread, page, generation);
    if (existing)
      throw new Refusal("The task bot appeared before the initial send. Use its existing route.");
    const rooms = await this.ports.inbox.rooms([room.chatID]);
    if (
      room.name !== "Grok Bot" ||
      !rooms.some(
        (row) =>
          row.roomId === room.chatID &&
          row.name === room.name &&
          row.network === "grok" &&
          row.isDirect,
      )
    )
      throw new Refusal("The Grok parent bot's room changed");
  }

  private async reserveUpkeep(key: string, followUp: boolean) {
    if (followUp) return undefined;
    return (await this.ports.box?.reserveUpkeep?.(key)) ?? undefined;
  }

  private async withUpkeep(text: string, reference?: string) {
    if (!reference) return text;
    const block = await this.ports.box?.renderUpkeep?.(reference);
    if (!block) throw new Error("The original Grok upkeep grant is unavailable");
    const result = block + "\n\n" + text;
    if (result.length > 20_000)
      throw new Refusal("Grok launch and upkeep exceed the Matrix message limit");
    return result;
  }

  async send(id: string, op: ToolIntent, args: SendArgs) {
    const plan = op.plan ?? (await this.plan(id, op, args));
    if (!plan) return;
    const generation = op.generation;
    await this.runtime.matrix({
      key: plan.key,
      room: plan.target.chatID,
      text: await this.withUpkeep(plan.text, plan.upkeep),
      generation,
      urgent: args.urgent,
      budgeted: true,
      fresh: (reconciling) =>
        this.fresh(plan.item, plan.target, plan.routeId, generation, reconciling),
      onReceipt: (eventId) => {
        this.markLaunchReceipt(plan.item, id, eventId);
        const reply: ReplyWindow = {
          target: plan.target,
          thread: plan.item.thread,
          asked: plan.asked,
          sentAt: plan.sentAt,
          baseline: plan.baseline,
          cursor: plan.cursor,
          eventId,
          expires: this.now() + Math.ceil(args.wait * 1000),
          quietUntil: Number.MAX_SAFE_INTEGER,
          seconds: args.wait,
          messages: [],
        };
        if (!args.wait) this.finishReply(id, op, reply);
        else {
          this.store.put(
            "operation",
            id,
            { ...op, args: undefined, plan: undefined, reply },
            "tool-wait",
            op.started,
          );
          this.runtime.schedule("wait", id, this.now());
        }
        if (this.ports.approvals) this.runtime.schedule("cards", "", this.now());
      },
    });
  }

  finishReply(id: string, op: ToolIntent, wait: ReplyWindow, readError?: string) {
    const replies = this.shape(ordered(wait.messages), wait.target);
    const budget = this.runtime.budget();
    this.finish(
      id,
      op,
      ok({
        ...this.answer(wait.target, wait.asked, wait.thread),
        sent: { messageID: wait.eventId, sentAs: "Leon", label: null },
        ...(wait.target.name === "Grok Bot"
          ? {
              launch_accepted: true,
              task_bot_verified: Boolean(this.routes.find(wait.thread)),
            }
          : {}),
        budget: { used: budget.used, limit: budget.limit },
        replies,
        cursor: replies.at(-1)?.sortKey ?? wait.baseline,
        note:
          readError ??
          (replies.length
            ? "The bot may still send more. Call grok_bot_read with this cursor to check later."
            : `No reply within ${wait.seconds}s. Grok bots often take minutes; call grok_bot_read with this cursor later. Do not resend.`),
      }),
    );
  }

  async wait(id: string) {
    const op = this.store.get<ToolIntent>("operation", id);
    const wait = op?.reply;
    if (!op || !wait || op.result) return;
    const end = Math.min(wait.expires, wait.quietUntil);
    let page;
    try {
      page = await this.ports.inbox.changes({
        roomId: wait.target.chatID,
        after: wait.cursor,
        limit: 25,
      });
    } catch (error) {
      if (this.now() < end) throw error;
      this.finishReply(
        id,
        op,
        wait,
        "Grok reply history was unavailable at the end of the wait. Read the bot directly before sending again.",
      );
      return;
    }
    if ((page.roomFloor ?? Math.max(0, page.floor - 1)) > wait.cursor) {
      this.finishReply(
        id,
        op,
        wait,
        "Grok reply journal coverage was lost. Read the bot directly before sending again.",
      );
      return;
    }
    const seen = new Map(wait.messages.map((entry) => [entry.id, entry]));
    let heard = false;
    for (const row of page.entries) {
      if (row.roomId !== wait.target.chatID || row.rev <= wait.cursor)
        throw new Error("Mismatched Grok reply journal");
      if (row.isMe || row.ts < wait.sentAt - 60_000 || row.receivedAt > end) continue;
      if (row.redacted) seen.delete(row.eventId);
      else seen.set(row.eventId, { ...journalMessage(row), text: prefix(row.text, 30_000) });
      heard = true;
    }
    const messages = ordered([...seen.values()]).slice(-50);
    const quietUntil = heard ? this.now() + 20_000 : wait.quietUntil;
    const next = Math.min(wait.expires, quietUntil);
    const updated = {
      ...wait,
      messages,
      cursor: Math.max(
        wait.cursor,
        page.scannedThrough ?? page.cursor,
        page.entries.at(-1)?.rev ?? 0,
      ),
      quietUntil,
    };
    if (this.now() >= next && !page.more) {
      this.finishReply(id, op, updated);
      return;
    }
    if (page.more && updated.cursor <= wait.cursor)
      throw new Error("Grok reply journal made no progress");
    this.store.atomic(() => {
      this.store.put("operation", id, { ...op, reply: updated }, "tool-wait", op.started);
      this.runtime.schedule(
        "wait",
        id,
        page.more ? this.runtime.defer(100) : Math.min(next, this.runtime.defer(3_000)),
      );
    });
  }

  async complete(id: string, op: ToolIntent, input: SlackThread) {
    const { thread, page } = await this.routes.root(input);
    const existing = this.routes.find(thread);
    let route: Route | undefined;
    if (existing) route = existing;
    else route = await this.routes.match(thread, page, op.generation, true);
    if (!route) {
      this.finish(id, op, ok({ ok: true, already_closed: true }));
      return;
    }
    this.runtime.updateRoute(route.rosterId, { closing: true });
    this.runtime.schedule("closing", route.rosterId, this.runtime.defer(120_000));
    await this.routes.closing(route.rosterId, op.generation);
    const current = this.runtime.route(route.rosterId);
    if (!current) {
      this.finish(id, op, ok({ ok: true, deleted: route.name }));
      return;
    }
    if (!page.archived) await this.routes.mirror(route.rosterId, op.generation);
    this.finish(
      id,
      op,
      ok({
        ok: true,
        deleted: false,
        task_bot: route.name,
        kept: current.kept ?? "its final work is still in progress",
        note: completionNote,
      }),
    );
  }

  async run(id: string, generation: number) {
    const op = this.store.get<ToolIntent>("operation", id);
    if (!op || !op.args || op.result || op.generation !== generation) return;
    const attempt = { ...op, attempts: op.attempts + 1 };
    this.store.put("operation", id, attempt, "tool-pending", op.started);
    try {
      if ("thread" in op.args) await this.send(id, attempt, op.args);
      else await this.complete(id, attempt, op.args);
    } catch (error) {
      const saved = this.store.get<ToolIntent>("operation", id) ?? attempt;
      if (
        saved.plan &&
        (error instanceof BridgeFailure ||
          (error instanceof Refusal && !this.store.get("operation", "matrix:" + saved.plan.key)))
      ) {
        this.releaseClaim(saved.plan.item, id);
      }
      if (error instanceof Refusal || attempt.attempts >= 8) {
        const matrix =
          saved.plan && this.store.get<{ state: string }>("operation", "matrix:" + saved.plan.key);
        const unknown =
          !(error instanceof BridgeFailure) &&
          (matrix?.state === "pending" ||
            matrix?.state === "parked" ||
            !(error instanceof Refusal));
        this.finish(
          id,
          saved,
          toolError(
            !unknown && error instanceof Refusal
              ? error.message
              : "Grok tool result is unresolved. Reconcile it before sending again.",
            unknown ? "unknown" : undefined,
          ),
        );
        return;
      }
      throw error;
    }
  }

  async flush(room: string, generation: number, deadline: number) {
    const queue = this.store.rows<PendingItem>("outbox", { scope: room, limit: 100 });
    const threads = new Set<string>();
    const first = queue.find(({ id, value }) => {
      const thread = identifier(value.thread);
      if (value.generation !== generation || threads.has(thread)) return false;
      threads.add(thread);
      return (
        (value.holdUntil ?? 0) <= this.now() &&
        (value.followUp ||
          this.store.get("operation", "batch:" + id) ||
          !this.store.get("relay_meta", "launch:" + thread) ||
          this.routes.find(value.thread))
      );
    });
    if (!first && queue.length) this.runtime.schedule("flush", room, this.runtime.defer(10_000));
    if (!first || first.value.generation !== generation) return;
    if (this.store.get("retired", room)) {
      this.store.delete("outbox", first.id);
      this.runtime.schedule("flush", room, this.runtime.defer(100));
      return;
    }
    const { bot } = first.value;

    if (!this.runtime.budget().remaining && !this.store.get("operation", "batch:" + first.id)) {
      this.runtime.schedule("flush", room, this.runtime.defer(10_000));
      return;
    }
    const batchId = "batch:" + first.id;
    let saved = this.store.get<{
      ids: string[];
      key: string;
      text: string;
      generation: number;
      routeId?: string;
      upkeep?: string;
    }>("operation", batchId);
    if (!saved) {
      const threadId = identifier(first.value.thread);
      let root: Awaited<ReturnType<RelayRoutes["root"]>>;
      try {
        root = await this.routes.root(first.value.thread);
      } catch (error) {
        if (error instanceof Refusal) this.quarantine(room, [first.id], error.message);
        else {
          this.store.put(
            "outbox",
            first.id,
            {
              ...first.value,
              holdUntil: this.runtime.defer(15_000),
            },
            room,
            first.at,
          );
          this.runtime.schedule("flush", room, this.runtime.defer(100));
        }
        return;
      }
      if (root.page.archived) {
        this.quarantine(
          room,
          queue.filter(({ value }) => identifier(value.thread) === threadId).map(({ id }) => id),
          "the Slack channel is archived",
        );
        return;
      }
      if (this.now() >= deadline)
        return this.runtime.schedule("flush", room, this.runtime.defer(100));
      const route = await this.routes.match(root.thread, root.page, generation);
      const candidates = queue
        .filter(
          ({ value }) => value.generation === generation && identifier(value.thread) === threadId,
        )
        .slice(0, 25);
      if (route && route.roomId !== room && !first.value.followUp) {
        this.store.atomic(() => {
          for (const row of candidates) {
            this.store.put(
              "outbox",
              row.id,
              {
                ...row.value,
                bot: { name: route.name, chatID: route.roomId, lastActivity: null },
                followUp: true,
              },
              route.roomId,
              row.at,
            );
          }
          this.runtime.schedule("flush", route.roomId, this.runtime.defer(100));
          this.runtime.schedule("flush", room, this.runtime.defer(100));
        });
        return;
      }
      const items: Stored<PendingItem>[] = [];
      for (const row of candidates) {
        if (
          items.length &&
          compose([...items.map(({ value }) => value), row.value]).length > maxText
        )
          break;
        items.push(row);
      }
      const routeId = route?.rosterId;
      if (this.now() >= deadline)
        return this.runtime.schedule("flush", room, this.runtime.defer(100));
      await this.ports.inbox.requestSync({ reason: "grok" });
      if (this.now() >= deadline)
        return this.runtime.schedule("flush", room, this.runtime.defer(100));
      const { messages, windowed } = await this.runtime.backend.recent(room, this.now());
      if (busy(messages, this.now(), windowed).busy && this.now() - first.at < maxQueueAge) {
        this.runtime.schedule("flush", room, this.runtime.defer(10_000));
        return;
      }
      const key =
        "flush-" +
        (await hash([room, ...items.map(({ value }) => value.at)].join("\n"))).slice(0, 40);
      const text = compose(
        items.map(({ value }) => value),
        true,
      );
      await this.runtime.lease(this.runtime.defer(hotLease), true, generation);
      await this.runtime.checkLive(generation);
      const upkeep = await this.reserveUpkeep(key, Boolean(routeId));
      await this.runtime.checkLive(generation);
      saved = { ids: items.map(({ id }) => id), key, text, generation, routeId, upkeep };
      this.store.atomic(() => {
        for (const { value } of items) this.claim(value, batchId);
        this.store.put("operation", batchId, saved, "batch-pending", this.now());
      });
    }
    const batch = saved;
    if (batch.generation !== generation) return;
    if (this.now() >= deadline) {
      this.runtime.schedule("flush", room, this.runtime.defer(100));
      return;
    }
    try {
      await this.runtime.matrix({
        key: batch.key,
        room,
        text: await this.withUpkeep(batch.text, batch.upkeep),
        generation,
        budgeted: true,
        fresh: async (reconciling) => {
          const checked = new Set<string>();
          for (const itemId of batch.ids) {
            if (this.now() >= deadline) throw new Error("Grok flush budget elapsed");
            const item = this.store.get<PendingItem>("outbox", itemId);
            if (!item) throw new Refusal("Grok queue batch changed");
            const threadId = identifier(item.thread);
            if (checked.has(threadId)) {
              if (!batch.routeId && !reconciling)
                await this.checkBrowserApproval(item.thread, item.text);
              continue;
            }
            checked.add(threadId);
            await this.fresh(item, bot, batch.routeId, generation, reconciling);
            if (this.now() >= deadline) throw new Error("Grok flush budget elapsed");
          }
        },
        onReceipt: (eventId) => {
          for (const id of batch.ids) {
            const item = this.store.get<PendingItem>("outbox", id);
            if (item) this.markLaunchReceipt(item, batchId, eventId);
            this.store.delete("outbox", id);
          }
          this.store.delete("operation", batchId);
          if (this.ports.approvals) this.runtime.schedule("cards", "", this.now());
          if (this.store.count("outbox", room))
            this.runtime.schedule("flush", room, this.runtime.defer(10_000));
        },
      });
    } catch (error) {
      const intent = this.store.get<{ state: string }>("operation", "matrix:" + batch.key);
      const definite =
        error instanceof BridgeFailure ||
        intent?.state === "failed" ||
        (error instanceof Refusal && !intent);
      if (!definite && intent?.state !== "parked") {
        this.store.atomic(() => {
          this.store.put(
            "outbox",
            first.id,
            { ...first.value, holdUntil: this.runtime.defer(15_000) },
            room,
            first.at,
          );
          this.runtime.schedule("flush", room, this.runtime.defer(100));
        });
        return;
      }
      this.store.atomic(() => {
        for (const itemId of batch.ids) {
          const item = this.store.get<PendingItem>("outbox", itemId);
          if (item && definite) this.releaseClaim(item, batchId);
        }
        this.store.delete("operation", batchId);
        this.quarantine(
          room,
          batch.ids,
          definite ? "delivery refused" : "delivery receipt unresolved",
        );
      });
    }
  }

  quarantine(room: string, ids: string[], reason: string) {
    for (const id of ids) {
      const item = this.store.get<PendingItem>("outbox", id);
      if (!item) continue;
      this.store.put(
        "operation",
        "quarantine:" + id,
        {
          thread: item.thread,
          reason,
        },
        "queue-quarantine",
        this.now(),
      );
      this.store.delete("outbox", id);
    }
    this.runtime.report("grok-queue-quarantined", { reason, count: ids.length });
    if (this.store.count("outbox", room))
      this.runtime.schedule("flush", room, this.runtime.defer(100));
  }

  async repair(input: { idempotencyKey: string; text: string }) {
    if (!input.idempotencyKey || !input.text.trim() || input.text.length > 20_000)
      throw new Refusal("Invalid Grok repair send");
    const generation = this.runtime.generation;
    await this.runtime.checkLive(generation);
    const parent = await this.routes.resolve("Grok Bot");
    if (parent.name !== "Grok Bot") throw new Refusal("Grok repair requires the primary Grok Bot");
    const key = "direct-" + (await hash(input.idempotencyKey)).slice(0, 40);
    await this.runtime.lease(this.runtime.defer(hotLease), true, generation);
    const eventId = await this.runtime.matrix({
      key,
      room: parent.chatID,
      text: input.text,
      generation,
      budgeted: true,
      fresh: async () => {
        if (this.store.get("operation", "matrix:" + key)) return;
        const { messages, windowed } = await this.runtime.backend.recent(parent.chatID, this.now());
        const state = busy(messages, this.now(), windowed);
        if (state.busy) throw new Refusal(parent.name + " is busy: " + state.reason);
      },
    });
    return { eventId };
  }
}
