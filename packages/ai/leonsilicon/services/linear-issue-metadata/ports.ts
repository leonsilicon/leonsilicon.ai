import type {
  InboxService,
  JsonObject,
  MetadataWrite,
  ToolInput,
  ToolOutput,
  ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export type MetadataDirectory = Pick<InboxService, "mode" | "journalHead"> & {
  callInbox(
    name: "list_conversations",
    input: ToolInput["list_conversations"],
  ): Promise<ToolResult<ToolOutput["list_conversations"]>>;
};

export type MetadataTarget =
  | Pick<Extract<MetadataWrite, { roomId: string }>, "type" | "roomId">
  | Pick<Extract<MetadataWrite, { roomId?: never }>, "type" | "roomId">;

export interface MetadataFence {
  expectedGeneration: number;
  expectedDirectoryRevision: number;
}

export type MetadataRead =
  | { state: "found"; record: JsonObject }
  | { state: "missing" }
  | { state: "unavailable" };

export type MetadataWriteOutcome = "verified" | "not_attempted" | "unknown";

/** Private, purpose-scoped account writer. Calls have finite deadlines. */
export interface MetadataAccount {
  readMetadata(input: MetadataTarget & { expectedGeneration: number }): Promise<MetadataRead>;
  /** Check the live consumer gate, generation and directory revision at the account's PUT boundary. */
  publishMetadataChecked(input: MetadataWrite & MetadataFence): Promise<MetadataWriteOutcome>;
}
