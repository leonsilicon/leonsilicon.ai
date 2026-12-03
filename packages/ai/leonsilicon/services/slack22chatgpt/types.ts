export type {
  CodexFollowUpRequest,
  CodexInbox,
  CodexSendReceipt,
  CodexSlackPage,
  CodexSlackReader,
  CodexSlackReply,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export type SqlValue = string | number | null;

export interface LegacyCodexRoute {
  team: string;
  channel: string;
  root: string;
  room: string;
  ready: 0 | 1;
}

export interface LegacyCodexReply extends Omit<LegacyCodexRoute, "room" | "ready"> {
  ts: string;
  text: string | null;
  due: number;
}

/** Synchronous SQLite storage. All SQL values in the relay use these scalar types. */
export interface CodexSql {
  exec(statement: string, ...params: SqlValue[]): Record<string, SqlValue>[];
  transaction<T>(run: () => T): T;
}
