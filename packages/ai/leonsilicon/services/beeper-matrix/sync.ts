import {
  checkMatrixEnvelope,
  isRecord,
  type JsonObject,
  type MatrixEnvelope,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { MatrixJsonError, walkJson, type JsonPath } from "#json-stream";

/** Persist the filter version alongside the cursor. Bump it when the projection changes. */
export const syncFilterVersion = 1;
export const matrixLimits = {
  syncBytes: 128 * 1024 * 1024,
  stateBytes: 32 * 1024 * 1024,
  recordBytes: 1024 * 1024,
  syncRecords: 250_000,
  historyBytes: 8 * 1024 * 1024,
  historyEvents: 100,
  uploadBytes: 50 * 1024 * 1024,
  downloadBytes: 64 * 1024 * 1024,
} as const;

const directoryStateTypes = [
  "m.room.name",
  "m.room.canonical_alias",
  "m.room.encryption",
  "m.room.member",
  "m.room.tombstone",
  "m.bridge",
  "uk.half-shot.bridge",
];

export type SyncMode = "bootstrap" | "incremental" | "directory";

export function matrixSyncFilter(mode: SyncMode, roomIds?: readonly string[]): JsonObject {
  const snapshot = mode === "directory";
  return {
    presence: { not_types: ["*"] },
    account_data: { types: snapshot ? ["m.direct"] : ["m.direct", "m.push_rules"] },
    room: {
      ...(roomIds ? { rooms: [...roomIds] } : {}),
      include_leave: !snapshot,
      account_data: { types: ["m.tag"] },
      ephemeral: { not_types: ["*"] },
      state: {
        types: snapshot
          ? [...directoryStateTypes]
          : [
              ...directoryStateTypes,
              "m.room.history_visibility",
              "m.room.create",
              "m.room.power_levels",
            ],
        lazy_load_members: true,
      },
      timeline: { limit: mode === "incremental" ? 50 : 1, lazy_load_members: true },
    },
  };
}

export type RoomBucket = "join" | "leave" | "invite" | "knock";
export type SyncRoomSection = "timeline" | "state" | "account_data";
export type SyncRecord =
  | { kind: "to_device"; event: JsonObject }
  | { kind: "device_list"; list: "changed" | "left"; userId: string }
  | { kind: "one_time_key_count"; algorithm: string; count: number }
  | { kind: "unused_fallback_key_types" }
  | { kind: "unused_fallback_key_type"; algorithm: string }
  | { kind: "account_data"; event: JsonObject; roomId?: string }
  | { kind: "room"; roomId: string; membership: RoomBucket }
  | { kind: "summary"; roomId: string; summary: JsonObject }
  | { kind: "timeline_limited"; roomId: string; limited: boolean }
  | { kind: "timeline_prev_batch"; roomId: string; prevBatch: string }
  | { kind: "state"; roomId: string; event: MatrixEnvelope }
  | { kind: "timeline"; roomId: string; event: MatrixEnvelope }
  | {
      kind: "oversized" | "invalid_room_event";
      roomId: string;
      section: SyncRoomSection;
      eventId?: string;
    };

export type StageSyncRecord = (record: SyncRecord) => void | Promise<void>;

export interface SyncOptions {
  mode?: SyncMode;
  since?: string;
  /** Directory snapshots never send the account cursor. Room scoping is for diagnostic/read requests. */
  roomIds?: readonly string[];
  signal?: AbortSignal;
}

export interface CompletedSync {
  nextBatch: string;
  filterVersion: number;
  bytes: number;
  records: number;
  oversized: number;
}

export function scopeEvent(raw: unknown, roomId: string, eventId?: string): MatrixEnvelope {
  if (!isRecord(raw)) throw new MatrixJsonError("shape");
  const wire = raw as JsonObject;
  const scope =
    eventId === undefined
      ? { source: "room_bucket" as const, roomId }
      : { source: "event_read" as const, roomId, eventId };
  const checked = checkMatrixEnvelope(wire, scope);
  if (!checked) throw new MatrixJsonError("shape");
  return checked;
}

function object(value: unknown): JsonObject {
  if (!isRecord(value)) throw new MatrixJsonError("shape");
  return value as JsonObject;
}

function string(value: unknown, prefix = ""): string {
  if (typeof value !== "string" || !value || !value.startsWith(prefix) || value.length > 2048)
    throw new MatrixJsonError("shape");
  return value;
}

const roomBuckets: readonly string[] = ["join", "leave", "invite", "knock"];

export async function captureMatrixSync(
  body: ReadableStream<Uint8Array>,
  stage: StageSyncRecord,
): Promise<CompletedSync> {
  let nextBatch: string | undefined;
  let records = 0;
  let oversized = 0;
  const emit: StageSyncRecord = (record) => {
    if (++records > matrixLimits.syncRecords) throw new MatrixJsonError("byte_limit");
    if (record.kind === "oversized") oversized++;
    return stage(record);
  };
  const scalar = (read: (value: unknown) => void | Promise<void>) => ({
    expect: "scalar" as const,
    read(value: unknown, tooLarge: boolean) {
      if (tooLarge) throw new MatrixJsonError("byte_limit");
      return read(value);
    },
  });
  const accountEvent = (value: unknown): JsonObject => {
    const event = object(value);
    string(event.type);
    object(event.content);
    return event;
  };
  const select = (path: JsonPath) => {
    const [root, bucket, roomKey, section, field] = path;
    const depth = path.length;
    if (depth === 0) return { expect: "{" as const };
    if (root === "next_batch" && depth === 1) {
      return scalar((value) => {
        nextBatch = string(value);
      });
    }
    if (root === "account_data" || root === "to_device") {
      if (depth === 1) return { expect: "{" as const };
      if (bucket !== "events") return undefined;
      if (depth === 2) return { expect: "[" as const };
      if (depth !== 3) return undefined;
      return {
        expect: "{" as const,
        read(value: unknown, tooLarge: boolean) {
          if (tooLarge) throw new MatrixJsonError("byte_limit");
          const event = accountEvent(value);
          if (root === "to_device") string(event.sender, "@");
          return emit({ kind: root, event });
        },
      };
    }
    if (root === "device_lists") {
      if (depth === 1) return { expect: "{" as const };
      if (bucket !== "changed" && bucket !== "left") return undefined;
      if (depth === 2) return { expect: "[" as const };
      if (depth === 3)
        return scalar((value) =>
          emit({ kind: "device_list", list: bucket, userId: string(value, "@") }),
        );
    }
    if (root === "device_one_time_keys_count") {
      if (depth === 1) return { expect: "{" as const };
      if (depth === 2)
        return scalar((value) => {
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
            throw new MatrixJsonError("shape");
          return emit({ kind: "one_time_key_count", algorithm: string(bucket), count: value });
        });
    }
    if (root === "device_unused_fallback_key_types") {
      if (depth === 1)
        return {
          expect: "[" as const,
          open: () => emit({ kind: "unused_fallback_key_types" }),
        };
      if (depth === 2)
        return scalar((value) =>
          emit({ kind: "unused_fallback_key_type", algorithm: string(value) }),
        );
    }
    if (root !== "rooms") return undefined;
    if (depth === 1) return { expect: "{" as const };
    if (typeof bucket !== "string" || !roomBuckets.includes(bucket)) return undefined;
    const membership = bucket as RoomBucket;
    if (depth === 2) return { expect: "{" as const };
    const roomId = string(roomKey, "!");
    if (depth === 3)
      return {
        expect: "{" as const,
        open: () => emit({ kind: "room", roomId, membership }),
      };
    // Invite/knock state is stripped and has no authoritative event ID or timestamp.
    if (membership === "invite" || membership === "knock") return undefined;
    if (section === "summary" && depth === 4)
      return {
        expect: "{" as const,
        read(value: unknown, tooLarge: boolean) {
          if (tooLarge) throw new MatrixJsonError("byte_limit");
          return emit({ kind: "summary", roomId, summary: object(value) });
        },
      };
    if (section !== "timeline" && section !== "state" && section !== "account_data")
      return undefined;
    if (depth === 4) return { expect: "{" as const };
    if (depth === 5 && section === "timeline") {
      if (field === "limited")
        return scalar((value) => {
          if (typeof value !== "boolean") throw new MatrixJsonError("shape");
          return emit({ kind: "timeline_limited", roomId, limited: value });
        });
      if (field === "prev_batch")
        return scalar((value) => {
          if (value !== "")
            return emit({ kind: "timeline_prev_batch", roomId, prevBatch: string(value) });
        });
    }
    if (field !== "events") return undefined;
    if (depth === 5) return { expect: "[" as const };
    if (depth !== 6) return undefined;
    return {
      expect: "{" as const,
      read(value: unknown, tooLarge: boolean, eventId?: string) {
        if (tooLarge) return emit({ kind: "oversized", roomId, section, eventId });
        if (isRecord(value) && value.room_id !== undefined && value.room_id !== roomId)
          throw new MatrixJsonError("shape");
        let record: SyncRecord;
        try {
          if (section === "account_data")
            record = { kind: section, roomId, event: accountEvent(value) };
          else {
            const event = scopeEvent(value, roomId);
            if (section === "state" && event.stateKey === undefined)
              throw new MatrixJsonError("shape");
            record = { kind: section, event, roomId };
          }
        } catch (error) {
          if (!(error instanceof MatrixJsonError)) throw error;
          const id = isRecord(value) ? value.event_id : undefined;
          record = {
            kind: "invalid_room_event",
            roomId,
            section,
            eventId: typeof id === "string" && /^\$[^\s]{1,511}$/.test(id) ? id : undefined,
          };
        }
        return emit(record);
      },
    };
  };

  const bytes = await walkJson(
    body,
    {
      maxBytes: matrixLimits.syncBytes,
      maxRecordBytes: matrixLimits.recordBytes,
    },
    select,
  );
  if (!nextBatch) throw new MatrixJsonError("shape");
  return { nextBatch, filterVersion: syncFilterVersion, bytes, records, oversized };
}

/** Use on a bounded durable slice, after capture succeeds. Preserve server to-device ordering. */
export function appendSyncCrypto(input: SyncCryptoInput, record: SyncRecord): void {
  switch (record.kind) {
    case "to_device":
      input.toDevice.push(record.event);
      break;
    case "device_list":
      input.deviceLists[record.list].push(record.userId);
      break;
    case "one_time_key_count":
      Object.defineProperty(input.oneTimeKeyCounts, record.algorithm, {
        value: record.count,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      break;
    case "unused_fallback_key_types":
      input.unusedFallbackKeyTypes ??= [];
      break;
    case "unused_fallback_key_type":
      (input.unusedFallbackKeyTypes ??= []).push(record.algorithm);
      break;
  }
}
