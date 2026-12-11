export {
  createMatrixClient,
  type EventContext,
  type HistoryOptions,
  type JoinedMember,
  type MatrixClient,
} from "#client";
export { verifiedBridgeSender } from "#bridge";
export { assessGapPage, sameCursor, type GapPage, type GapRequest, type HistoryPage } from "#gap";
export {
  MatrixAbortError,
  MatrixError,
  MatrixTimeoutError,
  MatrixUnknownTokenError,
  type MatrixClientOptions,
} from "#http";
export { MatrixJsonError } from "#json-stream";
export { parseMxc, type MediaDownload, type MediaUpload } from "#media";
export { createPushKeyCheck, matrixNotify, NOTIFY_PATH, notifyResponse } from "#notify";
export {
  appendSyncCrypto,
  captureMatrixSync,
  matrixLimits,
  matrixSyncFilter,
  syncFilterVersion,
  type CompletedSync,
  type RoomBucket,
  type StageSyncRecord,
  type SyncMode,
  type SyncOptions,
  type SyncRecord,
  type SyncRoomSection,
} from "#sync";
export type {
  KeyBackupSession,
  KeyBackupVersion,
  MatrixEvent,
  MatrixPusher,
  SetHttpPusher,
} from "#wire";
