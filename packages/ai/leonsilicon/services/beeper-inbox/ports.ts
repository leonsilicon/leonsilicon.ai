import type {
  AccountMode,
  Conversation,
  CodexFollowUpRequest,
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
  sync?(): Promise<void>;
}

export type CodexFollowUp = CodexFollowUpRequest;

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
  conversation(roomId: string): Promise<Conversation | null>;
  senderNames(userIds: string[]): Promise<Record<string, string>>;
  /** Authenticated room-creator and bridge-state proof for reads only. */
  verifiedBridgeSender?(roomId: string): Promise<string | undefined>;
  /** A fresh authenticated bridge/route lookup immediately before a send. Unknown rooms return null. */
  sendRoom(roomId: string): Promise<{
    network: string;
    bridgeSender: string | null;
    isDirect: boolean;
    encrypted?: boolean;
    ownerSelfSigningKey?: string;
  } | null>;
  /** Synchronous, local to the account DO. Read current mode, user/device, purpose and revision. */
  writer(purpose: "inbox" | "grok" | "codex" | "linear"): InboxWriter;
  /** Invalidate on relevant sync device-list changes. */
  deviceRevision(roomId: string, joined: readonly string[]): number;
  /** Arm the account alarm at once and then at 1s cadence until the supplied deadline. */
  watchBridge(input: {
    roomId: string;
    eventId: string;
    bridgeSender: string;
    until: number;
    generation: number;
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

export type InboxCrypto = MatrixCryptoDevice;
export type InboxEncryptionRoom = RoomEncryptionContext;

export interface InboxMatrix extends MatrixTransport {
  event(roomId: string, eventId: string): Promise<JsonObject>;
  /** Optional Beeper stream proof for servers whose event-by-ID reads omit replacements. */
  eventsAfter?(roomId: string, eventId: string): Promise<unknown[]>;
  messages(input: {
    roomId: string;
    cursor: string;
    direction: "forward" | "backward";
    limit: number;
  }): Promise<{ events: unknown[]; cursor: string | null }>;
  joinedUsers(roomId: string): Promise<string[]>;
  encryption(roomId: string): Promise<RoomEncryptionContext | null>;
}
