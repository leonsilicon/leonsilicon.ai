import type { DurableObjectStorage, SqlStorageValue } from "@cloudflare/workers-types/index.ts";
import {
  beeperDataRetention,
  redactBoxEnrollment,
  feedNames,
  isDeadline,
  type ExportKind,
  type ImportManifest,
  type ImportStatus,
  type JsonObject,
  type JsonValue,
  type InboxAdminStatus,
  type LegacyImportResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { derivedWindowMs } from "@-/ai.leonsilicon.services.beeper-inbox";
import {
  applyFileRecord,
  checkRow,
  columns,
  decodeManifest,
  decodeRecords,
  encodeLine,
  maxChunkBytes,
  maxChunks,
  migrationKinds,
  ordering,
  rowKey,
  sha256,
  splitFile,
  type StateRecord,
  type WriterFence,
} from "@-/ai.leonsilicon.services.beeper-migration/wire";
import type { LegacyCodexReply, LegacyCodexRoute } from "@-/ai.leonsilicon.services.slack22chatgpt";
import { codexObject, type Settings } from "#config";

const localTables = ["journal", "journal_meta", "rooms", "directory_meta", "sends"] as const;
type LocalTable = (typeof localTables)[number];
const streamBatch = 128;
const exportLifetimeMs = 60 * 60_000;
// Older snapshots used 1 and could survive the oldest included journal row.
const boundedExportComplete = 2;
const importLifetimeMs = 24 * exportLifetimeMs;
const manifestId = (record: ImportManifest) => record.datasetId + "." + record.kind;
const noStore = { "cache-control": "no-store", "content-type": "application/x-ndjson" };
const journalFields = columns.journal.map(([name]) => name);
const canonicalFields = [
  "room_id",
  "sender",
  "is_me",
  "type",
  "text",
  "html",
  "edited",
  "redacted",
  "pending",
  "reply_to",
  "attachments",
];

function redact(record: StateRecord): StateRecord {
  // Rebuild from JSON so both legacy and Worker journal copies use the same grant redaction.
  return JSON.parse(redactBoxEnrollment(JSON.stringify(record))) as StateRecord;
}

function requireState(condition: unknown): asserts condition {
  if (!condition) throw new Error("Migration state or generation conflict");
}

export class StateMigration {
  private readonly storage: DurableObjectStorage;
  private readonly env: Settings;
  private readonly status: () => Promise<InboxAdminStatus>;

  constructor(
    storage: DurableObjectStorage,
    env: Settings,
    status: () => Promise<InboxAdminStatus>,
  ) {
    this.storage = storage;
    this.env = env;
    this.status = status;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS migration_deadline (
        direction TEXT NOT NULL, dataset TEXT NOT NULL, expires_at INTEGER NOT NULL,
        complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(direction, dataset)
      );
      CREATE TABLE IF NOT EXISTS migration_sink (
        dataset TEXT NOT NULL, name TEXT NOT NULL, phase TEXT NOT NULL, PRIMARY KEY(dataset,name)
      );
      CREATE TABLE IF NOT EXISTS migration_manifest (
        id TEXT PRIMARY KEY, dataset TEXT NOT NULL, kind TEXT NOT NULL, manifest TEXT NOT NULL, promoted INTEGER NOT NULL DEFAULT 0,
        UNIQUE(dataset, kind)
      );
      CREATE TABLE IF NOT EXISTS migration_chunk (
        id TEXT NOT NULL, idx INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(id, idx)
      );
      CREATE TABLE IF NOT EXISTS migration_record (
        id TEXT NOT NULL, idx INTEGER NOT NULL, ordinal INTEGER NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY(id, idx, ordinal)
      );
      CREATE TABLE IF NOT EXISTS migration_snapshot (
        dataset TEXT NOT NULL, kind TEXT NOT NULL, idx INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(dataset, kind, idx)
      );
      CREATE TABLE IF NOT EXISTS migration_export (
        dataset TEXT NOT NULL, kind TEXT NOT NULL, manifest TEXT NOT NULL, PRIMARY KEY(dataset, kind)
      );
      CREATE TABLE IF NOT EXISTS migration_frozen (
        kind TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS migration_base (event_id TEXT PRIMARY KEY, row TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS migration_tail (
        rev INTEGER PRIMARY KEY, row TEXT NOT NULL, baseline TEXT, changed INTEGER NOT NULL,
        source_at INTEGER, source_id TEXT, edit_at INTEGER, edit_id TEXT
      );
    `);
  }

  private deadline(direction: "import" | "export", dataset: string) {
    return this.storage.sql
      .exec<{ expires_at: number; complete: number }>(
        "SELECT expires_at,complete FROM migration_deadline WHERE direction=? AND dataset=?",
        direction,
        dataset,
      )
      .toArray()[0];
  }

  pruneRetention(now: number) {
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      // A pre-deadline snapshot has unknown age. Treat it as expired.
      sql.exec(
        `DELETE FROM migration_snapshot WHERE rowid IN (
        SELECT s.rowid FROM migration_snapshot s WHERE NOT EXISTS (
          SELECT 1 FROM migration_deadline d WHERE d.direction='export' AND d.dataset=s.dataset
          AND d.expires_at>? AND d.complete<>1
        ) LIMIT 500
      )`,
        now,
      );
      sql.exec(
        `DELETE FROM migration_export WHERE rowid IN (
        SELECT e.rowid FROM migration_export e WHERE NOT EXISTS (
          SELECT 1 FROM migration_deadline d WHERE d.direction='export' AND d.dataset=e.dataset
          AND d.expires_at>? AND d.complete<>1
        ) LIMIT 50
      )`,
        now,
      );
      sql.exec(
        `DELETE FROM migration_frozen WHERE rowid IN (
        SELECT rowid FROM migration_frozen WHERE NOT EXISTS (
          SELECT 1 FROM migration_deadline WHERE direction='export' AND complete=0 AND expires_at>?
        ) LIMIT 500
      )`,
        now,
      );
      sql.exec(
        `DELETE FROM migration_record WHERE rowid IN (
        SELECT r.rowid FROM migration_record r WHERE NOT EXISTS (
          SELECT 1 FROM migration_manifest m JOIN migration_deadline d ON d.dataset=m.dataset
          WHERE m.id=r.id AND d.direction='import' AND d.expires_at>? AND
          (m.promoted=0 OR (m.kind='grok' AND m.dataset=?))
        ) LIMIT 500
      )`,
        now,
        this.holdsGrok() ? (this.storage.kv.get<string>("migration-imported") ?? "") : "",
      );
      sql.exec(
        `DELETE FROM migration_chunk WHERE rowid IN (
        SELECT c.rowid FROM migration_chunk c WHERE NOT EXISTS (
          SELECT 1 FROM migration_manifest m WHERE m.id=c.id AND (m.promoted=1 OR EXISTS (
            SELECT 1 FROM migration_deadline d WHERE d.direction='import' AND d.dataset=m.dataset
            AND d.expires_at>?
          ))
        ) LIMIT 500
      )`,
        now,
      );
      sql.exec(
        `DELETE FROM migration_manifest WHERE rowid IN (
        SELECT m.rowid FROM migration_manifest m WHERE m.promoted=0 AND NOT EXISTS (
          SELECT 1 FROM migration_deadline d WHERE d.direction='import' AND d.dataset=m.dataset
          AND d.expires_at>?
        ) AND NOT EXISTS (SELECT 1 FROM migration_record r WHERE r.id=m.id)
          AND NOT EXISTS (SELECT 1 FROM migration_chunk c WHERE c.id=m.id)
        LIMIT 50
      )`,
        now,
      );
      sql.exec(
        "DELETE FROM migration_deadline WHERE expires_at<=? OR (direction='export' AND complete=1)",
        now,
      );
    });
  }

  private load(id: string) {
    const saved = this.storage.sql
      .exec<{ manifest: string; promoted: number }>(
        "SELECT manifest,promoted FROM migration_manifest WHERE id=?",
        id,
      )
      .toArray()[0];
    requireState(saved);
    const manifest = JSON.parse(saved.manifest) as ImportManifest;
    requireState(
      saved.promoted || (this.deadline("import", manifest.datasetId)?.expires_at ?? 0) > Date.now(),
    );
    return {
      manifest,
      promoted: Boolean(saved.promoted),
    };
  }

  private receipt(id: string, chunks: number, promoted = false): ImportStatus {
    const received = [
      ...this.storage.sql.exec<{ idx: number }>(
        "SELECT idx FROM migration_chunk WHERE id=? ORDER BY idx",
        id,
      ),
    ].map(({ idx }) => idx);
    return {
      id,
      received,
      state: promoted ? "promoted" : received.length === chunks ? "validated" : "staged",
    };
  }

  async begin(value: unknown): Promise<ImportStatus> {
    const manifest = decodeManifest(encodeLine(value));
    const id = manifestId(manifest);
    const saved = this.storage.sql
      .exec<{ manifest: string; promoted: number }>(
        "SELECT manifest,promoted FROM migration_manifest WHERE id=?",
        id,
      )
      .toArray()[0];
    if (saved) {
      requireState(saved.manifest === JSON.stringify(manifest));
      this.load(id);
      return this.receipt(id, manifest.chunks.length, Boolean(saved.promoted));
    }
    const status = await this.status();
    requireState(
      status.mode !== "live" &&
        status.device.state !== "empty" &&
        status.generation === manifest.generation,
    );
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO migration_deadline(direction,dataset,expires_at) VALUES ('import',?,?)",
        manifest.datasetId,
        Date.now() + importLifetimeMs,
      );
      requireState((this.deadline("import", manifest.datasetId)?.expires_at ?? 0) > Date.now());
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO migration_manifest(id,dataset,kind,manifest) VALUES (?,?,?,?)",
        id,
        manifest.datasetId,
        manifest.kind,
        JSON.stringify(manifest),
      );
    });
    requireState(JSON.stringify(this.load(id).manifest) === JSON.stringify(manifest));
    return this.receipt(id, manifest.chunks.length);
  }

  async chunk(id: string, idx: number, bytes: ArrayBuffer): Promise<ImportStatus> {
    const { manifest, promoted } = this.load(id);
    const expected = manifest.chunks[idx];
    requireState(
      expected &&
        bytes.byteLength <= maxChunkBytes &&
        bytes.byteLength === expected.bytes &&
        (await sha256(new Uint8Array(bytes))) === expected.sha256,
    );
    const records = decodeRecords(new Uint8Array(bytes), manifest.kind)
      .map((record) =>
        record.type === "row" ? { ...record, row: checkRow(record.table, record.row) } : record,
      )
      .map(redact);
    const status = await this.status();
    requireState(promoted || (status.mode !== "live" && manifest.generation === status.generation));
    if (!promoted)
      this.storage.transactionSync(() => {
        if (this.load(id).promoted) return;
        const existing = this.storage.sql
          .exec("SELECT 1 FROM migration_chunk WHERE id=? AND idx=?", id, idx)
          .toArray()[0];
        if (existing) return;
        this.storage.sql.exec(
          "INSERT INTO migration_chunk VALUES (?,?,?)",
          id,
          idx,
          bytes.byteLength,
        );
        this.storage.sql.exec(
          `INSERT INTO migration_record
           SELECT ?,?,key,value FROM json_each(?)`,
          id,
          idx,
          JSON.stringify(records),
        );
      });
    return this.receipt(id, manifest.chunks.length, this.load(id).promoted);
  }

  private *records(id: string): IterableIterator<StateRecord> {
    const rows = this.storage.sql.exec<{ record: string }>(
      "SELECT record FROM migration_record WHERE id=? ORDER BY idx,ordinal",
      id,
    );
    for (const { record } of rows) yield JSON.parse(record) as StateRecord;
  }

  progress() {
    const dataset =
      this.storage.kv.get<string>("migration-active") ??
      this.storage.kv.get<string>("migration-imported");
    return dataset
      ? {
          dataset,
          active: this.storage.kv.get<string>("migration-active") === dataset,
          sinks: this.storage.sql
            .exec<{ name: string; phase: string }>(
              "SELECT name,phase FROM migration_sink WHERE dataset=? ORDER BY name",
              dataset,
            )
            .toArray(),
        }
      : null;
  }

  private async deliver(
    dataset: string,
    name: string,
    run: () => Promise<void | LegacyImportResult>,
  ) {
    const sql = this.storage.sql;
    const prior = sql
      .exec<{ phase: string }>(
        "SELECT phase FROM migration_sink WHERE dataset=? AND name=?",
        dataset,
        name,
      )
      .toArray()[0]?.phase;
    if (prior === "applied" || prior === "held") return prior;
    sql.exec("INSERT OR REPLACE INTO migration_sink VALUES (?,?,'started')", dataset, name);
    const phase = (await run()) === "held" ? "held" : "applied";
    sql.exec("UPDATE migration_sink SET phase=? WHERE dataset=? AND name=?", phase, dataset, name);
    return phase;
  }

  async abort(dataset: string, expectedGeneration: number) {
    const current = await this.status();
    const kv = this.storage.kv;
    requireState(current.mode === "off" && current.generation === expectedGeneration);
    const aborted = kv.get<{ dataset: string; generation: number }>("migration-aborted");
    if (
      !kv.get("migration-active") &&
      aborted?.dataset === dataset &&
      aborted.generation === expectedGeneration
    )
      return { dataset, restored: true };
    requireState(kv.get("migration-active") === dataset);
    for (const { name, phase } of this.storage.sql
      .exec<{ name: string; phase: string }>(
        "SELECT name,phase FROM migration_sink WHERE dataset=? ORDER BY name",
        dataset,
      )
      .toArray()) {
      if (phase === "restored") continue;
      if (name === "codex") await codexObject(this.env).abortLegacy(dataset);
      else if (name === "grok") {
        requireState(this.env.GROK_CONTROLS);
        await this.env.GROK_CONTROLS.abortLegacy(dataset);
      } else {
        const feed = feedNames.find((candidate) => candidate === name);
        requireState(feed && this.env.FEED_CONTROLS);
        await this.env.FEED_CONTROLS.abortLegacy(feed, dataset);
      }
      this.storage.sql.exec(
        "UPDATE migration_sink SET phase='restored' WHERE dataset=? AND name=?",
        dataset,
        name,
      );
    }
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "DELETE FROM migration_record WHERE id IN (SELECT id FROM migration_manifest WHERE dataset=?)",
        dataset,
      );
      this.storage.sql.exec(
        "DELETE FROM migration_chunk WHERE id IN (SELECT id FROM migration_manifest WHERE dataset=?)",
        dataset,
      );
      this.storage.sql.exec("DELETE FROM migration_manifest WHERE dataset=?", dataset);
      this.storage.sql.exec("DELETE FROM migration_sink WHERE dataset=?", dataset);
      this.storage.sql.exec(
        "DELETE FROM migration_deadline WHERE direction='import' AND dataset=?",
        dataset,
      );
      kv.delete("migration-active");
      kv.put("migration-aborted", { dataset, generation: expectedGeneration });
    });
    return { dataset, restored: true };
  }

  private insertRow(table: LocalTable, row: JsonObject) {
    const names = columns[table].map(([name]) => name);
    const args = names.map((name) => row[name] as SqlStorageValue);
    if (table === "rooms") {
      const search = [row.name, row.heroes, row.bridge]
        .filter((value) => typeof value === "string")
        .join(" ")
        .toLowerCase();
      this.storage.sql.exec(
        `INSERT OR IGNORE INTO rooms (${names.join(",")},explicit_name,has_name,search_key)
         SELECT ${names.map(() => "?").join(",")},?,?,?
         WHERE NOT EXISTS (SELECT 1 FROM room_departure WHERE room_id=?)`,
        ...args,
        row.name as SqlStorageValue,
        Number(row.name !== null),
        search,
        row.room_id as string,
      );
      return;
    }
    if (table === "directory_meta") {
      this.storage.sql.exec(
        `INSERT INTO directory_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value
         WHERE directory_meta.key='revision' AND CAST(excluded.value AS INTEGER)>CAST(directory_meta.value AS INTEGER)`,
        ...args,
      );
      return;
    }
    this.storage.sql.exec(
      `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
      ...args,
    );
    if (table === "sends") {
      requireState(typeof row.key === "string" && typeof row.origin_device_id === "string");
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO send_attempt(key,device_id,phase) VALUES (?,?,'migrated')",
        row.key,
        row.origin_device_id,
      );
    }
  }

  private collectShadow(dataset: string) {
    const sql = this.storage.sql;
    const row = journalFields.map((name) => `'${name}', j.${name}`).join(",");
    const differs = canonicalFields
      .map((name) => `j.${name} IS NOT json_extract(b.row, '$.${name}')`)
      .join(" OR ");
    sql.exec("DELETE FROM migration_base; DELETE FROM migration_tail;");
    sql.exec(
      `INSERT INTO migration_base SELECT json_extract(record, '$.row.event_id'), json_extract(record, '$.row')
       FROM migration_record WHERE id=? AND json_extract(record, '$.table')='journal'`,
      dataset + ".journal",
    );
    sql.exec(`INSERT INTO migration_tail
      SELECT j.rev, json_object(${row}), b.row, (b.row IS NULL OR ${differs}),
        CASE WHEN j.redacted=1 THEN r.origin_ts WHEN j.edited=1 THEN j.edit_ts ELSE j.ts END,
        CASE WHEN j.redacted=1 THEN r.source_id WHEN j.edited=1 THEN j.edit_id ELSE j.event_id END,
        j.edit_ts, j.edit_id
      FROM journal j LEFT JOIN migration_base b ON b.event_id=j.event_id
      LEFT JOIN journal_redaction_source r ON r.room_id=j.room_id AND r.event_id=j.event_id
      WHERE b.row IS NULL OR ${differs} OR j.edit_id IS NOT NULL`);
    // A tombstone targeting an event the Worker never journaled has no ordered revision.
    requireState(
      !sql
        .exec(`SELECT 1 FROM journal_redaction_source AS r
      JOIN migration_base b ON b.event_id=r.event_id
      AND json_extract(b.row,'$.room_id')=r.room_id AND json_extract(b.row,'$.redacted')=0
      LEFT JOIN journal j ON j.event_id=r.event_id WHERE j.event_id IS NULL LIMIT 1`)
        .toArray()[0],
    );
  }

  private applyShadow(head: number, fenceAt: number | undefined) {
    const sql = this.storage.sql;
    const now = Date.now();
    sql.exec(
      "CREATE TABLE IF NOT EXISTS migration_sources (event_id TEXT PRIMARY KEY); DELETE FROM migration_sources",
    );

    const rows = sql.exec<{
      row: string;
      baseline: string | null;
      changed: number;
      source_at: number | null;
      source_id: string | null;
      edit_at: number | null;
      edit_id: string | null;
    }>(
      "SELECT row,baseline,changed,source_at,source_id,edit_at,edit_id FROM migration_tail ORDER BY rev",
    );
    for (const tail of rows) {
      const current = JSON.parse(tail.row) as JsonObject;
      const old = tail.baseline === null ? undefined : (JSON.parse(tail.baseline) as JsonObject);
      const id = current.event_id as string;
      if (tail.changed) {
        requireState(
          fenceAt !== undefined &&
            isDeadline(fenceAt) &&
            isDeadline(tail.source_at) &&
            tail.source_at > fenceAt &&
            tail.source_at <= now &&
            tail.source_id !== null &&
            tail.source_id.startsWith("$") &&
            !sql
              .exec("SELECT 1 FROM migration_sources WHERE event_id=?", tail.source_id)
              .toArray()[0] &&
            current.pending === 0 &&
            (old
              ? old.room_id === current.room_id &&
                old.sender === current.sender &&
                old.redacted === 0 &&
                (current.redacted === 1 || current.edited === 1 || old.pending === 1)
              : current.redacted === 0 && current.edited === 0),
        );
        sql.exec("INSERT INTO migration_sources VALUES (?)", tail.source_id);
        head++;
        requireState(Number.isSafeInteger(head));
        const canonical =
          old && current.redacted === 1
            ? { ...old, redacted: 1, pending: 0, text: "", html: null }
            : current;
        const row = {
          ...canonical,
          rev: head,
          seq: old?.seq ?? head,
          ts: old?.pending === 0 ? old.ts : canonical.ts,
          received_at: old?.received_at ?? canonical.received_at,
          attempts: Math.max((old?.attempts as number) ?? 0, canonical.attempts as number),
        } as JsonObject;
        if (old) sql.exec("DELETE FROM journal WHERE event_id=?", id);
        this.insertRow("journal", row);
      }
      if (tail.edit_id && current.redacted === 0)
        sql.exec(
          "UPDATE journal SET edit_ts=?,edit_id=? WHERE event_id=?",
          tail.edit_at,
          tail.edit_id,
          id,
        );
    }
    sql.exec(
      "DELETE FROM migration_tail; DELETE FROM migration_base; DELETE FROM migration_sources;",
    );
    sql.exec("INSERT OR REPLACE INTO journal_meta VALUES ('head',?)", head);
    sql.exec(
      "DELETE FROM pending_key WHERE event_id IN (SELECT event_id FROM journal WHERE pending=0)",
    );
    return head;
  }

  private applyLocal(dataset: string, journalHead: number, shadowFenceAt: number | undefined) {
    const sql = this.storage.sql;
    const pendingWrites = sql
      .exec("SELECT 1 FROM sends WHERE status IN ('pending','unknown') LIMIT 1")
      .toArray();
    requireState(pendingWrites.length === 0);
    const applying = "kind='sync' AND phase NOT IN ('capture','recapture')";
    requireState(!sql.exec("SELECT 1 FROM sync_round WHERE " + applying + " LIMIT 1").toArray()[0]);
    // Capture has no applied cursor effects. Directory state is private until snapshot commit.
    for (const table of [
      "sync_stage",
      "round_room",
      "room_gap",
      "gap_cursor",
      "gap_event",
      "coverage_gap_job",
    ])
      sql.exec("DELETE FROM " + table + " WHERE round_id IN (SELECT id FROM sync_round)");
    sql.exec(
      "DELETE FROM sync_round; DELETE FROM room_snapshot; DELETE FROM snapshot_direct_chat; DELETE FROM snapshot_profile;",
    );

    requireState(!sql.exec("SELECT 1 FROM room_gap LIMIT 1").toArray()[0]);
    requireState(!sql.exec("SELECT 1 FROM coverage_verification LIMIT 1").toArray()[0]);
    // A second dataset must be reconciled with the currently imported/account-ledger progress.
    requireState(!sql.exec("SELECT 1 FROM sends LIMIT 1").toArray()[0]);
    this.collectShadow(dataset);
    sql.exec("DELETE FROM journal; DELETE FROM journal_meta; DELETE FROM sends;");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS migration_seen (key TEXT PRIMARY KEY); DELETE FROM migration_seen",
    );
    for (const table of ["journal", "journal_meta"] as const) {
      const fields = columns[table].map(([name]) => name);
      sql.exec(
        `INSERT INTO ${table} (${fields.join(",")})
         SELECT ${fields.map((name) => `json_extract(record,'$.row.${name}')`).join(",")}
         FROM migration_record WHERE id=? AND json_extract(record,'$.table')=?`,
        dataset + ".journal",
        table,
      );
    }
    for (const kind of ["directory", "sends"] as const) {
      for (const record of this.records(dataset + "." + kind)) {
        if (record.type !== "row") continue;
        const key = record.table + ":" + rowKey(record.table, record.row);
        sql.exec("INSERT INTO migration_seen VALUES (?)", key);
        const table = localTables.find((table) => table === record.table);
        requireState(table);
        this.insertRow(table, record.row);
      }
    }
    sql.exec("DELETE FROM migration_seen");
    const head = sql
      .exec<{ head: number; largest: number }>(`
      SELECT (SELECT COALESCE(MAX(value),0) FROM journal_meta WHERE key='head') AS head,
        (SELECT COALESCE(MAX(rev),0) FROM journal) AS largest
    `)
      .one();
    requireState(head.head === journalHead && head.largest <= journalHead);
    const finalHead = this.applyShadow(journalHead, shadowFenceAt);
    sql.exec("INSERT OR REPLACE INTO journal_meta VALUES ('transfer_head',?)", journalHead);
    // Shadow positions and old global pruning cannot prove exact per-room losses after rebasing.
    sql.exec(`DELETE FROM journal_room_floor;
      INSERT OR REPLACE INTO journal_meta SELECT 'room_floor_unknown',
      COALESCE((SELECT value FROM journal_meta WHERE key='floor'),0);`);

    sql.exec(`INSERT OR IGNORE INTO event_seen(room_id,event_id,ts,disposition)
        SELECT room_id,event_id,ts,'imported' FROM journal WHERE pending=0;
      INSERT OR IGNORE INTO pending_key(event_id,room_id,session_id,due_at,attempts,sender,ts)
        SELECT event_id,room_id,'',0,attempts,sender,ts FROM journal WHERE pending=1;
      UPDATE account SET coverage_anchor=(SELECT value FROM journal_meta WHERE key='covered_since') WHERE id=1;
      UPDATE journal_wake SET directory_revision=CAST(COALESCE((SELECT value FROM directory_meta WHERE key='revision'),0) AS INTEGER),
        sent_head=-1,sent_directory_revision=-1 WHERE id=1;`);
    sql.exec("UPDATE journal_wake SET head=? WHERE id=1", finalHead);
  }

  async promote(
    id: string,
    expectedGeneration: number,
    shadowFenceAt?: number,
  ): Promise<ImportStatus> {
    const { manifest, promoted } = this.load(id);
    requireState(manifest.kind === "journal" && manifest.generation === expectedGeneration);
    if (promoted) return this.receipt(id, manifest.chunks.length, true);
    const dataset = manifest.datasetId;
    const state = await this.status();
    requireState(state.mode === "off" && state.generation === expectedGeneration);
    const staged = migrationKinds.map((kind) => this.load(dataset + "." + kind).manifest);
    requireState(
      staged.every(
        (item) =>
          item.journalHead === manifest.journalHead &&
          item.generation === expectedGeneration &&
          item.sourceDeviceId === manifest.sourceDeviceId &&
          this.receipt(manifestId(item), item.chunks.length).state === "validated",
      ),
    );
    let fence: WriterFence | undefined;
    for (const record of this.records(dataset + ".sends")) {
      requireState(record.type !== "metadata-hold");
      if (record.type !== "writer-fence") continue;
      requireState(!fence);
      fence = record.fence;
    }
    if (fence)
      requireState(
        state.device.state !== "empty" &&
          fence.userId === state.device.identity.userId &&
          fence.deviceId === manifest.sourceDeviceId &&
          fence.deviceId !== state.device.identity.deviceId &&
          fence.fencedAt <= Date.now() &&
          (shadowFenceAt === undefined || shadowFenceAt === fence.fencedAt),
      );
    const kv = this.storage.kv;
    const active = kv.get<string>("migration-active");
    requireState(!active || active === dataset);
    const files = new Map<string, JsonValue>();
    let feedBytes = 0;
    for (const record of this.records(dataset + ".feed"))
      if (record.type === "file") {
        feedBytes += encodeLine(record).byteLength;
        requireState(feedBytes <= 12 * 1024 * 1024);
        applyFileRecord(files, record);
      }
    requireState(
      this.env.FEED_CONTROLS || !feedNames.some((name) => files.has(name + "/state.json")),
    );
    const routes: LegacyCodexRoute[] = [];
    const replies: LegacyCodexReply[] = [];
    let codexBytes = 0;
    for (const record of this.records(dataset + ".codex")) {
      if (record.type !== "row") continue;
      codexBytes += encodeLine(record).length;
      requireState(codexBytes <= 4 * 1024 * 1024);
      if (record.table === "routes") routes.push(record.row as unknown as LegacyCodexRoute);
      if (record.table === "replies") replies.push(record.row as unknown as LegacyCodexReply);
    }
    let grokHeld = false;
    const legacyGrok = new Map<string, JsonValue>();
    for (const record of this.records(dataset + ".grok")) {
      if (record.type === "hold") grokHeld = true;
      if (record.type === "file") applyFileRecord(legacyGrok, record);
    }
    const grokFiles = legacyGrok.size && !grokHeld ? Object.fromEntries(legacyGrok) : undefined;
    if (grokFiles) requireState(encodeLine(grokFiles).length <= 4 * 1024 * 1024);

    const stagedFloor = this.storage.sql
      .exec<{ floor: number }>(
        `SELECT COALESCE(MAX(json_extract(record,'$.row.value')),0) AS floor
      FROM migration_record WHERE id=? AND json_extract(record,'$.table')='journal_meta'
      AND json_extract(record,'$.row.key')='floor'`,
        id,
      )
      .one().floor;
    const boundary = { head: manifest.journalHead, floor: stagedFloor, dataset };
    if (!active) {
      for (const name of feedNames) {
        const value = files.get(name + "/state.json");
        if (value !== undefined)
          await this.env.FEED_CONTROLS!.checkLegacy(name, value, boundary.head, boundary.floor);
      }
      if (routes.length || replies.length)
        await codexObject(this.env).checkLegacy(dataset, routes, replies);
      if (grokFiles && this.env.GROK_CONTROLS)
        grokHeld =
          (await this.env.GROK_CONTROLS.importLegacy(
            dataset,
            grokFiles,
            manifest.journalHead,
            true,
          )) === "held";
      // Probe the exact replacement using SQLite rollback. Account data stays untouched until each sink is durable.
      const valid = Symbol("validated replacement");
      try {
        this.storage.transactionSync(() => {
          this.applyLocal(dataset, manifest.journalHead, fence?.fencedAt ?? shadowFenceAt);
          throw valid;
        });
      } catch (error) {
        if (error !== valid) throw error;
      }
      kv.put("migration-active", dataset);
    }
    for (const name of feedNames) {
      const value = files.get(name + "/state.json");
      if (value !== undefined)
        await this.deliver(dataset, name, () =>
          this.env.FEED_CONTROLS!.importLegacy(name, value, boundary),
        );
    }
    if (routes.length || replies.length)
      await this.deliver(dataset, "codex", () =>
        codexObject(this.env).importLegacy(dataset, routes, replies),
      );
    if (grokFiles && !grokHeld)
      grokHeld = this.env.GROK_CONTROLS
        ? (await this.deliver(dataset, "grok", () =>
            this.env.GROK_CONTROLS!.importLegacy(dataset, grokFiles, manifest.journalHead),
          )) === "held"
        : true;
    return this.storage.transactionSync(() => {
      if (this.load(id).promoted) return this.receipt(id, manifest.chunks.length, true);
      requireState(kv.get<string>("migration-active") === dataset);
      this.applyLocal(dataset, manifest.journalHead, fence?.fencedAt ?? shadowFenceAt);
      this.storage.sql.exec("UPDATE migration_manifest SET promoted=1 WHERE dataset=?", dataset);
      this.storage.sql.exec(
        "UPDATE account SET generation=generation+1 WHERE generation=? AND mode='off'",
        expectedGeneration,
      );
      kv.put("migration-imported", dataset);
      if (fence) kv.put("writer-transfer", { dataset, fence, generation: expectedGeneration + 1 });

      this.storage.sql.exec(
        "DELETE FROM migration_record WHERE id IN (SELECT id FROM migration_manifest WHERE dataset=? AND (kind<>'grok' OR ?=0))",
        dataset,
        Number(grokHeld),
      );
      if (grokHeld) kv.put("migration-grok-held", true);
      else if (legacyGrok.size) kv.put("grok-native-state", true);
      kv.delete("migration-active");
      return this.receipt(id, manifest.chunks.length, true);
    });
  }

  private freezeTable(kind: ExportKind, table: LocalTable, deviceId: string, cutoff: number) {
    const fields = columns[table].map(([name]) => [name, `${table}.${name}`]);

    const goKey = (key: string) => `CASE WHEN substr(${key},1,3)='k2:' THEN
      'k:' || json_extract(substr(${key},4),'$[0]') || ':' || json_extract(substr(${key},4),'$[1]')
      ELSE ${key} END`;
    const sendRows =
      table === "sends"
        ? `WITH active_derived AS (
        SELECT x.key,x.send_key FROM inbox_send_derived_alias x JOIN sends s ON s.key=x.send_key
        LEFT JOIN sends own ON own.key=x.key
        WHERE s.created_at>=? AND (own.key IS NULL OR (
          own.created_at<s.created_at AND own.status IN ('sent','failed')
        ))
      ), send_rows AS (
        SELECT CASE WHEN d.key IS NULL THEN s.key ELSE s.key || '#retired@' || s.created_at END AS wire_key,
          s.derived AS wire_derived,s.*,a.device_id
        FROM sends s LEFT JOIN send_attempt a ON a.key=s.key LEFT JOIN active_derived d ON d.key=s.key
        UNION ALL
        SELECT x.key,0,s.*,a.device_id FROM inbox_send_alias x
        JOIN sends s ON s.key=x.send_key LEFT JOIN send_attempt a ON a.key=s.key
        WHERE NOT EXISTS (SELECT 1 FROM sends own WHERE own.key=x.key)
        UNION ALL
        SELECT d.key,1,s.*,a.device_id FROM active_derived d
        JOIN sends s ON s.key=d.send_key LEFT JOIN send_attempt a ON a.key=s.key
      ) `
        : "";
    const relation = table === "sends" ? "send_rows AS sends" : table;
    if (table === "sends") {
      fields[0] = ["key", goKey("sends.wire_key")];
      const derived = fields.find((field) => field[0] === "derived");
      if (derived) derived[1] = "sends.wire_derived";
      fields.push(["origin_device_id", "COALESCE(sends.device_id,?)"]);
    }
    const params = table === "sends" ? [deviceId] : [];
    if (table === "journal_meta")
      fields[1] = [
        "value",
        `CASE WHEN journal_meta.key='floor' THEN MAX(journal_meta.value,
        COALESCE((SELECT MAX(rev) FROM journal WHERE received_at<=?),0)) ELSE journal_meta.value END`,
      ];
    const row = fields.map(([name, value]) => `'${name}',${value}`).join(",");
    this.storage.sql.exec(
      `${sendRows}INSERT INTO migration_frozen(kind,record) SELECT ?,json_object('type','row','table','${table}','row',json_object(${row}))
       FROM ${relation} ${table === "journal" ? "WHERE received_at>?" : ""} ORDER BY ${ordering[
         table
       ]
         .split(", ")
         .map((field) => table + "." + field)
         .join(",")}`,
      ...(table === "sends" ? [Date.now() - derivedWindowMs] : []),
      kind,
      ...params,
      ...(table === "journal" || table === "journal_meta" ? [cutoff] : []),
    );
  }

  private freezeFile(kind: "feed" | "grok", name: string, value: JsonValue) {
    for (const record of splitFile(name, value))
      this.storage.sql.exec(
        "INSERT INTO migration_frozen VALUES (?,?)",
        kind,
        JSON.stringify(record),
      );
  }

  private async freeze() {
    const status = await this.status();
    requireState(
      status.mode !== "live" &&
        status.device.state !== "empty" &&
        !this.storage.kv.get("migration-active"),
    );
    const dataset = crypto.randomUUID();
    const sourceDeviceId = status.device.identity.deviceId;
    const { generation } = status;
    const imported = this.storage.kv.get<string>("migration-imported");
    const codex = await codexObject(this.env).exportLegacy();
    const grok = this.storage.kv.get("grok-native-state")
      ? await this.env.GROK_CONTROLS?.exportLegacy()
      : {};
    requireState(grok !== undefined);
    const feeds = new Map<string, JsonValue>();
    if (this.env.FEED_CONTROLS)
      for (const name of feedNames) {
        const state = await this.env.FEED_CONTROLS.exportLegacy(name);
        if (state != null) feeds.set(name + "/state.json", state as JsonValue);
      }
    const current = await this.status();
    requireState(current.mode !== "live" && generation === current.generation);
    const expiresAt = this.storage.transactionSync(() => {
      const now = Date.now();
      const cutoff = now - beeperDataRetention.journalMs;
      const { oldest } = this.storage.sql
        .exec<{ oldest: number | null }>(
          "SELECT MIN(received_at) AS oldest FROM journal WHERE received_at>?",
          cutoff,
        )
        .one();
      const deadline = Math.min(
        now + exportLifetimeMs,
        oldest === null ? Infinity : oldest + beeperDataRetention.journalMs,
      );
      this.storage.sql.exec(
        "INSERT INTO migration_deadline(direction,dataset,expires_at) VALUES ('export',?,?)",
        dataset,
        deadline,
      );
      this.storage.sql.exec("DELETE FROM migration_frozen");
      this.freezeTable("journal", "journal", sourceDeviceId, cutoff);
      this.freezeTable("journal", "journal_meta", sourceDeviceId, cutoff);
      this.storage.sql.exec(
        `INSERT INTO migration_frozen SELECT 'journal',json_object(
          'type','journal-eviction','eventId',event_id,'seq',seq,'rev',rev) FROM (
          SELECT event_id,seq,rev FROM journal_eviction
          UNION SELECT event_id,seq,rev FROM journal WHERE received_at<=?
            AND seq<=(SELECT value FROM journal_meta WHERE key='transfer_head')
        ) ORDER BY seq`,
        cutoff,
      );

      this.freezeTable("directory", "rooms", sourceDeviceId, cutoff);
      this.freezeTable("directory", "directory_meta", sourceDeviceId, cutoff);
      this.freezeTable("sends", "sends", sourceDeviceId, cutoff);
      this.storage.sql.exec(
        `INSERT INTO migration_frozen SELECT 'sends',json_object('type','metadata-hold','path',path,'digest',digest)
          FROM inbox_metadata_attempt ORDER BY path`,
      );

      if (imported && (this.deadline("import", imported)?.expires_at ?? 0) > Date.now())
        for (const kind of ["grok", "feed"] as const) {
          for (const record of this.records(imported + "." + kind)) {
            if (kind === "feed" && record.type === "file" && feeds.has(record.name)) continue;
            if (kind === "grok" && record.type === "file" && Object.hasOwn(grok, record.name))
              continue;
            this.storage.sql.exec(
              "INSERT INTO migration_frozen VALUES (?,?)",
              kind,
              JSON.stringify(record),
            );
          }
        }
      for (const [name, value] of feeds) this.freezeFile("feed", name, value);
      for (const [name, value] of Object.entries(grok)) this.freezeFile("grok", name, value);
      if (this.holdsGrok())
        this.storage.sql.exec(
          "INSERT INTO migration_frozen VALUES ('grok',?)",
          JSON.stringify({ type: "hold", reason: "ambiguous-effect", id: "grok-import" }),
        );
      for (const table of ["routes", "replies"] as const)
        for (const row of codex[table])
          this.storage.sql.exec(
            "INSERT INTO migration_frozen VALUES ('codex',?)",
            JSON.stringify({ type: "row", table, row }),
          );
      return deadline;
    });
    for (const kind of migrationKinds) {
      const chunks: ImportManifest["chunks"] = [];
      let after = 0;
      while (true) {
        const rows = this.storage.sql
          .exec<{ rowid: number; record: string }>(
            "SELECT rowid,record FROM migration_frozen WHERE kind=? AND rowid>? ORDER BY rowid LIMIT ?",
            kind,
            after,
            streamBatch,
          )
          .toArray();
        if (!rows.length) break;
        const buffer = new Uint8Array(maxChunkBytes);
        let size = 0;
        for (const row of rows) {
          const line = encodeLine(redact(JSON.parse(row.record) as StateRecord));
          requireState(line.byteLength <= maxChunkBytes);
          if (size > 0 && size + line.byteLength > maxChunkBytes) break;
          buffer.set(line, size);
          size += line.byteLength;
          after = row.rowid;
        }
        const bytes = buffer.slice(0, size);
        const index = chunks.length;
        requireState(index < maxChunks);
        chunks.push({ index, bytes: size, sha256: await sha256(bytes) });
        requireState(Date.now() < expiresAt);
        this.storage.sql.exec(
          "INSERT INTO migration_snapshot VALUES (?,?,?,?)",
          dataset,
          kind,
          index,
          bytes.buffer,
        );
      }
      const manifest: ImportManifest = {
        version: 1,
        datasetId: dataset,
        kind,
        sourceDeviceId,
        generation,
        journalHead: current.journalHead ?? 0,
        chunks,
      };
      this.storage.sql.exec(
        "INSERT INTO migration_export VALUES (?,?,?)",
        dataset,
        kind,
        JSON.stringify(manifest),
      );
    }
    this.storage.transactionSync(() => {
      requireState(Date.now() < expiresAt);
      this.storage.sql.exec(
        "UPDATE migration_deadline SET complete=? WHERE direction='export' AND dataset=?",
        boundedExportComplete,
        dataset,
      );
      this.storage.sql.exec("DELETE FROM migration_export WHERE dataset<>?", dataset);
      this.storage.sql.exec("DELETE FROM migration_snapshot WHERE dataset<>?", dataset);
      this.storage.sql.exec("DELETE FROM migration_frozen");
    });
    return dataset;
  }

  async export(kind: ExportKind, dataset: string | undefined) {
    if (dataset === undefined) {
      requireState(kind === "journal");
      dataset = await this.freeze();
    }
    const deadline = this.deadline("export", dataset);
    requireState(deadline?.complete === boundedExportComplete && deadline.expires_at > Date.now());
    const expiresAt = deadline.expires_at;
    const saved = this.storage.sql
      .exec<{ manifest: string }>(
        "SELECT manifest FROM migration_export WHERE dataset=? AND kind=?",
        dataset,
        kind,
      )
      .toArray()[0];
    requireState(saved);
    const manifest = JSON.parse(saved.manifest) as ImportManifest;
    const { sql } = this.storage;
    let index = -1;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            requireState(Date.now() < expiresAt);
            if (index === -1) controller.enqueue(encodeLine(manifest));
            else {
              const row = sql
                .exec<{ bytes: ArrayBuffer }>(
                  "SELECT bytes FROM migration_snapshot WHERE dataset=? AND kind=? AND idx=?",
                  dataset!,
                  kind,
                  index,
                )
                .one();
              controller.enqueue(new Uint8Array(row.bytes));
            }
            index++;
            if (index === manifest.chunks.length) controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: noStore },
    );
  }

  holdsGrok() {
    return this.storage.kv.get<boolean>("migration-grok-held") === true;
  }
}
