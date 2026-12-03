import {
  beeperDataRetention,
  type Connection,
  type JsonObject,
  type MatrixEnvelope,
  type RoomInfo,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { SyncRecord } from "@-/ai.leonsilicon.services.beeper-matrix";
import { clampCount, object, string } from "#journal";
import { decodeStored, selectOne, type AccountStorage, type SqlValue } from "#storage";

export const directoryMaxAge = 86_400_000;
export const mutedMaxAge = 600_000;
const aliases = new Map(
  Object.entries({
    matrix: "beeper",
    hungryserv: "beeper",
    twitter: "x",
    facebook: "messenger",
    gmessages: "sms",
    gvoice: "google-voice",
    googlechat: "google-chat",
    "chatgpt-dots": "chatgpt",
    grokbot: "grok",
  }),
);

export function normalizeNetwork(protocolId: string | null | undefined): string {
  if (!protocolId) return "beeper";
  const id = protocolId
    .toLowerCase()
    .replace(/^local-/, "")
    .replace(/^(.{3,})go$/u, "$1");
  return aliases.get(id) ?? (id.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "other");
}

export interface BridgeInfo {
  stateKey: string;
  protocolId: string | null;
  protocolName: string | null;
  networkId: string | null;
  channelName: string | null;
  channelId: string | null;
  receiver: string | null;
  bridgeBot: string | null;
  roomType: string | null;
}

export interface DirectoryRoom extends RoomInfo {
  bridge: BridgeInfo | null;
  memberCount: number | null;
  encrypted: boolean;
  canonicalAlias: string | null;
  lastSender: string | null;
  tags: string[];
  heroes: string[];
  updatedAt: number;
}

export interface DirectoryPage {
  rooms: RoomInfo[];
  revision: number;
  next: string | null;
}

type Row = {
  room_id: string;
  name: string | null;
  network: string;
  bridge: string | null;
  is_direct: number;
  member_count: number | null;
  encrypted: number;
  canonical_alias: string | null;
  last_event_ts: number | null;
  last_sender: string | null;
  tags: string;
  heroes: string;
  updated_at: number;
  source_revision: number;
  summary: string | null;
  explicit_name: string | null;
  search_key: string;
  has_name: number;
  bridge_type: string | null;
};
type InfoRow = Row & { muted: number; direct: number };

function filled(value: unknown): string | null {
  return string(value).slice(0, 2048) || null;
}

function bridgeFrom(event: MatrixEnvelope): BridgeInfo {
  const content = event.content;
  const channel = object(content.channel);
  const protocol = object(content.protocol);
  return {
    stateKey: event.stateKey ?? "",
    protocolId: filled(protocol.id),
    protocolName: filled(protocol.displayname),
    networkId: filled(object(content.network).id),
    channelName: filled(channel.displayname),
    channelId: filled(channel.id),
    receiver: filled(channel.receiver),
    bridgeBot: filled(content.bridgebot),
    roomType: filled(content["com.beeper.room_type"]) ?? filled(content["com.beeper.room_type.v2"]),
  };
}

function info(row: InfoRow, bridge: BridgeInfo | null): RoomInfo {
  return {
    roomId: row.room_id,
    name: row.name,
    network: row.network,
    networkName: bridge?.protocolName ?? null,
    protocolId: bridge?.protocolId ?? null,
    networkId: bridge?.networkId ?? null,
    isDirect: Boolean(row.direct),
    isMuted: Boolean(row.muted),
    channelId: bridge?.channelId ?? null,
    roomType: bridge?.roomType ?? null,
    bridgeBot: bridge?.bridgeBot ?? null,
    lastEventTs: row.last_event_ts,
  };
}

function toRoom(row: InfoRow): DirectoryRoom {
  const bridge = row.bridge ? decodeStored<BridgeInfo>(row.bridge) : null;
  return {
    ...info(row, bridge),
    bridge,
    encrypted: Boolean(row.encrypted),
    memberCount: row.member_count,
    canonicalAlias: row.canonical_alias,
    lastSender: row.last_sender,
    updatedAt: row.updated_at,
    tags: decodeStored<string[]>(row.tags),
    heroes: decodeStored<string[]>(row.heroes),
  };
}

export function mutedRooms(content: JsonObject): string[] | null {
  const rules = object(content.global).room;
  if (!Array.isArray(rules)) return null;
  return rules
    .map(object)
    .filter(
      (rule) =>
        string(rule.rule_id).startsWith("!") &&
        rule.enabled !== false &&
        !(Array.isArray(rule.actions) && rule.actions.includes("notify")),
    )
    .map((rule) => string(rule.rule_id));
}

const joinedInfo = `SELECT rooms.*, (muted_room.room_id IS NOT NULL) AS muted,
  (rooms.is_direct OR direct_chat.room_id IS NOT NULL) AS direct
  FROM rooms LEFT JOIN muted_room USING (room_id) LEFT JOIN direct_chat USING (room_id)`;

export class Directory {
  private readonly storage: AccountStorage;

  constructor(storage: AccountStorage) {
    this.storage = storage;
  }

  get revision(): number {
    return (
      selectOne(
        this.storage.sql.exec<{ directory_revision: number }>(
          "SELECT directory_revision FROM journal_wake WHERE id=1",
        ),
      )?.directory_revision ?? 0
    );
  }

  meta(key: string): number | null {
    const row = selectOne(
      this.storage.sql.exec<{ value: string }>("SELECT value FROM directory_meta WHERE key=?", key),
    );
    return row ? Number(row.value) : null;
  }

  #setMeta(key: string, value: number): void {
    this.storage.sql.exec("INSERT OR REPLACE INTO directory_meta VALUES (?,?)", key, String(value));
  }

  #revise(): number {
    const next = this.revision + 1;
    if (!Number.isSafeInteger(next)) throw new RangeError("Directory revision limit");
    this.storage.sql.exec("UPDATE journal_wake SET directory_revision=? WHERE id=1", next);
    return next;
  }

  #replaceRooms(
    table: "direct_chat" | "snapshot_direct_chat" | "muted_room",
    rooms: string[],
  ): boolean {
    const ids = new Set(rooms);
    let changed = false;
    for (const { room_id } of this.storage.sql.exec<{ room_id: string }>(
      "SELECT room_id FROM " + table,
    )) {
      if (ids.delete(room_id)) continue;
      this.storage.sql.exec("DELETE FROM " + table + " WHERE room_id=?", room_id);
      changed = true;
    }
    for (const id of ids) this.storage.sql.exec("INSERT INTO " + table + " VALUES (?)", id);
    return changed || ids.size > 0;
  }

  global(record: JsonObject, now: number, snapshot: boolean): void {
    const content = object(record.content);
    if (record.type === "m.direct") {
      const rooms: string[] = [];
      for (const value of Object.values(content)) {
        if (!Array.isArray(value)) continue;
        for (const id of value)
          if (typeof id === "string" && id.startsWith("!") && id.length <= 2048) rooms.push(id);
      }
      const changed = this.#replaceRooms(snapshot ? "snapshot_direct_chat" : "direct_chat", rooms);
      if (snapshot) this.#setMeta("snapshot_direct_present", 1);
      else this.#setMeta("direct_revision", changed ? this.#revise() : this.revision);
    }
    if (!snapshot && record.type === "m.push_rules") this.mutes(content, now);
  }

  mutes(content: JsonObject, now: number): void {
    const rooms = mutedRooms(content);
    if (!rooms) return;
    if (this.#replaceRooms("muted_room", rooms)) this.#revise();
    this.storage.sql.exec("UPDATE account SET muted_at=? WHERE id=1", now);
  }

  apply(record: SyncRecord, own: string, now: number, snapshot: boolean): void {
    if (!("roomId" in record) || !record.roomId) return;
    const roomId = record.roomId;
    const table = snapshot ? "room_snapshot" : "rooms";
    const profiles = snapshot ? "snapshot_profile" : "room_profile";
    if (record.kind === "room" && record.membership !== "join") {
      if (!snapshot && record.membership === "leave") {
        this.storage.sql.exec(
          `INSERT INTO room_departure VALUES (?,?) ON CONFLICT(room_id)
          DO UPDATE SET source_revision=excluded.source_revision`,
          roomId,
          this.#revise(),
        );
        this.storage.sql.exec("DELETE FROM rooms WHERE room_id=?", roomId);
        this.storage.sql.exec("DELETE FROM room_profile WHERE room_id=?", roomId);
      }
      return;
    }
    if (record.kind === "room" && !snapshot)
      this.storage.sql.exec("DELETE FROM room_departure WHERE room_id=?", roomId);
    if (record.kind === "timeline" && record.event.stateKey === undefined) {
      if (snapshot) this.touch(record.event, true);
      return;
    }
    let row = selectOne(
      this.storage.sql.exec<Row>("SELECT * FROM " + table + " WHERE room_id=?", roomId),
    );
    if (!row) {
      if (record.kind !== "room") return;
      this.storage.sql.exec(
        `INSERT INTO ${table} VALUES (?,?,?,NULL,0,NULL,0,NULL,NULL,NULL,'[]','[]',?,?,NULL,NULL,'',0,NULL)`,
        roomId,
        null,
        "beeper",
        now,
        snapshot ? 0 : this.#revise(),
      );
      return;
    }
    const before = JSON.stringify(row);
    let profileChanged = false;
    if (record.kind === "state" || record.kind === "timeline") {
      const event = record.event;
      const content = event.content;
      switch (event.outerType) {
        case "m.room.name":
          row = {
            ...row,
            explicit_name: filled(string(content.name).trim()),
            has_name: Number(Boolean(content.name)),
          };
          break;
        case "m.room.canonical_alias":
          row.canonical_alias = filled(content.alias);
          break;
        case "m.room.encryption":
          row.encrypted = 1;
          break;
        case "m.bridge":
        case "uk.half-shot.bridge": {
          const prior = row.bridge ? decodeStored<BridgeInfo>(row.bridge) : null;
          if (
            !prior ||
            (row.bridge_type !== "m.bridge" && event.outerType === "m.bridge") ||
            (row.bridge_type === event.outerType && prior.stateKey === event.stateKey)
          ) {
            row.bridge = JSON.stringify(bridgeFrom(event));
            row.bridge_type = event.outerType;
          }
          break;
        }
        case "m.room.member": {
          if (!event.stateKey || typeof content.membership !== "string") break;
          const name =
            content.membership === "join" || content.membership === "invite"
              ? string(content.displayname).slice(0, 2048)
              : "";
          profileChanged = Boolean(
            selectOne(
              name.trim()
                ? this.storage.sql.exec(
                    `INSERT INTO ${profiles} VALUES (?,?,?) ON CONFLICT(room_id,user_id)
                 DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name RETURNING user_id`,
                    roomId,
                    event.stateKey,
                    name,
                  )
                : this.storage.sql.exec(
                    `DELETE FROM ${profiles} WHERE room_id=? AND user_id=? RETURNING user_id`,
                    roomId,
                    event.stateKey,
                  ),
            ),
          );
          break;
        }
      }
    }
    if (record.kind === "summary") {
      const heroes = record.summary["m.heroes"];
      if (Array.isArray(heroes))
        row.summary = JSON.stringify(heroes.filter((id) => typeof id === "string").slice(0, 32));
      const members = record.summary["m.joined_member_count"];
      if (typeof members === "number" && Number.isSafeInteger(members) && members >= 0)
        row.member_count = members;
    }
    if (record.kind === "account_data" && record.event.type === "m.tag") {
      row.tags = JSON.stringify(
        Object.keys(object(object(record.event.content).tags))
          .sort()
          .slice(0, 128),
      );
    }
    const ids = row.summary ? decodeStored<string[]>(row.summary) : [];
    const heroes = ids
      .filter((id) => id !== own)
      .map(
        (id) =>
          selectOne(
            this.storage.sql.exec<{ name: string | null }>(
              `SELECT name FROM ${profiles} WHERE room_id=? AND user_id=?`,
              roomId,
              id,
            ),
          )?.name ?? id,
      );
    row.heroes = JSON.stringify(heroes);
    row.name = row.explicit_name ?? (heroes.join(", ") || null);
    const bridge = row.bridge ? decodeStored<BridgeInfo>(row.bridge) : null;
    row.network = normalizeNetwork(bridge?.protocolId);
    row.is_direct = Number(
      bridge?.roomType === "dm" ||
        (row.member_count !== null && row.member_count <= 2 && !row.has_name),
    );
    row.search_key = [row.name, row.heroes, row.canonical_alias, row.bridge]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    if (profileChanged || JSON.stringify(row) !== before) {
      this.storage.sql.exec(
        `UPDATE ${table} SET name=?, network=?, bridge=?, is_direct=?, member_count=?,
        encrypted=?, canonical_alias=?, tags=?, heroes=?, updated_at=?, source_revision=?, summary=?,
        explicit_name=?, has_name=?, search_key=?,bridge_type=? WHERE room_id=?`,
        row.name,
        row.network,
        row.bridge,
        row.is_direct,
        row.member_count,
        row.encrypted,
        row.canonical_alias,
        row.tags,
        row.heroes,
        now,
        snapshot ? 0 : this.#revise(),
        row.summary,
        row.explicit_name,
        row.has_name,
        row.search_key,
        row.bridge_type,
        roomId,
      );
    }
    if (snapshot && record.kind === "timeline") this.touch(record.event, true);
  }

  touch(event: MatrixEnvelope, snapshot = false): void {
    const table = snapshot ? "room_snapshot" : "rooms";
    this.storage.sql.exec(
      `UPDATE ${table} SET last_event_ts=?, last_sender=?
      WHERE room_id=? AND (last_event_ts IS NULL OR last_event_ts<=?)`,
      event.originServerTs,
      event.sender,
      event.roomId,
      event.originServerTs,
    );
  }

  discardSnapshot(): void {
    this.storage.sql.exec("DELETE FROM room_snapshot");
    this.storage.sql.exec("DELETE FROM snapshot_direct_chat");
    this.storage.sql.exec("DELETE FROM snapshot_profile");
    this.storage.sql.exec("DELETE FROM directory_meta WHERE key='snapshot_direct_present'");
  }

  promote(baseRevision: number, startedAt: number, now: number): void {
    const revision = this.#revise();
    this.storage.sql.exec(
      `DELETE FROM room_snapshot WHERE room_id IN (
      SELECT room_id FROM room_departure WHERE source_revision>? UNION
      SELECT room_id FROM rooms WHERE source_revision>?)`,
      baseRevision,
      baseRevision,
    );
    this.storage.sql.exec(
      `UPDATE room_snapshot AS snap SET
      source_revision=?,
      last_event_ts=COALESCE((SELECT last_event_ts FROM rooms WHERE room_id=snap.room_id
        AND last_event_ts>COALESCE(snap.last_event_ts,0)), snap.last_event_ts),
      last_sender=COALESCE((SELECT last_sender FROM rooms WHERE room_id=snap.room_id
        AND last_event_ts>COALESCE(snap.last_event_ts,0)), snap.last_sender)`,
      revision,
    );
    this.storage.sql.exec("DELETE FROM rooms WHERE source_revision<=?", baseRevision);
    this.storage.sql.exec("INSERT INTO rooms SELECT * FROM room_snapshot");
    this.storage.sql.exec(
      "DELETE FROM room_profile WHERE room_id IN (SELECT room_id FROM room_snapshot)",
    );
    this.storage.sql.exec(`INSERT INTO room_profile SELECT snapshot_profile.* FROM snapshot_profile
      INNER JOIN room_snapshot USING (room_id)`);
    this.storage.sql.exec(
      `DELETE FROM room_profile WHERE room_id NOT IN (SELECT room_id FROM rooms)`,
    );
    this.storage.sql.exec("DELETE FROM room_departure WHERE source_revision<=?", baseRevision);
    if (
      this.meta("snapshot_direct_present") &&
      (this.meta("direct_revision") ?? 0) <= baseRevision
    ) {
      this.storage.sql.exec("DELETE FROM direct_chat");
      this.storage.sql.exec("INSERT INTO direct_chat SELECT * FROM snapshot_direct_chat");
    }
    this.#setMeta("refreshed_at", now);
    this.#setMeta("refreshed_started_at", startedAt);
    this.discardSnapshot();
  }

  roomInfo(id: string): RoomInfo | undefined {
    const row = selectOne(
      this.storage.sql.exec<InfoRow>(joinedInfo + " WHERE rooms.room_id=?", id),
    );
    return row ? info(row, row.bridge ? decodeStored<BridgeInfo>(row.bridge) : null) : undefined;
  }

  room(id: string): DirectoryRoom | undefined {
    const row = selectOne(
      this.storage.sql.exec<InfoRow>(joinedInfo + " WHERE rooms.room_id=?", id),
    );
    return row ? toRoom(row) : undefined;
  }

  page(after: string | null, limit: number): DirectoryPage {
    const count = clampCount(limit, 100, 200);
    const rooms: RoomInfo[] = [];
    let bytes = 0;
    for (const row of this.storage.sql.exec<InfoRow>(
      joinedInfo + " WHERE rooms.room_id>? ORDER BY rooms.room_id LIMIT ?",
      after ?? "",
      count + 1,
    )) {
      const room = info(row, row.bridge ? decodeStored<BridgeInfo>(row.bridge) : null);
      bytes += JSON.stringify(room).length * 3;
      if (rooms.length && (rooms.length >= count || bytes > 1024 * 1024))
        return { rooms, revision: this.revision, next: rooms.at(-1)?.roomId ?? null };
      rooms.push(room);
    }
    return { rooms, revision: this.revision, next: null };
  }

  search(input: {
    query?: string;
    network?: string;
    isDirect?: boolean;
    offset?: number;
    limit?: number;
  }) {
    const clauses: string[] = [];
    const args: SqlValue[] = [];
    if (input.query) {
      clauses.push("(instr(search_key,?)>0 OR rooms.room_id=?)");
      args.push(input.query.toLowerCase(), input.query);
    }
    if (input.network) {
      clauses.push("network=?");
      args.push(normalizeNetwork(input.network));
    }
    if (input.isDirect !== undefined) {
      clauses.push("(rooms.is_direct OR direct_chat.room_id IS NOT NULL)=?");
      args.push(Number(input.isDirect));
    }
    const from = " FROM rooms LEFT JOIN direct_chat USING (room_id)";
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const total =
      selectOne(
        this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n" + from + where, ...args),
      )?.n ?? 0;
    const rooms = [
      ...this.storage.sql.exec<InfoRow>(
        joinedInfo +
          where +
          " ORDER BY COALESCE(last_event_ts,0) DESC,rooms.room_id LIMIT ? OFFSET ?",
        ...args,
        clampCount(input.limit, 50, 200),
        Math.max(0, input.offset ?? 0),
      ),
    ].map(toRoom);
    return { rooms, total };
  }

  connections(): Connection[] {
    return [
      ...this.storage.sql.exec<Pick<Connection, keyof Connection>>(`SELECT
      json_extract(bridge,'$.protocolId') AS protocolId, json_extract(bridge,'$.networkId') AS networkId,
      MIN(json_extract(bridge,'$.protocolName')) AS name, COUNT(*) AS rooms FROM rooms
      GROUP BY protocolId, networkId ORDER BY protocolId, networkId`),
    ];
  }

  profile(id: string, name: string, now: number): void {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO sender_profile VALUES (?,?,?)",
      id,
      name.slice(0, 2048),
      now,
    );
  }

  sender(id: string, now: number): string | undefined {
    const current = selectOne(
      this.storage.sql.exec<{ name: string }>(
        `SELECT p.name FROM room_profile p JOIN rooms USING(room_id) WHERE p.user_id=? AND p.name IS NOT NULL
       ORDER BY rooms.source_revision DESC,room_id LIMIT 1`,
        id,
      ),
    );
    if (current) return current.name;
    return selectOne(
      this.storage.sql.exec<{ name: string }>(
        "SELECT name FROM sender_profile WHERE user_id=? AND at>?",
        id,
        now - beeperDataRetention.journalMs,
      ),
    )?.name;
  }

  pruneSenderCache(now: number): boolean {
    const removed = [
      ...this.storage.sql.exec(
        `DELETE FROM sender_profile WHERE user_id IN (
         SELECT user_id FROM sender_profile WHERE at<=? ORDER BY at LIMIT 500
       ) RETURNING user_id`,
        now - beeperDataRetention.journalMs,
      ),
    ];
    return removed.length === 500;
  }
}
