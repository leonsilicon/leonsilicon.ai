import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises";
import { resolve, dirname, basename, join } from "node:path";
import type {
  ExportKind,
  ImportManifest,
  InboxAdmin,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  decodeManifest,
  decodeRecords,
  encodeLine,
  maxChunkBytes,
  maxChunks,
  maxHeaderBytes,
  migrationKinds,
  readWireExport,
  requireMigration,
  sha256,
  type StateRecord,
} from "#format";

type Origin = Omit<ImportManifest, "version" | "kind" | "chunks">;
type WorkerExport = {
  export(kind: ExportKind, datasetId?: string): ReturnType<InboxAdmin["export"]>;
};

export async function privateOutput<T>(destination: string, run: (staging: string) => Promise<T>) {
  const path = resolve(destination);
  const staging = await mkdtemp(join(dirname(path), `.${basename(path)}-`));
  try {
    const result = await run(staging);
    const existing = await lstat(path).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
    requireMigration(!existing, "Output destination already exists.");
    await rename(staging, path);
    return result;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function writeBytes(file: FileHandle, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    const result = await file.write(bytes, offset, bytes.length - offset);
    requireMigration(result.bytesWritten > 0, "Migration write failed.");
    offset += result.bytesWritten;
  }
}

function filename(dir: string, kind: ExportKind) {
  return join(dir, `${kind}.ndjson`);
}

export async function writeKind(
  directory: string,
  kind: ExportKind,
  origin: Origin,
  records: Iterable<StateRecord>,
) {
  const manifest: ImportManifest = { version: 1, kind, ...origin, chunks: [] };
  const payload = join(directory, `${kind}.partial`);
  const temp = await open(payload, "wx", 0o600);
  const bytes = new Uint8Array(maxChunkBytes);
  let length = 0;
  async function flush() {
    if (length === 0) return;
    const part = bytes.subarray(0, length);
    requireMigration(manifest.chunks.length < maxChunks, "Migration has too many chunks.");
    manifest.chunks.push({
      index: manifest.chunks.length,
      bytes: length,
      sha256: await sha256(part),
    });
    await writeBytes(temp, part);
    length = 0;
  }
  try {
    for (const record of records) {
      const line = encodeLine(record);
      requireMigration(line.length <= maxChunkBytes, "Migration row exceeds the chunk limit.");
      if (line.length + length > bytes.length) await flush();
      bytes.set(line, length);
      length += line.length;
    }
    await flush();
  } finally {
    await temp.close();
  }
  const output = await open(filename(directory, kind), "wx", 0o600);
  try {
    await writeBytes(output, encodeLine(manifest));
    for await (const part of createReadStream(payload))
      await writeBytes(output, part as Uint8Array);
    await output.sync();
  } finally {
    await output.close();
  }
  await rm(payload);
  return manifest;
}

export async function readHeader(directory: string, kind: ExportKind) {
  const file = await open(filename(directory, kind), "r");
  try {
    const head = new Uint8Array(maxHeaderBytes);
    let offset = 0;
    while (offset < head.length) {
      const { bytesRead } = await file.read(head, offset, head.length - offset, offset);
      if (bytesRead === 0) break;
      const end = head.subarray(offset, offset + bytesRead).indexOf(10);
      if (end >= 0) {
        const lineEnd = offset + end;
        const manifest = decodeManifest(head.subarray(0, lineEnd));
        requireMigration(manifest.kind === kind, "Migration file has the wrong kind.");
        return { file, manifest, offset: lineEnd + 1 };
      }
      offset += bytesRead;
    }
    requireMigration(false, "Missing or oversized migration manifest.");
  } catch (error) {
    await file.close();
    throw error;
  }
}

function sameManifest(a: ImportManifest, b: ImportManifest) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function* readChunks(directory: string, expected: ImportManifest) {
  const input = await readHeader(directory, expected.kind);
  let offset = input.offset;
  try {
    requireMigration(sameManifest(input.manifest, expected), "Migration manifest changed.");
    for (const chunk of expected.chunks) {
      const bytes = new Uint8Array(chunk.bytes);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await input.file.read(
          bytes,
          length,
          bytes.length - length,
          offset + length,
        );
        requireMigration(bytesRead > 0, "Migration chunk is truncated.");
        length += bytesRead;
      }
      offset += length;
      requireMigration(
        (await sha256(bytes)) === chunk.sha256,
        "Migration chunk checksum mismatch.",
      );
      yield { bytes, index: chunk.index, records: decodeRecords(bytes, expected.kind) };
    }
    requireMigration((await input.file.stat()).size === offset, "Extra bytes in migration file.");
  } finally {
    await input.file.close();
  }
}

function validateBundle(manifests: ImportManifest[]) {
  const first = manifests[0];
  requireMigration(
    first &&
      manifests.every(
        (manifest) =>
          manifest.datasetId === first.datasetId &&
          manifest.journalHead === first.journalHead &&
          manifest.sourceDeviceId === first.sourceDeviceId &&
          manifest.generation === first.generation,
      ),
    "Migration files are from different snapshots.",
  );
  return first;
}

export async function readBundle(directory: string) {
  const manifests: ImportManifest[] = [];
  for (const kind of migrationKinds) {
    const { file, manifest } = await readHeader(directory, kind);
    await file.close();
    manifests.push(manifest);
  }
  validateBundle(manifests);
  return manifests;
}

export async function exportWorker(admin: WorkerExport, destination: string) {
  return privateOutput(destination, async (staging) => {
    const manifests: ImportManifest[] = [];
    for (const kind of migrationKinds) {
      const output = await open(filename(staging, kind), "wx", 0o600);
      try {
        const manifest = await readWireExport(
          await admin.export(kind, manifests[0]?.datasetId),
          (bytes) => writeBytes(output, bytes),
        );
        requireMigration(manifest.kind === kind, "Worker returned the wrong export kind.");
        manifests.push(manifest);
        await output.sync();
      } finally {
        await output.close();
      }
    }
    return validateBundle(manifests);
  });
}
