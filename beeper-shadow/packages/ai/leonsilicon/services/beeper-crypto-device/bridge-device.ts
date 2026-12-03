import {
  checkDecryptedMessage,
  checkMatrixEnvelope,
  isEncryptedEnvelope,
  isRecord,
  type JsonObject,
  type MatrixIdentity,
  type MatrixTransport,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { loadMatrixCrypto } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import { restoreSession } from "#backup";
import { flushOutgoing, isJsonObject } from "#outgoing";

export interface BridgeKeyShare {
  toDevice: JsonObject[];
  claimedOneTimeKey: boolean;
}

export interface BridgeDevice {
  shareRoomKey(
    roomId: string,
    target: MatrixIdentity,
    send: MatrixTransport["request"],
  ): Promise<BridgeKeyShare>;
  flush(send: MatrixTransport["request"]): Promise<void>;
  receive(input: SyncCryptoInput): Promise<void>;
  decrypt(event: JsonObject): Promise<ReturnType<typeof checkDecryptedMessage>>;
  installBackup(base64: string, version: string): Promise<void>;
  restore(
    roomId: string,
    sessionId: string,
    fetchSession: (version: string) => Promise<unknown>,
  ): Promise<boolean>;
  encryptRoomEvent(
    roomId: string,
    content: JsonObject,
    envelope?: { type?: string; event_id?: string; origin_server_ts?: number; sender?: string },
  ): Promise<JsonObject>;
  /** Create a Matrix v1 backup of a session the bridge already shared. */
  backupSession(
    roomId: string,
    sessionId: string,
    existingPublicKey?: string,
  ): Promise<{
    decryptionKey: string | null;
    publicKey: string;
    session: JsonObject;
  }>;
  close(): void;
}

export async function createBridgeDevice(who: MatrixIdentity): Promise<BridgeDevice> {
  const c = loadMatrixCrypto();
  const { userId, deviceId } = who;
  using user = new c.UserId(userId);
  using device = new c.DeviceId(deviceId);
  const machine = await c.OlmMachine.initialize(user, device);
  const tracked = new Set<string>();

  return {
    flush: (send) => flushOutgoing(machine, send),
    async receive(slice) {
      using lists = new c.DeviceLists(
        slice.deviceLists.changed.map((id) => new c.UserId(id)),
        slice.deviceLists.left.map((id) => new c.UserId(id)),
      );
      const processed = await machine.receiveSyncChanges(
        JSON.stringify(slice.toDevice),
        lists,
        new Map(Object.entries(slice.oneTimeKeyCounts)),
        new Set(slice.unusedFallbackKeyTypes),
      );
      for (const event of processed) event.free();
    },
    async decrypt(event) {
      const scoped =
        typeof event.room_id === "string" &&
        checkMatrixEnvelope(event, { source: "room_bucket", roomId: event.room_id });
      if (!scoped || !isEncryptedEnvelope(scoped)) throw new Error("Expected encrypted test event");
      using room = new c.RoomId(scoped.roomId);
      using settings = new c.DecryptionSettings(c.TrustRequirement.Untrusted);
      try {
        using plaintext = await machine.decryptRoomEvent(JSON.stringify(event), room, settings);
        using shield = plaintext.shieldState(false);
        return checkDecryptedMessage(
          scoped,
          JSON.parse(plaintext.event) as JsonObject,
          shield.code === c.ShieldStateCode.MismatchedSender,
        );
      } catch (error) {
        if (error instanceof c.MegolmDecryptionError) {
          using decryptionError = error;
          throw new Error(
            "Independent Matrix device could not decrypt. Code " + String(decryptionError.code),
          );
        }
        throw error;
      }
    },
    async installBackup(base64, version) {
      using key = c.BackupDecryptionKey.fromBase64(base64);
      await machine.saveBackupDecryptionKey(key, version);
    },
    async restore(roomId, sessionId, fetchSession) {
      return restoreSession(machine, roomId, sessionId, fetchSession);
    },
    async shareRoomKey(roomId, target, send) {
      if (!tracked.has(target.userId)) {
        await machine.updateTrackedUsers([new c.UserId(target.userId)]);
        await flushOutgoing(machine, send);
        tracked.add(target.userId);
      }
      using claim = await machine.getMissingSessions([new c.UserId(target.userId)]);
      let claimedOneTimeKey = false;
      if (claim) {
        const response = await send("POST", "/_matrix/client/v3/keys/claim", {
          one_time_keys: { [target.userId]: { [target.deviceId]: "signed_curve25519" } },
        });
        const responseKeys = isRecord(response) ? response.one_time_keys : undefined;
        const userKeys = isRecord(responseKeys) ? responseKeys[target.userId] : undefined;
        const deviceKeys = isRecord(userKeys) ? userKeys[target.deviceId] : undefined;
        claimedOneTimeKey = isRecord(deviceKeys) && Object.keys(deviceKeys).length > 0;
        await machine.markRequestAsSent(claim.id, claim.type, JSON.stringify(response));
      }

      using room = new c.RoomId(roomId);
      using settings = new c.EncryptionSettings();
      settings.sharingStrategy = c.CollectStrategy.allDevices();
      // The SDK places signed sender_device_keys in the directly shared Olm payload.
      const requests = await machine.shareRoomKey(room, [new c.UserId(target.userId)], settings);
      const toDevice: JsonObject[] = [];
      try {
        for (const request of requests) {
          const body: unknown = JSON.parse(request.body);
          const messages = isRecord(body) ? body.messages : undefined;
          const devices = isRecord(messages) ? messages[target.userId] : undefined;
          const content = isRecord(devices) ? devices[target.deviceId] : undefined;
          if (isJsonObject(content))
            toDevice.push({ type: request.event_type, sender: userId, content });
          await machine.markRequestAsSent(request.id, request.type, "{}");
        }
      } finally {
        for (const request of requests) request.free();
      }
      return { toDevice, claimedOneTimeKey };
    },

    async encryptRoomEvent(roomId, content, envelope) {
      using room = new c.RoomId(roomId);
      const encrypted: unknown = JSON.parse(
        await machine.encryptRoomEvent(
          room,
          envelope?.type ?? "m.room.message",
          JSON.stringify(content),
        ),
      );
      if (!isJsonObject(encrypted)) throw new Error("Expected encrypted Matrix event content");
      return {
        type: "m.room.encrypted",
        event_id: envelope?.event_id ?? `$${crypto.randomUUID()}`,
        origin_server_ts: envelope?.origin_server_ts ?? Date.now(),
        sender: envelope?.sender ?? userId,
        room_id: roomId,
        content: encrypted,
      };
    },

    async backupSession(roomId, sessionId, existingPublicKey) {
      const exportJson = await machine.exportRoomKeys((session) => {
        using key = session;
        using room = key.roomId;
        return key.sessionId === sessionId && room.toString() === roomId;
      });
      const keys: unknown = JSON.parse(exportJson);
      const key: unknown = Array.isArray(keys) ? keys[0] : undefined;
      if (!isRecord(key)) throw new Error("The bridge has no session to back up");

      using backupKey = existingPublicKey ? undefined : c.BackupDecryptionKey.createRandomKey();
      using generated = backupKey?.megolmV1PublicKey;
      const publicKey = existingPublicKey ?? generated?.publicKeyBase64;
      if (!publicKey) throw new Error("Missing test backup public key");
      using curve = new c.Curve25519PublicKey(publicKey);
      using encryption = c.PkEncryption.fromKey(curve);
      const { room_id: _room, session_id: _id, ...sessionData } = key;
      using encrypted = encryption.encryptString(JSON.stringify(sessionData));
      const base64 = encrypted.toBase64();
      return {
        decryptionKey: backupKey?.toBase64() ?? null,
        publicKey,
        session: {
          first_message_index:
            typeof key.session_key === "string"
              ? new DataView(
                  Uint8Array.from(atob(key.session_key), (byte) => byte.charCodeAt(0)).buffer,
                ).getUint32(1)
              : 0,
          forwarded_count: 0,
          is_verified: false,
          session_data: {
            ephemeral: base64.ephemeralKey,
            mac: base64.mac,
            ciphertext: base64.ciphertext,
          },
        },
      };
    },

    close() {
      machine.close();
    },
  };
}
