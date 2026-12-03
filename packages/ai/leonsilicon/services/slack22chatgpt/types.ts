export type {
  CodexFollowUpRequest,
  CodexInbox,
  CodexSendReceipt,
  CodexSlackPage,
  CodexSlackReader,
  CodexSlackReply,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export type SqlValue = string | number | null;

/** Synchronous SQLite storage. All SQL values in the relay use these scalar types. */
export interface CodexSql {
  exec(statement: string, ...params: SqlValue[]): Record<string, SqlValue>[];
  transaction<T>(run: () => T): T;
}
