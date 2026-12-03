import {
  isRecord,
  type JsonObject,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { loadMatrixCrypto, type OlmMachine } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";

export const matrixClient = "/_matrix/client/v3";
type Outgoing = Awaited<ReturnType<OlmMachine["outgoingRequests"]>>[number];
type Send = MatrixTransport["request"];

/** The bound Matrix transport returns parsed JSON. */
export function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value);
}

export class CryptoRequestParked extends Error {
  readonly operation: "upload" | "claim";

  constructor(operation: "upload" | "claim") {
    super("A Matrix key " + operation + " requires reconciliation");
    this.operation = operation;
  }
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

export async function flushOutgoing(machine: OlmMachine, send: Send, sql?: SqlStorage) {
  const c = loadMatrixCrypto();
  const requests = await machine.outgoingRequests();
  try {
    for (const request of requests) {
      if (request instanceof c.KeysQueryRequest) {
        await acknowledge(
          machine,
          request,
          await send("POST", matrixClient + "/keys/query", requestBody(request)),
        );
      } else if (request instanceof c.KeysUploadRequest) {
        const body = requestBody(request);
        const key = "this-device";
        if (sql?.exec("SELECT 1 FROM beeper_crypto_effect WHERE kind = 'upload'").toArray().length)
          throw new CryptoRequestParked("upload");
        reserve(sql, "upload", key);
        let response: unknown;
        try {
          response = await send("POST", matrixClient + "/keys/upload", body);
        } catch (error) {
          if (!sql || isDefiniteRejection(error)) {
            settled(sql, "upload", key);
            throw error;
          }
          throw new CryptoRequestParked("upload");
        }
        if (!isJsonObject(response) || !isJsonObject(response.one_time_key_counts))
          throw new Error("Invalid Matrix keys upload response");
        await acknowledge(machine, request, response);
        settled(sql, "upload", key);
      }
      // Room shares are dispatched only from the room-scoped send path, after its roster check.
      // Interactive verification and unsolicited transfers have no worker-side authorization.
    }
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
}

export function initializeEffects(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_effect (
    kind TEXT NOT NULL, effect_key TEXT NOT NULL, PRIMARY KEY (kind, effect_key)
  ) WITHOUT ROWID`);
}
