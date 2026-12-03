import type { Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import type {
  FeedName,
  JournalWake,
  JournalWakeSink,
  JsonObject,
  LegacyImportResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { BeeperAccount, CodexRelay, LinearMetadata } from "#objects";

export interface Settings {
  ASSETS?: Assets;
  ACCOUNT: NamedObject<BeeperAccount>;
  CODEX: NamedObject<CodexRelay>;
  LINEAR: NamedObject<LinearMetadata>;
  BEEPER_ATTACHMENTS?: BeeperInboxBindings["BEEPER_ATTACHMENTS"];
  BEEPER_JOURNAL_WAKE?: { send(wake: JournalWake): Promise<void> };
  BEEPER_TO_SLACK?: JournalWakeSink;
  SLACK22GROKBOT?: JournalWakeSink;
  GROK_CONTROLS?: {
    setEnabled(
      enabled: boolean,
      generation: number,
    ): Promise<{ unresolved: number; inFlight: number; processing: boolean }>;
    status(): Promise<unknown>;
    importLegacy(dataset: string, files: JsonObject, head: number): Promise<LegacyImportResult>;
    exportLegacy(): Promise<JsonObject>;
  };
  FEED_CONTROLS?: {
    setEnabled(name: FeedName, enabled: boolean): Promise<{ unresolved: unknown[] }>;
    status(name: FeedName): Promise<unknown>;
    importLegacy(name: FeedName, state: unknown): Promise<void>;
    exportLegacy(name: FeedName): Promise<unknown>;
  };
  SLACK_PUPPET?: { fetch(request: Request): Promise<Response> };
  LINEAR_SNAPSHOT?: { fetch(request: Request): Promise<Response> };
  BEEPER_INBOX_ADMIN_TOKEN?: string;
  BEEPER_INBOX_MCP_TOKEN?: string;
  BEEPER_CODEX_ROUTE_TOKEN?: string;
  BEEPER_INBOX_PUSH_KEY?: string;
  BEEPER_INBOX_PUSH_KEY_PREVIOUS?: string;
  BEEPER_INBOX_SESSION_WRAP_KEY?: string;
  BEEPER_INBOX_PUBLIC_ORIGIN?: string;
  BEEPER_MATRIX_ORIGIN?: string;
  BEEPER_PUSH_APP_ID?: string;
  BEEPER_SWEEP_MS?: string;
  BEEPER_ACTIVE_SWEEP_MS?: string;
  BEEPER_POST_SEND_SWEEP_MS?: string;
  BEEPER_SLACK_TEAM_ID?: string;
  SLACK_PUPPET_CODEX_READ_TOKEN?: string;
  SLACK_AS_LEON_PUBLIC_ORIGIN?: string;
  LINEAR_ISSUE_METADATA_TOKEN?: string;
  SLACK22LINEAR_PUBLIC_ORIGIN?: string;
}

// The app objects expose asynchronous methods and JSON DTOs over workerd RPC.
// This preserves their signatures without recursively expanding JSON's index type.
interface NamedObject<T> {
  getByName(name: string): Pick<T, keyof T>;
}

export const accountObject = (env: Settings) => env.ACCOUNT.getByName("account");
export const codexObject = (env: Settings) => env.CODEX.getByName("relay");
export const linearObject = (env: Settings) => env.LINEAR.getByName("publisher");

export const modeOff = { mode: "off", generation: 0 } as const;
export const inboxPrincipal = "inbox-agent";
export const defaultMatrixOrigin = "https://matrix.beeper.com";
export const defaultAppId = "ai.leonsilicon.beeper-inbox";
