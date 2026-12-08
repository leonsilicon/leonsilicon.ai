import { createHash } from "node:crypto";
import {
  isDeadline,
  isJsonObject,
  LegacyMigrationHold,
  type JsonObject,
  type JsonValue,
  type SlackThread,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { Bot } from "#backend";
import { validChannel, validSlackTs, type QueueItem } from "#policy";
import type { Route } from "#runtime";
import type { RelayStore } from "#store";

const bridgeFile = "slack22grokbot/slack22grokbot.json";
const sentFile = "slack22grokbot/state/paperclip-sent.json";
const outboxFile = "slack22grokbot/state/outbox.json";
const budgetFile = "slack22grokbot/state/budget.json";

type LegacyFiles = Record<string, JsonValue>;
type SavedMirror = { started: string; slackTs?: string; digest?: string };
type SavedQueue = QueueItem & { bot: Bot; generation: number };

function check(condition: unknown): asserts condition {
  if (!condition) throw new LegacyMigrationHold("Invalid or unresolved legacy Grok state");
}
function object(value: JsonValue | undefined): JsonObject {
  if (value == null) return {};
  check(isJsonObject(value));
  return value;
}
function list(value: JsonValue | undefined): JsonValue[] {
  if (value == null) return [];
  check(Array.isArray(value) && value.length <= 3000);
  return value;
}
function text(value: unknown, limit = 256): string {
  check(typeof value === "string" && value.length > 0 && value.length <= limit);
  return value;
}
function at(value: JsonValue | undefined): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  check(isDeadline(parsed));
  return parsed;
}
function room(value: unknown) {
  const id = text(value, 512);
  check(/^![^\s]+$/.test(id));
  return id;
}
function thread(value: JsonValue | undefined, team: string): SlackThread {
  const { channel, threadTs } = object(value);
  check(
    typeof channel === "string" &&
      validChannel(channel) &&
      typeof threadTs === "string" &&
      validSlackTs(threadTs),
  );
  return { team, channel, root: threadTs };
}
const goThread = ({ channel, root }: SlackThread) => ({ channel, threadTs: root });
const idFor = (data: JsonValue) =>
  "legacy-" + createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function importLegacy(
  store: RelayStore,
  dataset: string,
  files: LegacyFiles,
  team: string,
  head: number,
  now: number,
  validateOnly = false,
) {
  if (store.get("relay_meta", "legacyDataset") === dataset) return;
  check(!store.get("relay_meta", "start") && !store.rows("operation", { limit: 1 }).length);
  const bridge = object(files[bridgeFile]);
  const routes = Object.entries(object(bridge.routes));
  const { started = now, journalStart = head } = bridge;
  check(
    isDeadline(started) && isDeadline(journalStart) && journalStart <= head && routes.length <= 256,
  );
  const validated = Symbol("legacy relay validated");
  try {
    store.atomic(() => {
      store.put("relay_meta", "start", { head: journalStart, at: started });
      for (const [rosterId, record] of routes) {
        const value = object(record);
        const routeThread = thread(value.thread, team);
        const { fromMs, beeperCursor, slackCursor } = value;
        check(
          isDeadline(fromMs) &&
            isDeadline(beeperCursor) &&
            beeperCursor <= head &&
            typeof slackCursor === "string" &&
            validSlackTs(slackCursor) &&
            (value.closing === undefined || typeof value.closing === "boolean"),
        );
        const route: Route = {
          rosterId: text(rosterId),
          name: text(value.name),
          roomId: room(value.chatID),
          thread: routeThread,
          fromMs,
          beeperCursor,
          slackCursor,
          closing: value.closing === true,
        };
        check(route.name === "Task slack:" + routeThread.channel + "/" + routeThread.root);
        store.put("route", rosterId, route, route.roomId);
        for (const [eventId, raw] of Object.entries(object(value.mirrors))) {
          const { started, ts, digest } = object(raw);
          check(
            eventId.startsWith("$") &&
              typeof started === "string" &&
              validSlackTs(started) &&
              typeof ts === "string" &&
              validSlackTs(ts) &&
              typeof digest === "string" &&
              /^[a-f0-9]{64}$/.test(digest),
          );
          store.put(
            "mirror",
            JSON.stringify([rosterId, eventId]),
            { started, slackTs: ts, digest },
            rosterId,
          );
        }
      }
      for (const retired of list(bridge.retired))
        store.put("retired", room(retired), { rosterId: null }, "", now);
      for (const entry of list(files[sentFile])) {
        const { chatID, id, at: stamp } = object(entry);
        check(typeof id === "string" && id.startsWith("$"));
        const roomId = room(chatID);
        const millis = at(stamp);
        store.put("paperclip_sent", JSON.stringify([roomId, id]), { at: millis }, roomId, millis);
      }
      const budget = object(files[budgetFile]);
      const remainingUrgent = list(budget.urgent).map(at);
      for (const [index, stamp] of list(budget.sends).entries()) {
        const millis = at(stamp);
        const urgent = remainingUrgent.indexOf(millis);
        if (urgent >= 0) remainingUrgent.splice(urgent, 1);
        store.put(
          "budget_send",
          idFor(["budget", index, millis]),
          { urgentOver: urgent >= 0 },
          "sent",
          millis,
        );
      }
      check(!remainingUrgent.length);
      for (const [index, value] of list(budget.extensions).entries()) {
        const entry = object(value);
        const millis = at(entry.at);
        store.put(
          "budget_extension",
          idFor(["extension", index, millis]),
          { quote: text(entry.quote, 500) },
          "",
          millis,
        );
      }
      for (const [roomId, raw] of Object.entries(object(files[outboxFile]))) {
        const box = object(raw);
        const bot: Bot = { name: text(box.bot), chatID: room(roomId), lastActivity: null };
        const items = list(box.items);
        check(items.length <= 100);
        for (const [index, raw] of items.entries()) {
          const item = object(raw);
          const stamp = text(item.at, 64);
          store.put(
            "outbox",
            idFor([roomId, index, stamp]),
            {
              text: text(item.text, 20_000),
              at: stamp,
              thread: thread(item.thread, team),
              followUp: item.followUp === true,
              bot,
              generation: -1,
            } satisfies SavedQueue,
            roomId,
            at(stamp),
          );
        }
      }
      if (validateOnly) throw validated;
      store.put("relay_meta", "legacyDataset", dataset);
    });
  } catch (error) {
    if (error !== validated) throw error;
  }
}

function rows<T>(store: RelayStore, table: Parameters<RelayStore["rows"]>[0], scope?: string) {
  const items = store.rows<T>(table, { limit: 3001, scope });
  check(items.length <= 3000);
  return items;
}
const iso = (ms: number) => new Date(ms).toISOString();

export function exportLegacy(store: RelayStore): LegacyFiles {
  const start = store.get<{ head: number; at: number }>("relay_meta", "start");
  if (!start) return {};
  const routes: Record<string, JsonObject> = {};
  for (const { value: route } of rows<Route>(store, "route")) {
    const mirrors: Record<string, JsonObject> = {};
    for (const { id, value: mirror } of rows<SavedMirror>(store, "mirror", route.rosterId)) {
      const [, eventId] = JSON.parse(id) as [string, string];
      check(mirror.slackTs && mirror.digest);
      mirrors[eventId] = { started: mirror.started, ts: mirror.slackTs, digest: mirror.digest };
    }
    routes[route.rosterId] = {
      name: route.name,
      chatID: route.roomId,
      thread: goThread(route.thread),
      fromMs: route.fromMs,
      beeperCursor: route.beeperCursor,
      slackCursor: route.slackCursor,
      closing: route.closing,
      mirrors,
    };
  }
  const queue = new Map<string, { bot: string; items: JsonObject[] }>();
  for (const { scope, value: item } of rows<SavedQueue>(store, "outbox")) {
    const box = queue.get(scope) ?? { bot: item.bot.name, items: [] };
    box.items.push({
      text: item.text,
      at: item.at,
      thread: goThread(item.thread),
      followUp: item.followUp,
    });
    queue.set(scope, box);
  }
  const sends = rows<{ urgentOver: boolean }>(store, "budget_send", "sent");
  return {
    [bridgeFile]: {
      started: start.at,
      journalStart: start.head,
      routes,
      retired: rows(store, "retired").map(({ id }) => id),
    },
    [outboxFile]: Object.fromEntries(queue),
    [sentFile]: rows(store, "paperclip_sent").map(({ id, at }) => {
      const [chatID, eventId] = JSON.parse(id) as [string, string];
      return { chatID, id: eventId, at: iso(at) };
    }),
    [budgetFile]: {
      sends: sends.map(({ at }) => iso(at)),
      urgent: sends.filter(({ value }) => value.urgentOver).map(({ at }) => iso(at)),
      extensions: rows<{ quote: string }>(store, "budget_extension").map(({ value, at }) => ({
        at: iso(at),
        quote: value.quote,
      })),
    },
  };
}

export function resumeLegacyQueue(store: RelayStore, generation: number) {
  const rooms = new Set<string>();
  for (const item of rows<SavedQueue>(store, "outbox"))
    if (item.value.generation === -1) {
      store.put("outbox", item.id, { ...item.value, generation }, item.scope, item.at);
      rooms.add(item.scope);
    }
  return rooms;
}
