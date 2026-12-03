import {
  bridgeReceipt,
  isRecord,
  type JsonObject,
  type JsonValue,
  type MatrixEnvelope,
  type MatrixSession,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { assessGapPage, type GapRequest, type HistoryPage } from "#gap";
import { MatrixError, matrixHttp, readJson, type MatrixClientOptions } from "#http";
import { MatrixJsonError, walkJson } from "#json-stream";
import { parseMxc, uploadBody, type MediaDownload, type MediaUpload } from "#media";
import {
  captureMatrixSync,
  matrixLimits,
  matrixSyncFilter,
  scopeEvent,
  type StageSyncRecord,
  type SyncOptions,
} from "#sync";
import type { KeyBackupSession, KeyBackupVersion, MatrixPusher, SetHttpPusher } from "#wire";

const API = "/_matrix/client/v3";

function part(value: string): string {
  // URL treats dot-only path segments as navigation, including their percent-encoded forms.
  if (!value || value === "." || value === ".." || value.length > 2048)
    throw new MatrixError("Invalid Matrix path component.");
  return encodeURIComponent(value);
}

function roomPath(roomId: string): string {
  if (!roomId.startsWith("!")) throw new MatrixError("Invalid Matrix room ID.");
  return API + "/rooms/" + part(roomId);
}

function object(value: unknown): JsonObject {
  if (!isRecord(value)) throw new MatrixJsonError("shape");
  return value as JsonObject;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 2048)
    throw new MatrixJsonError("shape");
  return value;
}

function optionalCursor(value: unknown): string | undefined {
  return value === undefined || value === "" ? undefined : string(value);
}

function eventArray(value: unknown, roomId: string, limit: number): MatrixEnvelope[] {
  if (!Array.isArray(value) || value.length > limit) throw new MatrixJsonError("shape");
  return value.map((event: unknown) => scopeEvent(event, roomId));
}

function pageLimit(limit = 30): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > matrixLimits.historyEvents)
    throw new RangeError("Invalid Matrix history page limit.");
  return limit;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (!isRecord(value)) return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key] as JsonValue))
      .join(",") +
    "}"
  );
}

export interface HistoryOptions {
  direction?: "backward" | "forward";
  from?: string;
  to?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface EventContext {
  event: MatrixEnvelope;
  before: MatrixEnvelope[];
  after: MatrixEnvelope[];
  state: MatrixEnvelope[];
  start?: string;
  end?: string;
}

export interface JoinedMember {
  display_name?: string | null;
  avatar_url?: string | null;
}

export type MatrixClient = ReturnType<typeof createMatrixClient>;

/** Authenticated Matrix C-S wire transport adapted from Jaws. Calls execute once per invocation. */
export function createMatrixClient(session: MatrixSession, options: MatrixClientOptions = {}) {
  const http = matrixHttp(session.homeserver, session.accessToken, options);

  function json(method: string, path: string, body?: JsonValue, signal?: AbortSignal) {
    return http.json(
      path,
      {
        method,
        ...(body !== undefined && {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      },
      matrixLimits.historyBytes,
      signal,
    );
  }

  const request = (async (method: string, path: string, body?: JsonValue, signal?: AbortSignal) => {
    let segments: string[];
    try {
      segments = path.split("?")[0].split("/").map(decodeURIComponent);
    } catch {
      throw new MatrixError("Invalid Matrix request path.");
    }
    if (
      segments.includes(".") ||
      segments.includes("..") ||
      segments[2] === "media" ||
      (segments[2] === "client" &&
        (segments[4] === "media" || (segments.length === 5 && segments[4] === "sync"))) ||
      (segments.length === 7 && segments[4] === "rooms" && segments[6] === "state")
    )
      throw new MatrixError("Use the streaming Matrix method for this endpoint.");
    return json(method, path, body, signal);
  }) satisfies MatrixTransport["request"];

  async function messages(roomId: string, input: HistoryOptions = {}): Promise<HistoryPage> {
    const { direction = "backward", from, to, limit, signal } = input;
    if (direction === "forward" && !from)
      throw new MatrixError("Forward Matrix history requires a cursor.");
    const count = pageLimit(limit);
    const query = new URLSearchParams({
      dir: direction === "backward" ? "b" : "f",
      limit: String(count),
    });
    if (from !== undefined) query.set("from", string(from));
    if (to !== undefined) query.set("to", string(to));
    const data = object(
      await json("GET", roomPath(roomId) + "/messages?" + query, undefined, signal),
    );
    return {
      events: eventArray(data.chunk, roomId, count),
      start: optionalCursor(data.start),
      end: optionalCursor(data.end),
    };
  }

  function accountPath(type: string, roomId?: string): string {
    if (roomId !== undefined) roomPath(roomId);
    const room = roomId === undefined ? "" : "/rooms/" + part(roomId);
    return API + "/user/" + part(session.userId) + room + "/account_data/" + part(type);
  }

  async function accountData(type: string, roomId?: string, signal?: AbortSignal) {
    return object(await json("GET", accountPath(type, roomId), undefined, signal));
  }

  async function uploadMedia(upload: MediaUpload, mxc?: string): Promise<string> {
    if (
      !Number.isSafeInteger(upload.size) ||
      upload.size < 0 ||
      upload.size > matrixLimits.uploadBytes
    )
      throw new RangeError("Invalid Matrix upload size.");
    const target = mxc === undefined ? undefined : parseMxc(mxc);
    const path =
      "/_matrix/media/v3/upload" +
      (target ? "/" + part(target.serverName) + "/" + part(target.mediaId) : "");
    const query =
      upload.filename === undefined ? "" : "?" + new URLSearchParams({ filename: upload.filename });
    let completed: Promise<void> | undefined;
    const result = await http.stream(
      path + query,
      (signal) => {
        const payload = uploadBody(upload, signal);
        completed = payload.complete;
        return {
          method: target ? "PUT" : "POST",
          headers: { "content-type": upload.contentType, "content-length": String(upload.size) },
          body: payload.body,
          duplex: "half",
        };
      },
      32 * 1024,
      async (body) => {
        // The response is small and carries only the assigned MXC URI.
        const value = await readJson(body);
        await completed;
        return object(value);
      },
      upload.signal,
      true,
    );
    const uri = typeof result.content_uri === "string" ? result.content_uri : mxc;
    if (!uri || (mxc !== undefined && uri !== mxc)) throw new MatrixJsonError("shape");
    parseMxc(uri);
    return uri;
  }

  return {
    request,
    sync(input: SyncOptions, stage: StageSyncRecord) {
      const mode = input.mode ?? (input.since === undefined ? "bootstrap" : "incremental");
      if ((input.since === undefined) === (mode === "incremental"))
        throw new MatrixError("Invalid Matrix sync mode for the cursor.");
      const query = new URLSearchParams({
        timeout: "0",
        set_presence: "offline",
        filter: JSON.stringify(matrixSyncFilter(mode, input.roomIds)),
      });
      if (input.since !== undefined) query.set("since", string(input.since));
      return http.stream(
        API + "/sync?" + query,
        { method: "GET" },
        matrixLimits.syncBytes,
        (body) => captureMatrixSync(body, stage),
        input.signal,
        false,
        input.captureTimeoutMs,
      );
    },
    async event(roomId: string, eventId: string, signal?: AbortSignal) {
      if (!eventId.startsWith("$")) throw new MatrixError("Invalid Matrix event ID.");
      const value = object(
        await json("GET", roomPath(roomId) + "/event/" + part(eventId), undefined, signal),
      );
      // The authenticated room-scoped endpoint can omit room_id, as handled by Go fetchMessage.
      return scopeEvent(
        value.room_id === undefined ? { ...value, room_id: roomId } : value,
        roomId,
        eventId,
      );
    },
    async context(
      roomId: string,
      eventId: string,
      limit = 10,
      signal?: AbortSignal,
    ): Promise<EventContext> {
      if (!eventId.startsWith("$")) throw new MatrixError("Invalid Matrix event ID.");
      const count = pageLimit(limit);
      const data = object(
        await json(
          "GET",
          roomPath(roomId) + "/context/" + part(eventId) + "?limit=" + count,
          undefined,
          signal,
        ),
      );
      const event = scopeEvent(data.event, roomId);
      if (event.eventId !== eventId) throw new MatrixJsonError("shape");
      return {
        event,
        before: eventArray(data.events_before ?? [], roomId, count),
        after: eventArray(data.events_after ?? [], roomId, count),
        state: eventArray(data.state ?? [], roomId, 10_000),
        start: optionalCursor(data.start),
        end: optionalCursor(data.end),
      };
    },
    messages,
    async gapPage(input: GapRequest) {
      const { roomId, from, to, limit, signal } = input;
      const page = await messages(roomId, { from, to, limit, signal });
      return assessGapPage(page, input);
    },
    async roomState(
      roomId: string,
      stage: (event: MatrixEnvelope) => void | Promise<void>,
      signal?: AbortSignal,
    ) {
      let records = 0;
      const seen = new Set<string>();
      const bytes = await http.stream(
        roomPath(roomId) + "/state",
        { method: "GET" },
        matrixLimits.stateBytes,
        (body) =>
          walkJson(
            body,
            { maxBytes: matrixLimits.stateBytes, maxRecordBytes: matrixLimits.recordBytes },
            (path) => {
              if (path.length === 0) return { expect: "[" };
              if (path.length !== 1) return undefined;
              return {
                expect: "{",
                read(raw, oversized) {
                  if (oversized || ++records > matrixLimits.syncRecords)
                    throw new MatrixJsonError("byte_limit");
                  const event = scopeEvent(raw, roomId);
                  if (event.stateKey === undefined) throw new MatrixJsonError("shape");
                  const id = JSON.stringify([event.outerType, event.stateKey]);
                  if (seen.has(id)) throw new MatrixJsonError("shape");
                  seen.add(id);
                  return stage(event);
                },
              };
            },
          ),
        signal,
      );
      return { records, bytes };
    },
    async roomStateEvent(roomId: string, type: string, stateKey = "", signal?: AbortSignal) {
      const suffix = stateKey ? "/" + part(stateKey) : "";
      return object(
        await json("GET", roomPath(roomId) + "/state/" + part(type) + suffix, undefined, signal),
      );
    },
    async joinedRooms(signal?: AbortSignal): Promise<string[]> {
      const { joined_rooms: rooms } = object(
        await json("GET", API + "/joined_rooms", undefined, signal),
      );
      if (!Array.isArray(rooms)) throw new MatrixJsonError("shape");
      return rooms.map((room) => {
        const id = string(room);
        if (!id.startsWith("!")) throw new MatrixJsonError("shape");
        return id;
      });
    },
    async joinedMembers(
      roomId: string,
      signal?: AbortSignal,
    ): Promise<Record<string, JoinedMember>> {
      const { joined } = object(
        await json("GET", roomPath(roomId) + "/joined_members", undefined, signal),
      );
      return Object.fromEntries(
        Object.entries(object(joined)).map(([user, data]) => {
          const { display_name, avatar_url } = object(data);
          if (
            !user.startsWith("@") ||
            (display_name !== undefined &&
              display_name !== null &&
              typeof display_name !== "string") ||
            (avatar_url !== undefined && avatar_url !== null && typeof avatar_url !== "string")
          )
            throw new MatrixJsonError("shape");
          return [user, { display_name, avatar_url }];
        }),
      );
    },
    async pushRules(signal?: AbortSignal) {
      return object(await json("GET", API + "/pushrules/", undefined, signal));
    },
    async profile(userId: string, signal?: AbortSignal) {
      if (!userId.startsWith("@")) throw new MatrixError("Invalid Matrix user ID.");
      return object(await json("GET", API + "/profile/" + part(userId), undefined, signal));
    },
    async whoami(signal?: AbortSignal): Promise<{ user_id: string; device_id?: string }> {
      const result = object(await json("GET", API + "/account/whoami", undefined, signal));
      return {
        user_id: string(result.user_id),
        ...(result.device_id !== undefined && { device_id: string(result.device_id) }),
      };
    },
    async setPusher(pusher: SetHttpPusher, signal?: AbortSignal) {
      await json(
        "POST",
        API + "/pushers/set",
        {
          ...pusher,
          append: true,
          kind: "http",
          data: { ...pusher.data, format: "event_id_only" },
        },
        signal,
      );
    },
    async listPushers(signal?: AbortSignal): Promise<MatrixPusher[]> {
      const { pushers } = object(await json("GET", API + "/pushers", undefined, signal));
      if (!Array.isArray(pushers)) throw new MatrixJsonError("shape");
      return pushers.map((value) => {
        const row = object(value);
        return {
          app_id: string(row.app_id),
          pushkey: string(row.pushkey),
          kind: string(row.kind),
          app_display_name: string(row.app_display_name),
          device_display_name: string(row.device_display_name),
          lang: string(row.lang),
          data: object(row.data),
          ...(typeof row.profile_tag === "string" && { profile_tag: row.profile_tag }),
        };
      });
    },
    async deletePusher(appId: string, pushkey: string, signal?: AbortSignal) {
      await json("POST", API + "/pushers/set", { app_id: appId, pushkey, kind: null }, signal);
    },
    async backupVersion(signal?: AbortSignal): Promise<KeyBackupVersion> {
      const row = object(await json("GET", API + "/room_keys/version", undefined, signal));
      if (!Number.isSafeInteger(row.count) || (row.count as number) < 0)
        throw new MatrixJsonError("shape");
      return {
        version: string(row.version),
        algorithm: string(row.algorithm),
        auth_data: object(row.auth_data),
        etag: string(row.etag),
        count: row.count as number,
      };
    },
    async backupSession(
      roomId: string,
      sessionId: string,
      version: string,
      signal?: AbortSignal,
    ): Promise<KeyBackupSession> {
      const path =
        API +
        "/room_keys/keys/" +
        part(roomId) +
        "/" +
        part(sessionId) +
        "?" +
        new URLSearchParams({ version });
      const row = object(await json("GET", path, undefined, signal));
      if (
        typeof row.first_message_index !== "number" ||
        !Number.isSafeInteger(row.first_message_index) ||
        row.first_message_index < 0 ||
        typeof row.forwarded_count !== "number" ||
        !Number.isSafeInteger(row.forwarded_count) ||
        row.forwarded_count < 0 ||
        typeof row.is_verified !== "boolean"
      )
        throw new MatrixJsonError("shape");
      return {
        first_message_index: row.first_message_index,
        forwarded_count: row.forwarded_count,
        is_verified: row.is_verified,
        session_data: object(row.session_data),
      };
    },
    accountData,
    async putAccountData(type: string, value: JsonObject, roomId?: string, signal?: AbortSignal) {
      await json("PUT", accountPath(type, roomId), value, signal);
    },
    async matchesAccountData(
      type: string,
      expected: JsonObject,
      roomId?: string,
      signal?: AbortSignal,
    ) {
      try {
        return canonicalJson(await accountData(type, roomId, signal)) === canonicalJson(expected);
      } catch (error) {
        if (error instanceof MatrixError && error.status === 404) return false;
        throw error;
      }
    },
    async sendEvent(
      roomId: string,
      type: string,
      txnId: string,
      content: JsonObject,
      signal?: AbortSignal,
    ) {
      const result = object(
        await json(
          "PUT",
          roomPath(roomId) + "/send/" + part(type) + "/" + part(txnId),
          content,
          signal,
        ),
      );
      const eventId = string(result.event_id);
      if (!eventId.startsWith("$")) throw new MatrixJsonError("shape");
      return { eventId };
    },
    async redact(
      roomId: string,
      eventId: string,
      txnId: string,
      reason?: string,
      signal?: AbortSignal,
    ) {
      if (!eventId.startsWith("$")) throw new MatrixError("Invalid Matrix event ID.");
      const result = object(
        await json(
          "PUT",
          roomPath(roomId) + "/redact/" + part(eventId) + "/" + part(txnId),
          reason === undefined ? {} : { reason },
          signal,
        ),
      );
      return { event_id: string(result.event_id) };
    },
    async bridgeStatus(
      roomId: string,
      bridgeSender: string,
      sentEventId: string,
      input: HistoryOptions = {},
    ) {
      const page = await messages(roomId, input);
      for (const event of page.events) {
        const receipt = bridgeReceipt(event, { roomId, bridgeSender, sentEventId });
        if (receipt) return { receipt, end: page.end };
      }
      return { receipt: null, end: page.end };
    },
    async createMedia(signal?: AbortSignal) {
      const row = object(await json("POST", "/_matrix/media/v1/create", {}, signal));
      const uri = string(row.content_uri);
      parseMxc(uri);
      return uri;
    },
    uploadMedia,
    downloadMedia<T>(
      mxc: string,
      consume: (media: MediaDownload) => Promise<T>,
      input: { maxBytes?: number; signal?: AbortSignal } = {},
    ) {
      const { serverName, mediaId } = parseMxc(mxc);
      const maxBytes = input.maxBytes ?? matrixLimits.downloadBytes;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > matrixLimits.downloadBytes)
        throw new RangeError("Invalid Matrix download size limit.");
      return http.stream(
        "/_matrix/client/v1/media/download/" + part(serverName) + "/" + part(mediaId),
        {
          method: "GET",
          headers: { accept: "application/octet-stream" },
        },
        maxBytes,
        (body, headers) =>
          consume({
            body,
            contentType: headers.get("content-type"),
            contentLength:
              headers.has("content-encoding") || !headers.has("content-length")
                ? null
                : Number(headers.get("content-length")),
          }),
        input.signal,
        true,
      );
    },
  };
}
