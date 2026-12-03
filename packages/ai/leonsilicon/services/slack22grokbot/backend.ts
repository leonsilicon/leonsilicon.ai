import type {
  InboxService,
  JournalEntry,
  SendReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { busyWindow, iso, ordered, prefix, sortKey, type ChatMessage } from "#policy";

export interface Bot {
  name: string;
  chatID: string;
  lastActivity: string | null;
}

export function journalMessage(entry: JournalEntry): ChatMessage {
  return {
    id: entry.eventId,
    sortKey: sortKey(entry.ts, entry.eventId),
    timestamp: iso(entry.ts),
    text: entry.text,
    isSender: entry.isMe,
    isDeleted: entry.redacted,
    ...(entry.type !== "m.text" ? { type: entry.type } : {}),
  };
}

export class Refusal extends Error {}

export class BridgeFailure extends Refusal {}

export function matchReceipt(receipt: SendReceipt, room: string): string {
  if (
    receipt.status !== "sent" ||
    receipt.room_id !== room ||
    !receipt.event_id ||
    !receipt.txn_id
  ) {
    throw new Error("Beeper accepted the message but gave no matching event receipt for it");
  }
  const { status, message, reason } = receipt.bridge_status;
  if (/fail/i.test(status)) {
    const detail = message ?? reason;
    throw new BridgeFailure(
      "The message reached Beeper but the Grok Bot bridge reported " +
        status +
        (detail ? ": " + prefix(detail, 200) : "") +
        ". The bot may not have received it.",
    );
  }
  return receipt.event_id;
}

export class InboxBackend {
  readonly inbox: InboxService;
  constructor(inbox: InboxService) {
    this.inbox = inbox;
  }

  async bots(refresh = false): Promise<Bot[]> {
    const bots = new Map<string, Bot>();
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const response = await this.inbox.callInbox("list_conversations", {
        network: "grok",
        direct_only: true,
        limit: 100,
        offset,
        ...(refresh && !page ? { refresh: true } : {}),
      });
      if (!response.ok) throw new Refusal(response.error.message);
      for (const room of response.value.conversations) {
        if (room.network !== "grok" || !room.is_direct || !room.room_id) continue;
        bots.set(room.room_id, {
          name: room.name || room.room_id,
          chatID: room.room_id,
          lastActivity: room.last_activity,
        });
      }
      const following = response.value.next_offset;
      if (following === null) return [...bots.values()];
      if (!Number.isSafeInteger(following) || following <= offset) break;
      offset = following;
    }
    throw new Error("Grok directory scan is incomplete");
  }

  async history(roomId: string, limit: number): Promise<ChatMessage[]> {
    const response = await this.inbox.callInbox("list_messages", {
      room_id: roomId,
      limit: Math.min(20, limit),
    });
    if (!response.ok) throw new Refusal(response.error.message);
    if (response.value.conversation.room_id !== roomId)
      throw new Error("Mismatched Grok history room");
    const messages = new Map<string, ChatMessage>();
    for (const line of response.value.messages) {
      if (line.room_id !== roomId || line.ts === null || !line.timestamp || !line.event_id)
        continue;
      messages.set(line.event_id, {
        id: line.event_id,
        sortKey: sortKey(line.ts, line.event_id),
        timestamp: line.timestamp,
        text: line.text,
        isSender: line.is_me,
        ...(line.type !== "m.text" ? { type: line.type } : {}),
      });
    }
    return ordered([...messages.values()]);
  }

  async coverage(roomId: string): Promise<number> {
    const head = await this.inbox.journalHead();
    return (await this.inbox.changes({ roomId, after: head.head, limit: 1 })).coveredSince;
  }

  async recent(
    roomId: string,
    now: number,
  ): Promise<{ messages: ChatMessage[]; windowed: boolean }> {
    const sinceMs = now - busyWindow;
    if ((await this.coverage(roomId)) <= sinceMs) {
      const entries = await this.inbox.latest({ roomId, sinceMs, limit: 100 });
      return {
        messages: ordered(entries.filter((row) => row.roomId === roomId).map(journalMessage)),
        windowed: true,
      };
    }
    return { messages: await this.history(roomId, 10), windowed: false };
  }

  async read(roomId: string, limit: number, after: string | undefined): Promise<ChatMessage[]> {
    const sinceMs = after === undefined ? undefined : Number(after.slice(0, after.indexOf(":")));
    if (sinceMs !== undefined && sinceMs > 8_640_000_000_000_000) return [];
    const covered = sinceMs === undefined || sinceMs >= (await this.coverage(roomId));
    let list: ChatMessage[] | undefined;
    if (covered) {
      const entries = await this.inbox.latest({
        roomId,
        limit: sinceMs === undefined ? limit : 100,
        sinceMs,
      });
      const held = ordered(entries.filter((row) => row.roomId === roomId).map(journalMessage));
      if (sinceMs !== undefined || held.length >= limit) list = held;
    }
    list ??= await this.history(roomId, limit);
    return list.filter((line) => after === undefined || line.sortKey > after).slice(-limit);
  }
}
