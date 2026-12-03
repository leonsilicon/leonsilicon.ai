import type { JsonObject } from "#json";
import type { SlackThread } from "#services";

export interface SlackReply {
  ts: string;
  from: string;
  author: string;
  userId: string;
  text: string;
  files: string[];
}

export interface SlackThreadPage {
  channel: string;
  cursor: string;
  replies: SlackReply[];
  dedicated: boolean;
  archived: boolean;
}

export interface CodexSlackReply {
  ts: string;
  actor: string;
  principal: "owner" | "workspace_bot" | "participant";
  text: string;
  files: string[];
}

export interface CodexSlackPage {
  channel: string;
  cursor: string;
  dedicated: boolean;
  archived: boolean;
  more: boolean;
  replies: CodexSlackReply[];
}

export interface CodexSlackReader {
  /** With exactTs, verify just that reply and the current route root and channel. */
  thread(thread: SlackThread, after?: string, exactTs?: string): Promise<CodexSlackPage>;
}

export interface SlackMirrorPost {
  bot: string;
  eventId: string;
  text: string;
  retrySince?: string;
  slackTs?: string;
}

export interface SlackMarker {
  channel: string;
  threadTs?: string;
  key: string;
  since: string;
  appId?: string;
  writerId?: string;
  eventType?: "beeper_feed_delivery" | "grok_card_approval";
}

export interface SlackPuppet {
  thread(thread: SlackThread, after?: string): Promise<SlackThreadPage>;
  mirror(thread: SlackThread, post: SlackMirrorPost): Promise<{ ts: string }>;
  findMarker(
    marker: SlackMarker,
  ): Promise<{ ts: string } | { missing: true } | { uncertain: true }>;
}

export interface GrokRosterBot {
  id: string;
  name: string;
  created_at: string | null;
}
export interface GrokCardOption {
  id: string;
  label: string;
  style?: string;
}
export interface GrokCardField {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  multiline?: boolean;
  hint?: string;
  placeholder?: string;
  initial?: string;
  choices?: { value: string; label: string }[];
  multiple?: boolean;
}

export interface GrokCard {
  /** Opaque identity of the full provider target and option mapping on the scoped API. */
  actionVersion?: string;
  key: string;
  bot: string;
  type: string;
  title: string;
  state: string;
  lines?: string[];
  code?: string;
  options?: GrokCardOption[];
  fields?: GrokCardField[];
  input_label?: string;
  links?: { label: string; url: string }[];
  outcome?: string;
  unsupported?: string;
  asked_at?: number;
  expires_at?: number;
  slack?: { channel: string; thread_ts: string };
  onepassword?: JsonObject;
}

export interface ScopedGrokCardRead {
  track: string[];
  /** When present, read only this card's bot transcript. */
  exact?: string;
}

export interface ScopedGrokCardList {
  ok: true;
  cards: GrokCard[];
  gone: string[];
  /** Echo the exact key only when the scoped request was isolated to that bot. */
  exact?: string;
  /** Tracked keys for which the scoped read could not establish the current card. */
  unavailable?: string[];
  hot: boolean;
}

export interface ScopedGrokAnswer {
  key: string;
  option: string;
  expectedAction: string;
  /** Exact provider version displayed to the actor. */
  expectedVersion: string;
  interactionId: string;
  values?: Record<string, string>;
}

export interface GrokAdmin {
  list(): Promise<GrokRosterBot[]>;
  remove(id: string, expectedTaskName: string): Promise<void>;
  cards(
    track: string[],
  ): Promise<
    { ok: true; cards: GrokCard[]; gone: string[]; hot: boolean } | { ok: false; error: string }
  >;
  answer(input: {
    key: string;
    option: string;
    values?: Record<string, string>;
  }): Promise<
    { ok: true; done: boolean; outcome?: string; note?: string } | { ok: false; error: string }
  >;
  wakeSandbox(): Promise<{ runState: string }>;
}

export interface BrokerRelease {
  commit: string;
  upSha256: string;
  brokerSha256: string;
}
export interface BrokerHeartbeat {
  release: BrokerRelease;
  brokerHealthy: boolean;
  tailnet: "online" | "offline" | "unknown";
}
export interface BoxRepairRequest {
  id: string;
  requestedAt: number;
  callerProbe: "healthy" | "unreachable";
  detail?: string;
}
export interface BoxRepairStatus {
  repairAt: number | null;
  failures: number;
  result: "ok" | "sent" | "skipped" | "failed" | null;
  detail: string | null;
}
export interface BoxRepair {
  request(input: BoxRepairRequest): Promise<BoxRepairStatus>;
  status(): Promise<BoxRepairStatus>;
  heartbeat(input: BrokerHeartbeat): Promise<void>;
}

export type LinearIssueRecord = JsonObject & {
  channelId: string;
  identifier: string;
} & (
    | { statusType: string; statusName: string; deleted?: false }
    | { deleted: true; statusType?: never; statusName?: never }
  );

export interface LinearMetadataSnapshot {
  teamId: string;
  records: LinearIssueRecord[];
  projectAppearances: { channelId: string; color: string | null; icon: string | null }[];
  closedProjectChannelIds?: string[] | null;
}

/** Invoke after any waiting or screening, immediately before the irreversible request. */
export interface FreshPolicyCheck<Intent, Policy> {
  check(
    intent: Intent,
  ): Promise<{ allowed: true; policy: Policy } | { allowed: false; reason: string }>;
}

/** Apply at the journal boundary and before displaying raw history or forwarding a mirror. */
export function redactBoxEnrollment(text: string) {
  return text.replace(
    /gbb-enroll-v1\.[a-f0-9-]{36}\.[a-f0-9]{64}/g,
    "[Grok box enrollment redacted]",
  );
}
