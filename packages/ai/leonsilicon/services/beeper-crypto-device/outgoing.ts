import {
  isRecord,
  type JsonObject,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { loadMatrixCrypto, type OlmMachine } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";

import { CryptoRequestDeferred, CryptoRequestParked } from "#errors";

export const matrixClient = "/_matrix/client/v3";
type Outgoing = Awaited<ReturnType<OlmMachine["outgoingRequests"]>>[number];
type Send = MatrixTransport["request"];

/** The bound Matrix transport returns parsed JSON. */
export function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value);
}

export function isDefiniteRejection(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.status === "number" &&
    [400, 401, 403, 404, 429].includes(error.status)
  );
}

export function requestBody(request: { body: string }): JsonObject {
  const body: unknown = JSON.parse(request.body);
  if (!isJsonObject(body)) throw new Error("Invalid Matrix crypto request body");
  return body;
}

export async function acknowledge(machine: OlmMachine, request: Outgoing, response: unknown) {
  if (!isJsonObject(response)) throw new Error("Invalid Matrix crypto response");
  if (request.id !== undefined)
    await machine.markRequestAsSent(request.id, request.type, JSON.stringify(response));
}

export async function digest(value: string): Promise<string> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  ).toHex();
}

function uploadIdentity(machine: OlmMachine): string {
  using user = machine.userId;
  using device = machine.deviceId;
  using keys = machine.identityKeys;
  using ed25519 = keys.ed25519;
  using curve25519 = keys.curve25519;
  return JSON.stringify([
    user.toString(),
    device.toString(),
    ed25519.toBase64(),
    curve25519.toBase64(),
  ]);
}

export async function flushOutgoing(
  machine: OlmMachine,
  send: Send,
  sql?: SqlStorage,
  reconciliation?: { userId: string; deviceId: string; ed25519: string; curve25519: string },
) {
  const c = loadMatrixCrypto();
  const requests = await machine.outgoingRequests();
  let sawUpload = false;
  try {
    sql?.exec(`DELETE FROM beeper_crypto_upload_intent WHERE effect_key NOT IN
      (SELECT effect_key FROM beeper_crypto_effect WHERE kind='upload')`);
    const recorded = sql
      ?.exec<{ effect_key: string; device: string; body: string; response: string }>(
        "SELECT * FROM beeper_crypto_upload_intent WHERE response IS NOT NULL LIMIT 1",
      )
      .toArray()[0];
    if (recorded) {
      if (
        recorded.device !== uploadIdentity(machine) ||
        recorded.effect_key !== "this-device:" + (await digest(recorded.body))
      )
        throw new CryptoRequestParked("upload");
      const pending = requests.find(
        (request) => request instanceof c.KeysUploadRequest && request.body === recorded.body,
      );
      // An exact outstanding SDK request still needs its recorded reply. A missing or different
      // request no longer represents this upload, whose provider acknowledgement is durable.
      if (pending) await acknowledge(machine, pending, JSON.parse(recorded.response));
      settled(sql, "upload", recorded.effect_key);
    }
    for (const request of requests) {
      if (request instanceof c.KeysQueryRequest) {
        await acknowledge(
          machine,
          request,
          await send("POST", matrixClient + "/keys/query", requestBody(request)),
        );
      } else if (request instanceof c.KeysUploadRequest) {
        if (recorded?.body === request.body) continue;
        sawUpload = true;
        const body = requestBody(request);
        const key = "this-device:" + (await digest(request.body));
        const pending = sql
          ?.exec<{ effect_key: string }>(
            "SELECT effect_key FROM beeper_crypto_effect WHERE kind='upload' LIMIT 1",
          )
          .toArray()[0]?.effect_key;
        if (pending) {
          if (!reconciliation || pending !== key) throw new CryptoRequestParked("upload");
          const { userId, deviceId, ed25519, curve25519 } = reconciliation;
          const profile = await send("POST", matrixClient + "/keys/query", {
            device_keys: { [userId]: [deviceId] },
          });
          if (
            !isJsonObject(profile) ||
            !isJsonObject(profile.device_keys) ||
            (isJsonObject(profile.failures) && Object.keys(profile.failures).length)
          )
            throw new CryptoRequestParked("upload");
          const devices = profile.device_keys[userId];
          if (!isJsonObject(devices)) throw new CryptoRequestParked("upload");
          const advertised = devices[deviceId];
          if (
            advertised !== undefined &&
            (!isJsonObject(advertised) ||
              !isJsonObject(advertised.keys) ||
              advertised.user_id !== userId ||
              advertised.device_id !== deviceId ||
              advertised.keys["ed25519:" + deviceId] !== ed25519 ||
              advertised.keys["curve25519:" + deviceId] !== curve25519)
          )
            throw new CryptoRequestParked("upload");
        }
        reserve(sql, "upload", key);
        if (sql)
          sql.exec(
            "INSERT OR IGNORE INTO beeper_crypto_upload_intent VALUES (?,?,?,NULL)",
            key,
            uploadIdentity(machine),
            request.body,
          );
        let response: unknown;
        try {
          response = await send("POST", matrixClient + "/keys/upload", body);
        } catch (error) {
          if (
            !sql ||
            (!pending && (isDefiniteRejection(error) || error instanceof CryptoRequestDeferred))
          ) {
            settled(sql, "upload", key);
            throw error;
          }
          throw new CryptoRequestParked("upload");
        }
        if (
          !isJsonObject(response) ||
          !isJsonObject(response.one_time_key_counts) ||
          Object.values(response.one_time_key_counts).some(
            (count) => !Number.isSafeInteger(count) || Number(count) < 0,
          )
        )
          throw new CryptoRequestParked("upload");
        sql?.exec(
          "UPDATE beeper_crypto_upload_intent SET response=? WHERE effect_key=?",
          JSON.stringify(response),
          key,
        );
        await acknowledge(machine, request, response);
        settled(sql, "upload", key);
      }
      // Room shares are dispatched only from the room-scoped send path, after its roster check.
      // Interactive verification and unsolicited transfers have no worker-side authorization.
    }
    if (
      !sawUpload &&
      sql?.exec("SELECT 1 FROM beeper_crypto_effect WHERE kind='upload' LIMIT 1").toArray().length
    )
      throw new CryptoRequestParked("upload");
  } finally {
    for (const request of requests) request.free();
  }
}

export function reserve(sql: SqlStorage | undefined, kind: string, key: string) {
  sql?.exec(
    "INSERT OR IGNORE INTO beeper_crypto_effect (kind, effect_key) VALUES (?, ?)",
    kind,
    key,
  );
}

export function settled(sql: SqlStorage | undefined, kind: string, key: string) {
  sql?.exec("DELETE FROM beeper_crypto_effect WHERE kind = ? AND effect_key = ?", kind, key);
  if (kind === "upload")
    sql?.exec("DELETE FROM beeper_crypto_upload_intent WHERE effect_key=?", key);
}

export function initializeEffects(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_effect (
    kind TEXT NOT NULL, effect_key TEXT NOT NULL, PRIMARY KEY (kind, effect_key)
  ) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_upload_intent (
    effect_key TEXT PRIMARY KEY, device TEXT NOT NULL, body TEXT NOT NULL, response TEXT
  ) WITHOUT ROWID`);
}
