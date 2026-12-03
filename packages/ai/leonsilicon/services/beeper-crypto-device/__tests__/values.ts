import type { JsonObject, SyncCryptoInput } from "@-/ai.leonsilicon.services.beeper-contracts";

export const owner = { userId: "@owner:test", deviceId: "PRIMARY" };
export const second = { ...owner, deviceId: "SECOND" };
export const bridge = { userId: "@bridge:test", deviceId: "BRIDGE" };
export const newBridge = { ...bridge, deviceId: "NEW_BRIDGE" };
export const departed = { userId: "@departed:test", deviceId: "LEFT" };
export const unrelated = { userId: "@unrelated:test", deviceId: "UNRELATED" };
export const bulkSender = { userId: "@bulk:test", deviceId: "BULK" };
export const roomId = "!bridge:test";
export const retryRoomId = "!retry:test";
export const backupVersion = "1";

export function text(body: string) {
  return { msgtype: "m.text", body };
}

export function wire(
  room: string,
  sender: string,
  content: JsonObject,
  id = "$" + crypto.randomUUID(),
): JsonObject {
  return {
    type: "m.room.encrypted",
    event_id: id,
    origin_server_ts: Date.now(),
    room_id: room,
    sender,
    content,
  };
}

export function sync(toDevice: JsonObject[], changed: string[] = []): SyncCryptoInput {
  return {
    toDevice,
    deviceLists: { changed, left: [] },
    oneTimeKeyCounts: { signed_curve25519: 48 },
    unusedFallbackKeyTypes: ["signed_curve25519"],
  };
}
