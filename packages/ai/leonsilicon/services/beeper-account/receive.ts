import type {
  JsonObject,
  MatrixEnvelope,
  SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  appendSyncCrypto,
  assessGapPage,
  MatrixError,
  syncFilterVersion,
  type SyncRecord,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import type { Directory } from "#directory";
import { RetryReceive, type Events, type RunContext } from "#events";
import { object } from "#journal";
import { decodeStored, selectOne, type AccountStorage } from "#storage";

type RoundKind = "sync" | "directory";
type Round = {
  id: number;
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
  to_token: string;
  page_token: string;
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
const maxStageItems = 3400;
const recordEncoder = new TextEncoder();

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
      projected = { displayname: take(content, "displayname") };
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

  constructor(storage: AccountStorage, directory: Directory, events: Events) {
    this.storage = storage;
    this.directory = directory;
    this.events = events;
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

  #purgeCapture(round: Round): boolean {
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
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM round_room WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM room_gap WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM gap_event WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM gap_cursor WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM sync_round WHERE id=?", round.id);
    });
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
      case "oversized":
        this.storage.sql.exec(
          `INSERT OR IGNORE INTO room_gap
          (room_id,from_token,round_id,state,reason,opened_at,event_id) VALUES (?,?,?,'blocked','oversized',?,?)`,
          roomId,
          "oversized:" + round.id,
          round.id,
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
        (record) => this.#stage(round, record, ++ordinal, kind === "directory"),
      );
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
      await ctx.crypto.flush((method, path, body) => {
        ctx.requests++;
        return ctx.client.request(method, path, body, ctx.signal);
      });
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
      for (const row of messages) this.#removeRow(round, sections.device, row.ordinal);
      if (first)
        this.storage.sql.exec(
          "DELETE FROM sync_stage WHERE round_id=? AND section=?",
          round.id,
          sections.summary,
        );
      if (input.toDevice.length) {
        this.events.keyArrived();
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
        FROM round_room WHERE round_id=? AND membership IN ('join','leave') AND limited=1`,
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
          FROM round_room WHERE round_id=? AND membership='join' AND (prev_batch IS NOT NULL OR
            EXISTS(SELECT 1 FROM room_anchor WHERE room_anchor.room_id=round_room.room_id))`,
          round.from_token,
          round.from_token,
          this.#account().last_sync_ok ?? round.captured_at,
          round.id,
        );
      }
    }
  }

  async #gapStep(round: Round, ctx: RunContext): Promise<boolean> {
    const gap = selectOne(
      this.storage.sql.exec<Gap>(
        `SELECT * FROM room_gap WHERE round_id=? AND state='open'
      ORDER BY room_id LIMIT 1`,
        round.id,
      ),
    );
    if (!gap) {
      const blocked = selectOne(
        this.storage.sql.exec<Gap>(
          "SELECT * FROM room_gap WHERE round_id=? AND state='blocked' ORDER BY room_id LIMIT 1",
          round.id,
        ),
      );
      if (blocked) throw new RetryReceive(blocked.reason ?? "coverage_gap");
      this.#phase(round, "metadata");
      return true;
    }
    const histories = [
      ...this.storage.sql.exec<{ token: string }>(
        "SELECT token FROM gap_cursor WHERE round_id=? AND room_id=?",
        round.id,
        gap.room_id,
      ),
    ];
    const anchor = selectOne(
      this.storage.sql.exec<{ event_id: string }>(
        "SELECT event_id FROM room_anchor WHERE room_id=?",
        gap.room_id,
      ),
    )?.event_id;
    ctx.requests++;
    const request = {
      roomId: gap.room_id,
      from: gap.page_token,
      to: gap.to_token,
      seen: new Set(histories.map(({ token }) => token)),
      anchorEventId: anchor,
      limit: 40,
      signal: ctx.signal,
    };
    const page = await ctx.client.gapPage(request).catch(async (error: unknown) => {
      // A server can forget the account token while keeping room pagination usable.
      if (!round.recovering || !(error instanceof MatrixError) || error.status !== 400) throw error;
      ctx.requests++;
      const history = await ctx.client.messages(gap.room_id, {
        from: request.from,
        limit: request.limit,
        signal: ctx.signal,
      });
      return assessGapPage(history, request);
    });
    this.storage.transactionSync(() => {
      const state =
        page.kind === "complete"
          ? "closed"
          : page.kind === "blocked" || gap.pages >= 127
            ? "blocked"
            : "open";
      const reason =
        page.kind === "blocked" ? page.reason : state === "blocked" ? "page_limit" : null;
      if (page.kind === "continue" && state === "open")
        this.storage.sql.exec(
          "INSERT INTO gap_cursor VALUES (?,?,?)",
          round.id,
          gap.room_id,
          gap.page_token,
        );
      for (const [index, event] of page.events.entries())
        this.storage.sql.exec(
          "INSERT INTO gap_event VALUES (?,?,?,?)",
          round.id,
          gap.room_id,
          (gap.pages * 100 + index) * -1,
          JSON.stringify(event),
        );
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
    return false;
  }

  async #replayGaps(round: Round, ctx: RunContext): Promise<boolean> {
    let bytes = 0;
    for (let processed = 0; processed < 100; processed++) {
      if (ctx.signal.aborted || ctx.requests >= 16 || bytes >= stageByteLimit) return false;
      const row = selectOne(
        this.storage.sql.exec<{ room_id: string; ordinal: number; payload: string }>(
          "SELECT * FROM gap_event WHERE round_id=? ORDER BY room_id,ordinal LIMIT 1",
          round.id,
        ),
      );
      if (!row) {
        this.#phase(round, "timeline");
        return true;
      }
      bytes += row.payload.length;
      await this.events.apply(decodeStored<MatrixEnvelope>(row.payload), ctx, () =>
        this.storage.sql.exec(
          "DELETE FROM gap_event WHERE round_id=? AND room_id=? AND ordinal=?",
          round.id,
          row.room_id,
          row.ordinal,
        ),
      );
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
      if ((round.from_token && !round.recovering) || event.originServerTs >= cutoff)
        await this.events.apply(event, ctx, finish);
      else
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
      this.storage.sql.exec("DELETE FROM gap_cursor WHERE round_id=?", round.id);
      this.storage.sql.exec("DELETE FROM room_gap WHERE round_id=?", round.id);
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

  retryBlockedRound(kind: RoundKind): boolean {
    const round = this.round(kind);
    if (round?.phase !== "gaps") return false;
    const blocked = selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM room_gap WHERE round_id=? AND state='blocked' LIMIT 1",
        round.id,
      ),
    );
    if (!blocked) return false;
    this.#phase(round, "recapture");
    return true;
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
          this.storage.transactionSync(() => {
            this.#seedGaps(round);
            this.#phase(round, "gaps");
          });
          break;
        case "gaps":
          await this.#gapStep(round, ctx);
          break;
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
