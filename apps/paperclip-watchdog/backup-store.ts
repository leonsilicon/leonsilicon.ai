/**
 * The offsite store of the Paperclip host's backup files: a Durable Object that keeps each file in
 * its SQLite database, in pieces of one megabyte, since a row holds two at most.
 *
 * The host adds a set of files a day and then declares the set complete, which is when older sets
 * are removed. The Worker decides who may call what: the host's token adds files and lists sets,
 * and only the restore token, which the host does not have, reads a file back.
 */
import { createHash } from "node:crypto";
import { backupSetTime, backupsToRemove } from "#monitor";

interface SqlCursor<Row> {
  toArray(): Row[];
}
/** Just the SQL surface used here. */
export interface SqlStorage {
  exec<Row = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<Row>;
  readonly databaseSize: number;
}
export interface StoreState {
  storage: { sql: SqlStorage };
}

const PIECE_BYTES = 1024 * 1024;
/** Cloudflare refuses a request body above 100 MB, so the host sends a larger file in parts. */
export const FILE_LIMIT_BYTES = 64 * 1024 * 1024;
/** No file is taken once the database is this large: a Durable Object holds 10 GB, a free account 5. */
export const STORE_LIMIT_BYTES = 3 * 1024 ** 3;
const FILES_PER_SET = 200;
const MANIFEST_LIMIT = 256 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

interface FileRow {
  name: string;
  bytes: number;
  sha256: string;
}
interface SetRow {
  id: string;
  completed_at: number | null;
  bytes: number;
  files: number;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export class BackupStore {
  readonly #sql: SqlStorage;
  /** Files being received now, as "set/name": a second upload of one would mix their pieces. */
  readonly #receiving = new Set<string>();

  constructor(state: StoreState) {
    this.#sql = state.storage.sql;
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS sets (id TEXT PRIMARY KEY, completed_at INTEGER, manifest TEXT)",
    );
    // A file has a row here once all of it arrived and its hash was right.
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS files (set_id TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (set_id, name))",
    );
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS pieces (set_id TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (set_id, name, seq))",
    );
  }

  async fetch(request: Request): Promise<Response> {
    const [, root, set = "", name = "", extra] = new URL(request.url).pathname.split("/");
    if (root !== "backups" || extra !== undefined) return json({ error: "not found" }, 404);
    if (!set) return request.method === "GET" ? this.#list() : json({ error: "not found" }, 404);
    if (backupSetTime(set) === null) return json({ error: "not a backup set" }, 400);
    if (request.method === "GET") return name ? this.#file(set, name) : this.#set(set);
    if (request.method === "POST" && name === "complete") return this.#complete(request, set);
    if (request.method === "PUT" && FILE_NAME.test(name)) return this.#receive(request, set, name);
    return json({ error: "not found" }, 404);
  }

  #sets(): SetRow[] {
    return this.#sql
      .exec<SetRow>(
        "SELECT s.id AS id, s.completed_at AS completed_at, COALESCE(SUM(f.bytes), 0) AS bytes, COUNT(f.name) AS files FROM sets s LEFT JOIN files f ON f.set_id = s.id GROUP BY s.id ORDER BY s.id DESC",
      )
      .toArray();
  }

  #list(): Response {
    return json({
      ok: true,
      storedBytes: this.#sql.databaseSize,
      sets: this.#sets().map((set) => ({
        id: set.id,
        bytes: set.bytes,
        files: set.files,
        complete: set.completed_at !== null,
      })),
    });
  }

  #forget(set: string, name: string): void {
    this.#sql.exec("DELETE FROM files WHERE set_id = ? AND name = ?", set, name);
    this.#sql.exec("DELETE FROM pieces WHERE set_id = ? AND name = ?", set, name);
  }

  async #receive(request: Request, set: string, name: string): Promise<Response> {
    const length = Number(request.headers.get("Content-Length") ?? "");
    if (!Number.isInteger(length) || length <= 0 || !request.body)
      return json({ error: "a body with its length is required" }, 411);
    if (length > FILE_LIMIT_BYTES) return json({ error: "too large; send it in parts" }, 413);
    const expected = request.headers.get("X-Sha256") ?? "";
    if (!/^[0-9a-f]{64}$/.test(expected)) return json({ error: "X-Sha256 is required" }, 400);
    if (this.#sql.databaseSize + length > STORE_LIMIT_BYTES)
      return json({ error: "the store is full" }, 507);
    const [known] = this.#sets().filter((one) => one.id === set);
    if (known?.completed_at != null) return json({ error: "this set is complete" }, 409);
    if ((known?.files ?? 0) >= FILES_PER_SET) return json({ error: "too many files" }, 400);
    const key = `${set}/${name}`;
    if (this.#receiving.has(key)) return json({ error: "this file is being received" }, 409);

    this.#receiving.add(key);
    try {
      this.#sql.exec("INSERT OR IGNORE INTO sets (id) VALUES (?)", set);
      this.#forget(set, name);
      const hash = createHash("sha256");
      const piece = new Uint8Array(PIECE_BYTES);
      let filled = 0;
      let seq = 0;
      let bytes = 0;
      const keep = () => {
        if (filled === 0) return;
        this.#sql.exec(
          "INSERT INTO pieces (set_id, name, seq, data) VALUES (?, ?, ?, ?)",
          set,
          name,
          seq++,
          piece.slice(0, filled).buffer,
        );
        filled = 0;
      };
      const reader = request.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > FILE_LIMIT_BYTES) {
          await reader.cancel();
          this.#forget(set, name);
          return json({ error: "too large; send it in parts" }, 413);
        }
        hash.update(value);
        for (let offset = 0; offset < value.length;) {
          const take = Math.min(PIECE_BYTES - filled, value.length - offset);
          piece.set(value.subarray(offset, offset + take), filled);
          filled += take;
          offset += take;
          if (filled === PIECE_BYTES) keep();
        }
      }
      keep();
      const sha256 = hash.digest("hex");
      if (sha256 !== expected) {
        this.#forget(set, name);
        return json({ error: "what arrived does not have that hash" }, 422);
      }
      this.#sql.exec(
        "INSERT INTO files (set_id, name, bytes, sha256) VALUES (?, ?, ?, ?)",
        set,
        name,
        bytes,
        sha256,
      );
      return json({ ok: true, bytes });
    } catch (error) {
      this.#forget(set, name);
      const message = error instanceof Error ? error.message : "unknown";
      console.error(
        JSON.stringify({ level: "error", message: "backup file not kept", error: message }),
      );
      return json({ error: "not kept", detail: message.slice(0, 200) }, 500);
    } finally {
      this.#receiving.delete(key);
    }
  }

  /** The host has sent every file of a set. Checks them against its list, then removes old sets. */
  async #complete(request: Request, set: string): Promise<Response> {
    const text = await request.text();
    if (text.length > MANIFEST_LIMIT) return json({ error: "too large" }, 413);
    let listed: FileRow[];
    try {
      const body = JSON.parse(text) as { files?: unknown };
      listed = (Array.isArray(body.files) ? body.files : []).map((entry: unknown) => {
        const file = entry as Partial<Record<keyof FileRow, unknown>>;
        if (typeof file.name !== "string" || !FILE_NAME.test(file.name)) throw new Error("name");
        if (typeof file.bytes !== "number" || !Number.isInteger(file.bytes))
          throw new Error("bytes");
        if (typeof file.sha256 !== "string") throw new Error("sha256");
        return { name: file.name, bytes: file.bytes, sha256: file.sha256 };
      });
    } catch {
      return json({ error: "not a list of files" }, 400);
    }
    if (listed.length === 0 || listed.length > FILES_PER_SET)
      return json({ error: "not a list of files" }, 400);

    const stored = new Map(
      this.#sql
        .exec<FileRow>("SELECT name, bytes, sha256 FROM files WHERE set_id = ?", set)
        .toArray()
        .map((file) => [file.name, file]),
    );
    let bytes = 0;
    for (const file of listed) {
      const have = stored.get(file.name);
      if (have?.bytes !== file.bytes || have.sha256 !== file.sha256)
        return json({ error: "a file is missing or differs", file: file.name }, 409);
      bytes += file.bytes;
    }
    // What an earlier, abandoned try of this set left behind.
    const wanted = new Set(listed.map((file) => file.name));
    for (const name of stored.keys()) if (!wanted.has(name)) this.#forget(set, name);
    for (const { name } of this.#sql
      .exec<{ name: string }>("SELECT DISTINCT name FROM pieces WHERE set_id = ?", set)
      .toArray())
      if (!wanted.has(name)) this.#forget(set, name);

    const now = Date.now();
    this.#sql.exec("UPDATE sets SET completed_at = ?, manifest = ? WHERE id = ?", now, text, set);
    const sets = this.#sets();
    const removed = backupsToRemove(
      sets.map((one) => ({ id: one.id, bytes: one.bytes, complete: one.completed_at !== null })),
      now,
    );
    for (const id of removed) {
      this.#sql.exec("DELETE FROM pieces WHERE set_id = ?", id);
      this.#sql.exec("DELETE FROM files WHERE set_id = ?", id);
      this.#sql.exec("DELETE FROM sets WHERE id = ?", id);
    }
    return json({ ok: true, id: set, bytes, sets: sets.length - removed.length, removed });
  }

  /** What a set holds, with the list the host sent when it completed it. */
  #set(set: string): Response {
    const [row] = this.#sql
      .exec<{ completed_at: number | null; manifest: string | null }>(
        "SELECT completed_at, manifest FROM sets WHERE id = ?",
        set,
      )
      .toArray();
    if (!row) return json({ error: "no such set" }, 404);
    let manifest: unknown = null;
    try {
      manifest = row.manifest ? JSON.parse(row.manifest) : null;
    } catch {
      manifest = null;
    }
    return json({
      ok: true,
      id: set,
      complete: row.completed_at !== null,
      files: this.#sql
        .exec<FileRow>("SELECT name, bytes, sha256 FROM files WHERE set_id = ? ORDER BY name", set)
        .toArray(),
      manifest,
    });
  }

  #file(set: string, name: string): Response {
    const [file] = this.#sql
      .exec<FileRow>(
        "SELECT name, bytes, sha256 FROM files WHERE set_id = ? AND name = ?",
        set,
        name,
      )
      .toArray();
    if (!file) return json({ error: "no such file" }, 404);
    const sql = this.#sql;
    let seq = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const [row] = sql
          .exec<{ data: ArrayBuffer }>(
            "SELECT data FROM pieces WHERE set_id = ? AND name = ? AND seq = ?",
            set,
            name,
            seq++,
          )
          .toArray();
        if (row) controller.enqueue(new Uint8Array(row.data));
        else controller.close();
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Sha256": file.sha256,
        "X-Bytes": String(file.bytes),
      },
    });
  }
}
