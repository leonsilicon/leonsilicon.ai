import type {
  AccountMode,
  Conversation,
  CodexRouteRequest,
  InboxStatus,
  JsonObject,
  MatrixBridgeReceipt,
  MatrixCryptoDevice,
  MatrixIdentity,
  MatrixTransport,
  RoomEncryptionContext,
  ToolInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";

type SqlValue = string | number | ArrayBuffer | null;
export interface InboxDatabase {
  sql: {
    exec<Row extends Record<string, SqlValue>>(
      query: string,
      ...bindings: SqlValue[]
    ): Iterable<Row>;
  };
  transactionSync<T>(fn: () => T): T;
}

export interface CodexFollowUp extends CodexRouteRequest {
  text: string;
  generation: number;
}

export interface InboxWriter extends MatrixIdentity, AccountMode {
  verified: boolean;
  enabled: boolean;
  directoryRevision: number;
}

export interface InboxAccount {
  status(): Promise<InboxStatus>;
  searchConversations(
    input: Pick<ToolInput["list_conversations"], "network" | "query" | "direct_only"> & {
      offset: number;
      limit: number;
      refresh: boolean;
    },
  ): Promise<{ conversations: Conversation[]; total: number; refreshedAt: number | null }>;
  /** Reads may use a known room row or learn a missing one directly, without awaiting a sweep. */
  conversation(roomId: string): Promise<(Conversation & { direct_user_id?: string }) | null>;
  senderNames(userIds: string[]): Promise<Record<string, string>>;
  /** A fresh authenticated bridge/route lookup immediately before a send. Unknown rooms return null. */
  sendRoom(
    roomId: string,
  ): Promise<{ network: string; bridgeSender: string | null; isDirect: boolean } | null>;
  /** Synchronous, local to the account DO. Read current mode, user/device, purpose and revision. */
  writer(purpose: "inbox" | "grok" | "codex" | "linear"): InboxWriter;
  /** Invalidate on relevant sync device-list changes. */
  deviceRevision(roomId: string): number;
  /** Arm the account alarm at once and then at 1s cadence until the supplied deadline. */
  watchBridge(input: {
    roomId: string;
    eventId: string;
    bridgeSender: string;
    until: number;
  }): Promise<void>;
  /** A scoped observation. Optional request-bound wait releases the account's crypto/send executor. */
  bridgeStatus(input: {
    roomId: string;
    eventId: string;
    bridgeSender: string;
    until?: number;
  }): Promise<MatrixBridgeReceipt | null>;
  /** Schedule backup of outbound keys outside this call. Implements the account's durable retry policy. */
  backupOutbound(roomId: string): Promise<void>;
}

export interface InboxCrypto extends MatrixCryptoDevice {
  encryptMessage(input: {
    room: InboxEncryptionRoom;
    content: JsonObject;
    transport: MatrixTransport["request"];
    refreshRoom?: () => Promise<InboxEncryptionRoom>;
  }): Promise<JsonObject>;
  assertOutboundCurrent(
    room: InboxEncryptionRoom,
    sessionId: string,
    transport: MatrixTransport["request"],
    refreshRoom?: () => Promise<InboxEncryptionRoom>,
  ): Promise<void>;
}

export interface InboxEncryptionRoom extends RoomEncryptionContext {
  expectedBridgeUserId?: string;
}

export interface InboxMatrix extends MatrixTransport {
  event(roomId: string, eventId: string): Promise<JsonObject>;
  messages(input: {
    roomId: string;
    cursor: string;
    direction: "forward" | "backward";
    limit: number;
  }): Promise<{ events: unknown[]; cursor: string | null }>;
  joinedUsers(roomId: string): Promise<string[]>;
  encryption(roomId: string): Promise<RoomEncryptionContext | null>;
}
