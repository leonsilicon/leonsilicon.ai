import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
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
  BEEPER_ATTACHMENTS?: R2Bucket;
  BEEPER_JOURNAL_WAKE?: { send(wake: JournalWake): Promise<void> };
  BEEPER_MATRIX_PUSH_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  BEEPER_TO_SLACK?: JournalWakeSink;
  SLACK22GROKBOT?: JournalWakeSink;
  GROK_CONTROLS?: {
    setEnabled(
      enabled: boolean,
      generation: number,
    ): Promise<{ unresolved: number; inFlight: number; processing: boolean }>;
    status(): Promise<unknown>;
    importLegacy(
      dataset: string,
      files: JsonObject,
      head: number,
      validateOnly?: boolean,
    ): Promise<LegacyImportResult>;
    abortLegacy(dataset: string): Promise<void>;
    exportLegacy(): Promise<JsonObject>;
  };
  FEED_CONTROLS?: {
    setEnabled(
      name: FeedName,
      enabled: boolean,
    ): Promise<{ unresolved: unknown[]; provisioning?: unknown[] }>;
    status(name: FeedName): Promise<unknown>;
    resolve(name: FeedName, eventId: string, ts: string | null): Promise<void>;
    importLegacy(
      name: FeedName,
      state: unknown,
      staged?: { head: number; floor: number; dataset: string },
    ): Promise<void>;
    checkLegacy(name: FeedName, state: unknown, head: number, floor: number): Promise<void>;
    abortLegacy(name: FeedName, dataset: string): Promise<void>;
    exportLegacy(name: FeedName): Promise<unknown>;
  };
  SLACK_PUPPET?: { fetch(request: Request): Promise<Response> };
  LINEAR_SNAPSHOT?: { fetch(request: Request): Promise<Response> };
  BEEPER_INBOX_ADMIN_TOKEN?: string;
  BEEPER_INBOX_MCP_TOKEN?: string;
  BEEPER_INBOX_AGENT_WRITES?: string;
  BEEPER_SHADOW_ONLY?: string;
  BEEPER_INBOX_BRIDGE_ROOMS?: string;
  BEEPER_GROK_RESERVATIONS_PER_HOUR?: string;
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
export const defaultMatrixOrigin = "https://matrix.beeper.com";
export const defaultAppId = "ai.leonsilicon.beeper-inbox";
