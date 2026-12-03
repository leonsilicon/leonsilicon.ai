import {
  checkMatrixEnvelope,
  isEncryptedEnvelope,
  isJsonObject,
  isRecord,
  type FormattedMessage,
  type JsonObject,
  type MatrixCryptoDevice,
  type MatrixEnvelope,
  type OmittedEvent,
  type ToolOutput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { InboxToolError, isoTime, str } from "#args";
import { httpStatus, matrixPath } from "#matrix";
import { decodeMessage, formatMessage, isRedacted, related, type Message } from "#message";
import type { InboxAccount, InboxMatrix } from "#ports";

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
    );
  if (!isJsonObject(left) || !isJsonObject(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

type Converted = { raw: MatrixEnvelope; message: Message | null; error?: string };
type BridgeLookup = () => Promise<string | undefined>;

export class InboxHistory {
  private readonly matrix: InboxMatrix;
  private readonly crypto: MatrixCryptoDevice;
  private readonly account: InboxAccount;
  private readonly userId: string;
  private readonly withCrypto: <T>(run: () => Promise<T>) => Promise<T>;
  private readonly redactText: (text: string) => string;

  constructor(
    matrix: InboxMatrix,
    crypto: MatrixCryptoDevice,
    account: InboxAccount,
    userId: string,
    withCrypto: <T>(run: () => Promise<T>) => Promise<T>,
    redactText: (text: string) => string = (text) => text,
  ) {
    this.matrix = matrix;
    this.crypto = crypto;
    this.account = account;
    this.userId = userId;
    this.withCrypto = withCrypto;
    this.redactText = redactText;
  }

  private preview(message: Message | null): Message | null {
    return (
      message && {
        ...message,
        text: this.redactText(message.text),
        html: this.redactText(message.html),
      }
    );
  }

  async requireJoined(roomId: string): Promise<string[]> {
    const users = await this.matrix.joinedUsers(roomId).catch((error: unknown): string[] => {
      if ([403, 404].includes(httpStatus(error))) return [];
      throw new InboxToolError("unavailable", "couldn't read current room membership");
    });
    if (!users.includes(this.userId)) {
      throw new InboxToolError(
        "not_found",
        roomId +
          " isn't one of Leon's joined conversations on this account. Room IDs are used exactly as given (a :beeper.local suffix is normal); find the right one with list_conversations.",
      );
    }
    return users;
  }

  async envelope(roomId: string, eventId: string) {
    const wire = await this.matrix.event(roomId, eventId).catch((error: unknown) => {
      if (httpStatus(error) === 404) {
        throw new InboxToolError("not_found", "event " + eventId + " wasn't found in " + roomId);
      }
      throw new InboxToolError("unavailable", "couldn't read Matrix event");
    });
    const raw = checkMatrixEnvelope(wire, { source: "event_read", roomId, eventId });
    if (!raw)
      throw new InboxToolError(
        "unavailable",
        "Matrix event identity did not match the requested event",
      );
    return raw;
  }

  private bridgeLookup(roomId: string): BridgeLookup {
    let bridge: Promise<string | undefined> | undefined;
    return () =>
      (bridge ??= this.account.verifiedBridgeSender?.(roomId) ?? Promise.resolve(undefined));
  }

  async convert(
    raw: MatrixEnvelope,
    takeBackup: () => boolean = () => true,
    bridge = this.bridgeLookup(raw.roomId),
  ): Promise<Converted> {
    if (isRedacted(raw)) return { raw, message: null };
    if (!isEncryptedEnvelope(raw))
      return { raw, message: decodeMessage(raw, raw.content, this.userId) };
    return this.withCrypto(async () => {
      let result = await this.crypto.decrypt(raw);
      if (result.kind === "missing_key" && takeBackup()) {
        const session = result.sessionId;
        try {
          const restored = await this.crypto.restoreFromBackup(raw.roomId, session, (version) =>
            this.matrix.request(
              "GET",
              matrixPath +
                "/room_keys/keys/" +
                encodeURIComponent(raw.roomId) +
                "/" +
                encodeURIComponent(session) +
                "?version=" +
                encodeURIComponent(version),
            ),
          );
          if (restored) result = await this.crypto.decrypt(raw);
        } catch {
          return { raw, message: null, error: "key backup unavailable" };
        }
      }
      if (result.kind === "invalid" && result.reason === "sender_mismatch") {
        const sender = await bridge();
        result = await this.crypto.decrypt(raw, sender, (method, path, body) =>
          this.matrix.request(method, path, body),
        );
      }
      if (result.kind === "ignored") return { raw, message: null };
      if (result.kind !== "message")
        return {
          raw,
          message: null,
          error: result.kind === "missing_key" ? "missing room key" : result.reason,
        };
      const { envelope, body, messageType } = result.message;
      if (
        envelope.roomId !== raw.roomId ||
        envelope.eventId !== raw.eventId ||
        envelope.sender !== raw.sender ||
        envelope.outerType !== raw.outerType ||
        messageType !== "m.room.message" ||
        !isJsonObject(body)
      ) {
        return { raw, message: null, error: "decrypted event identity did not match" };
      }
      return { raw, message: decodeMessage(raw, body, this.userId) };
    }).catch(() => ({ raw, message: null, error: "crypto unavailable" }));
  }

  async findSent(
    roomId: string,
    txn: string,
    wire: { eventType: string; content: JsonObject },
    eventId?: string,
  ) {
    const matchesReceipt = (raw: MatrixEnvelope) =>
      raw.sender === this.userId &&
      raw.stateKey === undefined &&
      raw.outerType === wire.eventType &&
      raw.unsigned?.transaction_id === txn &&
      sameJson(raw.content, wire.content);
    if (eventId) {
      const raw = await this.envelope(roomId, eventId);
      return matchesReceipt(raw) ? raw.eventId : null;
    }
    const page = await this.matrix.messages({
      roomId,
      cursor: "",
      direction: "backward",
      limit: 100,
    });
    const matches = page.events.flatMap((event) => {
      if (!isJsonObject(event)) return [];
      const raw = checkMatrixEnvelope(event, { source: "room_bucket", roomId });
      return raw && matchesReceipt(raw) ? [raw.eventId] : [];
    });
    return matches.length === 1 ? matches[0] : null;
  }

  async read(roomId: string, eventId: string, rawReadback = false): Promise<Converted> {
    const bridge = this.bridgeLookup(roomId);
    const item = await this.convert(await this.envelope(roomId, eventId), undefined, bridge);
    if (rawReadback) return item;
    const selected =
      this.matrix.eventsAfter && item.message && !item.message.replacement
        ? await this.applyStream(item, await this.matrix.eventsAfter(roomId, eventId), bridge)
        : await this.applyBundle(item, bridge);
    return { ...selected, message: this.preview(selected.message) };
  }

  private async applyStream(
    base: Converted,
    stream: unknown[],
    bridge: BridgeLookup,
  ): Promise<Converted> {
    let current = base;
    let backupReads = 0;
    for (const wire of stream) {
      const raw =
        isJsonObject(wire) &&
        checkMatrixEnvelope(wire, {
          source: "room_bucket",
          roomId: base.raw.roomId,
        });
      if (!raw) throw new InboxToolError("unavailable", "invalid event in the edit stream");
      if (
        raw.sender !== base.raw.sender ||
        raw.stateKey !== undefined ||
        (raw.outerType !== "m.room.message" && raw.outerType !== "m.room.encrypted") ||
        raw.originServerTs < base.raw.originServerTs
      )
        continue;
      const edit = await this.convert(raw, () => backupReads++ < 8, bridge);
      if (edit.error) return { raw: base.raw, message: null, error: "latest edit is unavailable" };
      if (edit.message?.replacement === base.raw.eventId) current = edit;
    }
    return {
      raw: base.raw,
      message: current.message && { ...current.message, timestamp: base.raw.originServerTs },
    };
  }

  private async applyBundle(
    item: Converted,
    bridge: BridgeLookup,
    takeLookup: () => boolean = () => true,
  ): Promise<Converted> {
    const bundle = item.raw.unsigned?.["m.relations"];
    const marker = isJsonObject(bundle) ? bundle["m.replace"] : undefined;
    if (!item.message || !isJsonObject(marker)) return item;
    const id = str(marker.event_id);
    const embedded = checkMatrixEnvelope(marker, {
      source: "room_bucket",
      roomId: item.raw.roomId,
    });
    const edit = embedded
      ? await this.convert(embedded, undefined, bridge)
      : id.startsWith("$") && takeLookup()
        ? await this.convert(await this.envelope(item.raw.roomId, id), undefined, bridge).catch(
            () => null,
          )
        : null;
    if (
      edit?.message &&
      edit.message.replacement === item.raw.eventId &&
      edit.raw.sender === item.raw.sender &&
      edit.raw.originServerTs >= item.raw.originServerTs
    ) {
      return { raw: item.raw, message: { ...edit.message, timestamp: item.message.timestamp } };
    }
    return { raw: item.raw, message: null, error: "latest edit is unavailable" };
  }

  async list(input: {
    roomId: string;
    cursor: string;
    direction: "forward" | "backward";
    limit: number;
  }): Promise<ToolOutput["list_messages"]> {
    await this.requireJoined(input.roomId);
    const page = await this.matrix.messages(input).catch(() => {
      throw new InboxToolError("unavailable", "couldn't read " + input.roomId + "'s history");
    });
    const converted: Converted[] = [];
    const bridge = this.bridgeLookup(input.roomId);
    let backupReads = 0;
    let extraReads = 0;
    const lookupStart = performance.now();
    const lookupBudget = () => performance.now() - lookupStart < 5_000;
    const takeLookup = () => lookupBudget() && extraReads++ < 12;
    const takeBackup = () => lookupBudget() && backupReads++ < 8;
    const omitted = {
      thread_replies: [] as OmittedEvent[],
      other_events: [] as OmittedEvent[],
      other_count: 0,
      edits_merged: 0,
      reactions: 0,
      redacted: 0,
      state_events: 0,
    };
    const undecryptable: OmittedEvent[] = [];
    const reactions = new Map<string, NonNullable<FormattedMessage["reactions"]>>();
    const bases = new Map<string, Converted>();
    const edits = new Map<string, Converted[]>();
    for (const wire of page.events) {
      const raw = isRecord(wire)
        ? checkMatrixEnvelope(wire as JsonObject, { source: "room_bucket", roomId: input.roomId })
        : null;
      if (!raw) {
        omitted.other_count++;
        if (omitted.other_events.length < 20)
          omitted.other_events.push({
            event_id: "",
            type: "",
            sender: null,
            timestamp: null,
            reason: "invalid_event",
          });
        continue;
      }
      const item = await this.convert(raw, takeBackup, bridge);
      converted.push(item);
      if (!item.message || item.message.threadRoot) continue;
      if (item.message.replacement) {
        const list = edits.get(item.message.eventId) ?? [];
        list.push(item);
        edits.set(item.message.eventId, list);
      } else {
        bases.set(raw.eventId, item);
      }
    }

    const consumedEdits = new Set<string>();
    const messages: Message[] = [];
    for (const base of bases.values()) {
      const candidates = (edits.get(base.raw.eventId) ?? [])
        .filter(
          (item) =>
            item.raw.sender === base.raw.sender &&
            item.raw.originServerTs >= base.raw.originServerTs,
        )
        .sort((a, b) => b.raw.originServerTs - a.raw.originServerTs);
      const latest = candidates[0];
      const selected = await this.applyBundle(base, bridge, takeLookup);
      if (selected.error) {
        base.error = selected.error;
        continue;
      }
      // The server's bundled edit is authoritative when present.
      const message = selected.message?.replacement
        ? selected.message
        : (latest?.message ?? selected.message);
      if (message) messages.push({ ...message, timestamp: base.raw.originServerTs });
      for (const edit of candidates) consumedEdits.add(edit.raw.eventId);
    }

    // A page can cut between an edit and its original. Learn the original directly before
    // trusting the replacement's sender, identity or redaction state.
    for (const [eventId, versions] of edits) {
      if (bases.has(eventId) || versions.some((edit) => edit.raw.eventId === eventId)) continue;
      if (!takeLookup()) break;
      const original = await this.envelope(input.roomId, eventId).catch(() => null);
      if (
        !original ||
        isRedacted(original) ||
        original.stateKey !== undefined ||
        !["m.room.message", "m.room.encrypted"].includes(original.outerType)
      )
        continue;
      const matching = versions
        .filter(
          (edit) =>
            edit.raw.sender === original.sender &&
            edit.raw.originServerTs >= original.originServerTs,
        )
        .sort((a, b) => b.raw.originServerTs - a.raw.originServerTs);
      const latest = matching[0]?.message;
      if (latest) messages.push({ ...latest, timestamp: original.originServerTs });
      for (const edit of matching) consumedEdits.add(edit.raw.eventId);
    }

    const returned = new Set(messages.map((message) => message.eventId));
    for (const { raw, message, error } of converted) {
      const rel = related(raw.content);
      const omittedEvent = {
        event_id: raw.eventId,
        type: raw.outerType,
        sender: raw.sender,
        timestamp: isoTime(raw.originServerTs),
      };
      if (raw.stateKey !== undefined) omitted.state_events++;
      else if (isRedacted(raw)) omitted.redacted++;
      else if (raw.outerType === "m.reaction" || rel.rel_type === "m.annotation") {
        omitted.reactions++;
        const target = str(rel.event_id);
        const key = str(rel.key);
        if (
          raw.outerType === "m.reaction" &&
          rel.rel_type === "m.annotation" &&
          target.startsWith("$") &&
          key
        ) {
          const byTarget = reactions.get(target) ?? [];
          let reaction = byTarget.find((entry) => entry.key === key);
          if (!reaction) {
            reaction = { key, count: 0, senders: [] };
            byTarget.push(reaction);
          }
          if (!reaction.senders.includes(raw.sender)) {
            reaction.senders.push(raw.sender);
            reaction.count++;
          }
          reactions.set(target, byTarget);
        }
      } else if (consumedEdits.has(raw.eventId)) omitted.edits_merged++;
      else if (message?.threadRoot || rel.rel_type === "m.thread") {
        omitted.thread_replies.push({ ...omittedEvent, reason: "thread_reply" });
      } else if (error) {
        undecryptable.push({ ...omittedEvent, reason: "undecryptable", error });
      } else if (!returned.has(raw.eventId)) {
        omitted.other_count++;
        if (omitted.other_events.length < 20) {
          omitted.other_events.push({
            ...omittedEvent,
            reason: raw.outerType === "m.room.message" ? "unsupported" : "not_a_message",
          });
        }
      }
    }

    const names = await this.names(messages.map((message) => message.sender));
    const conversation = await this.account.conversation(input.roomId).catch(() => null);
    messages.sort((a, b) => a.timestamp - b.timestamp);
    return {
      conversation: {
        room_id: input.roomId,
        name: conversation?.name ?? null,
        network: conversation?.network ?? null,
      },
      messages: messages.map((message) => {
        const entries = reactions.get(message.eventId);
        return {
          ...formatMessage(this.preview(message)!, {
            maxText: 4_000,
            senderName: names[message.sender],
          }),
          ...(entries ? { reactions: entries } : {}),
        };
      }),
      order: "oldest first",
      next_cursor: page.cursor,
      direction: input.direction,
      complete: !undecryptable.length,
      raw_event_count: page.events.length,
      undecryptable,
      omitted,
      ...(undecryptable.length
        ? {
            decryption_note:
              undecryptable.length +
              " event(s) in this page could not be decrypted; their text is unavailable. See inbox_status for key backup state.",
          }
        : {}),
    };
  }

  async names(senders: string[]) {
    return this.account
      .senderNames([...new Set(senders)].slice(0, 40))
      .catch((): Record<string, string> => ({}));
  }
}
