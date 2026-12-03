import { createPublicKey, verify } from "node:crypto";
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";

const ed25519Prefix = Buffer.from("302a300506032b6570032100", "hex");
function bytes(value: string, length: number) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("Invalid Matrix signature");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== length) throw new Error("Invalid Matrix signature");
  return decoded;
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

export function verifyMatrixSignature(
  publicKey: string,
  encoded: string,
  row: JsonObject,
): boolean {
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
