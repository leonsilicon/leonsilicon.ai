import assert from "node:assert/strict";
import {
  checkMatrixEnvelope,
  isEncryptedEnvelope,
  type JsonObject,
  type MatrixIdentity,
  type MatrixTransport,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { loadMatrixCrypto, wasmMemoryBytes } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import { createBridgeDevice, type BridgeDevice } from "#bridge-device";
import { openCryptoDevice, type CryptoContext } from "#crypto-device";
import { backupSessionPath } from "#backup";
import { roomStores } from "#room-store";
import type { OutboundRoom } from "#outbound";
import { owner, newBridge, bulkSender, sync, backupVersion } from "#test-values";

interface Env {
  DEVICE: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  MATRIX_ORIGIN: string;
}

export interface Profile {
  openMs: number;
  peakWasmBytes: number;
  inboundKeys: number;
  stats: ReturnType<Awaited<ReturnType<typeof openCryptoDevice>>["stats"]>;
}

export class TestDevice {
  readonly #ctx: CryptoContext;
  readonly #env: Env;
  readonly #peers = new Map<string, BridgeDevice>();

  constructor(ctx: CryptoContext, env: Env) {
    this.#ctx = ctx;
    this.#env = env;
  }

  #request(who: MatrixIdentity): MatrixTransport["request"] {
    const origin = new URL(this.#env.MATRIX_ORIGIN);
    assert.equal(origin.protocol, "http:");
    assert.equal(origin.hostname, "127.0.0.1");
    assert.ok(origin.port);
    return async (method, path, body) => {
      assert.ok(path.startsWith("/_matrix/client/v3/"));
      const response = await fetch(origin.origin + path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          "x-user": who.userId,
          "x-device": who.deviceId,
        },
      });
      if (!response.ok) {
        const code = await json<{ errcode?: string }>(response);
        throw Object.assign(new Error("Fake Matrix request failed"), {
          status: response.status,
          errcode: code.errcode,
        });
      }
      return response.json();
    };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const answer = await this.#execute(request);
      return Response.json(answer);
    } catch (error) {
      return new Response(error instanceof Error ? error.stack : String(error), { status: 500 });
    }
  }

  async #execute(request: Request): Promise<unknown> {
    const path = new URL(request.url).pathname;
    if (path === "/backup-key") {
      const c = loadMatrixCrypto();
      using key = c.BackupDecryptionKey.createRandomKey();
      using publicKey = key.megolmV1PublicKey;
      return { base64: key.toBase64(), publicKey: publicKey.publicKeyBase64 };
    }
    if (path.startsWith("/peer/")) {
      const input = await json<{
        who: MatrixIdentity;
        slice: SyncCryptoInput;
        room: string;
        content: JsonObject;
        event: JsonObject;
        base64: string;
        sessionId: string;
        target?: MatrixIdentity;
        publicKey?: string;
      }>(request);
      const send = this.#request(input.who);
      const key = JSON.stringify(input.who);
      let peer = this.#peers.get(key);
      if (!peer) {
        peer = await createBridgeDevice(input.who);
        this.#peers.set(key, peer);
      }
      switch (path) {
        case "/peer/flush":
          await peer.flush(send);
          return true;
        case "/peer/share": {
          const share = await peer.shareRoomKey(input.room, input.target ?? owner, send);
          const event = await peer.encryptRoomEvent(input.room, input.content);
          return { share, event };
        }
        case "/peer/share-control": {
          const share = await peer.shareRoomKey(input.room, owner, send);
          const event = await peer.encryptRoomEvent(input.room, input.content, {
            type: "m.room.redaction",
          });
          return { share, event };
        }
        case "/peer/receive":
          await peer.receive(input.slice);
          return true;
        case "/peer/decrypt":
          return peer.decrypt(input.event);
        case "/peer/export":
          return peer.backupSession(input.room, input.sessionId, input.publicKey);
        case "/peer/restore":
          await peer.installBackup(input.base64, backupVersion);
          return peer.restore(input.room, input.sessionId, (version) =>
            send("GET", backupSessionPath(input.room, input.sessionId, version)),
          );
      }
    }

    const started = performance.now();
    if (path === "/wrong-device-cold") {
      await assert.rejects(openCryptoDevice(this.#ctx, newBridge));
      return true;
    }
    const device = await openCryptoDevice(this.#ctx, owner);
    const openMs = performance.now() - started;
    let peakWasmBytes = wasmMemoryBytes();
    const profile = (): Profile => ({
      openMs,
      peakWasmBytes,
      stats: device.stats(),
      inboundKeys: this.#ctx.storage.sql
        .exec<{ count: number }>("SELECT count(*) AS count FROM room_key_age")
        .one().count,
    });
    const send = this.#request(owner);
    switch (path) {
      case "/open":
        return profile();
      case "/identity":
        return device.identity();
      case "/flush":
        await device.flush(send);
        return true;
      case "/interrupt-upload-settlement":
        this.#ctx.storage.sql
          .exec(`CREATE TRIGGER stop_upload_settlement BEFORE DELETE ON beeper_crypto_effect
          WHEN OLD.kind='upload' BEGIN SELECT RAISE(ABORT, 'fixture interruption after SDK acknowledgement'); END`);
        return true;
      case "/resume-upload-settlement":
        this.#ctx.storage.sql.exec("DROP TRIGGER stop_upload_settlement");
        await device.reconcileUpload(send);
        return true;
      case "/receive":
        await device.receive(await json<SyncCryptoInput>(request));
        return true;
      case "/decrypt": {
        const event = await json<JsonObject>(request);
        if (typeof event.room_id !== "string") throw new Error("Expected room ID");
        const envelope = checkMatrixEnvelope(event, {
          source: "room_bucket",
          roomId: event.room_id,
        });
        assert.ok(envelope && isEncryptedEnvelope(envelope));
        return device.decrypt(envelope, undefined, send);
      }
      case "/encrypt": {
        const { room, content } = await json<{ room: OutboundRoom; content: JsonObject }>(request);
        return device.encryptMessage({ room, content, transport: send });
      }
      case "/current": {
        const { room, sessionId } = await json<{ room: OutboundRoom; sessionId: string }>(request);
        await device.assertOutboundCurrent(room, sessionId, send);
        return true;
      }
      case "/install-backup": {
        const { base64, publicKey } = await json<{ base64: string; publicKey: string }>(request);
        return device.setBackupKey(base64, backupVersion, publicKey);
      }
      case "/backup":
        return device.flushBackup(send);
      case "/restore": {
        const { room, sessionId } = await json<{ room: string; sessionId: string }>(request);
        return device.restoreFromBackup(room, sessionId, (version) =>
          send("GET", backupSessionPath(room, sessionId, version)),
        );
      }
      case "/prune": {
        const { now, protect } = await json<{ now: number; protect?: string }>(request);
        return device.prune({ now, pendingSince: (room) => (room === protect ? now : undefined) });
      }
      case "/age-keys": {
        const { at } = await json<{ at: number }>(request);
        this.#ctx.storage.sql.exec(
          "UPDATE room_key_age SET first_seen_at=?, last_used_at=?",
          at,
          at,
        );
        return true;
      }
      case "/outbound-count": {
        const { sql } = this.#ctx.storage;
        return sql
          .exec<{ count: number }>(
            "SELECT count(*) AS count FROM idb_record WHERE store=?",
            roomStores(sql).outbound,
          )
          .one().count;
      }
      case "/bulk": {
        const { from, to } = await json<{ from: number; to: number }>(request);
        const who = { ...bulkSender, deviceId: bulkSender.deviceId + "_" + from };
        const sender = await createBridgeDevice(who);
        try {
          const bulkSend = this.#request(who);
          for (let i = from; i < to; i++) {
            const share = await sender.shareRoomKey("!bulk" + i + ":test", owner, bulkSend);
            await device.receive(sync(share.toDevice));
            if (i % 12 === 0) peakWasmBytes = Math.max(peakWasmBytes, wasmMemoryBytes());
          }
        } finally {
          sender.close();
        }
        peakWasmBytes = Math.max(peakWasmBytes, wasmMemoryBytes());
        return profile();
      }
      case "/wrong-device":
        await assert.rejects(openCryptoDevice(this.#ctx, newBridge), /does not match/i);
        return true;
      default:
        throw new Error("Unexpected crypto test route");
    }
  }
}

async function json<T>(body: Request | Response): Promise<T> {
  return (await body.json()) as T;
}

export default {
  fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === "/healthz") return new Response("Ready");
    return env.DEVICE.getByName("beeper-crypto").fetch(request);
  },
};
