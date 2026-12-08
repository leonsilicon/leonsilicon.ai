import type {
  GrokRosterBot,
  JournalEntry,
  LinearMetadataSnapshot,
  SlackThread,
  SlackThreadPage,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { Refusal, type Bot } from "#backend";
import {
  compare,
  hash,
  hotLease,
  identifier,
  parseTaskName,
  prefix,
  slackChunks,
  slackReply,
  slackTs,
  taskName,
  validChannel,
  validSlackTs,
} from "#policy";
import { type Route, RelayRuntime } from "#runtime";
import { GrokEffectNotAttempted } from "#upstreams";

export interface Mirror {
  started: string;
  slackTs?: string;
  digest?: string;
  attemptDigest?: string;
  parked?: boolean;
}

const routeLimit = 256;
const intervals = { reconcile: 15_000, closing: 120_000 };
const duplicate = "Multiple Grok bots or Beeper conversations use this task name";

export class RelayRoutes {
  readonly runtime: RelayRuntime;
  constructor(runtime: RelayRuntime) {
    this.runtime = runtime;
  }

  get store() {
    return this.runtime.store;
  }
  get ports() {
    return this.runtime.ports;
  }

  all() {
    return this.store.rows<Route>("route", { limit: routeLimit }).map((row) => row.value);
  }

  async root(thread: SlackThread): Promise<{ thread: SlackThread; page: SlackThreadPage }> {
    if (thread.team !== this.ports.team)
      throw new Refusal("This Slack thread belongs to another workspace");
    const page = await this.ports.slack.thread(thread);
    if (
      !validChannel(page.channel) ||
      page.cursor !== thread.root ||
      (validChannel(thread.channel) && thread.channel !== page.channel)
    ) {
      throw new Refusal("Use the exact timestamp and channel of the Slack thread's first message");
    }
    return { thread: { ...thread, channel: page.channel }, page };
  }

  async availableBots(refresh = false) {
    return (await this.runtime.backend.bots(refresh)).filter(
      (bot) => !this.store.get("retired", bot.chatID),
    );
  }

  async resolve(want: string): Promise<Bot> {
    const name = want.trim().toLowerCase();
    if (!name) throw new Refusal('bot is required, e.g. "University Bot"');
    let list: Bot[] = [];
    for (const refresh of [false, true]) {
      list = await this.availableBots(refresh);
      for (const exact of [name, name + " bot"]) {
        const found = list.filter((bot) => bot.name.toLowerCase() === exact);
        if (found.length > 1) throw new Refusal(duplicate);
        if (found.length === 1) return found[0];
      }
      const partial = list.filter((bot) => bot.name.toLowerCase().includes(name));
      if (partial.length === 1) return partial[0];
    }
    throw new Refusal(
      `No Grok bot called "${want}". Available: ${list.map((bot) => bot.name).join(", ")}`,
    );
  }

  find(thread: SlackThread) {
    return this.all().find(
      (route) =>
        route.thread.team === thread.team &&
        route.thread.channel === thread.channel &&
        route.thread.root === thread.root,
    );
  }

  async register(
    bot: GrokRosterBot,
    room: Bot,
    thread: SlackThread,
    page: SlackThreadPage,
    generation: number,
  ) {
    const old = this.runtime.route(bot.id);
    if (old) {
      if (
        old.roomId !== room.chatID ||
        old.name !== bot.name ||
        old.thread.channel !== thread.channel ||
        old.thread.root !== thread.root
      )
        throw new Refusal(
          "The Grok task bot or its Beeper room changed after routing was established",
        );
      return old;
    }
    await this.runtime.checkLive(generation);
    const start = this.store.get<{ head: number; at: number }>("relay_meta", "start");
    if (!start) throw new Error("Grok relay start is unavailable");
    if (this.find(thread) || this.store.get("retired", room.chatID))
      throw new Refusal("Another Grok bot already routes to this Slack thread");
    if (this.all().length >= routeLimit) throw new Refusal("Grok route capacity reached");
    const fromMs = Math.max(start.at, Date.parse(bot.created_at ?? "") || start.at);
    const slackCursor =
      page.dedicated || compare(slackTs(fromMs), thread.root) < 0 ? thread.root : slackTs(fromMs);
    const route: Route = {
      rosterId: bot.id,
      name: bot.name,
      roomId: room.chatID,
      thread,
      fromMs,
      beeperCursor: start.head,
      slackCursor,
      closing: false,
    };
    this.store.atomic(() => {
      this.runtime.saveRoute(route);
      this.store.delete("relay_meta", "launch:" + identifier(thread));
      this.store.delete("relay_meta", "launch-receipt:" + identifier(thread));
      this.runtime.schedule("mirror", bot.id, this.runtime.now());
      this.runtime.schedule("forward", bot.id, this.runtime.now());
    });
    return route;
  }

  async match(thread: SlackThread, page: SlackThreadPage, generation: number, refresh = false) {
    const name = taskName(thread);
    const roster = await this.ports.roster.list();
    const matching = roster.filter((bot) => bot.name === name);
    const saved = this.find(thread);
    if (matching.length > 1) throw new Refusal(duplicate);
    if (saved && (matching.length !== 1 || matching[0].id !== saved.rosterId)) {
      throw new Refusal(
        "The Grok task bot or its Beeper room changed after routing was established",
      );
    }
    const rooms = (await this.availableBots(refresh && matching.length > 0)).filter(
      (bot) => bot.name === name,
    );
    if (rooms.length > 1) throw new Refusal(duplicate);
    if (!matching.length && !rooms.length) return undefined;
    if (!matching.length || !rooms.length)
      throw new Error("The Grok task bot does not yet have a unique Beeper room");
    return this.register(matching[0], rooms[0], thread, page, generation);
  }

  async reconcile(generation: number) {
    const [roster, cached] = await Promise.all([this.ports.roster.list(), this.availableBots()]);
    const byName = new Map<string, GrokRosterBot[]>();
    for (const bot of roster) {
      const group = byName.get(bot.name) ?? [];
      group.push(bot);
      byName.set(bot.name, group);
    }
    const tasks = roster.filter((bot) => parseTaskName(this.ports.team, bot.name));
    let rooms = cached;
    const now = this.runtime.now();
    const last = this.store.get<number>("relay_meta", "directoryRefresh");
    if (
      tasks.some((bot) => !cached.some((room) => room.name === bot.name)) &&
      (last === undefined || now - last >= 60_000)
    ) {
      this.store.put("relay_meta", "directoryRefresh", now);
      rooms = await this.availableBots(true);
    }
    // Process a bounded rotating window so a long roster cannot starve later entries.
    const sorted = tasks.sort((a, b) => compare(a.id, b.id));
    const cursor = this.store.get<string>("relay_meta", "rosterCursor") ?? "";
    const start = Math.max(
      0,
      sorted.findIndex((bot) => bot.id > cursor),
    );
    const batch = sorted.slice(start, start + 12);
    for (const listed of batch) {
      const named = parseTaskName(this.ports.team, listed.name)!;
      const matching = rooms.filter((room) => room.name === listed.name);
      const existing = this.runtime.route(listed.id);
      try {
        if (byName.get(listed.name)?.length !== 1 || matching.length > 1)
          throw new Refusal(duplicate);
        if (!matching.length) continue;
        if (existing) {
          if (existing.name !== listed.name || existing.roomId !== matching[0].chatID)
            throw new Refusal("Grok route identity changed");
        } else {
          const { thread, page } = await this.root(named);
          await this.register(listed, matching[0], thread, page, generation);
        }
      } catch {
        this.runtime.report("route-reconcile-failed", { rosterId: listed.id });
      }
    }
    this.store.put(
      "relay_meta",
      "rosterCursor",
      batch.length && start + batch.length < sorted.length ? batch[batch.length - 1].id : "",
    );
    this.runtime.schedule(
      "roster",
      "",
      this.runtime.defer(start + batch.length < sorted.length ? 100 : intervals.reconcile),
    );
    for (const route of this.all()) {
      if (!roster.some((bot) => bot.id === route.rosterId)) {
        this.runtime.schedule("closing", route.rosterId, now);
      }
    }
  }

  async fresh(route: Route, generation: number) {
    const [roster, rooms] = await Promise.all([
      this.ports.roster.list(),
      this.ports.inbox.rooms([route.roomId]),
    ]);
    const names = roster.filter((bot) => bot.name === route.name);
    const room = rooms.find((item) => item.roomId === route.roomId);
    const current = this.runtime.route(route.rosterId);
    if (
      names.length !== 1 ||
      names[0].id !== route.rosterId ||
      !current ||
      !room ||
      !room.isDirect ||
      room.network !== "grok" ||
      room.name !== route.name
    ) {
      throw new Refusal(
        "The Grok task bot or its Beeper room changed after routing was established",
      );
    }
    await this.runtime.checkLive(generation);
  }

  async matchMirror(route: Route, event: JournalEntry, generation: number) {
    const id = JSON.stringify([route.rosterId, event.eventId]);
    const text = prefix(
      event.text.trim() ||
        (event.attachments
          ? "Sent an attachment in Grok Bot."
          : "Sent a " + event.type + " message in Grok Bot."),
      30_000,
    );
    const digest = await hash(text);
    const prior = this.store.get<Mirror>("mirror", id);
    if (prior?.digest === digest && prior.slackTs) {
      this.runtime.updateRoute(route.rosterId, { beeperCursor: event.rev, problem: undefined });
      return;
    }
    const pending: Mirror = prior ?? { started: slackTs(this.runtime.now() - 60_000) };
    const target = await this.root(route.thread);
    if (target.page.archived) throw new Refusal("Grok mirror is waiting for an open Slack channel");
    const current = await this.ports.inbox.changes({
      roomId: route.roomId,
      after: route.beeperCursor,
      limit: 1,
    });
    if (
      (current.roomFloor ?? Math.max(0, current.floor - 1)) > route.beeperCursor ||
      current.entries[0]?.eventId !== event.eventId ||
      current.entries[0]?.rev !== event.rev
    ) {
      throw new Error("Grok journal changed before mirroring");
    }
    // Create only once. Recover a lost timestamp with a read-only marker lookup.
    if (prior && !pending.slackTs) {
      const marker = await this.ports.slack.findMarker({
        channel: route.thread.channel,
        threadTs: route.thread.root,
        key: event.eventId,
        since: prior.started,
      });
      if (!("ts" in marker) || !validSlackTs(marker.ts) || marker.ts === route.thread.root) {
        this.store.put("mirror", id, { ...pending, parked: true }, route.rosterId);
        throw new Refusal("Slack mirror receipt is unresolved");
      }
      pending.slackTs = marker.ts;
      if (prior.attemptDigest === digest) {
        this.store.atomic(() => {
          this.store.put("mirror", id, { ...pending, digest, parked: false }, route.rosterId);
          this.runtime.updateRoute(route.rosterId, { beeperCursor: event.rev, problem: undefined });
        });
        return;
      }
      this.store.put("mirror", id, pending, route.rosterId);
    }
    await this.runtime.checkLive(generation);
    this.store.put("mirror", id, { ...pending, attemptDigest: digest }, route.rosterId);
    const result = await this.ports.slack
      .mirror(route.thread, {
        eventId: event.eventId,
        bot: route.name,
        text,
        ...(pending.slackTs ? { slackTs: pending.slackTs } : {}),
      })
      .catch((error: unknown) => {
        if (error instanceof GrokEffectNotAttempted) {
          if (pending.slackTs) this.store.put("mirror", id, pending, route.rosterId);
          else this.store.delete("mirror", id);
        }
        throw error;
      });
    if (
      !validSlackTs(result.ts) ||
      result.ts === route.thread.root ||
      (pending.slackTs && pending.slackTs !== result.ts)
    )
      throw new Error("Slack returned no matching mirror receipt");
    this.store.atomic(() => {
      this.store.put(
        "mirror",
        id,
        { ...pending, slackTs: result.ts, digest, parked: false },
        route.rosterId,
      );
      this.runtime.updateRoute(route.rosterId, { beeperCursor: event.rev, problem: undefined });
    });
  }

  async mirror(
    id: string,
    generation: number,
    gone = false,
    deadline = Infinity,
  ): Promise<boolean> {
    let route = this.runtime.route(id);
    if (!route) return false;
    const after = route.beeperCursor;
    const page = await this.ports.inbox.changes({
      roomId: route.roomId,
      after: route.beeperCursor,
      limit: 4,
    });
    const loss = page.roomFloor ?? Math.max(0, page.floor - 1);
    if (loss > route.beeperCursor) {
      this.runtime.updateRoute(id, { problem: "journal-gap" });
      throw new Refusal("Grok journal cursor is below retained coverage");
    }
    const activityAt = page.entries.reduce(
      (at, event) =>
        event.ts >= this.runtime.now() - hotLease ? Math.max(at, event.receivedAt) : at,
      0,
    );
    if (activityAt)
      await this.runtime.lease(
        Math.min(activityAt, this.runtime.now()) + hotLease,
        false,
        generation,
      );
    if (!gone && page.entries.some((event) => !event.isMe && !event.redacted)) {
      await this.fresh(route, generation);
    }
    for (const event of page.entries) {
      if (this.runtime.now() >= deadline) {
        this.runtime.schedule("mirror", id, this.runtime.defer(100));
        return true;
      }
      if (event.roomId !== route.roomId || event.rev <= route.beeperCursor)
        throw new Error("Mismatched Grok journal revision");
      if (!event.isMe && !event.redacted && event.ts >= route.fromMs) {
        await this.matchMirror(route, event, generation);
      } else {
        this.runtime.updateRoute(id, { beeperCursor: event.rev });
      }
      route = this.runtime.route(id);
      if (!route) return false;
    }
    const scanned =
      page.scannedThrough ?? (page.more ? page.cursor : Math.max(page.cursor, page.head));
    if (!Number.isSafeInteger(scanned) || scanned < page.cursor || scanned > page.head)
      throw new Error("Invalid Grok journal watermark");
    if (scanned > route.beeperCursor)
      this.runtime.updateRoute(id, { beeperCursor: scanned, problem: undefined });
    if (page.more && page.cursor <= after && !page.entries.length)
      throw new Error("Grok journal cursor made no progress");
    if (!gone)
      this.runtime.schedule(
        "mirror",
        id,
        this.runtime.defer(page.more ? 100 : intervals.reconcile),
      );
    return page.more;
  }

  async forward(id: string, generation: number, deadline = Infinity) {
    const route = this.runtime.route(id);
    if (!route) return;
    const page = await this.ports.slack.thread(route.thread, route.slackCursor);
    if (page.channel !== route.thread.channel || !validSlackTs(page.cursor))
      throw new Error("Mismatched Slack thread page");
    const replies = [...page.replies].sort((a, b) => compare(a.ts, b.ts));
    let count = 0;
    let more = false;
    for (const reply of replies) {
      const cursor = this.runtime.route(id)?.slackCursor;
      if (!cursor) return;
      if (!validSlackTs(reply.ts) || compare(reply.ts, page.cursor) > 0)
        throw new Error("Invalid Slack reply cursor");
      if (compare(reply.ts, cursor) <= 0) continue;
      const { label, body } = slackReply(reply, this.ports.paperclipUserId);
      if (body.length > 200_000)
        throw new Refusal("Slack reply is larger than the relay can forward");
      const parts = body.trim() ? [...slackChunks(body)] : [];
      const key = (await hash(route.thread.channel + "/" + reply.ts)).slice(0, 40);
      const forwardId = "forward:" + key;
      const fingerprint = parts.length ? await hash(JSON.stringify([label, body])) : "";
      const reserved = this.store.get<{ fingerprint: string; at: number }>("operation", forwardId);
      if (reserved && reserved.fingerprint !== fingerprint) {
        this.runtime.updateRoute(id, { forwardProblem: "forward-source-changed" });
        throw new Refusal("A Slack reply changed during forwarding and needs reconciliation");
      }
      const at = reserved?.at ?? this.runtime.now();
      const settle = () => {
        this.store.delete("operation", forwardId);
        this.runtime.updateRoute(id, { slackCursor: reply.ts, forwardProblem: undefined });
      };
      for (const [index, { part, offset }] of parts.entries()) {
        const sendKey = `slack22grokbot-${key}-${offset}`;
        if (this.store.get<{ state: string }>("operation", "matrix:" + sendKey)?.state === "sent")
          continue;
        if (count >= 4 || this.runtime.now() >= deadline) {
          more = true;
          break;
        }
        if (count === 0) await this.runtime.lease(at + hotLease, true, generation);
        count++;
        await this.runtime.matrix({
          key: sendKey,
          room: route.roomId,
          text: label + part,
          generation,
          budgeted: false,
          fresh: async (reconciling) => {
            const { page: root } = await this.root(route.thread);
            if (root.archived) throw new Refusal("The task's Slack channel is archived");
            await this.fresh(route, generation);
            if (!reconciling) {
              const after = this.runtime.route(id)?.slackCursor;
              if (!after) throw new Refusal("The Grok task route was removed");
              const latest = await this.ports.slack.thread(route.thread, after);
              const current = latest.replies.find((line) => line.ts === reply.ts);
              if (latest.channel !== route.thread.channel || !current) {
                throw new Error("Slack reply disappeared before forwarding");
              }
              const actual = slackReply(current, this.ports.paperclipUserId);
              if ((await hash(JSON.stringify([actual.label, actual.body]))) !== fingerprint) {
                throw new Error("Slack reply changed before forwarding");
              }
            }
            this.store.put("operation", forwardId, { fingerprint, at }, "forward-pending", at);
          },
          onReceipt: index === parts.length - 1 ? settle : undefined,
        });
      }
      if (more) break;
      this.store.atomic(settle);
    }
    const current = this.runtime.route(id);
    if (!more && current && compare(page.cursor, current.slackCursor) > 0)
      this.runtime.updateRoute(id, { slackCursor: page.cursor });
    this.runtime.schedule("forward", id, this.runtime.defer(more ? 100 : intervals.reconcile));
  }

  async keepReason(thread: SlackThread, page: SlackThreadPage, useCache: boolean) {
    if (!this.ports.issues)
      return "slack22grokbot can't read Linear issues (LINEAR_ISSUE_METADATA_TOKEN isn't set)";
    const now = this.runtime.now();
    const cached = this.store.get<{ at: number; snapshot: LinearMetadataSnapshot }>(
      "relay_meta",
      "linear",
    );
    const snapshot =
      useCache && cached && now - cached.at < 30_000 ? cached.snapshot : await this.ports.issues();
    if (!cached || cached.snapshot !== snapshot)
      this.store.put("relay_meta", "linear", { at: now, snapshot });
    const issues = snapshot.records.filter((item) => item.channelId === thread.channel);
    const issue = snapshot.teamId === thread.team && issues.length === 1 ? issues[0] : undefined;
    if (!issue) return "its Slack channel isn't a Linear issue's channel";
    if (issue.deleted) return issue.identifier + " was deleted, not marked Done";
    if (issue.statusType !== "completed")
      return issue.identifier + " is " + issue.statusName + ", not Done";
    if (!page.archived)
      return issue.identifier + " is Done, but its Slack channel isn't archived yet";
    return "";
  }

  async close(route: Route, generation: number): Promise<string> {
    const id = "retire:" + route.rosterId;
    const roster = await this.ports.roster.list();
    const pinned = roster.find((listed) => listed.id === route.rosterId);
    if (!pinned) {
      const previous = this.store.get("operation", id);
      if (!previous && (await this.mirror(route.rosterId, generation, true))) {
        this.runtime.schedule("closing", route.rosterId, this.runtime.defer(100));
        return "its final replies are being copied to Slack";
      }
      this.retire(route);
      return "";
    }
    if (
      pinned.name !== route.name ||
      roster.filter((listed) => listed.name === route.name).length !== 1
    ) {
      throw new Refusal("The Grok task bot was renamed or became ambiguous before cleanup");
    }
    if (!route.closing) return "the task bot is still active";
    const { page } = await this.root(route.thread);
    const kept = await this.keepReason(route.thread, page, true);
    if (kept) return kept;
    if (this.store.get("operation", id)) return "its deletion receipt is unresolved";
    const matching = (await this.ports.roster.list()).filter((item) => item.name === route.name);
    if (matching.length !== 1 || matching[0].id !== route.rosterId)
      throw new Refusal("The Grok task bot changed before cleanup");
    await this.runtime.checkLive(generation);
    if (this.ports.retirementIssue) {
      const issue = await this.ports.retirementIssue(route.thread);
      if (issue?.statusType !== "completed") return "Linear hasn't confirmed the issue is Done";
    } else {
      const fresh = await this.keepReason(route.thread, page, false);
      if (fresh) return fresh;
    }
    const current = await this.root(route.thread);
    if (!current.page.archived) return "the Slack channel isn't archived anymore";
    if (!this.runtime.enabled || this.runtime.generation !== generation)
      throw new Refusal("Grok relay was fenced during retirement");
    this.store.put("operation", id, { generation }, "roster-pending", this.runtime.now());
    try {
      await this.ports.roster.remove(route.rosterId, route.name);
    } catch (error) {
      if (error instanceof GrokEffectNotAttempted) {
        this.store.delete("operation", id);
        return "the roster refused deletion before dispatch";
      }
      if ((await this.ports.roster.list()).some((item) => item.id === route.rosterId))
        return "its deletion receipt is unresolved";
    }
    this.retire(route);
    return "";
  }

  retire(route: Route) {
    this.store.atomic(() => {
      this.store.put("retired", route.roomId, { rosterId: route.rosterId }, "", this.runtime.now());
      this.store.put(
        "operation",
        "retire:" + route.rosterId,
        { done: true },
        "roster-done",
        this.runtime.now(),
      );
      this.store.delete("route", route.rosterId);
      for (const kind of ["mirror", "forward", "closing"])
        this.store.delete("jobs", JSON.stringify([kind, route.rosterId]));
    });
  }

  async closing(id: string, generation: number) {
    const route = this.runtime.route(id);
    if (!route) return;
    // Closing and an active send never cross in one incarnation. Existing ambiguous intents remain parked.
    if (this.runtime.running.has("room:" + route.roomId)) {
      this.runtime.schedule("closing", id, this.runtime.defer(1_000));
      return;
    }
    this.runtime.running.add("room:" + route.roomId);
    try {
      const kept = await this.close(route, generation);
      if (kept) this.runtime.updateRoute(id, { kept });
      if (kept && route.closing)
        this.runtime.schedule("closing", id, this.runtime.defer(intervals.closing));
    } finally {
      this.runtime.running.delete("room:" + route.roomId);
    }
  }
}
