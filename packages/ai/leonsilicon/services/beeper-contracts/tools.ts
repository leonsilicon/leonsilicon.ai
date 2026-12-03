import type { JsonObject, JsonValue } from "#json";

export interface ToolError {
  code: string;
  message: string;
  data?: JsonValue;
}

export type ToolResult<T> = { ok: true; value: T } | { ok: false; error: ToolError };
type NoArgs = Record<string, never>;
interface RoomInput {
  room_id: string;
}
interface EventInput extends RoomInput {
  event_id: string;
}
interface SendInput extends RoomInput {
  idempotency_key?: string;
}

export interface InboxToolInput {
  list_conversations: {
    query?: string;
    network?: string;
    direct_only?: boolean;
    limit?: number;
    offset?: number;
    refresh?: boolean;
  };
  get_conversation: RoomInput;
  list_messages: RoomInput & {
    limit?: number;
    cursor?: string;
    direction?: "backward" | "forward";
  };
  get_message: EventInput;
  download_attachment: EventInput & { attachment_index?: number };
  send_message: SendInput & {
    text: string;
    reply_to?: string;
    slack_channel?: string;
    slack_thread_ts?: string;
  };
  send_file: SendFileInput;
  send_reaction: EventInput & SendInput & { key: string };
  inbox_status: NoArgs;
}

export interface SendFileInput extends SendInput {
  upload_id: string;
  filename?: string;
  content_type?: string;
  caption?: string;
  send_as?: "auto" | "file";
}

export type InboxTool = keyof InboxToolInput;
export type ToolInput = InboxToolInput;

export interface AttachmentRef {
  index: number;
  kind: string;
  filename: string | null;
  content_type: string | null;
  size: number | null;
  encrypted: boolean;
  mxc: string | null;
}

export interface FormattedMessage {
  event_id: string;
  room_id: string;
  sender: string;
  is_me: boolean;
  timestamp: string | null;
  ts: number | null;
  type: string;
  text: string;
  edited: boolean;
  encrypted: boolean;
  attachments: AttachmentRef[];
  sender_name?: string;
  text_truncated?: boolean;
  html?: string;
  reply_to?: string;
  thread_root?: string;
  reactions?: { key: string; count: number; senders: string[] }[];
}

export interface OmittedEvent {
  event_id: string;
  type: string;
  sender: string | null;
  timestamp: string | null;
  reason: string;
  error?: string;
}

export interface Conversation {
  room_id: string;
  name: string | null;
  network: string;
  network_display_name: string | null;
  bridge: {
    protocol_id: string | null;
    bridge_bot: string | null;
    channel_name: string | null;
    channel_id: string | null;
    network_id: string | null;
    account: string | null;
    room_type: string | null;
  } | null;
  is_direct: boolean;
  member_count: number | null;
  encrypted: boolean;
  last_activity: string | null;
  direct_user_id?: string;
  is_muted?: boolean;
  participants?: string[];
  tags?: string[];
}

export interface SendReceipt {
  status: "sent";
  room_id: string;
  event_id: string;
  txn_id: string;
  deduplicated: boolean;
  bridge_status: { status: string; reason?: string; message?: string; note?: string };
}

export interface MessageSendReceipt extends SendReceipt {
  encrypted_room: boolean;
  readback:
    | { found: false; error: string }
    | {
        found: boolean;
        decrypted: boolean;
        sent_encrypted: boolean;
        encryption_as_expected: boolean;
        sender_is_me: boolean;
      };
  note?: string;
  resent_after_unknown?: boolean;
}

export interface MediaInfo {
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
}

export interface DownloadReceipt extends MediaInfo, EventInput {
  warnings?: string[];
  download_id: string;
  download_grant: string;
  grant_expires_at: number;
  encrypted: boolean;
  mxc: string | null;
  sender: string;
  timestamp: string | null;
  note: string;
}

export interface InboxToolOutput {
  list_conversations: {
    conversations: Conversation[];
    total: number;
    offset: number;
    next_offset: number | null;
    directory_refreshed_at: string | null;
    note: string;
  };
  get_conversation: Conversation;
  list_messages: {
    conversation: { room_id: string; name: string | null; network: string | null };
    messages: FormattedMessage[];
    order: "oldest first";
    next_cursor: string | null;
    direction: "backward" | "forward";
    complete: boolean;
    undecryptable: OmittedEvent[];
    raw_event_count: number;
    omitted: {
      thread_replies: OmittedEvent[];
      other_events: OmittedEvent[];
      other_count: number;
      edits_merged: number;
      reactions: number;
      redacted: number;
      state_events: number;
    };
    decryption_note?: string;
  };
  get_message:
    | (FormattedMessage & { decrypted: true; raw_type: string | null })
    | (EventInput & {
        type: string;
        sender: string | null;
        timestamp: string | null;
        decrypted: boolean;
        error?: string;
        note?: string;
        content?: JsonObject;
      });
  download_attachment: DownloadReceipt;
  send_message: MessageSendReceipt & {
    text_matches: boolean | null;
    reply_to?: string;
    reply_linked?: boolean | null;
    slack_identifier?: string;
    codex_session_title?: string;
  };
  send_file: MessageSendReceipt & {
    file: MediaInfo & { upload_id: string };
    sent_attachment: AttachmentRef | null;
    round_trip?: { bytes: number; sha256_matches: boolean } | { error: string };
  };
  send_reaction: SendReceipt & { reacted_to: string; key: string };
  inbox_status: InboxStatus;
}

export interface InboxStatus {
  service: "beeper-inbox";
  version: string;
  state: "off" | "shadow" | "starting" | "needs_login" | "ready" | "error" | "stopped";
  healthy: boolean;
  started_at: string;
  booted_at: string | null;
  account: JsonObject | null;
  crypto: JsonObject | null;
  sync: JsonObject;
  journal: JsonObject | null;
  directory: JsonObject | null;
  recent_sends: JsonObject[];
  decryption_errors_seen: number;
  limits: { max_download_bytes: number; max_upload_bytes: number; max_page: number };
  not_supported: string[];
  state_error?: string;
  extensions?: JsonObject;
}

export type ToolOutput = InboxToolOutput;
interface GrokThreadInput {
  slack_channel: string;
  slack_thread_ts: string;
}
export interface GrokToolInput {
  grok_bots: NoArgs;
  grok_bot_send: GrokThreadInput & {
    bot: string;
    text: string;
    wait_seconds?: number;
    urgent?: boolean;
    needs_bot_because?: string;
    leon_approved_more?: string;
  };
  grok_bot_read: { bot: string; after?: string; limit?: number };
  grok_task_complete: GrokThreadInput;
}
export type GrokTool = keyof GrokToolInput;

export interface GrokMessage {
  from: string;
  text: string;
  timestamp: string;
  sortKey: string;
  type?: string;
}

interface GrokSendBase {
  ok: true;
  bot: string;
  slack_identifier: string;
  task_bot: string;
  redirected_from?: string;
  cursor: string | null;
  note: string;
}

export interface GrokToolOutput {
  grok_bots: {
    ok: true;
    bots: { name: string; chatID: string; lastActivity: string | null; queued?: number }[];
  };
  grok_bot_send: GrokSendBase &
    (
      | { queued: true; position: number; reason: string }
      | {
          sent: { messageID: string; sentAs: "Leon"; label: string | null };
          launch_accepted?: true;
          task_bot_verified?: boolean;
          replies: GrokMessage[];
          budget: { used: number; limit: number };
        }
    );
  grok_bot_read: {
    ok: true;
    bot: string;
    messages: GrokMessage[];
    cursor: string | null;
    queued?: { preview: string; ageSeconds: number | null }[];
    queuedNote?: string;
  };
  grok_task_complete: { ok: true } & (
    | { already_closed: true }
    | { deleted: string }
    | { deleted: false; task_bot: string; kept: string; note: string }
  );
}

/** Private authentication scope supplied by the HTTP gateway. */
export interface InboxCallOptions {
  mediaCapability?: string;
  idempotencyKey?: string;
}

export interface CallOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}
