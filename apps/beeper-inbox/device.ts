import { Buffer } from "node:buffer";
import { createPublicKey, verify } from "node:crypto";
import {
  isJsonObject,
  isRecord,
  type JsonObject,
  type JsonValue,
  type MatrixSession,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { MatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";

const prefix = "/_matrix/client/v3";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ed25519Prefix = Buffer.from("302a300506032b6570032100", "hex");

function bytes(value: string, size: number) {
  if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) throw new Error("Invalid key encoding");
  const result = Buffer.from(value, "base64");
  if (result.length !== size) throw new Error("Invalid key length");
  return result;
}

async function wrapKey(value?: string) {
  if (!value) throw new Error("Missing session wrap key");
  return crypto.subtle.importKey("raw", bytes(value, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function checkSessionWrapKey(value: string | undefined) {
  await wrapKey(value);
}

export async function sealSession(
  session: MatrixSession,
  key: string | undefined,
  setupId: string,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(setupId) },
    await wrapKey(key),
    encoder.encode(JSON.stringify(session)),
  );
  return { setupId, iv, ciphertext };
}

export type SealedSession = Awaited<ReturnType<typeof sealSession>>;

export async function openSession(sealed: SealedSession, key?: string): Promise<MatrixSession> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.iv, additionalData: encoder.encode(sealed.setupId) },
    await wrapKey(key),
    sealed.ciphertext,
  );
  return JSON.parse(decoder.decode(plaintext)) as MatrixSession;
}

export function sessionInput(value: unknown, trustedOrigin: string): MatrixSession | undefined {
  if (!isRecord(value)) return;
  const { homeserver, userId, deviceId, accessToken } = value;
  if (
    homeserver !== trustedOrigin ||
    typeof userId !== "string" ||
    !/^@[^\s:]{1,255}:[^\s]{1,255}$/.test(userId) ||
    typeof deviceId !== "string" ||
    !/^[!-~]{1,255}$/.test(deviceId) ||
    typeof accessToken !== "string" ||
    !/^[!-~]{1,4096}$/.test(accessToken)
  )
    return;
  return { homeserver: trustedOrigin, userId, deviceId, accessToken };
}

export function verificationDataType(type: string) {
  return (
    ["m.secret_storage.default_key", "m.cross_signing.self_signing", "m.megolm_backup.v1"].includes(
      type,
    ) || /^m\.secret_storage\.key\.[A-Za-z0-9_+/=-]{1,128}$/.test(type)
  );
}

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!isJsonObject(value)) return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}

function signature(publicKey: string, encoded: string, row: JsonObject): boolean {
  const { signatures: _signatures, unsigned: _unsigned, ...signed } = row;
  try {
    return verify(
      null,
      Buffer.from(canonical(signed)),
      createPublicKey({
        key: Buffer.concat([ed25519Prefix, bytes(publicKey, 32)]),
        format: "der",
        type: "spki",
      }),
      bytes(encoded, 64),
    );
  } catch {
    return false;
  }
}

function map(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {};
}

async function queryDevice(matrix: MatrixClient, userId: string, deviceId: string) {
  const result = map(
    await matrix.request("POST", prefix + "/keys/query", {
      device_keys: { [userId]: [deviceId] },
    }),
  );
  const device = map(map(map(result.device_keys)[userId])[deviceId]);
  if (device.user_id !== userId || device.device_id !== deviceId)
    throw new Error("Matrix device keys unavailable");
  return { result, device };
}

export async function deviceKeys(matrix: MatrixClient, session: MatrixSession) {
  return (await queryDevice(matrix, session.userId, session.deviceId)).device;
}

export async function verifyDeviceSignature(
  matrix: MatrixClient,
  session: MatrixSession,
  signed: JsonObject,
  expected: { ed25519: string; curve25519: string },
) {
  const { userId, deviceId } = session;
  const { result, device } = await queryDevice(matrix, userId, deviceId);
  const keys = map(device.keys);
  if (
    keys["ed25519:" + deviceId] !== expected.ed25519 ||
    keys["curve25519:" + deviceId] !== expected.curve25519
  )
    throw new Error("Matrix device identity mismatch");
  const selfSigning = map(map(result.self_signing_keys)[userId]);
  const selfKeys = Object.entries(map(selfSigning.keys));
  if (
    selfSigning.user_id !== userId ||
    !Array.isArray(selfSigning.usage) ||
    !selfSigning.usage.includes("self_signing") ||
    selfKeys.length !== 1
  )
    throw new Error("Matrix self-signing key unavailable");
  const [keyId, publicKey] = selfKeys[0];
  const offered = map(map(map(signed[userId])[deviceId]).signatures);
  const encoded = map(offered[userId])[keyId];
  if (
    typeof publicKey !== "string" ||
    keyId !== "ed25519:" + publicKey ||
    typeof encoded !== "string" ||
    !signature(publicKey, encoded, device)
  )
    throw new Error("Invalid device cross-signature");
  return { keyId, encoded };
}

export async function uploadDeviceSignature(
  matrix: MatrixClient,
  session: MatrixSession,
  signed: JsonObject,
  expected: { ed25519: string; curve25519: string },
) {
  const { keyId, encoded } = await verifyDeviceSignature(matrix, session, signed, expected);
  const response = map(await matrix.request("POST", prefix + "/keys/signatures/upload", signed));
  if (Object.keys(map(response.failures)).length) throw new Error("Matrix declined the signature");
  const uploaded = await deviceKeys(matrix, session);
  if (map(map(uploaded.signatures)[session.userId])[keyId] !== encoded)
    throw new Error("Matrix hasn't confirmed the device signature");
}
