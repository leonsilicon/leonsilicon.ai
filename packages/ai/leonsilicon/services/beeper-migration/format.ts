import {
  feedNames,
  isRecord,
  type ExportKind,
  type ImportChunk,
  type ImportManifest,
  type JsonObject,
  type JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export const migrationKinds = ["journal", "directory", "sends", "feed", "grok", "codex"] as const;
export const maxChunkBytes = 1024 * 1024;
export const maxChunks = 4096;
export const maxHeaderBytes = 512 * 1024;

export type RowTable =
  | "journal"
  | "journal_meta"
  | "rooms"
  | "directory_meta"
  | "sends"
  | "routes"
  | "replies";
export type WriterFence = { id: string; userId: string; deviceId: string; fencedAt: number };

export function writerFence(value: unknown): WriterFence {
  requireMigration(
    isRecord(value) &&
      typeof value.id === "string" &&
      /^[a-f0-9]{32}$/.test(value.id) &&
      typeof value.userId === "string" &&
      /^@[^\s]{1,254}$/.test(value.userId) &&
      typeof value.deviceId === "string" &&
      /^[!-~]{1,255}$/.test(value.deviceId) &&
      position(value.fencedAt) &&
      value.fencedAt > 0,
    "Invalid old writer fence.",
  );
  return { id: value.id, userId: value.userId, deviceId: value.deviceId, fencedAt: value.fencedAt };
}

export type StateRecord =
  | { type: "row"; table: RowTable; row: JsonObject }
  | { type: "writer-fence"; fence: WriterFence }
  | { type: "metadata-hold"; path: string; digest: string }
  | { type: "journal-eviction"; eventId: string; seq: number; rev: number }
  | { type: "hold"; reason: "ambiguous-effect" | "legacy-provisioning"; id: string }
  | { type: "file"; name: string; path: (string | number)[]; value: JsonValue };

export const tablesByKind = {
  journal: ["journal", "journal_meta"],
  directory: ["rooms", "directory_meta"],
  sends: ["sends"],
  feed: [],
  grok: [],
  codex: ["routes", "replies"],
} as const satisfies Record<ExportKind, readonly RowTable[]>;

export const grokFiles = [
  "slack22grokbot/slack22grokbot.json",
  "slack22grokbot/state/outbox.json",
  "slack22grokbot/state/budget.json",
  "slack22grokbot/state/paperclip-sent.json",
  "slack22grokbot/state/approvals.json",
  "slack22grokbot/state/grok-box.json",
  "slack22grokbot/state/repair-request.json",
  "slack22grokbot/state/repair-status.json",
  "slack22grokbot/settings",
] as const;

export function fileNames(kind: ExportKind): readonly string[] {
  if (kind === "feed")
    return feedNames.flatMap((name) => [`${name}/state.json`, `${name}/settings`]);
  if (kind === "grok") return grokFiles;
  return [];
}

export class MigrationError extends Error {}

export function requireMigration(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new MigrationError(reason);
}

export function position(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const encoder = new TextEncoder();

export function encodeLine(value: unknown): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify(value) + "\n");
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new MigrationError("Invalid migration JSON.");
  }
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function decodeManifest(bytes: Uint8Array): ImportManifest {
  const data = decodeJson(bytes);
  requireMigration(isRecord(data), "Invalid migration manifest.");
  const { version, kind, datasetId, sourceDeviceId, generation, journalHead, chunks } = data;
  requireMigration(
    version === 1 &&
      migrationKinds.some((item) => item === kind) &&
      typeof datasetId === "string" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(datasetId) &&
      typeof sourceDeviceId === "string" &&
      /^[!-~]{1,255}$/.test(sourceDeviceId) &&
      position(generation) &&
      position(journalHead) &&
      Array.isArray(chunks) &&
      chunks.length <= maxChunks,
    "Invalid migration manifest.",
  );
  const descriptors: ImportChunk[] = [];
  for (const entry of chunks as unknown[]) {
    requireMigration(isRecord(entry), "Invalid chunk descriptor.");
    const { index, bytes: size, sha256: hash } = entry;
    requireMigration(
      index === descriptors.length &&
        position(size) &&
        size > 0 &&
        size <= maxChunkBytes &&
        typeof hash === "string" &&
        /^[a-f0-9]{64}$/.test(hash),
      "Invalid chunk descriptor.",
    );
    descriptors.push({ index, bytes: size, sha256: hash });
  }
  return {
    version,
    kind: kind as ExportKind,
    datasetId,
    sourceDeviceId,
    generation,
    journalHead,
    chunks: descriptors,
  };
}

export function decodeRecords(bytes: Uint8Array, kind: ExportKind): StateRecord[] {
  requireMigration(bytes.length > 0 && bytes.length <= maxChunkBytes, "Invalid chunk length.");
  const records: StateRecord[] = [];
  let start = 0;
  const tables: readonly string[] = tablesByKind[kind];
  const files = fileNames(kind);
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 10) continue;
    const value = decodeJson(bytes.subarray(start, index));
    requireMigration(isRecord(value), "Invalid migration record.");
    if (value.type === "row") {
      requireMigration(
        typeof value.table === "string" && tables.includes(value.table) && isRecord(value.row),
        "Unexpected migration table.",
      );
    } else if (value.type === "metadata-hold") {
      requireMigration(
        kind === "sends" &&
          typeof value.path === "string" &&
          value.path.length <= 4096 &&
          /^\/_matrix\/client\/v3\/user\/[^/]+(?:\/rooms\/[^/]+)?\/account_data\/ai\.leonsilicon\.linear\.(issue|project|project_visibility)$/.test(
            value.path,
          ) &&
          typeof value.digest === "string" &&
          /^[a-f0-9]{64}$/.test(value.digest),
        "Invalid Matrix metadata hold.",
      );
    } else if (value.type === "writer-fence") {
      requireMigration(kind === "sends", "Unexpected writer fence.");
      writerFence(value.fence);
    } else if (value.type === "journal-eviction") {
      requireMigration(
        kind === "journal" &&
          typeof value.eventId === "string" &&
          /^\$[^\s]{1,511}$/.test(value.eventId) &&
          position(value.seq) &&
          position(value.rev) &&
          value.seq > 0 &&
          value.rev >= value.seq,
        "Invalid journal eviction.",
      );
    } else if (value.type === "hold") {
      requireMigration(
        (value.reason === "ambiguous-effect" || value.reason === "legacy-provisioning") &&
          typeof value.id === "string" &&
          /^[!-~]{1,255}$/.test(value.id),
        "Invalid migration hold.",
      );
    } else {
      requireMigration(
        value.type === "file" &&
          typeof value.name === "string" &&
          files.includes(value.name) &&
          Array.isArray(value.path) &&
          value.path.length <= 64 &&
          (value.path as unknown[]).every((part) => typeof part === "string" || position(part)) &&
          Object.hasOwn(value, "value"),
        "Unexpected migration file record.",
      );
    }
    records.push(value as StateRecord);
    start = index + 1;
  }
  requireMigration(start === bytes.length, "Unterminated migration record.");
  return records;
}

/** A Worker export is one LF-terminated manifest followed by precisely its declared NDJSON bytes. */
export async function readWireExport(
  stream: ReadableStream<Uint8Array>,
  output: (bytes: Uint8Array) => Promise<void>,
): Promise<ImportManifest> {
  const reader = stream.getReader();
  const header = new Uint8Array(maxHeaderBytes);
  let offset = 0;
  let manifest: ImportManifest | undefined;
  let chunkIndex = 0;
  let chunk = new Uint8Array();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      let bytes = next.value;
      if (!manifest) {
        const end = bytes.indexOf(10);
        const piece = end < 0 ? bytes : bytes.subarray(0, end);
        requireMigration(
          offset + piece.length < maxHeaderBytes,
          "Migration manifest is oversized.",
        );
        header.set(piece, offset);
        offset += piece.length;
        if (end < 0) continue;
        const line = header.subarray(0, offset);
        manifest = decodeManifest(line);
        await output(encodeLine(manifest));
        bytes = bytes.subarray(end + 1);
        offset = 0;
        chunk = new Uint8Array(manifest.chunks[0]?.bytes ?? 0);
      }
      while (bytes.length > 0) {
        const expected = manifest.chunks[chunkIndex];
        requireMigration(expected, "Extra bytes in migration export.");
        const size = Math.min(chunk.length - offset, bytes.length);
        chunk.set(bytes.subarray(0, size), offset);
        bytes = bytes.subarray(size);
        offset += size;
        if (offset < chunk.length) continue;
        requireMigration(
          (await sha256(chunk)) === expected.sha256,
          "Migration chunk checksum mismatch.",
        );
        decodeRecords(chunk, manifest.kind);
        await output(chunk);
        chunk = new Uint8Array(manifest.chunks[++chunkIndex]?.bytes ?? 0);
        offset = 0;
      }
    }
    requireMigration(
      manifest && chunkIndex === manifest.chunks.length,
      "Incomplete migration export.",
    );
    return manifest;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
