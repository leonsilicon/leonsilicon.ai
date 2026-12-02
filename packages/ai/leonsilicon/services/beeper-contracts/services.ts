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
export interface GrokSender {
  sendGrok(input: { roomId: string; text: string; idempotencyKey: string }): Promise<SendReceipt>;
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

export interface MetadataPublisher {
  publishMetadata(input: MetadataWrite): Promise<void>;
}

export interface JournalWakeSink {
  journalChanged(wake: JournalWake): Promise<"accepted" | "disabled" | "superseded">;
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

export type CodexRoute =
  | { state: "pending"; routeId: string }
  | { state: "ready"; routeId: string; receipt: SendReceipt };

export interface CodexRouter extends SlackThreadWakeSink {
  reserveRoute(input: CodexRouteRequest): Promise<ToolResult<CodexRoute>>;
  recordInitialReceipt(
    input: CodexRouteRequest,
    receipt: SendReceipt,
  ): Promise<ToolResult<CodexRoute>>;
}
