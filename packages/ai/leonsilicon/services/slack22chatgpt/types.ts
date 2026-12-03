import type {
  CodexRouteRequest,
  SendReceipt,
  SlackThread,
  ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export interface CodexSlackReply {
  ts: string;
  actor: string;
  principal: "owner" | "workspace_bot" | "participant";
  text: string;
  files: string[];
}

export interface CodexSlackPage {
  channel: string;
  cursor: string;
  dedicated: boolean;
  archived: boolean;
  more: boolean;
  replies: CodexSlackReply[];
}

export interface CodexSlackReader {
  thread(thread: SlackThread, after?: string): Promise<CodexSlackPage>;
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
  /** Send the exact formatted text through the durable inbox ledger with the supplied key. */
  sendFollowUp(input: CodexFollowUpRequest): Promise<ToolResult<CodexSendReceipt>>;
}

export type SqlValue = string | number | null;

/** Synchronous SQLite storage. All SQL values in the relay use these scalar types. */
export interface CodexSql {
  exec(statement: string, ...params: SqlValue[]): Record<string, SqlValue>[];
  transaction<T>(run: () => T): T;
}
