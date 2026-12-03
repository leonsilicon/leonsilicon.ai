import { Buffer } from "node:buffer";
import { createPrivateKey, createPublicKey, sign, timingSafeEqual, webcrypto } from "node:crypto";
import type {
  AdminAccountData,
  MatrixDeviceKeys,
  MatrixEncryptedSecret,
  SignedDeviceKeys,
} from "#admin-api";
import type {
  BackupVersion,
  JsonObject,
  InboxAdmin,
  MatrixIdentity,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { CliError } from "#cli-error";

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const defaultKey = "m.secret_storage.default_key";
const selfSigningSecret = "m.cross_signing.self_signing";
const backupSecret = "m.megolm_backup.v1";
const storageAlgorithm = "m.secret_storage.v1.aes-hmac-sha2";
const backupAlgorithm = "m.megolm_backup.v1.curve25519-aes-sha2";
// PKCS#8 prefixes for a 32-byte RFC 8410 private key (Ed25519 and X25519 respectively).
const ed25519Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const x25519Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");

export function decodeRecoveryKey(input: string): Buffer<ArrayBuffer> {
  const text = input.replaceAll(/\s/g, "");
  const invalid = () =>
    new CliError("Invalid recovery key format. Copy the full Beeper recovery key and retry.");
  if (text.length !== 48 || text.startsWith("1")) throw invalid();
  const bytes = Buffer.alloc(35);
  try {
    // Multiply the big-endian byte array by 58 and add the new digit.
    for (const character of text) {
      let carry = base58Alphabet.indexOf(character);
      if (carry < 0) throw invalid();
      for (let i = bytes.length - 1; i >= 0; i--) {
        carry += bytes[i]! * 58;
        bytes[i] = carry & 0xff;
        carry >>>= 8;
      }
      if (carry !== 0) throw invalid();
    }
    const parity = bytes.reduce((result: number, byte: number) => result ^ byte, 0);
    if (bytes[0] !== 0x8b || bytes[1] !== 0x01 || parity !== 0) throw invalid();
    return Buffer.from(bytes.subarray(2, 34));
  } finally {
    bytes.fill(0);
  }
}

function decodeBase64(value: unknown, length?: number): Buffer<ArrayBuffer> {
  if (typeof value !== "string" || !/^[A-Za-z\d+/]+={0,2}$/.test(value)) throw malformedStorage();
  const decoded = Buffer.from(value, "base64");
  const canonical = decoded.toString("base64");
  if (
    (value !== canonical && value !== canonical.replace(/=+$/, "")) ||
    (length !== undefined && decoded.length !== length)
  ) {
    decoded.fill(0);
    throw malformedStorage();
  }
  return decoded;
}

function malformedStorage() {
  return new CliError(
    "Beeper returned invalid recovery data. Check your recovery settings and retry.",
  );
}

async function deriveKeys(key: Buffer<ArrayBuffer>, name: string) {
  const source = await webcrypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]);
  const derived = new Uint8Array(
    await webcrypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(32),
        info: new TextEncoder().encode(name),
      },
      source,
      512,
    ),
  );
  try {
    const aes = await webcrypto.subtle.importKey("raw", derived.subarray(0, 32), "AES-CTR", false, [
      "encrypt",
      "decrypt",
    ]);
    const hmac = await webcrypto.subtle.importKey(
      "raw",
      derived.subarray(32),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return { aes, hmac };
  } finally {
    derived.fill(0);
  }
}

export async function checkRecoveryKey(
  recoveryKey: Buffer<ArrayBuffer>,
  metadata: AdminAccountData[`m.secret_storage.key.${string}`],
): Promise<void> {
  if (metadata.algorithm !== storageAlgorithm || !metadata.iv || !metadata.mac)
    throw malformedStorage();
  const iv = decodeBase64(metadata.iv);
  // Earlier Matrix clients sometimes stored 32 bytes for this IV. They used the first 16.
  if (iv.length !== 16 && iv.length !== 32) throw malformedStorage();
  const mac = decodeBase64(metadata.mac, 32);
  const { aes, hmac } = await deriveKeys(recoveryKey, "");
  const encrypted = await webcrypto.subtle.encrypt(
    { name: "AES-CTR", counter: iv.subarray(0, 16), length: 64 },
    aes,
    new Uint8Array(32),
  );
  if (!(await webcrypto.subtle.verify("HMAC", hmac, mac, encrypted))) {
    throw new CliError(
      "This recovery key does not match Beeper’s default key. Copy the current key from Beeper and retry.",
    );
  }
}

export async function decryptSecret(
  recoveryKey: Buffer<ArrayBuffer>,
  name: string,
  secret: MatrixEncryptedSecret | undefined,
): Promise<Buffer<ArrayBuffer>> {
  if (!secret) throw malformedStorage();
  const iv = decodeBase64(secret.iv, 16);
  const ciphertext = decodeBase64(secret.ciphertext);
  const mac = decodeBase64(secret.mac, 32);
  const { aes, hmac } = await deriveKeys(recoveryKey, name);
  if (!(await webcrypto.subtle.verify("HMAC", hmac, mac, ciphertext))) throw malformedStorage();
  const data = Buffer.from(
    await webcrypto.subtle.decrypt({ name: "AES-CTR", counter: iv, length: 64 }, aes, ciphertext),
  );
  try {
    return decodeBase64(data.toString("utf8"), 32);
  } finally {
    data.fill(0);
  }
}

/** Matrix canonical JSON sorts keys by Unicode code point and permits only safe integers. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string" && value.isWellFormed()) return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) =>
      Buffer.compare(Buffer.from(a), Buffer.from(b)),
    );
    return `{${entries.map(([key, item]) => `${canonicalJson(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  throw new CliError(
    "The Worker returned device keys that cannot be signed. Check the deployment and retry.",
  );
}

function importPrivateKey(prefix: Buffer, raw: Buffer) {
  const der = Buffer.concat([prefix, raw]);
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

export function signDeviceKeys(device: MatrixDeviceKeys, seed: Buffer): SignedDeviceKeys {
  const { signatures, unsigned: _unsigned, ...signed } = device;
  const userId = device.user_id;
  const deviceId = device.device_id;
  if (
    seed.length !== 32 ||
    typeof userId !== "string" ||
    !userId.startsWith("@") ||
    typeof deviceId !== "string" ||
    !deviceId ||
    !Array.isArray(device.algorithms) ||
    typeof device.keys?.[`ed25519:${deviceId}`] !== "string" ||
    typeof device.keys?.[`curve25519:${deviceId}`] !== "string"
  ) {
    throw new CliError(
      "The Worker returned incomplete device keys. Check `beeper-inbox status` and retry.",
    );
  }
  const privateKey = importPrivateKey(ed25519Prefix, seed);
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64")
    .replace(/=+$/, "");
  const signature = sign(null, Buffer.from(canonicalJson(signed)), privateKey)
    .toString("base64")
    .replace(/=+$/, "");
  return {
    ...signed,
    signatures: {
      ...signatures,
      [userId]: { ...signatures?.[userId], [`ed25519:${publicKey}`]: signature },
    },
  } as SignedDeviceKeys;
}

function checkBackupVersion(backup: BackupVersion, key: Buffer): void {
  if (
    typeof backup.version !== "string" ||
    !backup.version ||
    backup.algorithm !== backupAlgorithm
  ) {
    throw new CliError(
      "Beeper returned an unsupported key backup. Check your Beeper backup settings and retry.",
    );
  }
  const expected = decodeBase64(backup.publicKey, 32);
  const actual = createPublicKey(importPrivateKey(x25519Prefix, key))
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  if (!timingSafeEqual(expected, actual)) {
    throw new CliError(
      "The stored backup key does not match Beeper’s current backup. Check your recovery settings and retry.",
    );
  }
}

function encryptedSecret(data: unknown, keyId: string): MatrixEncryptedSecret | undefined {
  const encrypted = (data as { encrypted?: unknown }).encrypted;
  if (typeof encrypted !== "object" || encrypted === null || !Object.hasOwn(encrypted, keyId)) {
    return undefined;
  }
  return (encrypted as Record<string, MatrixEncryptedSecret>)[keyId];
}

export async function verifyDevice(
  admin: Pick<
    InboxAdmin,
    "accountData" | "device" | "backupVersion" | "uploadSignatures" | "installBackupKey"
  >,
  identity: MatrixIdentity,
  recoveryKey: Buffer<ArrayBuffer>,
): Promise<string> {
  const { key: keyId } = await admin.accountData(defaultKey);
  if (typeof keyId !== "string" || !keyId) throw malformedStorage();
  const metadata = (await admin.accountData(
    `m.secret_storage.key.${keyId}`,
  )) as unknown as AdminAccountData[`m.secret_storage.key.${string}`];
  await checkRecoveryKey(recoveryKey, metadata);

  const [selfSigning, backupStorage, device, backup] = await Promise.all([
    admin.accountData(selfSigningSecret),
    admin.accountData(backupSecret),
    admin.device(),
    admin.backupVersion(),
  ]);
  if (device.user_id !== identity.userId || device.device_id !== identity.deviceId) {
    throw new CliError("The Worker device changed before verification. Check status and retry.");
  }
  const seed = await decryptSecret(
    recoveryKey,
    selfSigningSecret,
    encryptedSecret(selfSigning, keyId),
  );
  let backupKey: Buffer<ArrayBuffer> | undefined;
  try {
    backupKey = await decryptSecret(
      recoveryKey,
      backupSecret,
      encryptedSecret(backupStorage, keyId),
    );
    checkBackupVersion(backup, backupKey);
    const signed = signDeviceKeys(device as unknown as MatrixDeviceKeys, seed);
    await admin.uploadSignatures({
      [signed.user_id]: { [signed.device_id]: signed as unknown as JsonObject },
    });
    const installed = await admin.installBackupKey({
      base64: backupKey.toString("base64").replace(/=+$/, ""),
      version: backup.version,
    });
    if (
      installed.state !== "verified" ||
      installed.backupVersion !== backup.version ||
      installed.identity.deviceId !== identity.deviceId ||
      installed.identity.userId !== identity.userId
    ) {
      throw new CliError(
        "The Worker has yet to confirm the device signature and backup. Check status.",
      );
    }
    return backup.version;
  } finally {
    seed.fill(0);
    backupKey?.fill(0);
  }
}
