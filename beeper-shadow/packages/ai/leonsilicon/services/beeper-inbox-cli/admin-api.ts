import { Buffer } from "node:buffer";
import {
  isJsonObject,
  isRecord,
  readBoundedJson,
  type InboxAdmin,
  type InboxAdminStatus,
  type JsonObject,
  type JsonValue,
  type BackupVersion,
  type AccountMode,
  type DeviceStatus,
  type ImportStatus,
  type JobReceipt,
  type ModeChangeResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { CliError } from "#cli-error";

export interface MatrixEncryptedSecret {
  ciphertext: string;
  iv: string;
  mac: string;
}

export interface AdminAccountData {
  "m.secret_storage.default_key": { key: string };
  "m.cross_signing.self_signing": { encrypted: Record<string, MatrixEncryptedSecret> };
  "m.megolm_backup.v1": { encrypted: Record<string, MatrixEncryptedSecret> };
  [key: `m.secret_storage.key.${string}`]: { algorithm: string; iv?: string; mac?: string };
}

export interface MatrixDeviceKeys {
  user_id: string;
  device_id: string;
  algorithms: string[];
  keys: Record<string, string>;
  signatures?: Record<string, Record<string, string>>;
  [key: string]: unknown;
}

export type SignedDeviceKeys = MatrixDeviceKeys & {
  signatures: NonNullable<MatrixDeviceKeys["signatures"]>;
};

export type AdminClient = InboxAdmin & {
  abortImport(dataset: string, generation: number): Promise<JsonObject>;
  retryCoverage(kind: "sync" | "directory"): Promise<JsonObject>;
  drainAccount(send?: { txnId: string; eventId?: string }): Promise<JsonObject>;
  reconcileCrypto(
    deviceId: string,
    claim?: { userId: string; deviceId: string },
  ): Promise<JsonObject>;
};
export type SafeStatus = InboxAdminStatus;

const invalid = () => new CliError("The Worker returned an invalid admin response.");

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,255}$/.test(value);
}

function deviceStatus(data: JsonObject): DeviceStatus {
  const { state, identity, stage, verifiedAt, backupVersion } = data;
  if (state === "empty") return { state };
  if (!isJsonObject(identity) || !identifier(identity.deviceId) || !identifier(identity.userId)) {
    throw invalid();
  }
  const clean = { deviceId: identity.deviceId, userId: identity.userId };
  if (state === "pending" && (stage === "keys" || stage === "verification")) {
    return { state, identity: clean, stage };
  }
  if (state === "verified" && counter(verifiedAt) && identifier(backupVersion)) {
    return { state, identity: clean, verifiedAt, backupVersion };
  }
  if (state === "signed_out") return { state, identity: clean };
  throw invalid();
}

function accountMode(data: JsonObject): AccountMode {
  const { mode, generation } = data;
  if ((mode !== "off" && mode !== "shadow" && mode !== "live") || !counter(generation)) {
    throw invalid();
  }
  return { mode, generation };
}

function status(data: JsonObject): SafeStatus {
  if (!isJsonObject(data.device) || typeof data.pusherEnabled !== "boolean") throw invalid();
  // Only documented identifiers and numeric counters are printed. Never relay an arbitrary status.
  const clean: SafeStatus = {
    ...accountMode(data),
    device: deviceStatus(data.device),
    pusherEnabled: data.pusherEnabled,
  };
  for (const key of [
    "lastSyncOk",
    "journalHead",
    "coveredSince",
    "pendingKeys",
    "directoryRevision",
  ] as const) {
    const value = data[key];
    if (counter(value)) clean[key] = value;
  }
  return clean;
}

function importStatus(data: JsonObject): ImportStatus {
  const { id, received, state } = data;
  if (
    !identifier(id) ||
    !Array.isArray(received) ||
    !received.every(counter) ||
    (state !== "staged" && state !== "validated" && state !== "promoted")
  )
    throw invalid();
  return { id, received, state };
}

function job(data: JsonObject): JobReceipt {
  if (!identifier(data.jobId) || !counter(data.dueAt)) throw invalid();
  return { jobId: data.jobId, dueAt: data.dueAt };
}

export function createAdminClient(options: {
  url: string;
  token: string;
  fetch: typeof fetch;
}): AdminClient {
  const origin = URL.parse(options.url);
  if (
    !origin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
      ))
  ) {
    throw new CliError("Set the Worker URL to an HTTPS origin or a loopback test origin.");
  }
  async function request(method: string, path: string, body?: string | Uint8Array) {
    const headers = new Headers({
      authorization: `Bearer ${options.token}`,
      "user-agent": "beeper-inbox",
    });
    if (body !== undefined) {
      headers.set(
        "content-type",
        typeof body === "string" ? "application/json" : "application/x-ndjson",
      );
    }
    let response: Response;
    try {
      response = await options.fetch(new URL(path, origin!), {
        method,
        headers,
        body: typeof body === "string" ? body : body && Buffer.from(body),
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new CliError("Could not reach the Worker. Check BEEPER_INBOX_URL and retry.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CliError(
        `Worker rejected ${method} (HTTP ${response.status}). Check credentials and status.`,
      );
    }
    return response;
  }

  async function json(method: string, path: string, body?: JsonValue | Uint8Array) {
    const response = await request(
      method,
      path,
      body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
    );
    const decoded: unknown = await readBoundedJson(
      new Request("https://admin.invalid", {
        method: "POST",
        body: response.body,
        headers: response.headers,
        duplex: "half",
      } as RequestInit),
      512 * 1024,
    ).catch(() => null);
    if (!isRecord(decoded)) throw invalid();
    return decoded as JsonObject;
  }
  return {
    status: async () => {
      const wire = await json("GET", "/admin/status");
      const { coverage, effects, writerTransfer, cryptoEffects, receiveRounds, migrationProgress } =
        wire;
      return {
        ...status(wire),
        coverage,
        effects,
        writerTransfer,
        cryptoEffects,
        receiveRounds,
        migrationProgress,
      };
    },
    abortImport: (dataset, generation) =>
      json("POST", `/admin/import/${encodeURIComponent(dataset)}/abort`, {
        expectedGeneration: generation,
      }),
    retryCoverage: (kind: "sync" | "directory") => json("POST", "/admin/coverage/retry", { kind }),
    reconcileCrypto: (deviceId, claim) =>
      json("POST", "/admin/crypto/reconcile", { deviceId, ...(claim ? { claim } : {}) }),
    drainAccount: (send) => json("POST", "/admin/effects/drain", send ?? {}),
    handover: async (input) =>
      deviceStatus(
        await json("PUT", "/admin/session", { ...input, session: { ...input.session } }),
      ),
    device: () => json("GET", "/admin/device"),
    accountData: (type) => json("GET", `/admin/account-data/${encodeURIComponent(type)}`),
    backupVersion: async (): Promise<BackupVersion> => {
      const { version, algorithm, publicKey } = await json("GET", "/admin/backup-version");
      if (!identifier(version) || !identifier(algorithm) || typeof publicKey !== "string")
        throw invalid();
      return { version, algorithm, publicKey };
    },
    uploadSignatures: async (input) => {
      const response = await request("POST", "/admin/signatures", JSON.stringify(input));
      await response.body?.cancel();
    },
    installBackupKey: async (input) =>
      deviceStatus(await json("PUT", "/admin/backup-key", { ...input })),
    mode: async (input): Promise<ModeChangeResult> => {
      const data = await json("PUT", "/admin/mode", { ...input });
      if (
        typeof data.fenced !== "boolean" ||
        !Array.isArray(data.ambiguousOperations) ||
        !data.ambiguousOperations.every(identifier)
      )
        throw invalid();
      return {
        ...accountMode(data),
        fenced: data.fenced,
        ambiguousOperations: data.ambiguousOperations,
      };
    },
    pusher: async (input) => {
      const { enabled } = await json("PUT", "/admin/pusher", input);
      if (typeof enabled !== "boolean" || enabled !== input.enabled) throw invalid();
      return { enabled };
    },
    sweep: async () => job(await json("POST", "/admin/sweep", {})),
    refreshDirectory: async () => job(await json("POST", "/admin/directory/refresh", {})),
    beginImport: async (input) =>
      importStatus(
        await json("POST", "/admin/import", {
          ...input,
          chunks: input.chunks.map((chunk) => ({ ...chunk })),
        }),
      ),
    importChunk: async (id, index, stream) => {
      // The migration module sends bounded chunks. Bound this adapter too.
      const bytes = new Uint8Array(1024 * 1024);
      const reader = stream.getReader();
      let length = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          if (length + next.value.length > bytes.length)
            throw new CliError("Import chunk is too large.");
          bytes.set(next.value, length);
          length += next.value.length;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return importStatus(
        await json(
          "PUT",
          `/admin/import/${encodeURIComponent(id)}/chunks/${index}`,
          bytes.subarray(0, length),
        ),
      );
    },
    promoteImport: async (id, expectedGeneration, shadowFenceAt) =>
      importStatus(
        await json("POST", `/admin/import/${encodeURIComponent(id)}/promote`, {
          expectedGeneration,
          ...(shadowFenceAt === undefined ? {} : { shadowFenceAt }),
        }),
      ),
    export: async (kind, datasetId) => {
      const query = datasetId === undefined ? "" : `?datasetId=${encodeURIComponent(datasetId)}`;
      const response = await request("GET", `/admin/export/${encodeURIComponent(kind)}${query}`);
      if (!response.body) throw invalid();
      return response.body;
    },
  };
}
