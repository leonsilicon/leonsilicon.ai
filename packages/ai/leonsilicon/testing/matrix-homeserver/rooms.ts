import type { MatrixEvent } from "@-/ai.leonsilicon.services.beeper-matrix";
import { powerLevelsFromState, userPowerLevel } from "#power-levels";
import { forbidden, invalidParameter, notFound, type JsonObject } from "#protocol";

export type FakeBridgeStatus = "SUCCESS" | "FAIL_PERMANENT" | "FAIL_RETRIABLE";

export interface FakeRoomOptions {
  name?: string;
  creator?: string;
  members?: readonly string[];
  powerLevels?: JsonObject;
  features?: JsonObject;
  bridge?: JsonObject;
  bridgeStateKey?: string;
  bridgeBot?: string;
  isSpace?: boolean;
  encrypted?: boolean;
  roomVersion?: string;
  historyVisibility?: string;
  summary?: JsonObject;
  redactionStatus?: FakeBridgeStatus;
  sendStatus?: FakeBridgeStatus;
}

export interface FakeTimelineInput {
  type: string;
  sender: string;
  content: JsonObject;
  event_id?: string;
  origin_server_ts?: number;
  state_key?: string;
  unsigned?: JsonObject;
  redacts?: string;
}

export interface FakeRedaction {
  roomId: string;
  targetId: string;
  transactionId: string;
  eventId: string;
  sender: string;
  reason?: string;
}

interface StoredEvent {
  position: number;
  event: MatrixEvent;
}

function stateKey(event: Pick<MatrixEvent, "type" | "state_key">): string {
  return JSON.stringify([event.type, event.state_key]);
}

function allState(events: readonly StoredEvent[]): MatrixEvent[] {
  const state = new Map<string, MatrixEvent>();
  for (const { event } of events) {
    if (event.state_key !== undefined) state.set(stateKey(event), event);
  }
  return [...state.values()];
}

function matchesType(type: string, pattern: unknown): boolean {
  if (typeof pattern !== "string") return false;
  return pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
}

export function typeAllowed(type: string, filter: JsonObject): boolean {
  const { types, not_types } = filter;
  return (
    (!Array.isArray(types) ||
      types.length === 0 ||
      types.some((pattern) => matchesType(type, pattern))) &&
    (!Array.isArray(not_types) || !not_types.some((pattern) => matchesType(type, pattern)))
  );
}

function eventAllowed(event: MatrixEvent, filter: JsonObject): boolean {
  const { senders, not_senders } = filter;
  return (
    typeAllowed(event.type, filter) &&
    (!Array.isArray(senders) || senders.includes(event.sender)) &&
    (!Array.isArray(not_senders) || !not_senders.includes(event.sender))
  );
}

export class FakeRoom {
  readonly id: string;
  readonly roomVersion: number;
  readonly bridgeBot: string;
  readonly summary?: JsonObject;
  redactionStatus?: FakeBridgeStatus;
  sendStatus?: FakeBridgeStatus;
  private readonly nextPosition: () => number;
  private readonly events: StoredEvent[] = [];
  private readonly byId = new Map<string, StoredEvent>();
  private readonly currentState = new Map<string, MatrixEvent>();

  constructor(id: string, userId: string, options: FakeRoomOptions, nextPosition: () => number) {
    this.id = id;
    this.roomVersion = Number(options.roomVersion ?? "11");
    const bridgeBot = options.bridge?.bridgebot;
    this.bridgeBot =
      options.bridgeBot ?? (typeof bridgeBot === "string" ? bridgeBot : "@bridge:example.test");
    this.redactionStatus = options.redactionStatus;
    this.sendStatus = options.sendStatus ?? (options.bridge ? "SUCCESS" : undefined);
    this.summary = options.summary;
    this.nextPosition = nextPosition;
    const creator = options.creator ?? userId;
    const state = (type: string, content: JsonObject, key = "") =>
      this.inject({ type, sender: creator, state_key: key, content });
    state("m.room.create", {
      room_version: String(this.roomVersion),
      ...(this.roomVersion < 11 ? { creator } : {}),
      ...(options.isSpace ? { type: "m.space" } : {}),
    });
    for (const member of new Set([creator, userId, ...(options.members ?? [])])) {
      this.inject({
        type: "m.room.member",
        sender: member,
        state_key: member,
        content: { membership: "join" },
      });
    }
    if (options.name !== undefined) state("m.room.name", { name: options.name });
    if (options.powerLevels) state("m.room.power_levels", options.powerLevels);
    if (options.features) state("com.beeper.room_features", options.features);
    if (options.bridge) state("m.bridge", options.bridge, options.bridgeStateKey ?? "fake.bridge");
    if (options.historyVisibility)
      state("m.room.history_visibility", { history_visibility: options.historyVisibility });
    if (options.encrypted) state("m.room.encryption", { algorithm: "m.megolm.v1.aes-sha2" });
  }

  inject(input: FakeTimelineInput): MatrixEvent {
    const position = this.nextPosition();
    const event: MatrixEvent = {
      ...structuredClone(input),
      room_id: this.id,
      event_id: input.event_id ?? `$fake-${position}`,
      origin_server_ts: input.origin_server_ts ?? Date.now(),
    };
    if (this.byId.has(event.event_id)) throw new Error("Fake room already has that event ID.");
    const stored = { position, event };
    this.events.push(stored);
    this.byId.set(event.event_id, stored);
    if (event.state_key !== undefined) this.currentState.set(stateKey(event), event);
    return structuredClone(event);
  }

  getState(type: string, stateKeyValue = ""): MatrixEvent | undefined {
    return this.currentState.get(stateKey({ type, state_key: stateKeyValue }));
  }

  state(): MatrixEvent[] {
    return [...this.currentState.values()];
  }

  hasMember(userId: string): boolean {
    return this.getState("m.room.member", userId)?.content.membership === "join";
  }

  event(eventId: string): MatrixEvent | undefined {
    return this.byId.get(eventId)?.event;
  }

  membershipAt(userId: string, boundary = Infinity): unknown {
    if (boundary === Infinity) return this.getState("m.room.member", userId)?.content.membership;
    const last = this.events.findLast(
      ({ event, position }) =>
        position <= boundary && event.type === "m.room.member" && event.state_key === userId,
    );
    return last?.event.content.membership;
  }

  latestMembershipPosition(userId: string): number {
    return (
      this.events.findLast(
        ({ event }) => event.type === "m.room.member" && event.state_key === userId,
      )?.position ?? 0
    );
  }

  joinedMembers(): JsonObject {
    return Object.fromEntries(
      this.state().flatMap((event) =>
        event.type === "m.room.member" && event.content.membership === "join" && event.state_key
          ? [
              [
                event.state_key,
                {
                  display_name: event.content.displayname ?? null,
                  avatar_url: event.content.avatar_url ?? null,
                },
              ],
            ]
          : [],
      ),
    );
  }

  context(
    target: string,
    limit: number,
    withTransaction: (event: MatrixEvent) => MatrixEvent,
  ): Response {
    const index = this.events.findIndex(({ event }) => event.event_id === target);
    if (index < 0) return notFound();
    const before = this.events.slice(Math.max(0, index - limit), index);
    const after = this.events.slice(index + 1, index + 1 + limit);
    return Response.json({
      event: withTransaction(this.events[index].event),
      events_before: before.reverse().map(({ event }) => withTransaction(event)),
      events_after: after.map(({ event }) => withTransaction(event)),
      state: this.state(),
      ...(before.length && { start: "page-" + before.at(-1)?.position }),
      ...(after.length && { end: "page-" + ((after.at(-1)?.position ?? 0) + 1) }),
    });
  }

  sync(
    since: number,
    until: number,
    timelineFilter: JsonObject,
    stateFilter: JsonObject,
    fullState: boolean,
  ) {
    const limit = Number.isSafeInteger(timelineFilter.limit)
      ? Math.max(0, Number(timelineFilter.limit))
      : 20;
    const recent = this.events.filter(
      ({ position, event }) =>
        position > since && position <= until && eventAllowed(event, timelineFilter),
    );
    const limited = recent.length > limit;
    const timeline = recent.slice(recent.length - Math.min(recent.length, limit));
    const boundary = timeline[0]?.position ?? until + 1;
    const earlierState = allState(
      this.events.filter(({ position }) => position < boundary && (fullState || position > since)),
    );
    const state = earlierState.filter((event) => eventAllowed(event, stateFilter));
    return {
      timeline: {
        events: timeline.map(({ event }) => event),
        limited,
        prev_batch: timeline.length || limited ? `page-${boundary}` : undefined,
      },
      state: { events: state },
    };
  }

  messages(
    direction: string | null,
    from: number | undefined,
    to: number | undefined,
    limit: number,
    fromToken: string | null,
    toToken: string | null,
    withTransaction: (event: MatrixEvent) => MatrixEvent,
  ): Response {
    if (direction !== "b" && direction !== "f") return invalidParameter();
    const backwards = direction === "b";
    const start = from ?? (backwards ? (this.events.at(-1)?.position ?? 0) + 1 : 1);
    const stop = to ?? (backwards ? 0 : Infinity);
    const available = this.events.filter(({ position }) =>
      backwards ? position < start && position >= stop : position >= start && position < stop,
    );
    if (backwards) available.reverse();
    const chunk = available.slice(0, limit);
    const last = chunk.at(-1)?.position;
    return Response.json({
      chunk: chunk.map(({ event }) => withTransaction(event)),
      start: fromToken ?? `page-${start}`,
      end:
        last !== undefined && available.length > chunk.length
          ? `page-${backwards ? last : last + 1}`
          : backwards && toToken
            ? toToken
            : undefined,
    });
  }

  redact(targetId: string, sender: string, reason?: string): Response | { event_id: string } {
    const target = this.event(targetId);
    if (!target) return notFound();
    const levels = powerLevelsFromState(this.state());
    const user = userPowerLevel(levels, sender);
    if (user < levels.sendRedaction || (target.sender !== sender && user < levels.redact)) {
      return forbidden();
    }
    const redaction = this.inject({
      type: "m.room.redaction",
      sender,
      content: {
        ...(reason === undefined ? {} : { reason }),
        ...(this.roomVersion >= 11 ? { redacts: targetId } : {}),
      },
      ...(this.roomVersion < 11 ? { redacts: targetId } : {}),
    });
    if (!target.unsigned?.redacted_because) {
      // These are the fields retained for message and encrypted events.
      if (target.state_key === undefined) target.content = {};
      target.unsigned = { ...target.unsigned, redacted_because: redaction };
    }
    if (this.redactionStatus) this.pushStatus(redaction.event_id, this.redactionStatus);
    return { event_id: redaction.event_id };
  }

  pushStatus(eventId: string, status: FakeBridgeStatus): void {
    this.inject({
      type: "com.beeper.message_send_status",
      sender: this.bridgeBot,
      content: {
        status,
        "m.relates_to": { rel_type: "m.reference", event_id: eventId },
      },
    });
  }
}
