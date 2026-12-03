import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject, JsonValue } from "@-/ai.leonsilicon.services.beeper-contracts";
import { inspectBundle } from "#audit";
import { privateOutput, readChunks } from "#bundle";
import { position, requireMigration } from "#format";
import { columns, schema } from "#schema";
import { checkRow } from "#state";

function writeProtected(path: string, value: JsonValue) {
  return writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
}

/** Materialize a Go state delta in a fresh directory. The operator applies it with writers fenced. */
export async function prepareRollback(input: {
  candidate: string;
  baseline: string;
  output: string;
  targetDeviceId: string;
  cutover?: string;
  dryRun?: boolean;
}) {
  const candidate = await inspectBundle(input.candidate, input.targetDeviceId);
  const baseline = await inspectBundle(input.baseline);
  const { summary } = candidate;
  requireMigration(
    baseline.manifests[0]?.sourceDeviceId === input.targetDeviceId,
    "Rollback device differs from the Go snapshot.",
  );
  requireMigration(
    summary.foreignSends === 0 && summary.holds === 0 && summary.unresolvedMirrors === 0,
    "Rollback contains unresolved cross-device or external effects. Keep writers fenced.",
  );
  const cutover = input.cutover ? await inspectBundle(input.cutover) : baseline;
  requireMigration(
    cutover.manifests[0]?.sourceDeviceId === input.targetDeviceId,
    "Cutover device differs from the Go snapshot.",
  );
  requireMigration(
    summary.journalHead >= cutover.summary.journalHead,
    "Rollback journal head would move backwards.",
  );
  for (const [eventId, row] of cutover.journal) {
    const next = candidate.journal.get(eventId);
    const eviction = candidate.evictions.get(eventId);
    if (!next && eviction?.seq === row.seq && eviction.rev >= row.rev) continue;
    requireMigration(
      next && next.seq === row.seq && next.rev >= row.rev,
      "Rollback journal requires a reconciled overlay.",
    );
    if (next.rev === row.rev) {
      const key = `journal:${JSON.stringify([eventId])}`;
      requireMigration(
        candidate.hashes.get(key)?.digest === cutover.hashes.get(key)?.digest,
        "Rollback journal has divergent revisions.",
      );
    }
  }
  const additional: JsonObject[] = [];
  let remapped = 0;
  let journalHead = summary.journalHead;
  if (input.cutover) {
    // With the old writers fenced, only inbox state should have advanced since the cutover.
    for (const [key, value] of new Map([...cutover.hashes, ...baseline.hashes])) {
      if (value.kind === "journal" || value.kind === "directory") continue;
      requireMigration(
        baseline.hashes.get(key)?.digest === cutover.hashes.get(key)?.digest,
        "Old output state advanced after cutover. Reconcile it before rollback.",
      );
    }
    const positions = new Set<string>();
    for (const [eventId, row] of baseline.journal) {
      const previous = cutover.journal.get(eventId);
      if (previous?.rev === row.rev) continue;
      const covered = candidate.journal.get(eventId);
      if (covered) {
        requireMigration(
          candidate.journalPayloads.get(eventId) === baseline.journalPayloads.get(eventId),
          "Rollback has conflicting post-cutover journal content.",
        );
        if (covered.seq !== row.seq || covered.rev !== row.rev) remapped++;
      } else {
        requireMigration(
          !previous && row.seq > cutover.summary.journalHead,
          "Rollback requires an ordered journal operation from the old device.",
        );
        positions.add(eventId);
      }
    }
    const journalManifest = baseline.manifests.find((manifest) => manifest.kind === "journal")!;
    for await (const { records } of readChunks(input.baseline, journalManifest)) {
      for (const record of records) {
        if (
          record.type !== "row" ||
          record.table !== "journal" ||
          typeof record.row.event_id !== "string" ||
          !positions.has(record.row.event_id)
        )
          continue;
        requireMigration(
          record.row.edited === 0 && record.row.redacted === 0,
          "Rollback requires the old edit or redaction operation identity.",
        );
        additional.push(record.row);
      }
    }
    additional.sort((a, b) => (a.rev as number) - (b.rev as number));
    for (const row of additional) {
      requireMigration(
        position(journalHead + 1),
        "Rollback journal exceeds the supported integer range.",
      );
      journalHead++;
      Object.assign(row, { seq: journalHead, rev: journalHead });
    }
  }
  const result = { ...summary, journalHead, appended: additional.length, remapped };
  if (input.dryRun) return result;
  return privateOutput(input.output, async (staging) => {
    const inboxPath = join(staging, "state", "inbox.db");
    const codexPath = join(staging, "agent-threads", "codex.db");
    await mkdir(dirname(inboxPath), { recursive: true, mode: 0o700 });
    await mkdir(dirname(codexPath), { recursive: true, mode: 0o700 });
    const inbox = new DatabaseSync(inboxPath);
    const codex = new DatabaseSync(codexPath);
    try {
      const split = schema.indexOf("CREATE TABLE IF NOT EXISTS routes");
      inbox.exec(schema.slice(0, split));
      codex.exec(schema.slice(split));
      await chmod(inboxPath, 0o600);
      await chmod(codexPath, 0o600);
      for (const manifest of candidate.manifests) {
        const db = manifest.kind === "codex" ? codex : inbox;
        for await (const { records } of readChunks(input.candidate, manifest)) {
          db.exec("BEGIN");
          for (const record of records) {
            if (record.type !== "row") continue;
            const row = checkRow(record.table, record.row);
            const names = columns[record.table].map(([name]) => name);
            db.prepare(
              `INSERT INTO ${record.table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
            ).run(...names.map((key) => row[key] as string | number | null));
          }
          db.exec("COMMIT");
        }
      }
      if (additional.length > 0) {
        inbox.exec("BEGIN");
        const names = columns.journal.map(([name]) => name);
        const insert = inbox.prepare(
          `INSERT INTO journal (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        );
        for (const row of additional)
          insert.run(...names.map((name) => row[name] as string | number | null));
        inbox.prepare("UPDATE journal_meta SET value = ? WHERE key = ?").run(journalHead, "head");
        inbox.exec("COMMIT");
      }
    } finally {
      inbox.close();
      codex.close();
    }
    for (const [name, value] of candidate.files) {
      // Settings are private comparison inputs. The old installation's env is kept independently.
      if (name.endsWith("/settings")) continue;
      const path = join(staging, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeProtected(path, value);
    }
    const missing = [...baseline.files.keys()].filter(
      (name) => !candidate.files.has(name) && !name.endsWith("/settings"),
    );
    if (missing.length) await writeProtected(join(staging, "removed-state.json"), missing);
    await writeProtected(join(staging, "rollback-audit.json"), result);
    return result;
  });
}
