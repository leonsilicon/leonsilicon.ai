import { WorkerEntrypoint } from "cloudflare:workers";
import {
  isJsonObject,
  isRecord,
  type MatrixSession,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createBridgeDevice,
  type BridgeDevice,
} from "@-/ai.leonsilicon.services.beeper-crypto-device/_testing";
import { appendSyncCrypto, createMatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";

const peers = new Map<string, Promise<BridgeDevice>>();

export class FixturePeers extends WorkerEntrypoint<{ FIXTURE_ORIGIN: string }> {
  async control(input: unknown) {
    if (!isRecord(input) || !isRecord(input.who)) throw new Error("Invalid fixture request");
    const { who } = input;
    const local = new URL(this.env.FIXTURE_ORIGIN);
    if (
      local.protocol !== "http:" ||
      local.hostname !== "127.0.0.1" ||
      who.homeserver !== local.origin ||
      typeof who.userId !== "string" ||
      typeof who.deviceId !== "string" ||
      typeof who.accessToken !== "string"
    ) {
      throw new Error("Unexpected Matrix fixture");
    }
    const identity: MatrixSession = {
      userId: who.userId,
      deviceId: who.deviceId,
      accessToken: who.accessToken,
      homeserver: local.origin,
    };
    const key = identity.userId + "/" + identity.deviceId;
    const initialized = peers.get(key) ?? createBridgeDevice(identity);
    peers.set(key, initialized);
    const device = await initialized;
    const matrix = createMatrixClient(identity);
    if (input.action === "flush") {
      await device.flush(matrix.request);
      return true;
    }
    if (input.action === "bridge-encrypt") {
      const { roomId, recipient, messages } = input;
      if (
        typeof roomId !== "string" ||
        !isRecord(recipient) ||
        typeof recipient.userId !== "string" ||
        typeof recipient.deviceId !== "string" ||
        !Array.isArray(messages)
      )
        throw new Error("Invalid bridge fixture");
      await device.flush(matrix.request);
      const { toDevice: keys } = await device.shareRoomKey(
        roomId,
        { userId: recipient.userId, deviceId: recipient.deviceId },
        matrix.request,
      );
      const events = [];
      for (const message of messages) {
        if (
          !isRecord(message) ||
          typeof message.id !== "string" ||
          typeof message.sender !== "string" ||
          !isJsonObject(message.content)
        )
          throw new Error("Invalid bridge message");
        events.push(
          await device.encryptRoomEvent(roomId, message.content, {
            event_id: message.id,
            sender: message.sender,
          }),
        );
      }
      return { keys, events };
    }
    if (input.action !== "decrypt" || !isJsonObject(input.event))
      throw new Error("Unexpected fixture request");
    const slice: SyncCryptoInput = {
      toDevice: [],
      deviceLists: { changed: [], left: [] },
      oneTimeKeyCounts: {},
    };
    await matrix.sync({}, (record) => appendSyncCrypto(slice, record));
    await device.receive(slice);
    return device.decrypt(input.event);
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
