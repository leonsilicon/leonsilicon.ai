import type { MatrixSession } from "@-/ai.leonsilicon.services.beeper-contracts";
import type {
  KeyBackupSession,
  KeyBackupVersion,
  MatrixEvent,
  MatrixPusher,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { FakeMedia } from "#media";
import { jsonStream, streamedFault, type SyncWire } from "#stream";
import { FakeKeyBackup } from "#backup";
import { FakeCrossSigningKeys, FakeDevice, type ToDeviceEvent } from "#keys";
import {
  forbidden,
  invalidParameter,
  isObject,
  matrixError,
  notFound,
  object,
  type JsonObject,
} from "#protocol";
import {
  FakeRoom,
  typeAllowed,
  type FakeBridgeStatus,
  type FakeRedaction,
  type FakeRoomOptions,
  type FakeTimelineInput,
} from "#rooms";

const DEFAULT_SESSION: MatrixSession = {
  homeserver: "https://fake-matrix.example.test",
  userId: "@inbox:example.test",
  deviceId: "INBOX",
  accessToken: "fake-inbox-token",
};
const TO_DEVICE_LIMIT = 100;

interface UserData {
  devices: Map<string, FakeDevice>;
  accountData: Map<string, { content: JsonObject; position: number }>;
  roomAccountData: Map<string, Map<string, { content: JsonObject; position: number }>>;
  pushers: Map<string, MatrixPusher>;
  backup: FakeKeyBackup;
}

export interface FakeHomeserverOptions {
  session?: Partial<MatrixSession>;
  pushFetch?: typeof fetch;
  syncWire?: SyncWire;
}

export type FakeFault =
  | { kind: "rate_limit"; retryAfterMs: number }
  | { kind: "server_error" | "hang" | "drop" }
  | { kind: "truncate" | "stream_error" | "stall_body"; afterBytes: number }
  | { kind: "reply"; response: () => Response };

export interface FakeSend {
  roomId: string;
  type: string;
  transactionId: string;
  eventId: string;
  sender: string;
  deviceId: string;
  content: JsonObject;
}

export type RequestMatcher = string | RegExp | ((request: Request) => boolean);

function matchesRequest(matcher: RequestMatcher, request: Request): boolean {
  if (typeof matcher === "function") return matcher(request);
  const path = new URL(request.url).pathname;
  if (typeof matcher === "string") return path === matcher;
  return new RegExp(matcher.source, matcher.flags).test(path);
}

function keyForPusher(appId: string, pushkey: string): string {
  return JSON.stringify([appId, pushkey]);
}

function roomAllowed(id: string, { rooms, not_rooms }: JsonObject): boolean {
  return (
    (!Array.isArray(rooms) || rooms.includes(id)) &&
    (!Array.isArray(not_rooms) || !not_rooms.includes(id))
  );
}

function signedOut(): Response {
  return matrixError(401, "M_UNKNOWN_TOKEN", "The device is signed out.");
}

function pushRules(user: UserData): JsonObject {
  return user.accountData.get("m.push_rules")?.content ?? { global: { room: [] } };
}

function muted(user: UserData, roomId: string): boolean {
  const { room } = object(pushRules(user).global);
  if (!Array.isArray(room)) return false;
  return room.some((entry: unknown) => {
    const { rule_id, enabled, actions } = object(entry);
    return (
      rule_id === roomId &&
      enabled !== false &&
      (!Array.isArray(actions) || !actions.includes("notify"))
    );
  });
}

export class FakeHomeserver {
  readonly session: MatrixSession;
  private readonly pushFetch?: typeof fetch;
  private readonly basePath: string;
  private readonly rooms = new Map<string, FakeRoom>();
  private readonly users = new Map<string, UserData>();
  private readonly devicesByToken = new Map<string, FakeDevice>();
  private readonly crossSigning = new FakeCrossSigningKeys();
  private readonly media: FakeMedia;
  private readonly syncWire: SyncWire;
  private readonly recordedSends: FakeSend[] = [];
  private readonly transactionIds = new WeakMap<FakeDevice, Map<string, string>>();
  private readonly recordedRedactions: FakeRedaction[] = [];
  private readonly faults: {
    matcher: RequestMatcher;
    fault: FakeFault;
    remaining: number;
    phase: "before" | "after";
  }[] = [];
  private position = 0;
  private nextCursorId = 0;

  constructor({ session, pushFetch, syncWire }: FakeHomeserverOptions = {}) {
    this.session = this.addDevice({ ...DEFAULT_SESSION, ...session });
    this.pushFetch = pushFetch;
    const url = new URL(this.session.homeserver);
    this.basePath = url.pathname.replace(/\/$/, "");
    this.media = new FakeMedia(url.host);
    this.syncWire = syncWire ?? {};
  }

  get redactions(): readonly FakeRedaction[] {
    return this.recordedRedactions;
  }

  get sends(): readonly FakeSend[] {
    return this.recordedSends;
  }

  addDevice(
    input: Pick<MatrixSession, "userId" | "deviceId"> &
      Partial<Pick<MatrixSession, "accessToken" | "homeserver">>,
  ): MatrixSession {
    const { userId, deviceId } = input;
    const accessToken = input.accessToken ?? `fake-device-${this.devicesByToken.size + 1}`;
    const homeserver = input.homeserver ?? this.session?.homeserver ?? DEFAULT_SESSION.homeserver;
    const user = this.users.get(userId) ?? {
      devices: new Map(),
      accountData: new Map(),
      roomAccountData: new Map(),
      pushers: new Map(),
      backup: new FakeKeyBackup(),
    };
    if (user.devices.has(deviceId) || this.devicesByToken.has(accessToken)) {
      throw new Error("Fake Matrix device or access token already exists.");
    }
    const session = { userId, deviceId, accessToken, homeserver };
    const device = new FakeDevice(session);
    this.transactionIds.set(device, new Map());
    user.devices.set(deviceId, device);
    this.users.set(userId, user);
    this.devicesByToken.set(accessToken, device);
    return { ...session };
  }

  addRoom(roomId: string, options: FakeRoomOptions = {}): void {
    if (this.rooms.has(roomId)) throw new Error("Fake Matrix room already exists.");
    const room = new FakeRoom(roomId, this.session.userId, options, this.nextPosition);
    this.rooms.set(roomId, room);
  }

  injectTimelineEvent(roomId: string, input: FakeTimelineInput): MatrixEvent {
    const event = this.room(roomId).inject(input);
    return event;
  }

  queueToDevice(
    event: ToDeviceEvent,
    userId = this.session.userId,
    deviceId = this.session.deviceId,
  ): void {
    const device = this.user(userId).devices.get(deviceId);
    if (!device) throw new Error("Fake Matrix device does not exist.");
    device.pending.push({ position: this.nextPosition(), event: structuredClone(event) });
  }

  muteRoom(roomId: string, muted = true, userId = this.session.userId): void {
    this.room(roomId);
    const content = pushRules(this.user(userId));
    const global = object(content.global);
    const rules: unknown[] = Array.isArray(global.room) ? global.room : [];
    this.setAccountData(
      "m.push_rules",
      {
        ...content,
        global: {
          ...global,
          room: [
            ...rules.filter((rule) => object(rule).rule_id !== roomId),
            ...(muted ? [{ rule_id: roomId, actions: ["dont_notify"], enabled: true }] : []),
          ],
        },
      },
      userId,
    );
  }

  signOut(session = this.session): void {
    const device = this.devicesByToken.get(session.accessToken);
    if (!device) throw new Error("Fake Matrix device does not exist.");
    device.signedOut = true;
    device.keyChangedAt = this.nextPosition();
  }

  injectFault(
    matcher: RequestMatcher,
    fault: FakeFault,
    times = 1,
    phase: "before" | "after" = "before",
  ): void {
    if (!Number.isSafeInteger(times) || times < 1) throw new Error("Invalid fake fault count.");
    if (
      "afterBytes" in fault &&
      (phase !== "after" || !Number.isSafeInteger(fault.afterBytes) || fault.afterBytes < 0)
    )
      throw new RangeError("Invalid fake streaming fault.");
    this.faults.push({ matcher, fault, remaining: times, phase });
  }

  setRedactionStatus(roomId: string, status?: FakeBridgeStatus): void {
    this.room(roomId).redactionStatus = status;
  }

  setSendStatus(roomId: string, status?: FakeBridgeStatus): void {
    this.room(roomId).sendStatus = status;
  }

  expireSyncCursor(token: string, session = this.session): void {
    this.devicesByToken.get(session.accessToken)?.cursors.delete(token);
  }

  setRoomAccountData(
    roomId: string,
    type: string,
    content: JsonObject,
    userId = this.session.userId,
  ): void {
    this.room(roomId);
    const rooms = this.user(userId).roomAccountData;
    const data = rooms.get(roomId) ?? new Map();
    rooms.set(roomId, data);
    data.set(type, { content: structuredClone(content), position: this.nextPosition() });
  }

  setAccountData(type: string, content: JsonObject, userId = this.session.userId): void {
    const user = this.user(userId);
    user.accountData.set(type, {
      content: structuredClone(content),
      position: this.nextPosition(),
    });
  }

  setBackupVersion(info: KeyBackupVersion, userId = this.session.userId): void {
    this.user(userId).backup.setVersion(info);
  }

  putBackupSession(
    roomId: string,
    sessionId: string,
    session: KeyBackupSession,
    version?: string,
    userId = this.session.userId,
  ): void {
    this.user(userId).backup.putSession(roomId, sessionId, session, version);
  }

  /** Deliver the event to each interested URL and honor a gateway's rejected pushkeys. */
  firePush(roomId: string, eventId: string, fetcher = this.pushFetch): Promise<Response[]> {
    const room = this.room(roomId);
    const event = room.event(eventId);
    if (!event) throw new Error("Fake Matrix event does not exist.");
    return this.deliverPush({ roomId, event, eventId }, fetcher);
  }

  fireCountsPush(fetcher = this.pushFetch): Promise<Response[]> {
    return this.deliverPush(undefined, fetcher);
  }

  private async deliverPush(
    message: { roomId: string; event: MatrixEvent; eventId: string } | undefined,
    fetcher?: typeof fetch,
  ): Promise<Response[]> {
    const responses: Response[] = [];
    for (const [userId, user] of this.users) {
      if (
        message &&
        (message.event.sender === userId ||
          !this.room(message.roomId).hasMember(userId) ||
          muted(user, message.roomId))
      )
        continue;
      const byUrl = new Map<string, MatrixPusher[]>();
      for (const pusher of user.pushers.values()) {
        if (pusher.kind !== "http" || typeof pusher.data.url !== "string") continue;
        const pushers = byUrl.get(pusher.data.url) ?? [];
        pushers.push(pusher);
        byUrl.set(pusher.data.url, pushers);
      }
      for (const [url, pushers] of byUrl) {
        if (!fetcher) throw new Error("Supply a fetch function for fake pushes.");
        const response = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            notification: {
              ...(message ? { event_id: message.eventId, room_id: message.roomId } : {}),
              counts: { unread: 1 },
              devices: pushers.map(({ app_id, pushkey, data }) => {
                const publicData = { ...data };
                delete publicData.url;
                return { app_id, pushkey, data: publicData };
              }),
            },
          }),
        });
        responses.push(response);
        if (!response.ok) continue;
        const { rejected } = object(
          await response
            .clone()
            .json()
            .catch(() => undefined),
        );
        if (!Array.isArray(rejected)) continue;
        for (const { app_id, pushkey } of pushers) {
          if (rejected.includes(pushkey)) user.pushers.delete(keyForPusher(app_id, pushkey));
        }
      }
    }
    return responses;
  }

  readonly fetch: typeof fetch = (input, init) => this.handle(new Request(input, init));

  readonly handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== new URL(this.session.homeserver).origin)
      throw new TypeError("Network denied by the fake Matrix transport.");
    const authorization = request.headers.get("authorization");
    const token =
      authorization?.match(/^Bearer (.+)$/i)?.[1] ?? url.searchParams.get("access_token");
    if (!token) return matrixError(401, "M_MISSING_TOKEN", "This endpoint needs an access token.");
    const device = this.devicesByToken.get(token);
    if (!device || device.signedOut) return signedOut();
    const before = this.takeFault(request, "before");
    if (before) return this.fail(request, before);
    const response = await this.route(request, url, device);
    const after = this.takeFault(request, "after");
    if (!after) return response;
    if ("afterBytes" in after) return streamedFault(response, after.kind, after.afterBytes);
    void response.body?.cancel().catch(() => {});
    return this.fail(request, after);
  };

  private async route(request: Request, url: URL, device: FakeDevice): Promise<Response> {
    const prefix = this.basePath + "/_matrix/";
    if (!url.pathname.startsWith(prefix)) return this.unrecognized();
    let segments: string[];
    try {
      segments = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent);
    } catch {
      return invalidParameter();
    }
    const [api, version, ...parts] = segments;
    if (api === "media") {
      if (version === "v1" && parts.join("/") === "create" && request.method === "POST")
        return this.media.create();
      if (version === "v3" && parts[0] === "upload" && (parts.length === 1 || parts.length === 3))
        return this.media.upload(request, url.searchParams, parts[1], parts[2]);
      return this.unrecognized();
    }
    if (api !== "client" || !["v3", "r0", "v1", "unstable"].includes(version))
      return this.unrecognized();
    if (request.method === "GET") return this.get(device, parts, url.searchParams);
    if (request.method !== "POST" && request.method !== "PUT") return this.unrecognized();
    const body: unknown = await request.json().catch(() => undefined);
    if (!isObject(body)) return matrixError(400, "M_BAD_JSON", "Expected a JSON object.");
    if (device.signedOut) return signedOut();
    return this.write(device, request.method, parts, body, url.searchParams);
  }

  private get(device: FakeDevice, parts: string[], query: URLSearchParams): Response {
    const { userId, deviceId } = device.session;
    const user = this.user(userId);
    switch (parts.join("/")) {
      case "sync":
        return this.sync(device, query);
      case "account/whoami":
        return Response.json({ user_id: userId, device_id: deviceId, is_guest: false });
      case "joined_rooms":
        return Response.json({ joined_rooms: this.joinedRooms(userId).map(({ id }) => id) });
      case "pushers":
        return Response.json({ pushers: [...user.pushers.values()] });
      case "pushrules/":
        return Response.json(pushRules(user));
    }
    const [first, second, third, fourth, fifth] = parts;
    const address = this.accountAddress(parts);
    if (address) {
      if (second !== userId) return forbidden();
      const data =
        address.roomId === undefined
          ? user.accountData.get(address.type)
          : user.roomAccountData.get(address.roomId)?.get(address.type);
      return data ? Response.json(data.content) : notFound();
    }
    if (first === "profile" && parts.length === 2) {
      const membership = [...this.rooms.values()]
        .map((room) => room.getState("m.room.member", second))
        .find(Boolean);
      const name = membership?.content.displayname;
      const avatar = membership?.content.avatar_url;
      return membership || this.users.has(second)
        ? Response.json({
            ...(typeof name === "string" && { displayname: name }),
            ...(typeof avatar === "string" && { avatar_url: avatar }),
          })
        : notFound();
    }
    if (first === "media" && second === "download" && parts.length === 4)
      return this.media.download(third, fourth);
    if (first === "room_keys") {
      if (second === "version" && parts.length <= 3) return user.backup.version(third);
      if (second === "keys" && parts.length <= 4)
        return user.backup.keys(query.get("version"), third, fourth);
    }
    if (first === "rooms") {
      const room = this.rooms.get(second);
      if (!room) return notFound();
      if (third === "relations" || third === "threads")
        return matrixError(403, "M_FORBIDDEN", "User " + userId + " not in room " + room.id);
      if (!room.hasMember(userId)) return forbidden();
      if (third === "joined_members" && parts.length === 3)
        return Response.json({ joined: room.joinedMembers() });
      if (third === "state" && parts.length <= 5) {
        if (fourth === undefined)
          return jsonStream(
            (function* () {
              yield "[";
              let comma = "";
              for (const event of room.state()) {
                yield comma + JSON.stringify(event);
                comma = ",";
              }
              yield "]";
            })(),
            this.syncWire,
          );
        const state = room.getState(fourth, fifth);
        return state ? Response.json(state.content) : notFound();
      }
      if (third === "event" && parts.length === 4) {
        const event = room.event(fourth);
        return event ? Response.json(this.withTransaction(device, event)) : notFound();
      }
      if (third === "context" && parts.length === 4) {
        const limit = Number(query.get("limit") ?? 10);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalidParameter();
        return room.context(fourth, limit, (event) => this.withTransaction(device, event));
      }
      if (third === "messages" && parts.length === 3) {
        const fromToken = query.get("from");
        const from = this.paginationCursor(device, fromToken);
        const to = this.paginationCursor(device, query.get("to"));
        const limit = Number(query.get("limit") ?? 10);
        if (from === null || to === null || !Number.isSafeInteger(limit) || limit < 1) {
          return invalidParameter();
        }
        return room.messages(
          query.get("dir"),
          from,
          to,
          limit,
          fromToken,
          query.get("to"),
          (event) => this.withTransaction(device, event),
        );
      }
    }
    return this.unrecognized();
  }

  private accountAddress(parts: string[]): { type: string; roomId?: string } | undefined {
    if (parts[0] !== "user") return undefined;
    if (parts[2] === "account_data" && parts.length === 4) return { type: parts[3] };
    if (parts[2] === "rooms" && parts[4] === "account_data" && parts.length === 6)
      return { roomId: parts[3], type: parts[5] };
  }

  private write(
    device: FakeDevice,
    method: string,
    parts: string[],
    body: JsonObject,
    query: URLSearchParams,
  ): Response {
    const { userId } = device.session;
    if (method === "POST") {
      switch (parts.join("/")) {
        case "logout":
          this.signOut(device.session);
          return Response.json({});
        case "keys/upload":
          return device.upload(body, this.nextPosition);
        case "keys/query":
          return this.queryKeys(userId, body);
        case "keys/claim":
          return this.claimKeys(body);
        case "keys/device_signing/upload":
          return this.crossSigning.upload(userId, body);
        case "keys/signatures/upload":
          return this.crossSigning.uploadSignatures(
            body,
            (user, id) => this.users.get(user)?.devices.get(id)?.deviceKeys,
          );
        case "pushers/set":
          return this.setPusher(userId, body);
      }
    }
    if (method === "PUT") {
      const [first, second, third, fourth, fifth] = parts;
      const address = this.accountAddress(parts);
      if (address) {
        if (second !== userId) return forbidden();
        if (address.roomId === undefined) this.setAccountData(address.type, body, userId);
        else {
          if (!this.rooms.get(address.roomId)?.hasMember(userId)) return forbidden();
          this.setRoomAccountData(address.roomId, address.type, body, userId);
        }
        return Response.json({});
      }
      if (first === "room_keys" && second === "keys" && parts.length <= 4)
        return this.user(userId).backup.upload(body, query.get("version"), third, fourth);
      const transactionKey = JSON.stringify(parts);
      if (first === "sendToDevice" && parts.length === 3) {
        const last = device.transactions.get(transactionKey);
        if (last) return Response.json(last);
        const response = this.sendToDevice(userId, second, body);
        if (response.ok) device.transactions.set(transactionKey, {});
        return response;
      }
      if (first === "rooms" && third === "send" && parts.length === 5) {
        const last = device.transactions.get(transactionKey);
        if (last) return Response.json(last);
        return this.send(device, transactionKey, second, fourth, fifth, body);
      }
      if (first === "rooms" && third === "redact" && parts.length === 5) {
        const last = device.transactions.get(transactionKey);
        if (last) return Response.json(last);
        return this.redact(device, transactionKey, second, fourth, fifth, body);
      }
    }
    return this.unrecognized();
  }

  private sync(device: FakeDevice, query: URLSearchParams): Response {
    const { userId } = device.session;
    const since = query.get("since");
    const cursor = since === null ? undefined : device.cursors.get(since);
    if (since !== null && !cursor)
      return matrixError(400, "M_UNKNOWN_POS", "Unknown sync position.");
    if (Number(query.get("timeout") ?? 0) !== 0) return invalidParameter();

    let filter: JsonObject = {};
    try {
      const raw = query.get("filter");
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (!isObject(parsed)) return invalidParameter();
        filter = parsed;
      }
    } catch {
      return invalidParameter();
    }
    // Presenting a previously received cursor is the only acknowledgement.
    if (cursor) device.acknowledge(cursor.deliveredUntil);
    const incremental = cursor !== undefined && query.get("full_state") !== "true";
    const from = cursor?.position ?? 0;
    const until = this.position;
    const pending = device.pending.slice(0, TO_DEVICE_LIMIT);
    const lists = cursor ? this.deviceLists(userId, from) : { changed: [], left: [] };
    const user = this.user(userId);
    const accountData = [...user.accountData].flatMap(([type, { content, position }]) =>
      position > from && typeAllowed(type, object(filter.account_data)) ? [{ type, content }] : [],
    );
    const token = "sync-" + ++this.nextCursorId;
    device.cursors.set(token, {
      position: until,
      deliveredUntil: pending.at(-1)?.position ?? cursor?.deliveredUntil ?? 0,
    });
    const fields: JsonObject = {
      next_batch: token,
      ...(!this.syncWire.omitEmpty || pending.length
        ? { to_device: { events: pending.map(({ event }) => event) } }
        : {}),
      ...(!this.syncWire.omitEmpty || lists.changed.length || lists.left.length
        ? { device_lists: lists }
        : {}),
      device_one_time_keys_count: device.keyCounts(),
      device_unused_fallback_key_types: device.unusedFallbackTypes(),
      ...(!this.syncWire.omitEmpty || accountData.length
        ? { account_data: { events: accountData } }
        : {}),
    };
    return jsonStream(
      this.syncFields(
        fields,
        this.syncRooms(device, object(filter.room), incremental, from, until),
      ),
      this.syncWire,
    );
  }

  private *syncFields(fields: JsonObject, rooms: Iterable<string>): Generator<string> {
    yield "{";
    if (!this.syncWire.roomsFirst) yield JSON.stringify(fields).slice(1, -1) + ",";
    yield* rooms;
    if (this.syncWire.roomsFirst) yield "," + JSON.stringify(fields).slice(1, -1);
    yield "}";
  }

  private *syncRooms(
    device: FakeDevice,
    filter: JsonObject,
    incremental: boolean,
    from: number,
    until: number,
  ): Generator<string> {
    const { userId } = device.session;
    const user = this.user(userId);
    yield '"rooms":{';
    let bucketComma = "";
    for (const bucket of ["join", "leave", "invite", "knock"]) {
      let roomComma: string | undefined;
      for (const room of this.rooms.values()) {
        const membership = room.membershipAt(userId, until);
        if (membership !== bucket || !roomAllowed(room.id, filter)) continue;
        if (bucket === "leave" && (!incremental || filter.include_leave !== true)) continue;
        const moved = room.latestMembershipPosition(userId) > from;
        let fragment: JsonObject = {};
        if (bucket === "join" || bucket === "leave") {
          const delta = room.sync(
            from,
            until,
            object(filter.timeline),
            object(filter.state),
            !incremental || (bucket === "join" && moved),
          );
          const tags = [...(user.roomAccountData.get(room.id) ?? [])].flatMap(
            ([type, { content, position }]) =>
              position > from && position <= until && typeAllowed(type, object(filter.account_data))
                ? [{ type, content }]
                : [],
          );
          if (
            incremental &&
            !moved &&
            !delta.timeline.limited &&
            !delta.timeline.events.length &&
            !delta.state.events.length &&
            !tags.length
          )
            continue;
          const timeline = delta.timeline;
          if (!this.syncWire.omitEmpty || timeline.events.length || timeline.limited) {
            fragment.timeline = {
              ...timeline,
              events: timeline.events.map((event) => this.withTransaction(device, event)),
            } as unknown as JsonObject;
          }
          if (!this.syncWire.omitEmpty || delta.state.events.length)
            fragment.state = delta.state as unknown as JsonObject;
          if (tags.length) fragment.account_data = { events: tags };
          if (room.summary) fragment.summary = room.summary;
        } else if (incremental && !moved) continue;
        if (roomComma === undefined) {
          yield bucketComma + JSON.stringify(bucket) + ":{";
          bucketComma = ",";
        }
        yield (roomComma ?? "") + JSON.stringify(room.id) + ":" + JSON.stringify(fragment);
        roomComma = ",";
      }
      if (roomComma !== undefined) yield "}";
    }
    yield "}";
  }

  private deviceLists(userId: string, since: number): { changed: string[]; left: string[] } {
    const changed: string[] = [];
    const left: string[] = [];
    const joined = this.joinedRooms(userId);
    for (const [id, user] of this.users) {
      const isShared = id === userId || joined.some((room) => room.hasMember(id));
      const wasShared =
        id === userId ||
        [...this.rooms.values()].some(
          (room) =>
            room.membershipAt(userId, since) === "join" && room.membershipAt(id, since) === "join",
        );
      if (wasShared && !isShared) left.push(id);
      if (
        isShared &&
        (!wasShared || [...user.devices.values()].some((device) => device.keyChangedAt > since))
      )
        changed.push(id);
    }
    return { changed, left };
  }

  private queryKeys(requester: string, body: JsonObject): Response {
    if (!isObject(body.device_keys)) return invalidParameter();
    const deviceKeys = Object.entries(body.device_keys).map(([userId, ids]) => {
      const devices = [...(this.users.get(userId)?.devices ?? [])].flatMap(([id, device]) =>
        device.deviceKeys &&
        !device.signedOut &&
        Array.isArray(ids) &&
        (!ids.length || ids.includes(id))
          ? [[id, device.deviceKeys]]
          : [],
      );
      return [userId, Object.fromEntries(devices)] as const;
    });
    return Response.json({
      ...this.crossSigning.query(requester, Object.keys(body.device_keys)),
      device_keys: Object.fromEntries(deviceKeys),
      failures: {},
    });
  }

  private claimKeys(body: JsonObject): Response {
    if (!isObject(body.one_time_keys)) return invalidParameter();
    const claims = Object.entries(body.one_time_keys).flatMap(([userId, request]) => {
      const user = this.users.get(userId);
      if (!user) return [];
      const found = Object.entries(object(request)).flatMap(([id, algorithm]) => {
        const device = user.devices.get(id);
        const key =
          device && !device.signedOut && typeof algorithm === "string"
            ? device.claim(algorithm)
            : undefined;
        return key ? [[id, key]] : [];
      });
      return found.length ? [[userId, Object.fromEntries(found)]] : [];
    });
    return Response.json({ one_time_keys: Object.fromEntries(claims), failures: {} });
  }

  private sendToDevice(sender: string, type: string, body: JsonObject): Response {
    if (!isObject(body.messages)) return invalidParameter();
    for (const [id, destinations] of Object.entries(body.messages)) {
      const user = this.users.get(id);
      for (const [deviceId, content] of Object.entries(object(destinations))) {
        if (!isObject(content)) continue;
        const recipients =
          deviceId === "*" ? [...(user?.devices.values() ?? [])] : [user?.devices.get(deviceId)];
        for (const device of recipients) {
          if (!device || device.signedOut) continue;
          this.queueToDevice({ type, sender, content }, id, device.session.deviceId);
        }
      }
    }
    return Response.json({});
  }

  private withTransaction(device: FakeDevice, event: MatrixEvent): MatrixEvent {
    const transactionId = this.transactionIds
      .get(device)
      ?.get(JSON.stringify([event.room_id, event.event_id]));
    return transactionId === undefined
      ? event
      : { ...event, unsigned: { ...event.unsigned, transaction_id: transactionId } };
  }

  private recordTransaction(
    device: FakeDevice,
    key: string,
    roomId: string,
    eventId: string,
    transactionId: string,
  ): void {
    device.transactions.set(key, { event_id: eventId });
    this.transactionIds.get(device)?.set(JSON.stringify([roomId, eventId]), transactionId);
  }

  private send(
    device: FakeDevice,
    transactionKey: string,
    roomId: string,
    type: string,
    transactionId: string,
    body: JsonObject,
  ): Response {
    const room = this.rooms.get(roomId);
    if (!room) return notFound();
    const { userId: sender, deviceId } = device.session;
    if (!room.hasMember(sender)) return forbidden();
    const event = room.inject({
      type,
      sender,
      content: body,
      unsigned: { "com.beeper.hs.order": this.position + 1 },
    });
    const eventId = event.event_id;
    this.recordTransaction(device, transactionKey, roomId, eventId, transactionId);
    this.recordedSends.push({
      roomId,
      type,
      transactionId,
      eventId,
      sender,
      deviceId,
      content: structuredClone(body),
    });
    if (room.sendStatus) room.pushStatus(eventId, room.sendStatus);
    return Response.json({ event_id: eventId });
  }

  private redact(
    device: FakeDevice,
    transactionKey: string,
    roomId: string,
    targetId: string,
    transactionId: string,
    body: JsonObject,
  ): Response {
    const room = this.rooms.get(roomId);
    const sender = device.session.userId;
    if (!room) return notFound();
    if (!room.hasMember(sender)) return forbidden();
    const reason = body.reason;
    if (reason !== undefined && typeof reason !== "string") return invalidParameter();
    const result = room.redact(targetId, sender, reason);
    if (result instanceof Response) return result;
    const eventId = result.event_id;
    this.recordTransaction(device, transactionKey, roomId, eventId, transactionId);
    this.recordedRedactions.push({ roomId, targetId, transactionId, sender, reason, eventId });
    return Response.json(result);
  }

  private setPusher(userId: string, body: JsonObject): Response {
    const { app_id, pushkey, kind } = body;
    if (typeof app_id !== "string" || typeof pushkey !== "string") return invalidParameter();
    const pushers = this.user(userId).pushers;
    const key = keyForPusher(app_id, pushkey);
    if (kind === null) {
      pushers.delete(key);
      return Response.json({});
    }
    const { app_display_name, device_display_name, lang, data, profile_tag } = body;
    if (
      kind !== "http" ||
      !isObject(data) ||
      typeof data.url !== "string" ||
      typeof app_display_name !== "string" ||
      typeof device_display_name !== "string" ||
      typeof lang !== "string"
    ) {
      return invalidParameter();
    }
    if (body.append !== true) {
      for (const [id, user] of this.users) {
        if (id !== userId) user.pushers.delete(key);
      }
    }
    pushers.set(key, {
      app_id,
      pushkey,
      kind,
      app_display_name,
      device_display_name,
      lang,
      data: data as MatrixPusher["data"],
      profile_tag: typeof profile_tag === "string" ? profile_tag : undefined,
    });
    return Response.json({});
  }

  private takeFault(request: Request, phase: "before" | "after"): FakeFault | undefined {
    const index = this.faults.findIndex(
      (entry) => entry.phase === phase && matchesRequest(entry.matcher, request),
    );
    if (index < 0) return undefined;
    const entry = this.faults[index];
    if (--entry.remaining === 0) this.faults.splice(index, 1);
    return entry.fault;
  }

  private fail(request: Request, fault: FakeFault): Response | Promise<Response> {
    switch (fault.kind) {
      case "rate_limit":
        return Response.json(
          {
            errcode: "M_LIMIT_EXCEEDED",
            error: "Too many requests.",
            retry_after_ms: fault.retryAfterMs,
          },
          { status: 429 },
        );
      case "reply":
        return fault.response();
      case "server_error":
        return matrixError(500, "M_UNKNOWN", "Injected server error.");
      case "drop":
        throw new TypeError("Injected connection drop.");
      case "hang":
        return new Promise((_, reject) => {
          request.signal.throwIfAborted();
          request.signal.addEventListener("abort", () => reject(request.signal.reason), {
            once: true,
          });
        });
      default:
        throw new Error("Streaming faults require a response.");
    }
  }

  private paginationCursor(device: FakeDevice, token: string | null): number | undefined | null {
    if (token === null) return undefined;
    const syncCursor = device.cursors.get(token);
    if (syncCursor) return syncCursor.position + 1;
    const position = /^page-(\d+)$/.exec(token)?.[1];
    return position === undefined || !Number.isSafeInteger(Number(position))
      ? null
      : Number(position);
  }

  private joinedRooms(userId: string): FakeRoom[] {
    return [...this.rooms.values()].filter((room) => room.hasMember(userId));
  }

  private room(id: string): FakeRoom {
    const room = this.rooms.get(id);
    if (!room) throw new Error("Fake Matrix room does not exist.");
    return room;
  }

  private user(id: string): UserData {
    const user = this.users.get(id);
    if (!user) throw new Error("Fake Matrix user does not exist.");
    return user;
  }

  private nextPosition = (): number => ++this.position;

  private unrecognized(): Response {
    return matrixError(404, "M_UNRECOGNIZED", "Unsupported fake Matrix endpoint.");
  }
}

export function createFakeHomeserver(options?: FakeHomeserverOptions): FakeHomeserver {
  return new FakeHomeserver(options);
}
