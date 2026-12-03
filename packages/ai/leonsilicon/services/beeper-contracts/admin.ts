import type { JsonObject } from "#json";
import type { MatrixIdentity, MatrixSession } from "#matrix";
import type { AccountMode, FeedName, JournalPosition } from "#services";
import type { MediaInfo } from "#tools";

export type ConsumerName = FeedName | "slack22grokbot" | "slack22chatgpt" | "linear-issue-metadata";

export type DeviceStatus =
  | { state: "empty" }
  | { state: "pending"; identity: MatrixIdentity; stage: "keys" | "verification" }
  | { state: "verified"; identity: MatrixIdentity; verifiedAt: number; backupVersion: string }
  | { state: "signed_out"; identity: MatrixIdentity };

export interface SessionHandover {
  setupId: string;
  session: MatrixSession;
}

export interface BackupVersion {
  version: string;
  algorithm: string;
  publicKey: string;
}

export interface BackupKeyInstall {
  version: string;
  base64: string;
}

export interface ModeChange extends Pick<AccountMode, "mode"> {
  expectedGeneration: number;
  consumers?: Partial<Record<ConsumerName, boolean>>;
  rollbackFence?: true;
}

export interface ModeChangeResult extends AccountMode {
  fenced: boolean;
  ambiguousOperations: string[];
}

export interface JobReceipt {
  jobId: string;
  dueAt: number;
}

export type ExportKind = "journal" | "directory" | "sends" | "feed" | "grok" | "codex";

export interface ImportChunk {
  index: number;
  bytes: number;
  sha256: string;
}

export interface ImportManifest {
  version: 1;
  kind: ExportKind;
  datasetId: string;
  sourceDeviceId: string;
  /** The expected destination generation for a forward import. */
  generation: number;
  journalHead: JournalPosition;
  chunks: ImportChunk[];
}

export interface ImportStatus {
  id: string;
  received: number[];
  state: "staged" | "validated" | "promoted";
}

export type InboxAdminStatus = AccountMode & {
  device: DeviceStatus;
  pusherEnabled: boolean;
  lastSyncOk?: number;
  journalHead?: number;
  coveredSince?: number;
  pendingKeys?: number;
  directoryRevision?: number;
};

export interface InboxAdmin {
  status(): Promise<InboxAdminStatus>;
  /** Replaying the same setup ID and session returns the current readiness. */
  handover(input: SessionHandover): Promise<DeviceStatus>;
  /** Uploaded Matrix device_keys object. */
  device(): Promise<JsonObject>;
  /** Unwrapped account data for the allowed verification records. */
  accountData(type: string): Promise<JsonObject>;
  backupVersion(): Promise<BackupVersion>;
  uploadSignatures(signatures: JsonObject): Promise<void>;
  /** Report verified only after the signature and matching backup private key are confirmed. */
  installBackupKey(input: BackupKeyInstall): Promise<DeviceStatus>;
  mode(input: ModeChange): Promise<ModeChangeResult>;
  pusher(input: { enabled: boolean }): Promise<{ enabled: boolean }>;
  sweep(): Promise<JobReceipt>;
  refreshDirectory(): Promise<JobReceipt>;
  /** Idempotent per dataset and kind. Empty manifests validate immediately. */
  beginImport(input: ImportManifest): Promise<ImportStatus>;
  /** Verify the bounded NDJSON chunk and return all accepted indices. */
  importChunk(
    id: string,
    index: number,
    request: ReadableStream<Uint8Array>,
  ): Promise<ImportStatus>;
  /** Atomically commit the complete dataset while fenced. Replay returns the promoted receipt. */
  promoteImport(
    id: string,
    expectedGeneration: number,
    shadowFenceAt?: number,
  ): Promise<ImportStatus>;
  /** The journal chooses a frozen dataset. Subsequent kinds read it by ID. Manifest line precedes NDJSON. */
  export(kind: ExportKind, datasetId?: string): Promise<ReadableStream<Uint8Array>>;
}

/** A provider receipt or legacy shape needs operator reconciliation before activation. */
export class LegacyMigrationHold extends Error {}

export type LegacyImportResult = "imported" | "held";

export function importLegacyState(run: () => void): LegacyImportResult {
  try {
    run();
    return "imported";
  } catch (error) {
    if (error instanceof LegacyMigrationHold) return "held";
    throw error;
  }
}

export const inboxMediaHttp = {
  upload: "/media/uploads",
  downloadPrefix: "/media/downloads/",
  uploadFilenameHeader: "X-Beeper-Filename",
  downloadGrantHeader: "X-Beeper-Download-Grant",
} as const;

export interface UploadReceipt extends MediaInfo {
  upload_id: string;
  expires_at: number;
}
