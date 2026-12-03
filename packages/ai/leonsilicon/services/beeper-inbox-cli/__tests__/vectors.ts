import { Buffer } from "node:buffer";
import { createCipheriv, createHmac, generateKeyPairSync, hkdfSync } from "node:crypto";
import type { BackupVersion } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { MatrixDeviceKeys } from "#admin-api";

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function encodeRecoveryKey(key: Buffer, prefix = 0x8b, parityBit = 0): string {
  const bytes = Buffer.concat([Buffer.from([prefix, 0x01]), key]);
  const parity = bytes.reduce((result: number, byte: number) => result ^ byte, parityBit);
  let number = BigInt(`0x${bytes.toString("hex")}${parity.toString(16).padStart(2, "0")}`);
  let result = "";
  while (number > 0n) {
    result = alphabet[Number(number % 58n)] + result;
    number /= 58n;
  }
  return result;
}

export const selfSigningName = "m.cross_signing.self_signing";
export const backupName = "m.megolm_backup.v1";

export function secretStore() {
  const recoveryBytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const keyId = "test/key+id";
  const selfSigning = generateKeyPairSync("ed25519");
  const backup = generateKeyPairSync("x25519");
  const selfSeed = Buffer.from(selfSigning.privateKey.export({ format: "jwk" }).d!, "base64url");
  const backupKey = Buffer.from(backup.privateKey.export({ format: "jwk" }).d!, "base64url");
  const backupVersion: BackupVersion = {
    version: "17",
    algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
    publicKey: Buffer.from(backup.publicKey.export({ format: "jwk" }).x!, "base64url").toString(
      "base64",
    ),
  };

  function encrypt(name: string, plaintext: Buffer, ivByte: number) {
    const iv = Buffer.alloc(16, ivByte);
    const derived = Buffer.from(hkdfSync("sha256", recoveryBytes, Buffer.alloc(32), name, 64));
    const cipher = createCipheriv("aes-256-ctr", derived.subarray(0, 32), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const mac = createHmac("sha256", derived.subarray(32)).update(ciphertext).digest("base64");
    return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), mac };
  }

  const { iv, mac } = encrypt("", Buffer.alloc(32), 1);
  const metadata = {
    algorithm: "m.secret_storage.v1.aes-hmac-sha2",
    iv,
    mac: mac.replace(/=+$/, ""),
  };
  const signedSecret = encrypt(selfSigningName, Buffer.from(selfSeed.toString("base64")), 2);
  const backupSecret = encrypt(
    backupName,
    Buffer.from(backupKey.toString("base64").replace(/=+$/, "")),
    3,
  );
  const accountData: Record<string, unknown> = {
    "m.secret_storage.default_key": { key: keyId },
    [`m.secret_storage.key.${keyId}`]: metadata,
    [selfSigningName]: { encrypted: { [keyId]: signedSecret } },
    [backupName]: { encrypted: { [keyId]: backupSecret } },
  };
  return {
    recovery: encodeRecoveryKey(recoveryBytes)
      .match(/.{1,4}/g)!
      .join(" "),
    recoveryBytes,
    selfSeed,
    selfSigning,
    keyId,
    metadata,
    signedSecret,
    backupSecret,
    backupKey,
    accountData,
    backupVersion,
  };
}

export const keys: MatrixDeviceKeys = {
  user_id: "@owner:beeper.test",
  device_id: "JAWS",
  keys: { "ed25519:JAWS": "ed25519-public-key", "curve25519:JAWS": "curve25519-public-key" },
  algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
  unsigned: { device_display_name: "Beeper Inbox (Cloudflare)" },
  signatures: { "@owner:beeper.test": { "ed25519:JAWS": "original-device-signature" } },
};
