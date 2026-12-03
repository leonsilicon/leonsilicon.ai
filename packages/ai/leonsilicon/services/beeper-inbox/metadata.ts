import {
  isRecord,
  type JsonObject,
  type JsonValue,
  type MatrixTransport,
  type MetadataPublisher,
  type MetadataAccount,
  type MetadataFence,
  type MetadataRead,
  type MetadataTarget,
  type MetadataWriteOutcome,
  type MetadataWrite,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { InboxToolError, roomIdOf } from "#args";
import { payloadHash } from "#ledger";
import { httpStatus, matrixNotFound, matrixPath } from "#matrix";
import type { InboxAccount, InboxDatabase, InboxWriter } from "#ports";

export type {
  MetadataFence,
  MetadataRead,
  MetadataTarget,
  MetadataWriteOutcome,
} from "@-/ai.leonsilicon.services.beeper-contracts";

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}

function pathFor(userId: string, input: MetadataTarget) {
  const root = matrixPath + "/user/" + encodeURIComponent(userId);
  if (input.type === "ai.leonsilicon.linear.project_visibility" && input.roomId === undefined) {
    return root + "/account_data/" + input.type;
  }
  if (
    input.type === "ai.leonsilicon.linear.issue" ||
    input.type === "ai.leonsilicon.linear.project"
  ) {
    const room = roomIdOf(input.roomId);
    if (room !== input.roomId) throw new InboxToolError("bad_argument", "invalid metadata room ID");
    return root + "/rooms/" + encodeURIComponent(room) + "/account_data/" + input.type;
  }
  throw new InboxToolError("bad_argument", "unsupported metadata scope");
}

export function metadataAttempts(db: InboxDatabase, limit = 1000) {
  db.sql.exec(
    "CREATE TABLE IF NOT EXISTS inbox_metadata_attempt (path TEXT PRIMARY KEY, digest TEXT NOT NULL)",
  );
  return db.sql.exec<{ path: string; digest: string }>(
    "SELECT path,digest FROM inbox_metadata_attempt ORDER BY path LIMIT ?",
    limit,
  );
}

/** Account-side PUT/GET and durable ambiguity resolution, shared by both publisher ports. */
export class CheckedMetadataWriter implements MetadataPublisher, MetadataAccount {
  private readonly active = new Set<string>();
  private readonly db: InboxDatabase;
  private readonly matrix: MatrixTransport;
  private readonly account: Pick<InboxAccount, "writer">;

  constructor(db: InboxDatabase, matrix: MatrixTransport, account: Pick<InboxAccount, "writer">) {
    this.db = db;
    this.matrix = matrix;
    this.account = account;
    db.sql.exec(
      "CREATE TABLE IF NOT EXISTS inbox_metadata_attempt (path TEXT PRIMARY KEY, digest TEXT NOT NULL)",
    );
  }

  async reconcilePending() {
    for (const { path, digest } of metadataAttempts(this.db, 16)) {
      const result = await this.read(path);
      if (this.matches(result, digest))
        this.db.sql.exec(
          "DELETE FROM inbox_metadata_attempt WHERE path=? AND digest=?",
          path,
          digest,
        );
    }
  }

  private async read(path: string): Promise<MetadataRead> {
    try {
      const record = await this.matrix.request("GET", path);
      return isRecord(record) && JSON.stringify(record).length <= 64 * 1024
        ? { state: "found", record: record as JsonObject }
        : { state: "unavailable" };
    } catch (error) {
      return matrixNotFound(error) ? { state: "missing" } : { state: "unavailable" };
    }
  }

  async readMetadata(
    input: MetadataTarget & { expectedGeneration: number },
  ): Promise<MetadataRead> {
    const writer = this.account.writer("linear");
    if (!writer.userId || writer.generation !== input.expectedGeneration || !writer.verified)
      return { state: "unavailable" };
    const path = pathFor(writer.userId, input);
    const read = await this.read(path);
    const current = this.account.writer("linear");
    if (
      !current.verified ||
      current.userId !== writer.userId ||
      current.deviceId !== writer.deviceId ||
      current.generation !== writer.generation ||
      current.directoryRevision !== writer.directoryRevision ||
      read.state === "unavailable"
    )
      return { state: "unavailable" };
    return { ...read, reservation: this.reservation(path) ? "present" : "missing" };
  }

  async publishMetadata(input: MetadataWrite) {
    const writer = this.account.writer("linear");
    const result = await this.publishMetadataChecked({
      ...input,
      expectedGeneration: writer.generation,
      expectedDirectoryRevision: writer.directoryRevision,
    });
    if (result !== "verified") {
      throw new InboxToolError(
        "unavailable",
        result === "unknown"
          ? "Matrix account data readback failed"
          : "Matrix account data write refused",
      );
    }
  }

  async publishMetadataChecked(
    input: MetadataWrite & MetadataFence,
  ): Promise<MetadataWriteOutcome> {
    const writer = this.account.writer("linear");
    const path = pathFor(writer.userId, input);
    const wire = canonical(input.record);
    if (new TextEncoder().encode(wire).byteLength > 64 * 1024) return "not_attempted";
    if (this.active.has(path)) return "unknown";
    const digest = payloadHash(wire);
    this.active.add(path);
    try {
      const pending = this.reservation(path);
      let replay = false;
      if (pending) {
        const back = await this.read(path);
        if (this.matches(back, pending.digest)) {
          this.clear(path);
          if (pending.digest === digest) return "verified";
        } else {
          if (
            pending.digest !== digest ||
            back.state === "unavailable" ||
            !this.mayWrite(writer, input)
          )
            return "unknown";
          replay = true;
        }
      }
      if (!this.mayWrite(writer, input)) return "not_attempted";
      if (!replay) {
        const before = await this.read(path);
        if (!this.mayWrite(writer, input) || before.state === "unavailable") return "not_attempted";
        if (this.matches(before, digest)) return "verified";
        this.db.sql.exec(
          "INSERT INTO inbox_metadata_attempt (path, digest) VALUES (?, ?)",
          path,
          digest,
        );
      }
      let refused = false;
      try {
        // The DO output gate makes the reservation durable before this fetch leaves.
        await this.matrix.request("PUT", path, JSON.parse(wire) as JsonObject);
      } catch (error) {
        const status = httpStatus(error);
        refused = status >= 400 && status < 500 && status !== 429;
      }
      const seen = await this.read(path);
      if (this.matches(seen, digest)) {
        this.clear(path);
        return "verified";
      }
      if (refused && !replay) {
        this.clear(path);
        return "not_attempted";
      }
      return "unknown";
    } finally {
      this.active.delete(path);
    }
  }

  private reservation(path: string) {
    return Array.from(
      this.db.sql.exec<{ digest: string }>(
        "SELECT digest FROM inbox_metadata_attempt WHERE path = ?",
        path,
      ),
    )[0];
  }

  private mayWrite(expected: InboxWriter, input: MetadataFence) {
    const current = this.account.writer("linear");
    return (
      current.enabled &&
      current.mode === "live" &&
      current.verified &&
      Boolean(current.userId) &&
      current.userId === expected.userId &&
      current.deviceId === expected.deviceId &&
      current.generation === input.expectedGeneration &&
      current.directoryRevision === input.expectedDirectoryRevision
    );
  }

  private matches(read: MetadataRead, digest: string) {
    return read.state === "found" && payloadHash(canonical(read.record)) === digest;
  }

  private clear(path: string) {
    this.db.sql.exec("DELETE FROM inbox_metadata_attempt WHERE path = ?", path);
  }
}
