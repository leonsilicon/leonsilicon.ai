import type {
  InboxService,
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

export type {
  MetadataAccount,
  MetadataFence,
  MetadataRead,
  MetadataTarget,
  MetadataWriteOutcome,
} from "@-/ai.leonsilicon.services.beeper-contracts";
