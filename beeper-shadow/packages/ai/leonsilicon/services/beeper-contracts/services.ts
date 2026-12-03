import type { JsonObject } from "#json";
import type {
  CallOptions,
  GrokTool,
  GrokToolInput,
  GrokToolOutput,
  InboxTool,
  SendReceipt,
  ToolInput,
  ToolOutput,
  ToolResult,
} from "#tools";
import type { MatrixWakeHint } from "#push";

export const feedNames = [
  "discord2slack",
  "instagram2slack",
  "linkedin2slack",
  "reddit2slack",
  "wechat2slack",
  "whatsapp2slack",
  "x2slack",
] as const;
export type FeedName = (typeof feedNames)[number];
export type JournalPosition = number;

export interface JournalEntry {
  seq: JournalPosition;
  rev: JournalPosition;
  roomId: string;
  eventId: string;
  sender: string;
  isMe: boolean;
  type: string;
  text: string;
  html: string | null;
  ts: number;
  receivedAt: number;
  edited: boolean;
  redacted: boolean;
  replyTo: string | null;
  attachments: number;
}

export interface JournalWake {
  version: 1;
  generation: number;
  head: JournalPosition;
  directoryRevision: number;
}

export interface JournalPage {
  entries: JournalEntry[];
  cursor: JournalPosition;
  head: JournalPosition;
  floor: JournalPosition;
  /** Highest pruned revision in the requested room, or zero if its history is intact. */
  roomFloor?: JournalPosition;
  /** All eligible entries through this revision were included by this page. */
  scannedThrough?: JournalPosition;
  coveredSince: number;
  more: boolean;
}

export interface RoomInfo {
  roomId: string;
  name: string | null;
  network: string;
  networkName: string | null;
  protocolId: string | null;
  networkId: string | null;
  isDirect: boolean;
  isMuted: boolean;
  channelId: string | null;
  roomType: string | null;
  bridgeBot: string | null;
  lastEventTs: number | null;
}

export interface Connection {
  protocolId: string | null;
  networkId: string | null;
  name: string | null;
  rooms: number;
}

export interface AccountMode {
  mode: "off" | "shadow" | "live";
  generation: number;
}

export interface InboxJournal {
  journalHead(): Promise<JournalWake>;
  changes(input: { after: JournalPosition; roomId?: string; limit?: number }): Promise<JournalPage>;
  latest(input: { roomId: string; limit: number; sinceMs?: number }): Promise<JournalEntry[]>;
  rooms(roomIds: string[]): Promise<RoomInfo[]>;
  connections(): Promise<Connection[]>;
  senderNames(userIds: string[]): Promise<Record<string, string>>;
}

export interface InboxService extends InboxJournal {
  callInbox<N extends InboxTool>(name: N, args: ToolInput[N]): Promise<ToolResult<ToolOutput[N]>>;
  requestSync(input: { reason: "grok" | "tool"; activeUntil?: number }): Promise<void>;
  mode(): Promise<AccountMode>;
}

export interface MatrixPushReceiver {
  wakeForPush(hint: MatrixWakeHint): Promise<void>;
}

/** Bind separately from InboxService. Public tool callers cannot acquire this capability. */
export interface GrokSendIntent {
  roomId: string;
  text: string;
  idempotencyKey: string;
  expectedGeneration: number;
}
export interface GrokSender {
  /** Read the exact ledger receipt without reserving or dispatching a Matrix write. */
  grokSendReceipt?(input: GrokSendIntent): Promise<SendReceipt | null>;
  sendGrok(input: GrokSendIntent): Promise<SendReceipt>;
}

export type MetadataType =
  | "ai.leonsilicon.linear.issue"
  | "ai.leonsilicon.linear.project"
  | "ai.leonsilicon.linear.project_visibility";

export type MetadataWrite =
  | {
      type: Exclude<MetadataType, "ai.leonsilicon.linear.project_visibility">;
      roomId: string;
      record: JsonObject;
    }
  | { type: "ai.leonsilicon.linear.project_visibility"; roomId?: never; record: JsonObject };

export type MetadataTarget =
  | Pick<Extract<MetadataWrite, { roomId: string }>, "type" | "roomId">
  | Pick<Extract<MetadataWrite, { roomId?: never }>, "type" | "roomId">;

export interface MetadataFence {
  expectedGeneration: number;
  expectedDirectoryRevision: number;
}

export type MetadataRead = (
  | { state: "found"; record: JsonObject }
  | { state: "missing" }
  | { state: "unavailable" }
) & { reservation?: "missing" | "present" };

export type MetadataWriteOutcome = "verified" | "not_attempted" | "unknown";

/** Private, purpose-scoped account writer. Calls have finite deadlines. */
export interface MetadataAccount {
  readMetadata(input: MetadataTarget & { expectedGeneration: number }): Promise<MetadataRead>;
  /** Drop only the exact matching reservation if no PUT has started and both fences still match. */
  abandonUnsentMetadata?(input: MetadataWrite & MetadataFence): Promise<boolean>;
  /** Resolve only the exact account reservation while fenced, after authoritative absence. */
  resolveAbsentMetadata?(input: MetadataWrite & { expectedGeneration: number }): Promise<boolean>;
  /** Check the live consumer gate, generation and directory revision at the account's PUT boundary. */
  publishMetadataChecked(input: MetadataWrite & MetadataFence): Promise<MetadataWriteOutcome>;
}

export interface MetadataPublisher {
  publishMetadata(input: MetadataWrite): Promise<void>;
}

export interface JournalWakeSink {
  journalChanged(wake: JournalWake): Promise<"accepted" | "disabled" | "superseded">;
}

/** Atomically observed at the named feed's dispatch boundary. Null covers any ineligible or unproven event. */
export type FeedDeliverySnapshot = {
  generation: number;
  room: RoomInfo;
  entry: JournalEntry;
} | null;

export interface FeedDeliveryRequest {
  roomId: string;
  eventId: string;
  revision: number;
}

export interface FeedDeliveryReader {
  /** Read the live named consumer gate, exact revision, room and coverage in one account turn. */
  feedDeliverySnapshot(feed: FeedName, input: FeedDeliveryRequest): Promise<FeedDeliverySnapshot>;
}

export interface SlackThread {
  team: string;
  channel: string;
  root: string;
}

export interface SlackThreadWake {
  eventId: string;
  thread: SlackThread;
  ts: string;
}

export interface SlackThreadWakeSink {
  canReceiveSlack?(): Promise<boolean>;
  slackThreadChanged(wake: SlackThreadWake): Promise<"accepted" | "disabled">;
}

export interface GrokService extends JournalWakeSink, SlackThreadWakeSink {
  status(): Promise<JsonObject>;
}

export interface GrokTools {
  callGrok<N extends GrokTool>(
    name: N,
    args: GrokToolInput[N],
    options?: CallOptions,
  ): Promise<ToolResult<GrokToolOutput[N]>>;
}

export interface CodexRouteRequest extends SlackThread {
  roomId: string;
  idempotencyKey: string;
}

export interface CodexSendReceipt extends SendReceipt {
  slack_identifier: string;
  codex_session_title?: string;
}

export interface CodexFollowUpRequest extends CodexRouteRequest {
  /** Full wire text, already formatted with the Go follow-up block. */
  text: string;
  /** The writer must atomically enforce this account generation at reservation. */
  generation: number;
}

/** A purpose-scoped authority supplied by the inbox assembly. */
export interface CodexInbox {
  /** Verify the user's current membership, Dot network and live-mode generation. */
  policy(roomId: string): Promise<{ allowed: boolean; generation: number }>;
  /** Resolve an initial intent from the durable inbox ledger, with trusted route provenance. */
  initialReceipt(input: CodexRouteRequest): Promise<CodexSendReceipt | null>;
  /** Read the exact follow-up ledger without starting or repeating a Matrix PUT.
   * Return absent only when there is no outstanding attempt or binding to the old payload. */
  followUpReceipt?(
    input: CodexFollowUpRequest,
  ): Promise<{ state: "absent" | "unresolved" } | { state: "sent"; receipt: CodexSendReceipt }>;
  /** Send the exact formatted text through the durable inbox ledger with the supplied key. */
  sendFollowUp(input: CodexFollowUpRequest): Promise<ToolResult<CodexSendReceipt>>;
}

export interface CodexRouteReceiptRequest extends CodexRouteRequest {
  receipt: SendReceipt;
}

export type CodexRoute =
  | { state: "pending"; routeId: string }
  | { state: "ready"; routeId: string; receipt: CodexSendReceipt };

export interface CodexRouter extends SlackThreadWakeSink {
  reserveRoute(input: CodexRouteRequest): Promise<ToolResult<CodexRoute>>;
  recordInitialReceipt(
    input: CodexRouteRequest,
    receipt: SendReceipt,
  ): Promise<ToolResult<CodexRoute>>;
}
