import type { RowTable } from "#format";

// beeperd journal, room directory, send ledger and Paperclip Codex schemas.
export const schema = `CREATE TABLE IF NOT EXISTS journal (
      seq INTEGER PRIMARY KEY,
      rev INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      sender TEXT NOT NULL,
      is_me INTEGER NOT NULL,
      type TEXT NOT NULL,
      text TEXT NOT NULL,
      html TEXT,
      ts INTEGER NOT NULL,
      received_at INTEGER NOT NULL,
      edited INTEGER NOT NULL DEFAULT 0,
      redacted INTEGER NOT NULL DEFAULT 0,
      pending INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      reply_to TEXT,
      attachments INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE IF NOT EXISTS journal_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT,
      network TEXT NOT NULL,
      bridge TEXT,
      is_direct INTEGER NOT NULL,
      member_count INTEGER,
      encrypted INTEGER NOT NULL,
      canonical_alias TEXT,
      last_event_ts INTEGER,
      last_sender TEXT,
      tags TEXT NOT NULL,
      heroes TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
CREATE TABLE IF NOT EXISTS directory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sends (
      key TEXT PRIMARY KEY,
      derived INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      txn_id TEXT NOT NULL,
      status TEXT NOT NULL,
      event_id TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
CREATE TABLE IF NOT EXISTS routes (
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        root TEXT NOT NULL,
        room TEXT NOT NULL,
        ready INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (team, channel, root)
      );
CREATE TABLE IF NOT EXISTS replies (
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        root TEXT NOT NULL,
        ts TEXT NOT NULL,
        text TEXT,
        due REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (team, channel, root, ts)
      );
`;

export const columns = {
  journal: [
    ["seq", "INTEGER", false],
    ["rev", "INTEGER", false],
    ["room_id", "TEXT", false],
    ["event_id", "TEXT", false],
    ["sender", "TEXT", false],
    ["is_me", "INTEGER", false],
    ["type", "TEXT", false],
    ["text", "TEXT", false],
    ["html", "TEXT", true],
    ["ts", "INTEGER", false],
    ["received_at", "INTEGER", false],
    ["edited", "INTEGER", false],
    ["redacted", "INTEGER", false],
    ["pending", "INTEGER", false],
    ["attempts", "INTEGER", false],
    ["reply_to", "TEXT", true],
    ["attachments", "INTEGER", false],
  ],
  journal_meta: [
    ["key", "TEXT", false],
    ["value", "INTEGER", false],
  ],
  rooms: [
    ["room_id", "TEXT", false],
    ["name", "TEXT", true],
    ["network", "TEXT", false],
    ["bridge", "TEXT", true],
    ["is_direct", "INTEGER", false],
    ["member_count", "INTEGER", true],
    ["encrypted", "INTEGER", false],
    ["canonical_alias", "TEXT", true],
    ["last_event_ts", "INTEGER", true],
    ["last_sender", "TEXT", true],
    ["tags", "TEXT", false],
    ["heroes", "TEXT", false],
    ["updated_at", "INTEGER", false],
  ],
  directory_meta: [
    ["key", "TEXT", false],
    ["value", "TEXT", false],
  ],
  sends: [
    ["key", "TEXT", false],
    ["derived", "INTEGER", false],
    ["room_id", "TEXT", false],
    ["kind", "TEXT", false],
    ["payload_hash", "TEXT", false],
    ["txn_id", "TEXT", false],
    ["status", "TEXT", false],
    ["event_id", "TEXT", true],
    ["error", "TEXT", true],
    ["attempts", "INTEGER", false],
    ["created_at", "INTEGER", false],
    ["updated_at", "INTEGER", false],
  ],
  routes: [
    ["team", "TEXT", false],
    ["channel", "TEXT", false],
    ["root", "TEXT", false],
    ["room", "TEXT", false],
    ["ready", "INTEGER", false],
  ],
  replies: [
    ["team", "TEXT", false],
    ["channel", "TEXT", false],
    ["root", "TEXT", false],
    ["ts", "TEXT", false],
    ["text", "TEXT", true],
    ["due", "REAL", false],
  ],
} as const satisfies Record<RowTable, readonly (readonly [string, string, boolean])[]>;

export const ordering = {
  journal: "seq",
  journal_meta: "key",
  rooms: "room_id",
  directory_meta: "key",
  sends: "key",
  routes: "team, channel, root",
  replies: "team, channel, root, ts",
} as const;
