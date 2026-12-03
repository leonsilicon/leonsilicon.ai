import { isJsonObject, type JsonObject, type JsonValue } from "#json";

export interface MatrixIdentity {
  userId: string;
  deviceId: string;
}

export interface MatrixSession extends MatrixIdentity {
  homeserver: string;
  accessToken: string;
  displayName?: string;
  createdAt?: string;
}

export interface MatrixTransport {
  request(method: string, path: string, body?: JsonValue): Promise<unknown>;
}

/** Deliver and persist this device-wide data before acknowledging the sync slice. */
export interface SyncCryptoInput {
  toDevice: JsonObject[];
  deviceLists: { changed: string[]; left: string[] };
  oneTimeKeyCounts: Record<string, number>;
  unusedFallbackKeyTypes?: string[];
}

export interface RoomEncryptionContext {
  roomId: string;
  /** The authenticated bridge recipient when the room is bridged. */
  expectedBridgeUserId?: string;
  /** Pinned by proving the recovery-derived signature on this device at enrollment. */
  ownerSelfSigningKey?: string;
  joinedUsers: readonly string[];
  algorithm: "m.megolm.v1.aes-sha2";
  historyVisibility: "invited" | "joined" | "shared" | "world_readable";
  rotationPeriodMs?: number;
  rotationPeriodMessages?: number;
}

export interface OutboundMessage {
  room: RoomEncryptionContext;
  content: JsonObject;
  transport: MatrixTransport["request"];
  refreshRoom?: () => Promise<RoomEncryptionContext>;
}

export interface MatrixCryptoDevice {
  identity(): { ed25519: string; curve25519: string };
  receive(input: SyncCryptoInput): Promise<void>;
  flush(transport: MatrixTransport["request"]): Promise<void>;
  /** A bridge hint must be verified against authenticated state for this exact room. */
  decrypt(
    envelope: MatrixEnvelope<"m.room.encrypted">,
    verifiedBridgeSender?: string,
    /** Scoped key lookup to prove ownership when a backup lacks the original Olm provenance. */
    queryDeviceKeys?: MatrixTransport["request"],
  ): Promise<DecryptionResult>;
  restoreFromBackup(
    roomId: string,
    sessionId: string,
    fetchSession: (version: string) => Promise<unknown>,
  ): Promise<boolean>;
  encryptMessage(input: OutboundMessage): Promise<JsonObject>;
  /** Recheck the recipients and policy immediately before each event PUT. */
  assertOutboundCurrent(
    room: RoomEncryptionContext,
    sessionId: string,
    transport: MatrixTransport["request"],
    refreshRoom?: () => Promise<RoomEncryptionContext>,
  ): Promise<void>;
}

declare const scopedEnvelope: unique symbol;

/** An event from a checked Matrix response. Its type and sender are always from the outer event. */
export interface MatrixEnvelope<Type extends string = string> {
  readonly [scopedEnvelope]: true;
  readonly roomId: string;
  readonly eventId: string;
  readonly sender: string;
  readonly originServerTs: number;
  readonly outerType: Type;
  readonly content: JsonObject;
  readonly stateKey?: string;
  readonly redacts?: string;
  readonly unsigned?: JsonObject;
}

export type EventScope =
  | { source: "room_bucket"; roomId: string }
  | { source: "event_read"; roomId: string; eventId: string };

/** Call on decoded JSON, with scope derived from the request or sync bucket. */
export function checkMatrixEnvelope(wire: JsonObject, scope: EventScope): MatrixEnvelope | null {
  const {
    room_id: roomId,
    event_id: eventId,
    sender,
    origin_server_ts: timestamp,
    type,
    content,
    state_key: stateKey,
    redacts,
    unsigned,
  } = wire;
  if (
    !scope.roomId.startsWith("!") ||
    (roomId !== undefined && roomId !== scope.roomId) ||
    (scope.source === "event_read" && (roomId !== scope.roomId || eventId !== scope.eventId)) ||
    typeof eventId !== "string" ||
    !eventId.startsWith("$") ||
    typeof sender !== "string" ||
    !sender.startsWith("@") ||
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    typeof type !== "string" ||
    !type ||
    !isJsonObject(content) ||
    (stateKey !== undefined && typeof stateKey !== "string")
  ) {
    return null;
  }
  // This is the only constructor for the scope brand. Symbols never cross the RPC wire.
  return {
    roomId: scope.roomId,
    eventId,
    sender,
    originServerTs: timestamp,
    outerType: type,
    content,
    ...(stateKey === undefined ? {} : { stateKey }),
    ...(typeof redacts === "string" ? { redacts } : {}),
    ...(isJsonObject(unsigned) ? { unsigned } : {}),
  } as MatrixEnvelope;
}

export function isEncryptedEnvelope(
  event: MatrixEnvelope,
): event is MatrixEnvelope<"m.room.encrypted"> {
  return event.outerType === "m.room.encrypted" && event.stateKey === undefined;
}

export interface DecryptedMessage {
  readonly envelope: MatrixEnvelope<"m.room.encrypted">;
  readonly messageType: "m.room.message";
  readonly body: JsonObject;
}

export type DecryptionResult =
  | { kind: "message"; message: DecryptedMessage }
  | { kind: "ignored"; reason: "unsupported_inner_type" }
  | { kind: "missing_key"; sessionId: string }
  | { kind: "retryable"; reason: "storage" | "transport" }
  | {
      kind: "invalid";
      reason: "room_mismatch" | "sender_mismatch" | "invalid_content" | "retention_expired";
      retrySenderProof?: true;
    };

/** Reject any sender mismatch left unresolved after the caller's cryptographic ownership checks. */
export function checkDecryptedMessage(
  envelope: MatrixEnvelope<"m.room.encrypted">,
  decoded: JsonObject,
  senderMismatch: boolean,
): DecryptionResult {
  if (decoded.room_id !== envelope.roomId) return { kind: "invalid", reason: "room_mismatch" };
  if (senderMismatch || (decoded.sender !== undefined && decoded.sender !== envelope.sender)) {
    return { kind: "invalid", reason: "sender_mismatch" };
  }
  if (decoded.type !== "m.room.message")
    return { kind: "ignored", reason: "unsupported_inner_type" };
  if (!isJsonObject(decoded.content)) return { kind: "invalid", reason: "invalid_content" };
  return {
    kind: "message",
    message: { envelope, messageType: "m.room.message", body: decoded.content },
  };
}

/** Call only after reading the target from Matrix. Its raw redaction evidence must match the event. */
export function hasConfirmedRedaction(redaction: MatrixEnvelope, target: MatrixEnvelope): boolean {
  const applied = target.unsigned?.redacted_because;
  const redacts = redaction.content.redacts ?? redaction.redacts;
  if (
    redaction.outerType !== "m.room.redaction" ||
    redaction.stateKey !== undefined ||
    redaction.roomId !== target.roomId ||
    redacts !== target.eventId ||
    !isJsonObject(applied)
  )
    return false;
  return (
    applied.type === "m.room.redaction" &&
    applied.event_id === redaction.eventId &&
    applied.sender === redaction.sender &&
    (applied.room_id === undefined || applied.room_id === target.roomId) &&
    (!isJsonObject(applied.content) ||
      applied.content.redacts === undefined ||
      applied.content.redacts === target.eventId) &&
    (applied.redacts === undefined || applied.redacts === target.eventId)
  );
}

export interface MatrixBridgeReceipt {
  eventId: string;
  status: string;
  reason?: string;
  message?: string;
  at: number;
}

export function bridgeReceipt(
  raw: MatrixEnvelope,
  trusted: { roomId: string; bridgeSender: string; sentEventId: string },
): MatrixBridgeReceipt | null {
  const relation = raw.content["m.relates_to"];
  const { status, reason, message } = raw.content;
  if (
    raw.outerType !== "com.beeper.message_send_status" ||
    raw.stateKey !== undefined ||
    raw.roomId !== trusted.roomId ||
    raw.sender !== trusted.bridgeSender ||
    !isJsonObject(relation) ||
    relation.event_id !== trusted.sentEventId ||
    typeof status !== "string" ||
    !status
  )
    return null;
  return {
    eventId: trusted.sentEventId,
    status,
    at: raw.originServerTs,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof message === "string" ? { message } : {}),
  };
}
