import {
  isJsonObject,
  isRecord,
  type JsonObject,
  type MatrixTransport,
  type RoomEncryptionContext,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { InboxToolError } from "#args";
import type { InboxMatrix } from "#ports";

export const matrixPath = "/_matrix/client/v3";
export const roomPath = (roomId: string) => matrixPath + "/rooms/" + encodeURIComponent(roomId);
export function httpStatus(error: unknown) {
  return isRecord(error) && typeof error.status === "number" ? error.status : 0;
}

export function matrixNotFound(error: unknown) {
  return isRecord(error) && error.status === 404 && error.errcode === "M_NOT_FOUND";
}

export function createInboxMatrix(
  transport: MatrixTransport,
  options: { unbundledEdits?: boolean } = {},
): InboxMatrix {
  async function get(path: string) {
    const response = await transport.request("GET", path);
    if (!isRecord(response)) throw new InboxToolError("unavailable", "invalid Matrix response");
    return response as JsonObject;
  }

  const matrix: InboxMatrix = {
    request: (method, path, body) => transport.request(method, path, body),
    async event(roomId, eventId) {
      const event = await get(roomPath(roomId) + "/event/" + encodeURIComponent(eventId));
      return event.room_id === undefined ? { ...event, room_id: roomId } : event;
    },
    async messages({ roomId, cursor, direction, limit }) {
      const query = new URLSearchParams({
        dir: direction === "forward" ? "f" : "b",
        limit: String(limit),
      });
      if (cursor) query.set("from", cursor);
      const page = await get(roomPath(roomId) + "/messages?" + query);
      if (
        !Array.isArray(page.chunk) ||
        page.chunk.length > limit ||
        (page.end !== undefined && (typeof page.end !== "string" || page.end.length > 8_192))
      ) {
        throw new InboxToolError("unavailable", "invalid Matrix history page");
      }
      return {
        events: page.chunk,
        cursor: typeof page.end === "string" && page.end ? page.end : null,
      };
    },
    async joinedUsers(roomId) {
      const { joined } = await get(roomPath(roomId) + "/joined_members");
      if (!isJsonObject(joined) || Object.keys(joined).length > 10_000) {
        throw new InboxToolError("unavailable", "invalid joined membership");
      }
      return Object.keys(joined)
        .filter((user) => user.startsWith("@"))
        .sort();
    },
    async encryption(roomId) {
      const path = roomPath(roomId) + "/state/";
      const state = await get(path + "m.room.encryption/").catch((error: unknown) => {
        if (matrixNotFound(error)) return null;
        throw error;
      });
      if (!state) return null;
      if (state.algorithm !== "m.megolm.v1.aes-sha2") {
        throw new InboxToolError("unavailable", "unsupported room encryption algorithm");
      }
      const history = await get(path + "m.room.history_visibility/").catch((error: unknown) => {
        if (matrixNotFound(error)) return { history_visibility: "shared" };
        throw error;
      });
      const { history_visibility: historyVisibility } = history;
      if (
        historyVisibility !== "shared" &&
        historyVisibility !== "joined" &&
        historyVisibility !== "invited" &&
        historyVisibility !== "world_readable"
      ) {
        throw new InboxToolError("unavailable", "unsupported room history visibility");
      }
      const policy: RoomEncryptionContext = {
        roomId,
        joinedUsers: [],
        algorithm: state.algorithm,
        historyVisibility,
      };
      if (
        typeof state.rotation_period_ms === "number" &&
        Number.isSafeInteger(state.rotation_period_ms) &&
        state.rotation_period_ms > 0
      ) {
        policy.rotationPeriodMs = state.rotation_period_ms;
      }
      if (
        typeof state.rotation_period_msgs === "number" &&
        Number.isSafeInteger(state.rotation_period_msgs) &&
        state.rotation_period_msgs > 0
      ) {
        policy.rotationPeriodMessages = state.rotation_period_msgs;
      }
      return policy;
    },
  };
  if (options.unbundledEdits)
    matrix.eventsAfter = async (roomId, eventId) => {
      const limit = 50;
      const page = await get(
        roomPath(roomId) + "/context/" + encodeURIComponent(eventId) + "?limit=" + limit,
      );
      if (
        !isJsonObject(page.event) ||
        page.event.event_id !== eventId ||
        (page.event.room_id !== undefined && page.event.room_id !== roomId) ||
        !Array.isArray(page.events_after) ||
        page.events_after.length > limit
      )
        throw new InboxToolError("unavailable", "invalid Matrix edit stream context");
      const events: unknown[] = [...page.events_after];
      if (!events.length && page.end === undefined) return events;
      if (typeof page.end !== "string" || !page.end || page.end.length > 8_192)
        throw new InboxToolError("unavailable", "Matrix edit stream coverage is unknown");
      let cursor = page.end;
      const seen = new Set([cursor]);
      for (let lap = 0; lap < 3; lap++) {
        const next = await matrix.messages({ roomId, cursor, direction: "forward", limit });
        events.push(...next.events);
        if (!next.cursor || !next.events.length) return events;
        if (seen.has(next.cursor)) break;
        seen.add(next.cursor);
        cursor = next.cursor;
      }
      throw new InboxToolError("unavailable", "Matrix edit stream exceeds the direct-read window");
    };
  return matrix;
}
