import type { KeyBackupSession, KeyBackupVersion } from "@-/ai.leonsilicon.services.beeper-matrix";
import { invalidParameter, isObject, matrixError, notFound, type JsonObject } from "#protocol";

function session(value: unknown): KeyBackupSession | undefined {
  if (!isObject(value)) return undefined;
  const { first_message_index, forwarded_count, is_verified, session_data } = value;
  if (
    !Number.isSafeInteger(first_message_index) ||
    !Number.isSafeInteger(forwarded_count) ||
    typeof is_verified !== "boolean" ||
    !isObject(session_data)
  )
    return undefined;
  return value as unknown as KeyBackupSession;
}

export class FakeKeyBackup {
  private currentVersion?: string;
  private revisions = 0;
  private readonly versions = new Map<
    string,
    { info: KeyBackupVersion; rooms: Map<string, Map<string, KeyBackupSession>> }
  >();

  setVersion(info: KeyBackupVersion): void {
    this.currentVersion = info.version;
    const rooms = this.versions.get(info.version)?.rooms ?? new Map();
    this.versions.set(info.version, { info: structuredClone(info), rooms });
  }

  putSession(
    roomId: string,
    sessionId: string,
    session: KeyBackupSession,
    version = this.currentVersion,
  ): void {
    const backup = this.versions.get(version ?? "");
    if (!backup) throw new Error("Fake backup version does not exist.");
    const room = backup.rooms.get(roomId) ?? new Map<string, KeyBackupSession>();
    if (!room.has(sessionId)) backup.info.count++;
    room.set(sessionId, structuredClone(session));
    backup.rooms.set(roomId, room);
  }

  version(version = this.currentVersion): Response {
    const backup = this.versions.get(version ?? "");
    return backup ? Response.json(backup.info) : notFound();
  }

  upload(body: JsonObject, version: string | null, roomId?: string, sessionId?: string): Response {
    const backup = version ? this.versions.get(version) : undefined;
    if (!backup || this.currentVersion !== version)
      return matrixError(
        403,
        "M_WRONG_ROOM_KEYS_VERSION",
        "This backup version cannot be written.",
      );
    const sessions: Array<{ roomId: string; sessionId: string; data: KeyBackupSession }> = [];
    const add = (room: string, id: string, data: unknown): boolean => {
      const parsed = session(data);
      if (parsed) sessions.push({ roomId: room, sessionId: id, data: parsed });
      return parsed !== undefined;
    };
    if (roomId !== undefined && sessionId !== undefined) {
      if (!add(roomId, sessionId, body)) return invalidParameter();
    } else {
      const rooms = roomId === undefined ? body.rooms : { [roomId]: body };
      if (!isObject(rooms)) return invalidParameter();
      for (const [room, data] of Object.entries(rooms)) {
        if (!isObject(data) || !isObject(data.sessions)) return invalidParameter();
        for (const [id, entry] of Object.entries(data.sessions))
          if (!add(room, id, entry)) return invalidParameter();
      }
    }
    for (const entry of sessions)
      this.putSession(entry.roomId, entry.sessionId, entry.data, version ?? undefined);
    backup.info.etag = "fake-backup-" + ++this.revisions;
    return Response.json({ count: backup.info.count, etag: backup.info.etag });
  }

  keys(version: string | null, roomId?: string, sessionId?: string): Response {
    const backup = this.versions.get(version ?? "");
    if (!backup) return notFound();
    if (roomId === undefined) {
      return Response.json({
        rooms: Object.fromEntries(
          Array.from(backup.rooms, ([id, sessions]) => [
            id,
            { sessions: Object.fromEntries(sessions) },
          ]),
        ),
      });
    }
    const room = backup.rooms.get(roomId);
    if (sessionId === undefined) return Response.json({ sessions: Object.fromEntries(room ?? []) });
    const session = room?.get(sessionId);
    return session ? Response.json(session) : notFound();
  }
}
