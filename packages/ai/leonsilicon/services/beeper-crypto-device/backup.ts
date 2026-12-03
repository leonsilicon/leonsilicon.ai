import {
  isJsonObject,
  isRecord,
  type JsonObject,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import {
  loadMatrixCrypto,
  type OlmMachine,
  type BackupDecryptionKey,
} from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import { acknowledge, digest, matrixClient, requestBody, reserve, settled } from "#outgoing";
import { verifyMatrixSignature } from "#signature";

export const backupAlgorithm = "m.megolm_backup.v1.curve25519-aes-sha2";
type Send = MatrixTransport["request"];
const unpad = (value: string) => value.replace(/=+$/, "");

export async function backupSenderMatches(
  query: Send,
  users: string[],
  curve: string,
  ed: string | undefined,
): Promise<boolean> {
  if (!ed) return false;
  const expected = Object.fromEntries(users.map((id) => [id, []]));
  const response = await query("POST", matrixClient + "/keys/query", { device_keys: expected });
  if (
    !isRecord(response) ||
    !isRecord(response.device_keys) ||
    (response.failures !== undefined &&
      (!isRecord(response.failures) || Object.keys(response.failures).length > 0))
  )
    throw new Error("Incomplete sender key query");
  const devices = response.device_keys;
  return users.some((user) => {
    const keys = devices[user];
    if (!isRecord(keys)) return false;
    return Object.entries(keys).some(([id, device]) => {
      if (
        !isJsonObject(device) ||
        device.user_id !== user ||
        device.device_id !== id ||
        !isRecord(device.keys) ||
        !isRecord(device.signatures)
      )
        return false;
      const edId = "ed25519:" + id;
      const signatures = device.signatures[user];
      const signature = isRecord(signatures) ? signatures[edId] : undefined;
      return (
        device.keys[edId] === ed &&
        device.keys["curve25519:" + id] === curve &&
        typeof signature === "string" &&
        verifyMatrixSignature(ed, signature, device)
      );
    });
  });
}

export async function saveBackupKey(
  machine: OlmMachine,
  base64: string,
  version: string,
  expectedPublicKey: string,
) {
  if (!version || !expectedPublicKey)
    throw new Error("A verified Matrix backup version and public key are required");
  const c = loadMatrixCrypto();
  let key: BackupDecryptionKey;
  try {
    key = c.BackupDecryptionKey.fromBase64(base64);
  } catch {
    throw new Error("Invalid Matrix backup decryption key");
  }
  using decryptionKey = key;
  using actual = decryptionKey.megolmV1PublicKey;
  if (actual.publicKeyBase64 !== unpad(expectedPublicKey)) return false;
  using old = await machine.getBackupKeys();
  if (old.backupVersion && old.backupVersion !== version) await machine.disableBackup();
  await machine.saveBackupDecryptionKey(decryptionKey, version);
  await machine.enableBackupV1(actual.publicKeyBase64, version);
  return true;
}

export async function enableStoredBackup(machine: OlmMachine) {
  using backup = await machine.getBackupKeys();
  using key = backup.decryptionKey;
  if (key && backup.backupVersion) {
    using publicKey = key.megolmV1PublicKey;
    await machine.enableBackupV1(publicKey.publicKeyBase64, backup.backupVersion);
  }
}

export async function isCurrentBackup(send: Send, key: BackupDecryptionKey, version: string) {
  using publicKey = key.megolmV1PublicKey;
  const current = await send("GET", matrixClient + "/room_keys/version");
  return (
    isRecord(current) &&
    current.algorithm === backupAlgorithm &&
    current.version === version &&
    isRecord(current.auth_data) &&
    typeof current.auth_data.public_key === "string" &&
    unpad(current.auth_data.public_key) === publicKey.publicKeyBase64
  );
}

export async function flushBackup(
  machine: OlmMachine,
  sql: SqlStorage,
  send: Send,
): Promise<boolean> {
  using backup = await machine.getBackupKeys();
  using key = backup.decryptionKey;
  const version = backup.backupVersion;
  if (!key || !version) return false;
  if (!(await isCurrentBackup(send, key, version)))
    throw new Error("Matrix backup version changed");
  using request = await machine.backupRoomKeys();
  if (!request) return false;
  if (request.version !== version) throw new Error("Mismatched Matrix backup request version");
  const body = requestBody(request);
  // Matrix merges backup writes by version, room and session, retaining the best available index.
  // The SDK regenerates encrypted backups after a restart. Reserve the logical versioned batch.
  const rooms = isRecord(body.rooms) ? body.rooms : {};
  const sessions = Object.keys(rooms)
    .sort()
    .map((room) => {
      const entry = rooms[room];
      return [
        room,
        isRecord(entry) && isRecord(entry.sessions) ? Object.keys(entry.sessions).sort() : [],
      ];
    });
  const operation = await digest(JSON.stringify([version, sessions]));
  reserve(sql, "backup", operation);
  await acknowledge(
    machine,
    request,
    await send(
      "PUT",
      matrixClient + "/room_keys/keys?version=" + encodeURIComponent(version),
      body,
    ),
  );
  settled(sql, "backup", operation);
  return true;
}

export function backupSessionPath(roomId: string, sessionId: string, version: string) {
  return (
    matrixClient +
    "/room_keys/keys/" +
    encodeURIComponent(roomId) +
    "/" +
    encodeURIComponent(sessionId) +
    "?version=" +
    encodeURIComponent(version)
  );
}

export async function readBackupSession(
  key: BackupDecryptionKey,
  sessionId: string,
  fetchSession: () => Promise<unknown>,
): Promise<{
  exported: Uint8Array;
  index: number;
  reportedIndex: unknown;
  session: JsonObject;
} | null> {
  let response: unknown;
  try {
    response = await fetchSession();
  } catch (error) {
    if (isRecord(error) && (error.status === 404 || error.errcode === "M_NOT_FOUND")) return null;
    throw error;
  }
  const data = isRecord(response) ? response.session_data : undefined;
  if (
    !isRecord(data) ||
    typeof data.ephemeral !== "string" ||
    typeof data.mac !== "string" ||
    typeof data.ciphertext !== "string" ||
    data.ciphertext.length > 16_384
  )
    return null;

  try {
    const session: unknown = JSON.parse(key.decryptV1(data.ephemeral, data.mac, data.ciphertext));
    if (
      !isRecord(session) ||
      session.algorithm !== "m.megolm.v1.aes-sha2" ||
      typeof session.session_key !== "string" ||
      typeof session.sender_key !== "string" ||
      !/^[A-Za-z0-9+/]{43}$/.test(unpad(session.sender_key)) ||
      !isRecord(session.sender_claimed_keys) ||
      !Array.isArray(session.forwarding_curve25519_key_chain)
    )
      return null;
    // The importer trusts the supplied session ID. The export ends in its Ed25519 public key.
    const binary = atob(session.session_key);
    if (
      binary.length !== 165 ||
      binary.charCodeAt(0) !== 1 ||
      unpad(btoa(binary.slice(-32))) !== sessionId
    )
      return null;
    const exported = Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    const index = new DataView(exported.buffer).getUint32(1);
    return {
      exported,
      index,
      reportedIndex: isRecord(response) ? response.first_message_index : undefined,
      session: session as JsonObject,
    };
  } catch {
    return null;
  }
}

export async function restoreSession(
  machine: OlmMachine,
  roomId: string,
  sessionId: string,
  fetchSession: (version: string) => Promise<unknown>,
): Promise<boolean> {
  using backup = await machine.getBackupKeys();
  using key = backup.decryptionKey;
  const version = backup.backupVersion;
  if (!key || !version) return false;
  const saved = await readBackupSession(key, sessionId, () => fetchSession(version));
  if (!saved) return false;
  const c = loadMatrixCrypto();
  const room = new c.RoomId(roomId); // The importer consumes this handle.
  using result = await machine.importBackedUpRoomKeys(
    new Map([[room, new Map([[sessionId, saved.session]])]]),
    () => undefined,
    version,
  );
  return result.importedCount > 0;
}
