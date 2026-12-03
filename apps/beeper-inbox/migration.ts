import type { DurableObjectStorage, SqlStorageValue } from "@cloudflare/workers-types/index.ts";
import {
  feedNames,
  type ExportKind,
  type ImportManifest,
  type ImportStatus,
  type JsonObject,
  type JsonValue,
  type InboxAdminStatus,
} from "@-/ai.leonsilicon.services.beeper-contracts";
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
  type StateRecord,
} from "@-/ai.leonsilicon.services.beeper-migration/wire";
import { redactBoxEnrollment } from "@-/ai.leonsilicon.services.grok-box-repair";
import type { LegacyCodexReply, LegacyCodexRoute } from "@-/ai.leonsilicon.services.slack22chatgpt";
import { codexObject, type Settings } from "#config";

const localTables = ["journal", "journal_meta", "rooms", "directory_meta", "sends"] as const;
type LocalTable = (typeof localTables)[number];
const streamBatch = 128;
const manifestId = (record: ImportManifest) => record.datasetId + "." + record.kind;
const noStore = { "cache-control": "no-store", "content-type": "application/x-ndjson" };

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
    `);
  }

  private load(id: string) {
    const saved = this.storage.sql
      .exec<{ manifest: string; promoted: number }>(
        "SELECT manifest,promoted FROM migration_manifest WHERE id=?",
        id,
      )
      .toArray()[0];
    requireState(saved);
    return {
      manifest: JSON.parse(saved.manifest) as ImportManifest,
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
      return this.receipt(id, manifest.chunks.length, Boolean(saved.promoted));
    }
    const status = await this.status();
    requireState(
      status.mode !== "live" &&
        status.device.state !== "empty" &&
        status.generation === manifest.generation,
    );
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO migration_manifest(id,dataset,kind,manifest) VALUES (?,?,?,?)",
      id,
      manifest.datasetId,
      manifest.kind,
      JSON.stringify(manifest),
    );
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
        for (const [ordinal, record] of records.entries()) {
          this.storage.sql.exec(
            "INSERT INTO migration_record VALUES (?,?,?,?)",
            id,
            idx,
            ordinal,
            JSON.stringify(record),
          );
        }
      });
    return this.receipt(id, manifest.chunks.length, promoted);
  }

  private *records(id: string): IterableIterator<StateRecord> {
    const rows = this.storage.sql.exec<{ record: string }>(
      "SELECT record FROM migration_record WHERE id=? ORDER BY idx,ordinal",
      id,
    );
    for (const { record } of rows) yield JSON.parse(record) as StateRecord;
  }

  private insertRow(table: LocalTable, row: JsonObject) {
    const names = columns[table].map(([name]) => name);
    const args = names.map((name) => row[name] as SqlStorageValue);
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

  private applyLocal(dataset: string, journalHead: number) {
    const sql = this.storage.sql;
    const pendingWrites = sql
      .exec("SELECT 1 FROM sends WHERE status IN ('pending','unknown') LIMIT 1")
      .toArray();
    requireState(pendingWrites.length === 0);
    // Compare the receive-only overlap before replacing positions. A discrepancy needs an
    // explicit journal overlay with verified edit/redaction identities and old delivery evidence.
    const stagedJournal = dataset + ".journal";
    const conflict = sql
      .exec(
        `
      WITH imported AS (
        SELECT json_extract(record,'$.row') AS row FROM migration_record WHERE id=?
          AND json_extract(record,'$.table')='journal'
      )
      SELECT 1 FROM journal AS current LEFT JOIN imported ON current.event_id=json_extract(row,'$.event_id')
      WHERE row IS NULL OR current.room_id!=json_extract(row,'$.room_id')
         OR current.sender!=json_extract(row,'$.sender') OR current.text!=json_extract(row,'$.text')
         OR current.html IS NOT json_extract(row,'$.html')
         OR current.edited!=json_extract(row,'$.edited') OR current.redacted!=json_extract(row,'$.redacted')
         OR current.pending!=json_extract(row,'$.pending') LIMIT 1
    `,
        stagedJournal,
      )
      .toArray()[0];
    requireState(!conflict);
    requireState(!sql.exec("SELECT 1 FROM sync_round LIMIT 1").toArray()[0]);
    // A second dataset must be reconciled with the currently imported/account-ledger progress.
    requireState(!sql.exec("SELECT 1 FROM sends LIMIT 1").toArray()[0]);
    for (const table of localTables) sql.exec("DELETE FROM " + table);
    const seen = new Set<string>();
    for (const kind of ["journal", "directory", "sends"] as const) {
      for (const record of this.records(dataset + "." + kind)) {
        if (record.type !== "row") continue;
        const key = record.table + ":" + rowKey(record.table, record.row);
        requireState(!seen.has(key));
        seen.add(key);
        const table = localTables.find((table) => table === record.table);
        requireState(table);
        this.insertRow(table, record.row);
      }
    }
    const head = sql
      .exec<{ head: number; largest: number }>(`
      SELECT (SELECT COALESCE(MAX(value),0) FROM journal_meta WHERE key='head') AS head,
        (SELECT COALESCE(MAX(rev),0) FROM journal) AS largest
    `)
      .one();
    requireState(head.head === journalHead && head.largest <= journalHead);
    sql.exec(`UPDATE rooms SET explicit_name=name,has_name=(name IS NOT NULL),
      search_key=lower(COALESCE(name,'')||' '||heroes||' '||COALESCE(bridge,''));
      INSERT OR IGNORE INTO event_seen(room_id,event_id,ts,disposition)
        SELECT room_id,event_id,ts,'imported' FROM journal WHERE pending=0;
      INSERT OR IGNORE INTO pending_key(event_id,room_id,session_id,due_at,attempts,sender,ts)
        SELECT event_id,room_id,'',0,attempts,sender,ts FROM journal WHERE pending=1;
      UPDATE account SET coverage_anchor=(SELECT value FROM journal_meta WHERE key='covered_since') WHERE id=1;
      UPDATE journal_wake SET directory_revision=CAST(COALESCE((SELECT value FROM directory_meta WHERE key='revision'),0) AS INTEGER),
        sent_head=-1,sent_directory_revision=-1 WHERE id=1;`);
    sql.exec("UPDATE journal_wake SET head=? WHERE id=1", journalHead);
  }

  async promote(id: string, expectedGeneration: number): Promise<ImportStatus> {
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
    const kv = this.storage.kv;
    const active = kv.get<string>("migration-active");
    requireState(!active || active === dataset);
    const files = new Map<string, JsonValue>();
    for (const record of this.records(dataset + ".feed"))
      if (record.type === "file") applyFileRecord(files, record);
    requireState(
      this.env.FEED_CONTROLS || !feedNames.some((name) => files.has(name + "/state.json")),
    );
    if (!active)
      this.storage.transactionSync(() => {
        if (kv.get<string>("migration-active") === dataset) return;
        this.applyLocal(dataset, manifest.journalHead);
        kv.put("migration-active", dataset);
      });
    for (const name of feedNames) {
      const value = files.get(name + "/state.json");
      if (value !== undefined) await this.env.FEED_CONTROLS!.importLegacy(name, value);
    }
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
    if (routes.length || replies.length)
      await codexObject(this.env).importLegacy(dataset, routes, replies);
    // Keep unfinished legacy Grok state in a recoverable, fenced dataset until operator
    // reconciliation establishes its pinned roster, approval and send receipts.
    return this.storage.transactionSync(() => {
      if (this.load(id).promoted) return this.receipt(id, manifest.chunks.length, true);
      requireState(kv.get<string>("migration-active") === dataset);
      this.storage.sql.exec("UPDATE migration_manifest SET promoted=1 WHERE dataset=?", dataset);
      this.storage.sql.exec(
        "UPDATE account SET generation=generation+1 WHERE generation=? AND mode='off'",
        expectedGeneration,
      );
      kv.put("migration-imported", dataset);
      kv.delete("migration-active");
      return this.receipt(id, manifest.chunks.length, true);
    });
  }

  private freezeTable(kind: ExportKind, table: LocalTable, deviceId: string) {
    const fields = columns[table].map(([name]) => [name, `${table}.${name}`]);
    if (table === "sends") fields.push(["origin_device_id", "COALESCE(send_attempt.device_id,?)"]);
    const json = fields.map(([name, value]) => `'${name}',${value}`).join(",");
    const join = table === "sends" ? " LEFT JOIN send_attempt USING (key)" : "";
    const params = table === "sends" ? [deviceId] : [];
    this.storage.sql.exec(
      `INSERT INTO migration_frozen(kind,record) SELECT ?,json_object('type','row','table','${table}','row',json_object(${json}))
       FROM ${table}${join} ORDER BY ${ordering[table]
         .split(", ")
         .map((field) => table + "." + field)
         .join(",")}`,
      kind,
      ...params,
    );
  }

  private async freeze() {
    const status = await this.status();
    requireState(
      status.mode !== "live" &&
        status.device.state !== "empty" &&
        !this.storage.kv.get("migration-active") &&
        !this.storage.kv.get("grok-native-state"),
    );
    const dataset = crypto.randomUUID();
    const sourceDeviceId = status.device.identity.deviceId;
    const { generation } = status;
    const imported = this.storage.kv.get<string>("migration-imported");
    const codex = await codexObject(this.env).exportLegacy();
    const feeds = new Map<string, unknown>();
    if (this.env.FEED_CONTROLS)
      for (const name of feedNames) {
        const state = await this.env.FEED_CONTROLS.exportLegacy(name);
        if (state != null) feeds.set(name + "/state.json", state);
      }
    const current = await this.status();
    requireState(current.mode !== "live" && generation === current.generation);
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM migration_frozen");
      this.freezeTable("journal", "journal", sourceDeviceId);
      this.freezeTable("journal", "journal_meta", sourceDeviceId);
      this.freezeTable("directory", "rooms", sourceDeviceId);
      this.freezeTable("directory", "directory_meta", sourceDeviceId);
      this.freezeTable("sends", "sends", sourceDeviceId);
      if (imported)
        for (const kind of ["grok", "feed"] as const) {
          for (const record of this.records(imported + "." + kind)) {
            if (kind === "feed" && record.type === "file" && feeds.has(record.name)) continue;
            this.storage.sql.exec(
              "INSERT INTO migration_frozen VALUES (?,?)",
              kind,
              JSON.stringify(record),
            );
          }
        }
      for (const [name, value] of feeds) {
        this.storage.sql.exec(
          "INSERT INTO migration_frozen VALUES ('feed',?)",
          JSON.stringify({ type: "file", name, path: [], value }),
        );
      }
      for (const table of ["routes", "replies"] as const)
        for (const row of codex[table])
          this.storage.sql.exec(
            "INSERT INTO migration_frozen VALUES ('codex',?)",
            JSON.stringify({ type: "row", table, row }),
          );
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
      new ReadableStream<Uint8Array>({
        pull(controller) {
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
      }),
      { headers: noStore },
    );
  }

  holds(name: "slack22chatgpt" | "slack22grokbot") {
    const imported = this.storage.kv.get<string>("migration-imported");
    if (!imported) return false;
    const kind = name === "slack22chatgpt" ? "codex" : "grok";
    return (
      this.storage.sql
        .exec("SELECT 1 FROM migration_record WHERE id=? LIMIT 1", imported + "." + kind)
        .toArray().length > 0
    );
  }
}
