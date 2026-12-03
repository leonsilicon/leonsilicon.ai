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

export function createInboxMatrix(transport: MatrixTransport): InboxMatrix {
  async function get(path: string) {
    const response = await transport.request("GET", path);
    if (!isRecord(response)) throw new InboxToolError("unavailable", "invalid Matrix response");
    return response as JsonObject;
  }

  return {
    request: (method, path, body) => transport.request(method, path, body),
    event: (roomId, eventId) => get(roomPath(roomId) + "/event/" + encodeURIComponent(eventId)),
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
}
