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
  generation: number;
  journalHead: JournalPosition;
  chunks: ImportChunk[];
}

export interface ImportStatus {
  id: string;
  received: number[];
  state: "staged" | "validated" | "promoted";
}

export interface InboxAdmin {
  status(): Promise<JsonObject>;
  handover(input: SessionHandover): Promise<DeviceStatus>;
  device(): Promise<JsonObject>;
  accountData(type: string): Promise<JsonObject>;
  backupVersion(): Promise<BackupVersion>;
  uploadSignatures(signatures: JsonObject): Promise<void>;
  installBackupKey(input: BackupKeyInstall): Promise<DeviceStatus>;
  mode(input: ModeChange): Promise<ModeChangeResult>;
  pusher(input: { enabled: boolean }): Promise<{ enabled: boolean }>;
  sweep(): Promise<JobReceipt>;
  refreshDirectory(): Promise<JobReceipt>;
  beginImport(input: ImportManifest): Promise<ImportStatus>;
  importChunk(
    id: string,
    index: number,
    request: ReadableStream<Uint8Array>,
  ): Promise<ImportStatus>;
  promoteImport(id: string, expectedGeneration: number): Promise<ImportStatus>;
  export(kind: ExportKind): Promise<ReadableStream<Uint8Array>>;
}

export interface UploadReceipt extends MediaInfo {
  upload_id: string;
  expires_at: number;
}
