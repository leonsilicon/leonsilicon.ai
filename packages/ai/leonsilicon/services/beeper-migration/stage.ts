import { Readable } from "node:stream";
import type {
  ExportKind,
  ImportManifest,
  InboxAdmin,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { inspectBundle } from "#audit";
import { readChunks } from "#bundle";
import { requireMigration } from "#format";

type Transfer = Pick<InboxAdmin, "beginImport" | "importChunk" | "promoteImport">;

async function stage(admin: Transfer, directory: string, manifests: ImportManifest[]) {
  const imports: { kind: ExportKind; id: string }[] = [];
  for (const manifest of manifests) {
    let receipt = await admin.beginImport(manifest);
    const { id } = receipt;
    for await (const { bytes, index } of readChunks(directory, manifest)) {
      if (receipt.received.includes(index)) continue;
      const body = Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>;
      receipt = await admin.importChunk(id, index, body);
      requireMigration(
        receipt.id === id && receipt.received.includes(index),
        "Missing import chunk receipt.",
      );
    }
    requireMigration(
      manifest.chunks.every((chunk) => receipt.received.includes(chunk.index)) &&
        (receipt.state === "validated" || receipt.state === "promoted"),
      "Worker has yet to validate the migration.",
    );
    imports.push({ kind: manifest.kind, id });
  }
  return imports;
}

export async function stageImport(admin: Transfer, directory: string) {
  return stage(admin, directory, (await inspectBundle(directory)).manifests);
}

export async function promoteBundle(
  admin: Transfer,
  directory: string,
  expectedGeneration: number,
  shadowFenceAt?: number,
) {
  const { manifests, summary } = await inspectBundle(directory);
  requireMigration(
    summary.generation === expectedGeneration,
    "The bundle belongs to another target generation.",
  );
  const imports = await stage(admin, directory, manifests);
  const anchor = imports.find(({ kind }) => kind === "journal");
  requireMigration(anchor, "Missing journal promotion anchor.");
  const receipt = await admin.promoteImport(anchor.id, expectedGeneration, shadowFenceAt);
  requireMigration(
    receipt.id === anchor.id && receipt.state === "promoted",
    "Worker has yet to promote the staged bundle.",
  );
  return { id: receipt.id, state: receipt.state };
}
