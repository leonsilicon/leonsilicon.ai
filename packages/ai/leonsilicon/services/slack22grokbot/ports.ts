import type {
  BoxRepair,
  Clock,
  GrokAdmin,
  GrokSender,
  GrokSendIntent,
  InboxService,
  JsonObject,
  LinearMetadataSnapshot,
  SlackPuppet,
  SlackThread,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export interface ApprovalRelay {
  /** Perform one bounded discovery, reconciliation and expiry pass. */
  tick(input: { activeUntil: number }): Promise<{ hot: boolean }>;
  /** Verify raw Slack signatures and handle short-lived values inside the HTTP request. */
  interactivity(request: Request): Promise<Response>;
}

export interface RelayBox extends BoxRepair {
  /** Owns the durable pre-send setup window. Replays of an operation return the same decision. */
  beforeSend(operationId: string): Promise<string>;
  reserveUpkeep?(operationId: string): Promise<string | null>;
  renderUpkeep?(reference: string): Promise<string | null>;
  /** Run due repair and verification work. Use the host's stable-key idle-parent capability. */
  tick(): Promise<{ nextAt: number | null }>;
}

export interface RepairHost {
  sendRepair(input: { idempotencyKey: string; text: string }): Promise<{ eventId: string }>;
}

export interface RelayPorts {
  inbox: InboxService;
  sender: GrokSender;
  reserveSend?(input: GrokSendIntent): Promise<void>;
  slack: SlackPuppet;
  roster: GrokAdmin;
  issues?: () => Promise<LinearMetadataSnapshot>;
  browserApprovals?: ReadonlySet<string>;
  retirementIssue?: (thread: SlackThread) => Promise<{ statusType: string } | null>;
  approvals?: ApprovalRelay;
  box?: RelayBox;
  clock: Clock;
  team: string;
  paperclipUserId?: string;
  enabled: boolean;
  report?: (reason: string, context?: JsonObject) => void;
}
