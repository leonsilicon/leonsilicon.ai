import { createHash } from "node:crypto";
import {
  feedNames,
  isJsonObject,
  type JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { readBundle, readChunks } from "#bundle";
import { encodeLine, position, requireMigration } from "#format";
import { ambiguousSend, applyFileRecord, checkRow, rowKey } from "#state";

const digest = (value: JsonValue) => createHash("sha256").update(encodeLine(value)).digest("hex");

export async function inspectBundle(directory: string, targetDeviceId?: string) {
  const manifests = await readBundle(directory);
  const first = manifests[0]!;
  const hashes = new Map<string, { kind: string; digest: string }>();
  const files = new Map<string, JsonValue>();
  const seqs = new Map<number, string>();
  const revs = new Set<number>();
  const journal = new Map<string, { seq: number; rev: number }>();
  const evictions = new Map<string, { seq: number; rev: number }>();
  let journalFloor = 0;
  const journalPayloads = new Map<string, string>();
  const statusCounts = { pending: 0, unknown: 0, failed: 0, sent: 0 };
  const counts: Record<string, number> = {};
  let foreignSends = 0;
  let holds = 0;
  const metadataHolds: string[] = [];
  let head = 0;
  let coveredSince = 0;
  for (const manifest of manifests) {
    for await (const { records } of readChunks(directory, manifest)) {
      for (const record of records) {
        if (record.type === "writer-fence") continue;
        if (record.type === "metadata-hold") {
          metadataHolds.push(record.path);
          holds++;
          continue;
        }
        if (record.type === "journal-eviction") {
          requireMigration(!evictions.has(record.eventId), "Duplicate journal eviction.");
          evictions.set(record.eventId, { seq: record.seq, rev: record.rev });
          continue;
        }
        if (record.type === "hold") {
          holds++;
          continue;
        }
        if (record.type === "file") {
          applyFileRecord(files, record);
          continue;
        }
        const { table } = record;
        const row = checkRow(table, record.row);
        const key = `${table}:${rowKey(table, row)}`;
        requireMigration(!hashes.has(key), "Duplicate migration row.");
        hashes.set(key, { kind: manifest.kind, digest: digest(row) });
        counts[table] = (counts[table] ?? 0) + 1;
        if (table === "journal") {
          const { seq, rev, event_id: eventId } = row;
          requireMigration(
            position(seq) &&
              position(rev) &&
              typeof eventId === "string" &&
              !seqs.has(seq) &&
              !revs.has(rev) &&
              rev <= first.journalHead,
            "Conflicting journal positions.",
          );
          seqs.set(seq, eventId);
          revs.add(rev);
          journal.set(eventId, { seq, rev });
          const {
            seq: _seq,
            rev: _rev,
            attempts: _attempts,
            received_at: _receivedAt,
            ...payload
          } = row;
          journalPayloads.set(eventId, digest(payload));
        }
        if (table === "journal_meta" && row.key === "head") {
          requireMigration(position(row.value), "Invalid journal head.");
          head = row.value;
        }
        if (table === "journal_meta" && row.key === "floor") {
          requireMigration(
            position(row.value) && row.value <= first.journalHead,
            "Invalid journal floor.",
          );
          journalFloor = row.value;
        }
        if (table === "journal_meta" && row.key === "covered_since") {
          requireMigration(position(row.value), "Invalid journal coverage.");
          coveredSince = row.value;
        }
        if (table === "sends") {
          const status = row.status as keyof typeof statusCounts;
          statusCounts[status]++;
          if (targetDeviceId && row.origin_device_id !== targetDeviceId && ambiguousSend(row))
            foreignSends++;
        }
      }
    }
  }
  for (const [id, eviction] of evictions)
    requireMigration(
      eviction.rev <= journalFloor && !journal.has(id) && !seqs.has(eviction.seq),
      "Journal eviction conflicts with retained history.",
    );
  requireMigration(head === first.journalHead, "Journal head differs from manifest.");
  const feeds: Record<
    string,
    { cursor: number; pending: number; roots: number; posted: number; expired: number }
  > = {};
  for (const name of feedNames) {
    const state = files.get(`${name}/state.json`);
    if (state === undefined) continue;
    requireMigration(
      isJsonObject(state) &&
        position(state.cursor) &&
        state.cursor <= head &&
        position(state.since) &&
        position(state.posted) &&
        position(state.expired) &&
        isJsonObject(state.pending),
      "Invalid feed state or cursor.",
    );
    const pending = Object.values(state.pending);
    const cursor = state.cursor;
    requireMigration(
      pending.every(
        (item) =>
          isJsonObject(item) &&
          isJsonObject(item.message) &&
          position(item.queuedAt) &&
          position(item.attempts) &&
          position(item.retryAt) &&
          position(item.message.rev) &&
          item.message.rev <= cursor,
      ),
      "Invalid feed retry state.",
    );
    feeds[name] = {
      cursor: state.cursor,
      pending: pending.length,
      roots: isJsonObject(state.threads) ? Object.keys(state.threads).length : 0,
      posted: state.posted,
      expired: state.expired,
    };
  }
  const bridge = files.get("slack22grokbot/slack22grokbot.json");
  let grokRoutes = 0;
  let unresolvedMirrors = 0;
  if (bridge !== undefined && bridge !== null) {
    requireMigration(
      isJsonObject(bridge) &&
        position(bridge.journalStart) &&
        bridge.journalStart <= head &&
        (bridge.routes === null || isJsonObject(bridge.routes)),
      "Invalid Grok bridge state.",
    );
    for (const route of Object.values(bridge.routes ?? {})) {
      if (route === null) continue;
      requireMigration(
        isJsonObject(route) &&
          position(route.beeperCursor) &&
          route.beeperCursor <= head &&
          (route.mirrors === null || isJsonObject(route.mirrors)),
        "Invalid Grok route cursor.",
      );
      grokRoutes++;
      for (const mirror of Object.values(route.mirrors ?? {})) {
        if (isJsonObject(mirror) && typeof mirror.started === "string" && !mirror.ts)
          unresolvedMirrors++;
      }
    }
  }
  for (const [name, value] of files) {
    hashes.set(name, {
      kind: name.startsWith("slack22grokbot/") ? "grok" : "feed",
      digest: digest(value),
    });
  }
  return {
    hashes,
    journal,
    evictions,
    journalPayloads,
    files,
    manifests,
    summary: {
      datasetId: first.datasetId,
      generation: first.generation,
      journalHead: head,
      coveredSince,
      rows: counts,
      feeds,
      grokRoutes,
      unresolvedMirrors,
      statusCounts,
      foreignSends,
      holds,
      ...(metadataHolds.length ? { metadataHolds } : {}),
    },
  };
}

export async function auditBundle(input: {
  candidate: string;
  baseline?: string;
  targetDeviceId?: string;
}) {
  const next = await inspectBundle(input.candidate, input.targetDeviceId);
  const differences: Record<string, { added: number; changed: number; removed: number }> = {};
  const canonicalJournal = { added: 0, changed: 0, removed: 0 };
  if (input.baseline) {
    const previous = await inspectBundle(input.baseline);
    for (const [id, digest] of next.journalPayloads) {
      const old = previous.journalPayloads.get(id);
      if (old === undefined) canonicalJournal.added++;
      else if (old !== digest) canonicalJournal.changed++;
    }
    for (const id of previous.journalPayloads.keys()) {
      if (!next.journalPayloads.has(id)) canonicalJournal.removed++;
    }
    function forKind(kind: string) {
      return (differences[kind] ??= { added: 0, changed: 0, removed: 0 });
    }
    for (const [key, row] of next.hashes) {
      const old = previous.hashes.get(key);
      if (!old) forKind(row.kind).added++;
      else if (row.digest !== old.digest) forKind(row.kind).changed++;
    }
    for (const [key, row] of previous.hashes) {
      if (!next.hashes.has(key)) forKind(row.kind).removed++;
    }
  }
  return { ...next.summary, differences, ...(input.baseline ? { canonicalJournal } : {}) };
}
