import {
  beeperDataRetention,
  boundedRetryAt,
  type JsonObject,
  type MatrixEnvelope,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  appendSyncCrypto,
  assessGapPage,
  sameCursor,
  MatrixError,
  MatrixUnknownTokenError,
  syncFilterVersion,
  type HistoryPage,
  type SyncRecord,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import type { Directory } from "#directory";
import { RetryReceive, type Events, type RunContext } from "#events";
import { object } from "#journal";
import { decodeStored, selectOne, type AccountStorage } from "#storage";

type RoundKind = "sync" | "directory";
type Round = {
  id: number;
  kind: RoundKind;
  from_token: string | null;
  next_token: string | null;
  phase: string;
  captured_at: number;
  base_revision: number;
  recovering: number;
};
type Stage = { ordinal: number; payload: string; bytes: number };
type Gap = {
  room_id: string;
  from_token: string;
  round_id: number;
  to_token: string | null;
  page_token: string;
  anchor_id: string | null;
  cutoff: number | null;
  pages: number;
  state: string;
  reason: string | null;
};
type SyncAccount = {
  next_batch: string | null;
  cutoff: number | null;
  filter_version: number | null;
  last_sync_ok: number | null;
  recovery: number;
};

// Section order is independent of JSON field order. Timeline state follows the state section.
const sections = { global: 0, summary: 1, device: 2, metadata: 3, stateChanges: 4, timeline: 5 };
const stageByteLimit = 4 * 1024 * 1024;
const roomGapByteLimit = 8 * 1024 * 1024;
const accountGapByteLimit = 32 * 1024 * 1024;
const maxStageItems = 3400;
/**
 * A bootstrap gap has no anchor to stop at, so it would page a room's whole history. It stops
 * once a page holds events and all of them are older than the cutoff by this much, which still
 * tolerates a server that sends an old event after a recent one within a day.
 */
const bootstrapHistoryMarginMs = 86_400_000;

/** How a page's tokens relate to the cursor sent, without their values: for a page that blocked. */
function tokenShape(from: string, start: string | undefined, end: string | undefined): string {
  const decode = (token: string) => {
    try {
      return decodeURIComponent(token);
    } catch {
      return token;
    }
  };
  let prefix = 0;
  if (start !== undefined) while (prefix < from.length && from[prefix] === start[prefix]) prefix++;
  return [
    `from=${from.length}`,
    start === undefined ? "start=absent" : `start=${start.length}`,
    `prefix=${prefix}`,
    start !== undefined && start.startsWith(from)
      ? `extra=${start
          .slice(from.length)
          .replace(/[0-9]/g, "9")
          .replace(/[A-Za-z]/g, "a")}`
      : "extra=none",
    start !== undefined && decode(start) === decode(from) ? "decoded=equal" : "decoded=differs",
    end === undefined
      ? "end=absent"
      : end === from
        ? "end=from"
        : end === start
          ? "end=start"
          : "end=other",
  ].join(" ");
}
const recordEncoder = new TextEncoder();
const gapLoss = new Set(["gap_payload_expired", "sync_payload_expired", "gap_payload_limit"]);

function projectDirectoryEvent(event: MatrixEnvelope): MatrixEnvelope {
  const { content, outerType } = event;
  const take = (data: JsonObject, key: string) => {
    const value = data[key];
    return typeof value === "string" ? value.slice(0, 2048) : null;
  };
  let projected: JsonObject;
  switch (outerType) {
    case "m.bridge":
    case "uk.half-shot.bridge": {
      const protocol = object(content.protocol);
      const channel = object(content.channel);
      projected = {
        protocol: { id: take(protocol, "id"), displayname: take(protocol, "displayname") },
        network: { id: take(object(content.network), "id") },
        channel: {
          displayname: take(channel, "displayname"),
          id: take(channel, "id"),
          receiver: take(channel, "receiver"),
        },
        bridgebot: take(content, "bridgebot"),
        "com.beeper.room_type": take(content, "com.beeper.room_type"),
        "com.beeper.room_type.v2": take(content, "com.beeper.room_type.v2"),
      };
      break;
    }
    case "m.room.name":
      projected = { name: take(content, "name") ?? Boolean(content.name) };
      break;
    case "m.room.canonical_alias":
      projected = { alias: take(content, "alias") };
      break;
    case "m.room.member":
      projected = {
        displayname: take(content, "displayname"),
        membership: take(content, "membership"),
      };
      break;
    default:
      projected = {};
  }
  const { unsigned: _unsigned, ...envelope } = event;
  return { ...envelope, content: projected };
}

export class Receive {
  private readonly storage: AccountStorage;
  private readonly directory: Directory;
  private readonly events: Events;
  private readonly log?: (record: {
    reason: string;
    attempts: number;
    status: number | null;
    error: string;
    aborted: boolean;
  }) => void;

  constructor(storage: AccountStorage, directory: Directory, events: Events, log?: Receive["log"]) {
    this.storage = storage;
    this.directory = directory;
    this.events = events;
    this.log = log;
  }

  #loseGap(roundId: number, roomId: string, reason: string) {
    this.storage.sql.exec("DELETE FROM gap_event WHERE round_id=? AND room_id=?", roundId, roomId);
    this.storage.sql.exec("DELETE FROM gap_cursor WHERE round_id=? AND room_id=?", roundId, roomId);
    this.storage.sql.exec(
      "UPDATE room_gap SET state='blocked',reason=?,page_token=NULL,to_token=NULL WHERE round_id=? AND room_id=?",
      reason,
      roundId,
      roomId,
    );
    this.storage.sql.exec(
      "UPDATE coverage_gap_job SET initial_token=NULL,anchor_id=NULL,detached=1 WHERE round_id=? AND room_id=?",
      roundId,
      roomId,
    );
  }

  #expireRound(round: Round): boolean {
    if (round.kind === "directory") this.directory.discardSnapshot();
    if (round.kind === "directory" || round.phase === "capture" || round.phase === "recapture")
      return this.#purgeCapture(round, true);
    // The account cursor still points to the previous committed round. Replay from it,
    // but keep a scoped loss marker for progress whose raw timeline was removed.
    this.storage.sql.exec("DELETE FROM room_gap WHERE round_id=? AND state='closed'", round.id);
    this.storage.sql.exec(
      `DELETE FROM coverage_gap_job WHERE round_id=? AND NOT EXISTS
       (SELECT 1 FROM room_gap g WHERE g.round_id=coverage_gap_job.round_id AND g.room_id=coverage_gap_job.room_id)`,
      round.id,
    );
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO room_gap
       (room_id,from_token,state,reason,round_id,opened_at)
       SELECT room_id,COALESCE(?, 'expired:' || ?),'blocked','sync_payload_expired',?,?
       FROM (
         SELECT room_id FROM round_room WHERE round_id=?
         UNION SELECT room_id FROM sync_stage WHERE round_id=? AND room_id IS NOT NULL
         UNION SELECT room_id FROM gap_event WHERE round_id=?
       )`,
      round.from_token,
      round.id,
      round.id,
      round.captured_at,
      round.id,
      round.id,
      round.id,
    );
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO coverage_gap_job(round_id,room_id,detached)
        SELECT round_id,room_id,1 FROM room_gap WHERE round_id=? AND state<>'closed'`,
      round.id,
    );
    this.storage.sql.exec("DELETE FROM gap_event WHERE round_id=?", round.id);
    this.storage.sql.exec("DELETE FROM gap_cursor WHERE round_id=?", round.id);
    this.storage.sql.exec(
      "UPDATE room_gap SET state='blocked',reason='sync_payload_expired',page_token=NULL,to_token=NULL WHERE round_id=? AND state<>'closed'",
      round.id,
    );
    this.storage.sql.exec(
      "UPDATE coverage_gap_job SET initial_token=NULL,anchor_id=NULL,detached=1 WHERE round_id=?",
      round.id,
    );
    this.storage.sql.exec("DELETE FROM sync_stage WHERE round_id=?", round.id);
    this.storage.sql.exec("DELETE FROM round_room WHERE round_id=?", round.id);
    this.storage.sql.exec("DELETE FROM sync_round WHERE id=?", round.id);
    return true;
  }

  #expireGap(gap: Pick<Gap, "round_id" | "room_id">, now: number): boolean {
    const expired = selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM gap_event WHERE round_id=? AND room_id=? AND received_at<=? LIMIT 1",
        gap.round_id,
        gap.room_id,
        now - beeperDataRetention.journalMs,
      ),
    );
    if (!expired) return false;
    this.storage.transactionSync(() =>
      this.#loseGap(gap.round_id, gap.room_id, "gap_payload_expired"),
    );
    return true;
  }

  pruneGaps(now: number): boolean {
    const cutoff = now - beeperDataRetention.journalMs;
    for (const kind of ["sync", "directory"] as const) {
      const round = this.round(kind);
      if (round && round.captured_at <= cutoff && !this.#expireRound(round)) return true;
    }

    const expired = [
      ...this.storage.sql.exec<{ round_id: number; room_id: string }>(
        `SELECT DISTINCT round_id,room_id FROM gap_event WHERE received_at<=?
        ORDER BY round_id,room_id LIMIT 21`,
        cutoff,
      ),
    ];
    for (const row of expired.slice(0, 20))
      this.#loseGap(row.round_id, row.room_id, "gap_payload_expired");
    return expired.length > 20;
  }

  #stageGap(
    roundId: number,
    roomId: string,
    events: readonly [number, MatrixEnvelope][],
    now: number,
  ) {
    const rows = events.map(([ordinal, event]) => {
      const payload = JSON.stringify(event);
      return { ordinal, payload, bytes: recordEncoder.encode(payload).length };
    });
    const added = rows.reduce((sum, row) => sum + row.bytes, 0);
    const size = selectOne(
      this.storage.sql.exec<{ room: number; account: number }>(
        `SELECT COALESCE(SUM(CASE WHEN room_id=? THEN staged_bytes END),0) AS room,
        COALESCE(SUM(staged_bytes),0) AS account FROM coverage_gap_job`,
        roomId,
      ),
    );
    if (
      (size?.room ?? 0) + added > roomGapByteLimit ||
      (size?.account ?? 0) + added > accountGapByteLimit
    ) {
      this.#loseGap(roundId, roomId, "gap_payload_limit");
      return false;
    }
    for (const row of rows)
      this.storage.sql.exec(
        "INSERT INTO gap_event VALUES (?,?,?,?,?,?)",
        roundId,
        roomId,
        row.ordinal,
        row.payload,
        now,
        row.bytes,
      );
    return true;
  }

  round(kind: RoundKind): Round | undefined {
    return selectOne(this.storage.sql.exec<Round>("SELECT * FROM sync_round WHERE kind=?", kind));
  }

  #account(): SyncAccount {
    const row = selectOne(
      this.storage.sql.exec<SyncAccount>(
        "SELECT next_batch,cutoff,filter_version,last_sync_ok,recovery FROM account WHERE id=1",
      ),
    );
    if (!row) throw new Error("Missing account");
    return row;
  }

  #phase(round: Round, phase: string): void {
    this.storage.sql.exec("UPDATE sync_round SET phase=? WHERE id=?", phase, round.id);
    round.phase = phase;
  }

  #removeRow(round: Round, section: number, ordinal: number): void {
    this.storage.sql.exec(
      "DELETE FROM sync_stage WHERE round_id=? AND section=? AND ordinal=?",
      round.id,
      section,
      ordinal,
    );
  }

  #purgeCapture(round: Round, alreadyAtomic = false): boolean {
    this.storage.sql.exec(
      `DELETE FROM sync_stage WHERE rowid IN
      (SELECT rowid FROM sync_stage WHERE round_id=? LIMIT ?)`,
      round.id,
      maxStageItems,
    );
    if (
      selectOne(
        this.storage.sql.exec("SELECT 1 FROM sync_stage WHERE round_id=? LIMIT 1", round.id),
      )
    )
      return false;
    const forget = () => {
      this.storage.sql.exec("DELETE FROM round_room WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM coverage_gap_job WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM room_gap WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM gap_event WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM gap_cursor WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM sync_round WHERE id=?", round.id);
    };
    if (alreadyAtomic) forget();
    else this.storage.transactionSync(forget);
    return true;
  }

  #stage(round: Round, record: SyncRecord, ordinal: number, snapshot: boolean): void {
    const roomId = "roomId" in record ? (record.roomId ?? null) : null;
    const write = (section: number, data: SyncRecord = record) => {
      const payload = JSON.stringify(data);
      this.storage.sql.exec(
        "INSERT INTO sync_stage VALUES (?,?,?,?,?,?)",
        round.id,
        section,
        ordinal,
        roomId,
        payload,
        recordEncoder.encode(payload).length,
      );
    };
    switch (record.kind) {
      case "to_device":
        if (!snapshot) write(sections.device);
        break;
      case "device_list":
      case "one_time_key_count":
      case "unused_fallback_key_types":
      case "unused_fallback_key_type":
        if (!snapshot) write(sections.summary);
        break;
      case "account_data":
        write(roomId ? sections.metadata : sections.global);
        break;
      case "room":
        this.storage.sql.exec(
          "INSERT INTO round_room(round_id,room_id,membership) VALUES (?,?,?)",
          round.id,
          record.roomId,
          record.membership,
        );
        write(sections.metadata);
        break;
      case "summary":
        write(sections.metadata);
        break;
      case "state":
        write(sections.metadata, { ...record, event: projectDirectoryEvent(record.event) });
        break;
      case "timeline_limited":
        this.storage.sql.exec(
          "UPDATE round_room SET limited=? WHERE round_id=? AND room_id=?",
          Number(record.limited),
          round.id,
          roomId,
        );
        break;
      case "timeline_prev_batch":
        this.storage.sql.exec(
          "UPDATE round_room SET prev_batch=? WHERE round_id=? AND room_id=?",
          record.prevBatch,
          round.id,
          roomId,
        );
        break;
      case "timeline": {
        const { event } = record;
        if (event.stateKey !== undefined)
          write(sections.stateChanges, { ...record, event: projectDirectoryEvent(event) });
        write(
          sections.timeline,
          snapshot || event.stateKey !== undefined
            ? { ...record, event: projectDirectoryEvent(event) }
            : record,
        );
        break;
      }
      case "invalid_room_event":
      case "oversized":
        if (snapshot) throw new RetryReceive("invalid_directory_record");
        this.storage.sql.exec(
          `INSERT OR IGNORE INTO room_gap
          (room_id,from_token,round_id,state,reason,opened_at,event_id) VALUES (?,?,?,'blocked',?,?,?)`,
          roomId,
          "oversized:" + round.id,
          round.id,
          record.kind === "oversized" ? "oversized" : "malformed_event",
          round.captured_at,
          record.eventId ?? null,
        );
        break;
    }
  }

  async #capture(kind: RoundKind, ctx: RunContext): Promise<Round> {
    const account = this.#account();
    const now = ctx.now();
    const cursor = kind === "sync" ? account.next_batch : null;
    const recovering = Boolean(
      cursor && (account.recovery || account.filter_version !== syncFilterVersion),
    );
    const round = this.storage.transactionSync(() => {
      if (kind === "sync")
        this.storage.sql.exec("UPDATE account SET cutoff=COALESCE(cutoff,?) WHERE id=1", now);
      if (kind === "directory") this.directory.discardSnapshot();
      const found = selectOne(
        this.storage.sql.exec<Round>(
          `INSERT INTO sync_round
        (kind,from_token,phase,captured_at,base_revision,recovering) VALUES (?,?,'capture',?,?,?) RETURNING *`,
          kind,
          cursor,
          now,
          this.directory.revision,
          Number(recovering),
        ),
      );
      if (!found) throw new Error("Missing sync round");
      return found;
    });
    let ordinal = 0;
    let bufferedBytes = 0;
    const buffered: SyncRecord[] = [];
    const snapshot = kind === "directory";
    const flush = () => {
      if (ctx.signal.aborted) throw new RetryReceive("activation_deadline");
      this.storage.transactionSync(() => {
        for (const record of buffered) this.#stage(round, record, ++ordinal, snapshot);
      });
      buffered.length = 0;
      bufferedBytes = 0;
    };
    ctx.requests++;
    try {
      const capture = await ctx.client.sync(
        {
          mode:
            kind === "directory"
              ? "directory"
              : cursor && !recovering
                ? "incremental"
                : "bootstrap",
          ...(cursor && !recovering ? { since: cursor } : {}),
          signal: ctx.signal,
        },
        (record) => {
          if (ctx.signal.aborted) throw new RetryReceive("activation_deadline");
          const item =
            snapshot && (record.kind === "state" || record.kind === "timeline")
              ? { ...record, event: projectDirectoryEvent(record.event) }
              : record;
          const chars = JSON.stringify(item).length;
          if (
            buffered.length &&
            (buffered.length >= 64 || (bufferedBytes + chars) * 3 > stageByteLimit)
          )
            flush();
          buffered.push(item);
          bufferedBytes += chars;
        },
      );
      flush();
      if (kind === "sync" && capture.nextBatch === cursor)
        throw new RetryReceive("repeated_sync_cursor");
      this.storage.transactionSync(() => {
        this.storage.sql.exec(
          "UPDATE sync_round SET next_token=? WHERE id=?",
          capture.nextBatch,
          round.id,
        );
        this.#phase(round, "global");
      });
      round.next_token = capture.nextBatch;
      return round;
    } catch (error) {
      if (
        kind === "sync" &&
        cursor &&
        !recovering &&
        error instanceof MatrixError &&
        error.errcode === "M_UNKNOWN_POS"
      ) {
        this.storage.sql.exec("UPDATE account SET recovery=1 WHERE id=1");
        throw new RetryReceive("stale_sync_cursor");
      }
      throw error;
    }
  }

  #load(round: Round, section: number, maxItems: number, maxBytes: number): Stage[] {
    const results: Stage[] = [];
    let bytes = 0;
    for (const row of this.storage.sql.exec<Stage>(
      `SELECT ordinal,payload,bytes FROM sync_stage
      WHERE round_id=? AND section=? ORDER BY ordinal LIMIT ?`,
      round.id,
      section,
      maxItems,
    )) {
      if (results.length && bytes + row.bytes > maxBytes) break;
      results.push(row);
      bytes += row.bytes;
    }
    return results;
  }

  async #crypto(round: Round, ctx: RunContext): Promise<boolean> {
    const first = round.phase === "crypto";
    const summary = first ? this.#load(round, sections.summary, 8193, 1024 * 1024) : [];
    if (first) {
      const count =
        selectOne(
          this.storage.sql.exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM sync_stage WHERE round_id=? AND section=?",
            round.id,
            sections.summary,
          ),
        )?.n ?? 0;
      if (count !== summary.length || count > 8192)
        throw new RetryReceive("oversized_crypto_summary");
    }
    const messages = this.#load(round, sections.device, 20, 2 * 1024 * 1024);
    if (!first && !messages.length) {
      this.#phase(round, "seed_gaps");
      return true;
    }
    const input: SyncCryptoInput = {
      toDevice: [],
      deviceLists: { changed: [], left: [] },
      oneTimeKeyCounts: {},
    };
    for (const row of [...summary, ...messages])
      appendSyncCrypto(input, decodeStored<SyncRecord>(row.payload));
    await ctx.cryptoWork(async () => {
      if (ctx.signal.aborted) throw new RetryReceive("activation_deadline");
      await ctx.crypto.receive(input);
    });
    this.storage.transactionSync(() => {
      const changed = [...new Set([...input.deviceLists.changed, ...input.deviceLists.left])];
      if (changed.length) {
        const revision =
          selectOne(
            this.storage.sql.exec<{ revision: number }>(
              "SELECT COALESCE(MAX(revision),0)+1 AS revision FROM crypto_device_change",
            ),
          )?.revision ?? 1;
        for (const userId of changed)
          this.storage.sql.exec(
            "INSERT OR REPLACE INTO crypto_device_change VALUES (?,?)",
            userId,
            revision,
          );
      }
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO jobs(kind,scope,due_at) VALUES ('replenish','',?)",
        ctx.now(),
      );
      for (const row of messages) this.#removeRow(round, sections.device, row.ordinal);
      if (first)
        this.storage.sql.exec(
          "DELETE FROM sync_stage WHERE round_id=? AND section=?",
          round.id,
          sections.summary,
        );
      if (input.toDevice.length) {
        this.events.keyArrived(ctx.now());
        if (messages.length === 20) this.storage.sql.exec("UPDATE account SET wake=1 WHERE id=1");
      }
      this.#phase(round, "device");
    });
    return false;
  }

  #seedGaps(round: Round): void {
    if (round.from_token) {
      this.storage.sql.exec(
        `INSERT OR IGNORE INTO room_gap
        (room_id,from_token,to_token,page_token,state,reason,round_id,opened_at)
        SELECT room_id,?, ?, prev_batch, CASE WHEN prev_batch IS NULL THEN 'blocked' ELSE 'open' END,
          CASE WHEN prev_batch IS NULL THEN 'missing_boundary' END, round_id, ?
        FROM round_room WHERE round_id=? AND membership IN ('join','leave') AND limited=1
          AND NOT EXISTS(SELECT 1 FROM room_gap g WHERE g.room_id=round_room.room_id AND g.reason IN ('gap_payload_expired','gap_payload_limit'))`,
        round.from_token,
        round.from_token,
        this.#account().last_sync_ok ?? round.captured_at,
        round.id,
      );
      if (round.recovering) {
        // A one-event bootstrap must prove its predecessor even when a server omits limited.
        this.storage.sql.exec(
          `INSERT OR IGNORE INTO room_gap
          (room_id,from_token,to_token,page_token,state,reason,round_id,opened_at)
          SELECT room_id,?,?,prev_batch,CASE WHEN prev_batch IS NULL THEN 'blocked' ELSE 'open' END,
            CASE WHEN prev_batch IS NULL THEN 'missing_boundary' END,round_id,?
          FROM round_room WHERE round_id=? AND membership='join'
            AND NOT EXISTS(SELECT 1 FROM room_gap g WHERE g.room_id=round_room.room_id AND g.reason IN ('gap_payload_expired','gap_payload_limit'))
            AND (prev_batch IS NOT NULL OR
            EXISTS(SELECT 1 FROM room_anchor WHERE room_anchor.room_id=round_room.room_id))`,
          round.from_token,
          round.from_token,
          this.#account().last_sync_ok ?? round.captured_at,
          round.id,
        );
      }
    } else {
      const cutoff = this.#account().cutoff ?? round.captured_at;
      this.storage.sql.exec(
        `INSERT OR IGNORE INTO room_gap
         (room_id,from_token,page_token,state,reason,round_id,opened_at)
         SELECT room_id,'bootstrap:' || round_id,prev_batch,
           CASE WHEN prev_batch IS NULL THEN 'blocked' ELSE 'open' END,
           CASE WHEN prev_batch IS NULL THEN 'missing_boundary' END,round_id,?
         FROM round_room WHERE round_id=? AND membership IN ('join','leave') AND limited=1`,
        cutoff,
        round.id,
      );
    }
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO coverage_gap_job(round_id,room_id,initial_token,anchor_id,cutoff)
       SELECT g.round_id,g.room_id,g.page_token,a.event_id,?
       FROM room_gap g LEFT JOIN room_anchor a ON a.room_id=g.room_id WHERE g.round_id=?`,
      round.from_token ? null : (this.#account().cutoff ?? round.captured_at),
      round.id,
    );
  }

  #activeGap(round: Round) {
    return selectOne(
      this.storage.sql.exec<Gap>(
        `SELECT g.*,j.anchor_id,j.cutoff FROM room_gap g
       LEFT JOIN coverage_gap_job j USING(round_id,room_id)
       WHERE g.round_id=? AND g.state='open' AND COALESCE(j.detached,0)=0 AND NOT EXISTS (SELECT 1 FROM room_gap older WHERE older.room_id=g.room_id AND older.round_id<g.round_id) ORDER BY g.pages,g.room_id LIMIT 1`,
        round.id,
      ),
    );
  }

  async #gapStep(gap: Gap, ctx: RunContext, recovering = false): Promise<boolean> {
    if (this.#expireGap(gap, ctx.now())) return true;
    const histories = [
      ...this.storage.sql.exec<{ token: string }>(
        "SELECT token FROM gap_cursor WHERE round_id=? AND room_id=?",
        gap.round_id,
        gap.room_id,
      ),
    ];
    const request = {
      roomId: gap.room_id,
      from: gap.page_token,
      to: gap.to_token ?? "",
      seen: new Set(histories.map(({ token }) => token)),
      anchorEventId:
        gap.anchor_id ??
        selectOne(
          this.storage.sql.exec<{ event_id: string }>(
            "SELECT event_id FROM room_anchor WHERE room_id=?",
            gap.room_id,
          ),
        )?.event_id,
      limit: 40,
      signal: ctx.signal,
    };
    const history = () => {
      ctx.requests++;
      return ctx.client.messages(gap.room_id, {
        from: request.from,
        limit: request.limit,
        signal: ctx.signal,
      });
    };
    let raw: HistoryPage | undefined;
    const page = await (async () => {
      if (gap.cutoff != null) {
        const result = await history();
        const assessed = assessGapPage(result, request);
        const cutoff = gap.cutoff;
        // Keep origin-time eligibility per event even when the server sends an old event
        // after a recent one. The page start must still bind to this request.
        // The start of the room's history: a short page bound to this request with no `end`,
        // or with an `end` equal to its own start, which is how a server can say there is
        // nothing older (seen 2026-12-11 on the first shadow sync). A full page that repeats
        // its cursor, or a cursor seen pages ago, is still a cycle and stays blocked.
        const historyStart =
          assessed.kind === "blocked" &&
          (assessed.reason === "missing_boundary" ||
            (assessed.reason === "repeated_cursor" && result.end === request.from)) &&
          (result.end === undefined || result.end === request.from) &&
          result.start !== undefined &&
          sameCursor(result.start, request.from) &&
          result.events.length < request.limit;
        if (assessed.kind === "blocked" && !historyStart)
          this.log?.({
            reason: "history_blocked",
            attempts: gap.pages,
            status: null,
            error: [assessed.reason, tokenShape(request.from, result.start, result.end)].join(" "),
            aborted: false,
          });
        if (assessed.kind === "blocked" && assessed.reason !== "missing_boundary" && !historyStart)
          return assessed;
        if (historyStart)
          return {
            kind: "complete",
            boundary: "anchor",
            events: result.events.filter((event) => event.originServerTs >= cutoff),
          } as const;
        if (
          assessed.kind === "continue" &&
          assessed.events.length > 0 &&
          assessed.events.every((event) => event.originServerTs < cutoff - bootstrapHistoryMarginMs)
        )
          return { kind: "complete", boundary: "anchor", events: [] } as const;
        return {
          ...assessed,
          events: assessed.events.filter((event) => event.originServerTs >= cutoff),
        };
      }
      ctx.requests++;
      try {
        raw = await ctx.client.messages(gap.room_id, {
          from: request.from,
          to: request.to,
          limit: request.limit,
          signal: ctx.signal,
        });
      } catch (error) {
        if (
          !recovering ||
          !(error instanceof MatrixError) ||
          error.status !== 400 ||
          ctx.requests >= 16
        )
          throw error;
        raw = await history();
      }
      const assessed = assessGapPage(raw, request);
      // The spec leaves out `end` when no further events are available, and this request is
      // bounded by `to`: a short page bound to the cursor with no `end` has reached that token
      // or the room's first event (seen 2026-12-11 on two rooms' incremental gaps). A full page,
      // or one without `start`, says nothing either way and stays blocked.
      if (
        assessed.kind === "blocked" &&
        assessed.reason === "missing_boundary" &&
        raw.start !== undefined &&
        raw.events.length < request.limit
      )
        return { kind: "complete", boundary: "token", events: assessed.events } as const;
      return assessed;
    })().catch((error: unknown) => {
      if (error instanceof MatrixUnknownTokenError) throw error;
      const matrix = error instanceof MatrixError ? error : undefined;
      if (matrix?.status !== undefined && [400, 403, 404].includes(matrix.status))
        return { kind: "blocked", reason: "history_unavailable", events: [] } as const;
      // Deferred without a job failure, so say why: nothing else records it.
      this.log?.({
        reason: "history_deferred",
        attempts: gap.pages,
        status: matrix?.status ?? null,
        error: error instanceof Error ? error.name : typeof error,
        aborted: ctx.signal.aborted,
      });
      const due = boundedRetryAt({
        now: ctx.now(),
        fallbackMs: 2_000,
        minMs: 1_000,
        maxMs: 300_000,
        retryAfter: matrix?.retryAfter,
        matrixRetryAfterMs: matrix?.retryAfterMs,
      });
      this.storage.sql.exec(
        "UPDATE coverage_gap_job SET detached=1,due_at=? WHERE round_id=? AND room_id=?",
        due,
        gap.round_id,
        gap.room_id,
      );
      return null;
    });
    if (!page) return false;
    if (page.kind === "blocked" && gap.cutoff == null)
      this.log?.({
        reason: "history_blocked",
        attempts: gap.pages,
        status: null,
        error: [
          page.reason,
          "incremental" + (gap.to_token ? "" : " no-to"),
          raw ? tokenShape(request.from, raw.start, raw.end) : "",
          raw ? `events=${raw.events.length}` : "",
        ]
          .filter(Boolean)
          .join(" "),
        aborted: false,
      });
    if (this.#expireGap(gap, ctx.now())) return true;
    let blocked = false;
    this.storage.transactionSync(() => {
      const state =
        page.kind === "complete"
          ? "closed"
          : page.kind === "blocked" || gap.pages >= 127
            ? "blocked"
            : "open";
      blocked = state === "blocked";
      const reason =
        page.kind === "blocked" ? page.reason : state === "blocked" ? "page_limit" : null;
      if (page.kind === "continue" && state === "open")
        this.storage.sql.exec(
          "INSERT INTO gap_cursor VALUES (?,?,?)",
          gap.round_id,
          gap.room_id,
          gap.page_token,
        );
      if (state === "open" && gap.pages >= 15)
        this.storage.sql.exec(
          "UPDATE coverage_gap_job SET detached=1 WHERE round_id=? AND room_id=?",
          gap.round_id,
          gap.room_id,
        );
      if (
        !this.#stageGap(
          gap.round_id,
          gap.room_id,
          page.events.map((event, index) => [-(gap.pages * 100 + index), event]),
          ctx.now(),
        )
      )
        return;
      this.storage.sql.exec(
        `UPDATE room_gap SET state=?,reason=?,page_token=?,pages=pages+1
        WHERE room_id=? AND from_token=?`,
        state,
        reason,
        page.kind === "continue" ? page.from : gap.page_token,
        gap.room_id,
        gap.from_token,
      );
    });
    return blocked;
  }

  async #replayGaps(round: Round, ctx: RunContext): Promise<boolean> {
    let bytes = 0;
    for (let processed = 0; processed < 100; processed++) {
      if (ctx.signal.aborted || ctx.requests >= 16 || bytes >= stageByteLimit) return false;
      const row = selectOne(
        this.storage.sql.exec<{
          round_id: number;
          room_id: string;
          ordinal: number;
          payload: string;
          received_at: number;
        }>(
          `SELECT e.* FROM gap_event e WHERE e.round_id=?
           AND NOT EXISTS (SELECT 1 FROM room_gap g WHERE g.round_id=e.round_id AND g.room_id=e.room_id AND g.state<>'closed')
           ORDER BY e.room_id,e.ordinal LIMIT 1`,
          round.id,
        ),
      );
      if (!row) {
        this.#phase(round, "timeline");
        return true;
      }
      bytes += row.payload.length;
      if (this.#expireGap(row, ctx.now())) continue;
      const applied = await this.events.apply(
        decodeStored<MatrixEnvelope>(row.payload),
        row.received_at,
        ctx,
        () =>
          this.storage.sql.exec(
            "DELETE FROM gap_event WHERE round_id=? AND room_id=? AND ordinal=?",
            round.id,
            row.room_id,
            row.ordinal,
          ),
      );
      if (!applied) this.#expireGap(row, ctx.now());
    }
    return false;
  }

  #localRows(round: Round, section: number, ctx: RunContext, snapshot: boolean): boolean {
    const rows = this.#load(round, section, maxStageItems, stageByteLimit);
    for (const row of rows) {
      if (ctx.signal.aborted) return false;
      this.storage.transactionSync(() => {
        const record = decodeStored<SyncRecord>(row.payload);
        if (section === sections.global && record.kind === "account_data")
          this.directory.global(record.event, ctx.now(), snapshot);
        else this.directory.apply(record, ctx.userId, ctx.now(), snapshot);
        this.#removeRow(round, section, row.ordinal);
      });
    }
    return !selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM sync_stage WHERE round_id=? AND section=? LIMIT 1",
        round.id,
        section,
      ),
    );
  }

  async #timeline(round: Round, ctx: RunContext, snapshot: boolean): Promise<boolean> {
    if (snapshot) {
      if (!this.#localRows(round, sections.timeline, ctx, true)) return false;
      this.#phase(round, "commit");
      return true;
    }
    const cutoff = this.#account().cutoff ?? round.captured_at;
    const rows = this.#load(round, sections.timeline, 200, stageByteLimit);
    for (const row of rows) {
      if (ctx.signal.aborted || ctx.requests >= 16) return false;
      const record = decodeStored<Extract<SyncRecord, { kind: "timeline" }>>(row.payload);
      const { event } = record;
      const finish = () => {
        this.storage.sql.exec(
          "INSERT OR REPLACE INTO room_anchor VALUES (?,?)",
          event.roomId,
          event.eventId,
        );
        this.#removeRow(round, sections.timeline, row.ordinal);
      };
      if ((round.from_token && !round.recovering) || event.originServerTs >= cutoff) {
        const blocked = selectOne(
          this.storage.sql.exec<{ round_id: number; reason: string | null }>(
            `SELECT g.round_id,g.reason FROM room_gap g LEFT JOIN coverage_gap_job j USING(round_id,room_id)
           WHERE g.room_id=? AND (g.state<>'closed' OR j.detached=1)
           ORDER BY (g.reason IN ('gap_payload_expired','sync_payload_expired','gap_payload_limit')) DESC,g.round_id DESC LIMIT 1`,
            event.roomId,
          ),
        );
        if (blocked) {
          this.storage.transactionSync(() => {
            if (!blocked.reason || !gapLoss.has(blocked.reason))
              this.#stageGap(
                blocked.round_id,
                event.roomId,
                [[round.id * 250_001 + row.ordinal, event]],
                round.captured_at,
              );
            this.#removeRow(round, sections.timeline, row.ordinal);
          });
        } else if (!(await this.events.apply(event, round.captured_at, ctx, finish))) {
          this.storage.transactionSync(() => this.#expireRound(round));
          return false;
        }
      } else
        this.storage.transactionSync(() => {
          this.directory.touch(event);
          finish();
        });
    }
    if (
      selectOne(
        this.storage.sql.exec(
          "SELECT 1 FROM sync_stage WHERE round_id=? AND section=? LIMIT 1",
          round.id,
          sections.timeline,
        ),
      )
    )
      return false;
    this.#phase(round, "commit");
    return true;
  }

  #commit(round: Round, ctx: RunContext, snapshot: boolean): void {
    this.storage.transactionSync(() => {
      if (snapshot) this.directory.promote(round.base_revision, round.captured_at, ctx.now());
      else
        this.storage.sql.exec(
          `UPDATE account SET last_sync_ok=?,coverage_anchor=COALESCE(coverage_anchor,cutoff),
        last_error=NULL,failure_count=0,recovery=0 WHERE id=1`,
          ctx.now(),
        );
      this.storage.sql.exec("DELETE FROM room_gap WHERE round_id=? AND state='closed'", round.id);
      this.storage.sql.exec(
        `DELETE FROM gap_cursor WHERE round_id=? AND NOT EXISTS
        (SELECT 1 FROM room_gap g WHERE g.round_id=gap_cursor.round_id AND g.room_id=gap_cursor.room_id)`,
        round.id,
      );
      this.storage.sql.exec(
        `DELETE FROM coverage_gap_job WHERE round_id=? AND NOT EXISTS
        (SELECT 1 FROM room_gap g WHERE g.round_id=coverage_gap_job.round_id AND g.room_id=coverage_gap_job.room_id)`,
        round.id,
      );
      this.storage.sql.exec("UPDATE coverage_gap_job SET detached=1 WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM round_room WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM sync_round WHERE id=?", round.id);
      if (!snapshot) {
        this.storage.sql.exec(
          "UPDATE account SET next_batch=?,filter_version=? WHERE id=1",
          round.next_token,
          syncFilterVersion,
        );
      }
    });
  }

  #retryable(kind: RoundKind) {
    const round = this.round(kind);
    const where = kind === "sync" ? "(j.detached=1 OR g.round_id=?)" : "g.round_id=?";
    return [
      ...this.storage.sql.exec<{ round_id: number; room_id: string; initial_token: string }>(
        `SELECT j.* FROM coverage_gap_job j JOIN room_gap g USING(round_id,room_id)
       WHERE (g.state='blocked' ` +
          // Gaps that paged deep before a stop rule or a fix existed restart from their first page.
          (kind === "sync" ? "OR (g.state='open' AND j.detached=1)" : "") +
          `) AND j.initial_token IS NOT NULL AND ` +
          where,
        round?.id ?? -1,
      ),
    ];
  }

  retryableGaps(kind: RoundKind): number {
    return this.#retryable(kind).length;
  }

  retryBlockedRound(kind: RoundKind): boolean {
    const jobs = this.#retryable(kind);
    for (const job of jobs) {
      this.storage.sql.exec(
        "DELETE FROM gap_cursor WHERE round_id=? AND room_id=?",
        job.round_id,
        job.room_id,
      );
      this.storage.sql.exec(
        "DELETE FROM gap_event WHERE round_id=? AND room_id=? AND ordinal<=0",
        job.round_id,
        job.room_id,
      );
      this.storage.sql.exec(
        "UPDATE room_gap SET state='open',reason=NULL,page_token=?,pages=0 WHERE round_id=? AND room_id=?",
        job.initial_token,
        job.round_id,
        job.room_id,
      );
      this.storage.sql.exec(
        "UPDATE coverage_gap_job SET due_at=0 WHERE round_id=? AND room_id=?",
        job.round_id,
        job.room_id,
      );
    }
    return jobs.length > 0;
  }

  get gapDueAt(): number | null {
    return (
      selectOne(
        this.storage.sql.exec<{ due: number | null }>(
          `SELECT MIN(j.due_at) AS due FROM coverage_gap_job j JOIN room_gap g USING(round_id,room_id)
         WHERE j.detached=1 AND g.state IN ('open','closed')
         AND NOT EXISTS (SELECT 1 FROM sync_round r WHERE r.id=g.round_id)
         AND NOT EXISTS (SELECT 1 FROM room_gap older WHERE older.room_id=g.room_id AND older.round_id<g.round_id)`,
        ),
      )?.due ?? null
    );
  }

  async repairGap(ctx: RunContext): Promise<void> {
    const gap = selectOne(
      this.storage.sql.exec<Gap>(
        `SELECT g.*,j.anchor_id,j.cutoff FROM coverage_gap_job j JOIN room_gap g USING(round_id,room_id)
      WHERE j.detached=1 AND j.due_at<=? AND g.state IN ('open','closed') AND NOT EXISTS (SELECT 1 FROM sync_round r WHERE r.id=g.round_id)
      AND NOT EXISTS (SELECT 1 FROM room_gap older WHERE older.room_id=g.room_id AND older.round_id<g.round_id)
      ORDER BY g.pages,g.round_id,g.room_id LIMIT 1`,
        ctx.now(),
      ),
    );
    if (!gap) return;
    if (this.#expireGap(gap, ctx.now())) return;
    const progress = () =>
      JSON.stringify(
        selectOne(
          this.storage.sql.exec(
            `SELECT g.state,g.pages,g.page_token,(SELECT COUNT(*) FROM gap_event e WHERE e.round_id=g.round_id AND e.room_id=g.room_id) AS events
             FROM room_gap g WHERE g.round_id=? AND g.room_id=?`,
            gap.round_id,
            gap.room_id,
          ),
        ) ?? null,
      );
    const before = progress();
    const budget = ctx.requests < 16 && !ctx.signal.aborted;
    try {
      await this.#repair(gap, ctx);
    } finally {
      // The gap with the fewest pages is picked first. One that made no progress, or threw,
      // must give way for a while so the others get their turn.
      if (budget && progress() === before) this.#postpone(gap, ctx.now() + 60_000);
    }
  }

  #postpone(gap: Pick<Gap, "round_id" | "room_id">, dueAt: number) {
    this.storage.sql.exec(
      "UPDATE coverage_gap_job SET due_at=? WHERE round_id=? AND room_id=?",
      dueAt,
      gap.round_id,
      gap.room_id,
    );
  }

  async #repair(gap: Gap, ctx: RunContext): Promise<void> {
    if (gap.state === "open") {
      await this.#gapStep(gap, ctx, true);
      return;
    }
    let previous: number | undefined;
    for (let i = 0; i < 100 && ctx.requests < 16 && !ctx.signal.aborted; i++) {
      const row = selectOne(
        this.storage.sql.exec<{ ordinal: number; payload: string; received_at: number }>(
          "SELECT ordinal,payload,received_at FROM gap_event WHERE round_id=? AND room_id=? ORDER BY ordinal LIMIT 1",
          gap.round_id,
          gap.room_id,
        ),
      );
      if (row && row.ordinal === previous) {
        // apply() answered without finishing this row; do not apply it again.
        this.log?.({
          reason: "replay_stalled",
          attempts: row.ordinal,
          status: null,
          error: "",
          aborted: ctx.signal.aborted,
        });
        this.#postpone(gap, ctx.now() + 60_000);
        return;
      }
      previous = row?.ordinal;
      if (!row) {
        this.storage.transactionSync(() => {
          for (const table of ["gap_cursor", "room_gap", "coverage_gap_job"])
            this.storage.sql.exec(
              "DELETE FROM " + table + " WHERE round_id=? AND room_id=?",
              gap.round_id,
              gap.room_id,
            );
        });
        return;
      }
      const event = decodeStored<MatrixEnvelope>(row.payload);
      const applied = await this.events.apply(event, row.received_at, ctx, () => {
        this.storage.sql.exec(
          "DELETE FROM gap_event WHERE round_id=? AND room_id=? AND ordinal=?",
          gap.round_id,
          gap.room_id,
          row.ordinal,
        );
        this.storage.sql.exec(
          "INSERT OR REPLACE INTO room_anchor VALUES (?,?)",
          gap.room_id,
          event.eventId,
        );
      });
      if (!applied) {
        this.#expireGap(gap, ctx.now());
        return;
      }
    }
  }

  async run(kind: RoundKind, ctx: RunContext): Promise<boolean> {
    let round = this.round(kind);
    if (round?.phase === "capture" || round?.phase === "recapture") {
      if (!this.#purgeCapture(round)) return false;
      round = undefined;
    }
    round ??= await this.#capture(kind, ctx);
    const snapshot = kind === "directory";
    for (let steps = 0; steps < 14 && !ctx.signal.aborted && ctx.requests < 16; steps++) {
      if (round.captured_at <= ctx.now() - beeperDataRetention.journalMs) {
        this.storage.transactionSync(() => this.#expireRound(round));
        return false;
      }
      switch (round.phase) {
        case "global":
          if (!this.#localRows(round, sections.global, ctx, snapshot)) return false;
          this.#phase(round, snapshot ? "seed_gaps" : "crypto");
          break;
        case "crypto":
        case "device":
          await this.#crypto(round, ctx);
          break;
        case "seed_gaps":
          if (snapshot) {
            this.#phase(round, "metadata");
            break;
          }
          this.storage.transactionSync(() => {
            this.#seedGaps(round);
            this.#phase(round, "gaps");
          });
          break;
        case "gaps": {
          const gap = this.#activeGap(round);
          if (!gap) this.#phase(round, "metadata");
          else if (await this.#gapStep(gap, ctx, Boolean(round.recovering))) return false;
          break;
        }
        case "metadata":
          if (!this.#localRows(round, sections.metadata, ctx, snapshot)) return false;
          this.#phase(round, "state_changes");
          break;
        case "state_changes":
          if (!this.#localRows(round, sections.stateChanges, ctx, snapshot)) return false;
          this.#phase(round, snapshot ? "timeline" : "gap_replay");
          break;
        case "gap_replay":
          if (!(await this.#replayGaps(round, ctx))) return false;
          break;
        case "timeline":
          if (!(await this.#timeline(round, ctx, snapshot))) return false;
          break;
        case "commit":
          this.#commit(round, ctx, snapshot);
          return true;
        default:
          throw new Error("Unknown sync phase");
      }
    }
    return false;
  }
}
