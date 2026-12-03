import type { Alarm } from "@-/ai.leonsilicon.services.beeper-contracts";

export type SqlValue = string | number | null | ArrayBuffer;
export interface AccountStorage extends Alarm {
  sql: {
    exec<T extends Record<string, SqlValue>>(query: string, ...values: SqlValue[]): Iterable<T>;
  };
  transactionSync<T>(run: () => T): T;
}

export const schema = `
  CREATE TABLE IF NOT EXISTS account (
    id INTEGER PRIMARY KEY CHECK(id = 1), device_id TEXT, user_id TEXT,
    wrapped_session BLOB, verified_at INTEGER, mode TEXT NOT NULL DEFAULT 'off',
    generation INTEGER NOT NULL DEFAULT 0, pusher_enabled INTEGER NOT NULL DEFAULT 0,
    next_batch TEXT, filter_version INTEGER, active_until INTEGER NOT NULL DEFAULT 0,
    send_until INTEGER NOT NULL DEFAULT 0, sent_room TEXT, sent_event TEXT, sent_bridge TEXT,
    last_sync_ok INTEGER, coverage_anchor INTEGER, cutoff INTEGER, last_error TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0, signed_out INTEGER NOT NULL DEFAULT 0,
    wake INTEGER NOT NULL DEFAULT 0, muted_at INTEGER, recovery INTEGER NOT NULL DEFAULT 0, refresh_requested_at INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO account(id) VALUES (1);
  CREATE TABLE IF NOT EXISTS jobs (
    kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '',
    due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER, payload TEXT, PRIMARY KEY (kind, scope)
  );
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs (due_at);
  CREATE TABLE IF NOT EXISTS crypto_device_change (
    user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_round (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL UNIQUE,
    from_token TEXT, next_token TEXT, phase TEXT NOT NULL, captured_at INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, recovering INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sync_stage (
    round_id INTEGER NOT NULL, section INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    room_id TEXT, payload TEXT NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY(round_id, section, ordinal)
  );
  CREATE TABLE IF NOT EXISTS round_room (
    round_id INTEGER NOT NULL, room_id TEXT NOT NULL, membership TEXT NOT NULL,
    limited INTEGER NOT NULL DEFAULT 0, prev_batch TEXT,
    PRIMARY KEY (round_id, room_id)
  );
  CREATE TABLE IF NOT EXISTS room_gap (
    room_id TEXT NOT NULL, from_token TEXT NOT NULL, to_token TEXT, page_token TEXT,
    state TEXT NOT NULL, reason TEXT, round_id INTEGER NOT NULL, opened_at INTEGER NOT NULL,
    pages INTEGER NOT NULL DEFAULT 0, event_id TEXT, PRIMARY KEY(room_id, from_token)
  );
  CREATE INDEX IF NOT EXISTS room_gap_round ON room_gap (round_id, state, room_id);
  CREATE TABLE IF NOT EXISTS gap_cursor (
    round_id INTEGER NOT NULL, room_id TEXT NOT NULL, token TEXT NOT NULL,
    PRIMARY KEY(round_id, room_id, token)
  );
  CREATE TABLE IF NOT EXISTS gap_event (
    round_id INTEGER NOT NULL, room_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    payload TEXT NOT NULL, received_at INTEGER NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY(round_id, room_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS coverage_gap_job (
    round_id INTEGER NOT NULL, room_id TEXT NOT NULL, initial_token TEXT,
    anchor_id TEXT, cutoff INTEGER, detached INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL DEFAULT 0, staged_bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(round_id, room_id)
  );
  CREATE TABLE IF NOT EXISTS coverage_verification (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, event_id TEXT NOT NULL,
    payload TEXT NOT NULL, opened_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
    UNIQUE(room_id,event_id)
  );
  CREATE INDEX IF NOT EXISTS coverage_verification_due ON coverage_verification(due_at,id);
  CREATE TABLE IF NOT EXISTS bridge_candidate (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, sender TEXT NOT NULL,
    expires_at INTEGER NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL,
    PRIMARY KEY(room_id,event_id,sender)
  );
  CREATE INDEX IF NOT EXISTS bridge_candidate_expiry ON bridge_candidate(expires_at);
  CREATE TABLE IF NOT EXISTS event_seen (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, ts INTEGER NOT NULL,
    disposition TEXT NOT NULL, bridge_replayed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(room_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS event_seen_ts ON event_seen (ts);
  CREATE INDEX IF NOT EXISTS event_seen_old_crypto ON event_seen(ts,room_id,event_id)
    WHERE disposition IN ('invalid','missing_key');
  CREATE TABLE IF NOT EXISTS room_anchor (
    room_id TEXT PRIMARY KEY, event_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY, rev INTEGER NOT NULL UNIQUE, room_id TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL, is_me INTEGER NOT NULL,
    type TEXT NOT NULL, text TEXT NOT NULL, html TEXT, ts INTEGER NOT NULL,
    received_at INTEGER NOT NULL, edited INTEGER NOT NULL DEFAULT 0,
    redacted INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, reply_to TEXT, attachments INTEGER NOT NULL DEFAULT 0,
    edit_ts INTEGER, edit_id TEXT
  );
  CREATE INDEX IF NOT EXISTS journal_room_rev ON journal(room_id, rev);
  CREATE INDEX IF NOT EXISTS journal_room_ts ON journal(room_id, ts);
  CREATE INDEX IF NOT EXISTS journal_received ON journal(received_at);
  CREATE INDEX IF NOT EXISTS journal_active_edit ON journal(room_id,edit_id)
    WHERE redacted=0 AND edit_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS journal_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS journal_room_floor (room_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
  INSERT OR IGNORE INTO journal_meta
    SELECT 'room_floor_unknown', COALESCE((SELECT value FROM journal_meta WHERE key='floor'),0);
  CREATE TABLE IF NOT EXISTS journal_message_source (
    room_id TEXT NOT NULL, original_id TEXT NOT NULL, source_id TEXT NOT NULL,
    ts INTEGER NOT NULL, edited INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(room_id,original_id,source_id)
  );
  CREATE INDEX IF NOT EXISTS journal_message_source_event ON journal_message_source(room_id,source_id);
  CREATE TABLE IF NOT EXISTS journal_source_truncated (
    room_id TEXT NOT NULL, original_id TEXT NOT NULL, PRIMARY KEY(room_id,original_id)
  );
  CREATE TABLE IF NOT EXISTS journal_eviction (
    event_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, rev INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS journal_expired_origin (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,event_id)
  );
  CREATE TABLE IF NOT EXISTS pending_key (
    event_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, session_id TEXT NOT NULL,
    due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    wire_event TEXT, sender TEXT NOT NULL, ts INTEGER NOT NULL, key_wake INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS pending_due ON pending_key(due_at);
  CREATE INDEX IF NOT EXISTS pending_room ON pending_key(room_id, session_id);
  CREATE TABLE IF NOT EXISTS redaction_target (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(room_id, event_id)
  );
  CREATE TABLE IF NOT EXISTS journal_redaction_source (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, source_id TEXT NOT NULL, origin_ts INTEGER NOT NULL,
    PRIMARY KEY(room_id, event_id)
  );
  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY, name TEXT, network TEXT NOT NULL, bridge TEXT,
    is_direct INTEGER NOT NULL, member_count INTEGER, encrypted INTEGER NOT NULL,
    canonical_alias TEXT, last_event_ts INTEGER, last_sender TEXT, tags TEXT NOT NULL,
    heroes TEXT NOT NULL, updated_at INTEGER NOT NULL, source_revision INTEGER NOT NULL DEFAULT 0,
    summary TEXT, explicit_name TEXT, search_key TEXT NOT NULL DEFAULT '', has_name INTEGER NOT NULL DEFAULT 0, bridge_type TEXT
  );
  CREATE TABLE IF NOT EXISTS room_snapshot AS SELECT * FROM rooms WHERE 0;
  CREATE UNIQUE INDEX IF NOT EXISTS room_snapshot_id ON room_snapshot(room_id);
  CREATE TABLE IF NOT EXISTS directory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS room_departure (room_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS room_profile (
    room_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT,
    PRIMARY KEY(room_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS snapshot_profile AS SELECT * FROM room_profile WHERE 0;
  CREATE UNIQUE INDEX IF NOT EXISTS snapshot_profile_id ON snapshot_profile(room_id,user_id);
  CREATE TABLE IF NOT EXISTS sender_profile (user_id TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS sender_profile_at ON sender_profile(at);
  CREATE INDEX IF NOT EXISTS room_profile_user ON room_profile(user_id);
  CREATE TABLE IF NOT EXISTS direct_chat (room_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS snapshot_direct_chat (room_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS muted_room (room_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS bridge_receipt (
    event_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT, message TEXT, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sent_watch (
    event_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, bridge_sender TEXT NOT NULL,
    until_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS journal_wake (
    id INTEGER PRIMARY KEY CHECK(id = 1), head INTEGER NOT NULL DEFAULT 0,
    directory_revision INTEGER NOT NULL DEFAULT 0, sent_head INTEGER NOT NULL DEFAULT -1,
    sent_directory_revision INTEGER NOT NULL DEFAULT -1, sent_generation INTEGER NOT NULL DEFAULT -1
  );
  INSERT OR IGNORE INTO journal_wake(id) VALUES (1);
`;

export function selectOne<T>(rows: Iterable<T>): T | undefined {
  for (const row of rows) return row;
  return undefined;
}
export function migrate(storage: AccountStorage): void {
  storage.sql.exec("CREATE TABLE IF NOT EXISTS beeper_account_schema (version INTEGER NOT NULL)");
  const version = selectOne(
    storage.sql.exec<{ version: number }>("SELECT version FROM beeper_account_schema"),
  )?.version;
  if (version === 8) return;
  if (version === 7) {
    storage.transactionSync(() => {
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS journal_expired_origin (
        room_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY(room_id,event_id)
      )`);
      storage.sql.exec("UPDATE beeper_account_schema SET version=8");
    });
    return;
  }
  if (
    version !== undefined &&
    version !== 1 &&
    version !== 2 &&
    version !== 3 &&
    version !== 4 &&
    version !== 5 &&
    version !== 6
  )
    throw new Error("Unsupported Beeper account schema");
  storage.transactionSync(() => {
    storage.sql.exec(schema);
    const addColumn = (table: string, column: string) => {
      const name = column.split(" ")[0];
      if (
        ![...storage.sql.exec<{ name: string }>("PRAGMA table_info(" + table + ")")].some(
          (row) => row.name === name,
        )
      )
        storage.sql.exec("ALTER TABLE " + table + " ADD COLUMN " + column);
    };
    addColumn("coverage_verification", "attempts INTEGER NOT NULL DEFAULT 0");
    addColumn("coverage_verification", "parked INTEGER NOT NULL DEFAULT 0");
    addColumn("gap_event", "received_at INTEGER NOT NULL DEFAULT 0");
    addColumn("gap_event", "bytes INTEGER NOT NULL DEFAULT 0");
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS gap_event_expiry ON gap_event(round_id,room_id,received_at)",
    );
    addColumn("coverage_gap_job", "due_at INTEGER NOT NULL DEFAULT 0");
    addColumn("coverage_gap_job", "staged_bytes INTEGER NOT NULL DEFAULT 0");
    addColumn("event_seen", "bridge_replayed INTEGER NOT NULL DEFAULT 0");
    storage.sql
      .exec(`CREATE INDEX IF NOT EXISTS event_seen_bridge_replay ON event_seen(ts,room_id,event_id)
      WHERE disposition='invalid:sender_mismatch' AND bridge_replayed=0`);
    storage.sql.exec(`
      INSERT OR IGNORE INTO coverage_gap_job(round_id,room_id,initial_token,anchor_id,cutoff,detached)
      SELECT g.round_id,g.room_id,r.prev_batch,a.event_id,
        CASE WHEN s.id IS NOT NULL AND s.from_token IS NULL THEN (SELECT cutoff FROM account WHERE id=1) END,
        CASE WHEN s.id IS NULL THEN 1 ELSE 0 END
      FROM room_gap g LEFT JOIN sync_round s ON s.id=g.round_id
      LEFT JOIN round_room r ON r.room_id=g.room_id AND r.round_id=g.round_id
      LEFT JOIN room_anchor a ON a.room_id=g.room_id WHERE s.kind='sync' OR s.id IS NULL
    `);
    storage.sql.exec(`
      UPDATE gap_event SET received_at=COALESCE((SELECT opened_at FROM room_gap g
        WHERE g.round_id=gap_event.round_id AND g.room_id=gap_event.room_id),0),
        bytes=length(CAST(payload AS BLOB)) WHERE bytes=0
    `);
    storage.sql.exec(`
      UPDATE coverage_gap_job SET staged_bytes=COALESCE((SELECT SUM(bytes) FROM gap_event e
        WHERE e.round_id=coverage_gap_job.round_id AND e.room_id=coverage_gap_job.room_id),0)
    `);
    if (version !== 6)
      storage.sql.exec(`UPDATE room_gap SET state='open',reason=NULL
        WHERE state='blocked' AND reason='history_unavailable' AND page_token IS NOT NULL`);
    storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS gap_event_bytes_after_insert
      AFTER INSERT ON gap_event BEGIN
        UPDATE coverage_gap_job SET staged_bytes=staged_bytes+NEW.bytes WHERE round_id=NEW.round_id AND room_id=NEW.room_id;
      END`);
    storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS gap_event_bytes_after_delete
      AFTER DELETE ON gap_event BEGIN
        UPDATE coverage_gap_job SET staged_bytes=staged_bytes-OLD.bytes WHERE round_id=OLD.round_id AND room_id=OLD.room_id;
      END`);
    // Earlier caches mixed independently read profiles with room-scoped display names.
    storage.sql.exec("DELETE FROM sender_profile");
    if (version !== undefined) storage.sql.exec("UPDATE beeper_account_schema SET version=8");
    else storage.sql.exec("INSERT INTO beeper_account_schema VALUES (8)");
  });
}

export function decodeStored<T>(value: string): T {
  return JSON.parse(value) as T;
}
