import { randomUUID } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import {
  feedNames,
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { privateOutput, writeKind } from "#bundle";
import {
  grokFiles,
  migrationKinds,
  position,
  requireMigration,
  writerFence,
  tablesByKind,
  type RowTable,
  type StateRecord,
} from "#format";
import { columns, ordering } from "#schema";
import { checkRow, rowKey, splitFile } from "#state";

export interface GoExport {
  source: string;
  output: string;
  generation: number;
  codex?: string[];
  repair?: string;
}

export async function optionalFile(path: string) {
  const stat = await lstat(path).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  });
  if (!stat) return;
  requireMigration(
    stat.isFile() && stat.size <= 64 * 1024 * 1024,
    "Unsupported migration source file.",
  );
  return readFile(path, "utf8");
}

async function jsonFile(path: string): Promise<JsonValue | undefined> {
  const text = await optionalFile(path);
  if (text === undefined) return;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    requireMigration(false, "A daemon state file contains invalid JSON.");
  }
}

const feedSettings = ["BEEPER_ROOM_IDS", "FEED_INVITE"] as const;
const grokSettings = [
  "SLACK_PAPERCLIP_USER_ID",
  "SLACK_LEON_USER_ID",
  "SLACK_AS_LEON_PUBLIC_ORIGIN",
  "GROK_BOT_ROSTER_PUBLIC_ORIGIN",
] as const;

async function settings(path: string, allowed: readonly string[]) {
  const text = await optionalFile(path);
  if (text === undefined) return;
  const parsed = parseEnv(text);
  return Object.fromEntries(
    allowed.flatMap((key) => {
      const value = parsed[key];
      if (!Object.hasOwn(parsed, key) || value === undefined) return [];
      if (key.endsWith("_ORIGIN")) {
        const url = URL.parse(value);
        requireMigration(
          url &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            url.protocol === "https:" &&
            url.pathname === "/",
          "Invalid daemon service origin.",
        );
      }
      return [[key, value]];
    }),
  );
}

function* tableRecords(db: DatabaseSync, table: RowTable, sourceDevice: string) {
  const fields = columns[table].map(([column]) => column).join(", ");
  const query = db.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${ordering[table]}`);
  for (const raw of query.iterate()) {
    const row = raw as JsonObject;
    if (table === "sends") row.origin_device_id = sourceDevice;
    if (table === "journal" && (isProvisioning(row.text) || isProvisioning(row.html))) {
      row.text = "[Legacy Grok browser provisioning removed]";
      row.html = null;
    }
    yield { type: "row", table, row: checkRow(table, row) } as const;
  }
}

async function copyDatabase(source: string, output: string) {
  const stat = await lstat(source);
  requireMigration(stat.isFile(), "Expected a regular SQLite source file.");
  const database = new DatabaseSync(source, { readOnly: true });
  try {
    // SQLite's online backup API includes committed WAL pages and opens one consistent read view.
    database.exec("PRAGMA busy_timeout = 1000; BEGIN;");
    database.prepare("SELECT count(*) FROM sqlite_schema").get();
    await backup(database, output);
  } finally {
    database.close();
  }
  const snapshot = new DatabaseSync(output, { readOnly: true });
  try {
    requireMigration(
      snapshot.prepare("PRAGMA quick_check").get()?.quick_check === "ok",
      "SQLite integrity check failed.",
    );
    return snapshot;
  } catch (error) {
    snapshot.close();
    throw error;
  }
}

function checkHead(db: DatabaseSync) {
  const head = db.prepare("SELECT value FROM journal_meta WHERE key = 'head'").get()?.value ?? 0;
  const stats = db
    .prepare(
      "SELECT MAX(rev) AS newest, COUNT(*) AS rows, COUNT(DISTINCT rev) AS revisions FROM journal",
    )
    .get();
  requireMigration(
    position(head) &&
      stats &&
      (stats.newest === null || (position(stats.newest) && stats.newest <= head)) &&
      stats.rows === stats.revisions,
    "Invalid journal head or duplicate revisions.",
  );
  return head;
}

async function readFeedFiles(source: string, head: number) {
  const files = new Map<string, JsonValue>();
  for (const name of feedNames) {
    const state = await jsonFile(join(source, name, "state.json"));
    if (state !== undefined) {
      requireMigration(
        isJsonObject(state) &&
          position(state.since) &&
          position(state.cursor) &&
          state.cursor <= head &&
          position(state.posted) &&
          position(state.expired) &&
          isJsonObject(state.pending),
        "Invalid feed state or cursor beyond the snapshot head.",
      );
      files.set(`${name}/state.json`, state);
    }
    const config = await settings(join(source, name, "env"), feedSettings);
    if (config) files.set(`${name}/settings`, config);
  }
  return files;
}

const repairFiles = new Set(["repair-request.json", "repair-status.json"]);

async function readGrokFiles(source: string, repair?: string) {
  const files = new Map<string, JsonValue>();
  for (const name of grokFiles) {
    const leaf = name.split("/").at(-1)!;
    const value =
      leaf === "settings"
        ? await settings(join(source, "slack22grokbot", "slack22grokbot.env"), grokSettings)
        : await jsonFile(repair && repairFiles.has(leaf) ? join(repair, leaf) : join(source, name));
    if (value !== undefined) files.set(name, value);
  }
  return files;
}

function isProvisioning(text: JsonValue | undefined) {
  return (
    typeof text === "string" &&
    /\/workspace\/[a-z]+-browsers\/box/.test(text) &&
    text.includes("umask 077; printf %s") &&
    text.includes("../token")
  );
}

function* fileRecords(files: Map<string, JsonValue>) {
  for (const [name, value] of files) {
    if (isProvisioning(JSON.stringify(value))) {
      yield { type: "hold", reason: "legacy-provisioning", id: name } as const;
      continue;
    }
    yield* splitFile(name, value);
  }
}

export async function exportGo(input: GoExport) {
  requireMigration(position(input.generation), "Invalid generation.");
  const source = resolve(input.source);
  return privateOutput(input.output, async (staging) => {
    const session = await jsonFile(join(source, "state", "session.json"));
    requireMigration(
      isJsonObject(session) &&
        typeof session.deviceId === "string" &&
        /^[!-~]{1,255}$/.test(session.deviceId),
      "Invalid or missing daemon device identity.",
    );
    const deviceId = session.deviceId;
    const marker = await jsonFile(join(source, "state", "writer-fence.json"));
    const fence = marker === undefined ? undefined : writerFence(marker);
    requireMigration(
      !fence || (fence.deviceId === deviceId && fence.userId === session.userId),
      "The old writer fence does not match the exported device.",
    );

    const temp = join(staging, ".inbox.sqlite");
    const db = await copyDatabase(join(source, "state", "inbox.db"), temp);
    let journalHead: number;
    try {
      journalHead = checkHead(db);
      const origin = {
        datasetId: randomUUID(),
        sourceDeviceId: deviceId,
        generation: input.generation,
        journalHead,
      };
      for (const kind of migrationKinds) {
        const tables: readonly RowTable[] = tablesByKind[kind];
        let records: Iterable<StateRecord>;
        if (kind === "feed") records = fileRecords(await readFeedFiles(source, journalHead));
        else if (kind === "grok") records = fileRecords(await readGrokFiles(source, input.repair));
        else if (kind === "codex") records = await readCodex(input.codex ?? [], staging);
        else
          records = (function* () {
            if (kind === "sends" && fence) yield { type: "writer-fence", fence } as const;
            for (const table of tables) yield* tableRecords(db, table, deviceId);
          })();
        await writeKind(staging, kind, origin, records);
      }
      return origin;
    } finally {
      db.close();
      await rm(temp);
    }
  });
}

async function readCodex(paths: string[], staging: string) {
  const known = new Map<string, Extract<StateRecord, { type: "row" }>>();
  for (const path of paths) {
    const temp = join(staging, ".codex.sqlite");
    const database = await copyDatabase(resolve(path), temp);
    try {
      for (const table of tablesByKind.codex) {
        for (const record of tableRecords(database, table, "")) {
          const key = `${table}:${rowKey(table, record.row)}`;
          const existing = known.get(key);
          requireMigration(
            !existing || JSON.stringify(existing.row) === JSON.stringify(record.row),
            "Conflicting Codex producers.",
          );
          known.set(key, record);
        }
      }
    } finally {
      database.close();
      await rm(temp);
    }
  }
  return known.values();
}
