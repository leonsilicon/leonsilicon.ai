import type { JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";

export interface MatrixEvent {
  type: string;
  event_id: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, unknown>;
  room_id?: string;
  state_key?: string;
  unsigned?: Record<string, unknown>;
  redacts?: string;
}

export interface MatrixPusher {
  app_id: string;
  pushkey: string;
  kind: string;
  app_display_name: string;
  device_display_name: string;
  lang: string;
  profile_tag?: string;
  data: JsonObject;
}

export interface SetHttpPusher extends Omit<MatrixPusher, "kind" | "data"> {
  data: JsonObject & { url: string };
}

export interface KeyBackupVersion {
  algorithm: string;
  auth_data: JsonObject;
  count: number;
  etag: string;
  version: string;
}

export interface KeyBackupSession {
  first_message_index: number;
  forwarded_count: number;
  is_verified: boolean;
  session_data: JsonObject;
}
