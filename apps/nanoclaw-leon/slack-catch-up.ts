/**
 * Slack messages the gateway never received.
 *
 * Slack sends an event again for a few minutes when nothing acknowledged it, and then drops it. A
 * connection can also lose events without closing. So the gateway reads each conversation's
 * history: once when it connects, and again every half hour. A message it has no record of is
 * handled as if it had just arrived when it is recent, and listed for the owner when it is old,
 * because an instruction that is hours old may no longer be wanted.
 */
import { cutWhole, type SlackApiResponse } from "#slack-client";
import { RESEND_WINDOW_SECONDS } from "#turn-failures";

export const CATCH_UP = {
  /** How often the history is read while the gateway runs. */
  everyMs: 30 * 60_000,
  /** How far back a read reaches, however long the gateway was away. */
  lookBackMs: 3 * 24 * 3_600_000,
  /** How much of the time already covered a read covers again. */
  overlapMs: 60_000,
  /** A missed message this recent is still acted on. An older one is only listed. */
  actWithinMs: RESEND_WINDOW_SECONDS * 1_000,
  /** Replies are looked for in threads started up to this long before the missed time. */
  threadLookBackMs: 24 * 3_600_000,
  /** The most missed messages one read hands to the agent. */
  maxActedFromPeople: 10,
  maxActedFromBots: 40,
  /** The most missed messages one notice names. */
  maxListed: 20,
  /** The most pages of 200 messages read from one conversation. */
  pagesPerConversation: 3,
  /** A time whose read could not finish a conversation is read again for this long at most. */
  holdMs: 6 * 3_600_000,
  /** The pause between two Slack calls: after a reconnect, and in the half-hourly read. */
  catchingUpPaceMs: 250,
  routinePaceMs: 1_500,
} as const;

/** What the notice about old missed messages opens with, after its emoji. */
export const MISSED_NOTICE_OPENING = "Slack messages I missed";

export type ChannelType = "im" | "mpim" | "group" | "channel";

export interface MissedMessage {
  channel: string;
  channelType: ChannelType;
  ts: string;
  /** The message as the Events API would have sent it. */
  event: Record<string, unknown>;
  /** Written by a person, not posted by a bot or an app. */
  fromPerson: boolean;
}

export interface MissedMessages {
  messages: MissedMessage[];
  conversations: number;
  /** Conversations whose history could not be read in full, with the reason. */
  incomplete: string[];
}

type Call = (method: string, params: Record<string, unknown>) => Promise<SlackApiResponse>;
type Pause = (ms: number) => Promise<void>;

/** A Slack timestamp in milliseconds. */
export const tsMs = (ts: unknown): number => Math.round(Number(ts) * 1000) || 0;

/**
 * The order two Slack timestamps were given in. Slack counts in microseconds, so two messages of
 * one millisecond still have an order, which `tsMs` cannot tell.
 */
export function compareTs(a: string, b: string): number {
  const [aSeconds = "", aRest = ""] = a.split(".");
  const [bSeconds = "", bRest = ""] = b.split(".");
  return (
    (Number(aSeconds) || 0) - (Number(bSeconds) || 0) ||
    (Number(aRest.padEnd(6, "0")) || 0) - (Number(bRest.padEnd(6, "0")) || 0)
  );
}

const slackTs = (ms: number): string => (ms / 1000).toFixed(6);

/** Why a conversation was not read in full, when reading it again would end the same way. */
const LASTING_REASONS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "thread_not_found",
  "missing_scope",
  "too many",
]);

/** Whether an entry of `incomplete` would repeat on another read, unlike a failure that passes. */
export const lasting = (entry: string): boolean =>
  LASTING_REASONS.has(entry.slice(entry.lastIndexOf(": ") + 2));

/** The subtypes the gateway handles. Joins, topic changes and the like are not messages to it. */
const HANDLED_SUBTYPES = new Set(["bot_message", "thread_broadcast", "file_share"]);

/** One Slack call, waiting out a rate limit a few times. */
async function patient(
  call: Call,
  pause: Pause,
  method: string,
  params: Record<string, unknown>,
): Promise<SlackApiResponse> {
  for (let attempt = 0; ; attempt++) {
    const res = await call(method, params);
    if (res.error !== "ratelimited" || attempt >= 4) return res;
    await pause(Math.min(60, Math.max(1, Number(res.retryAfter) || 5)) * 1000);
  }
}

function channelType(conversation: Record<string, unknown>): ChannelType {
  if (conversation.is_im) return "im";
  if (conversation.is_mpim) return "mpim";
  return conversation.is_private ? "group" : "channel";
}

const cursorOf = (res: SlackApiResponse): string => {
  const metadata = res.response_metadata as { next_cursor?: string } | undefined;
  return typeof metadata?.next_cursor === "string" ? metadata.next_cursor : "";
};

/**
 * Every message posted after `since` in the conversations the bot is in, oldest first. Throws when
 * the conversations cannot be listed, so the caller reads the same time again later.
 */
export async function findMissedMessages(opts: {
  call: Call;
  since: number;
  paceMs: number;
  pause: Pause;
  stopped?: () => boolean;
}): Promise<MissedMessages> {
  const { call, since, pause } = opts;
  const stopped = opts.stopped ?? (() => false);
  const conversations: Record<string, unknown>[] = [];
  for (let cursor = ""; ;) {
    const res = await patient(call, pause, "users.conversations", {
      types: "public_channel,private_channel,im,mpim",
      exclude_archived: true,
      limit: 200,
      ...(cursor && { cursor }),
    });
    if (!res.ok) throw new Error(`users.conversations failed (${res.error ?? "unknown"})`);
    for (const one of Array.isArray(res.channels) ? res.channels : []) {
      if (one && typeof (one as { id?: unknown }).id === "string") {
        conversations.push(one as Record<string, unknown>);
      }
    }
    cursor = cursorOf(res);
    if (!cursor) break;
  }

  const messages: MissedMessage[] = [];
  const incomplete: string[] = [];
  for (const conversation of conversations) {
    if (stopped()) throw new Error("stopped");
    const channel = String(conversation.id);
    const type = channelType(conversation);
    const found = new Map<string, Record<string, unknown>>();
    const threads: string[] = [];
    let cursor = "";
    for (let page = 0; page < CATCH_UP.pagesPerConversation; page++) {
      await pause(opts.paceMs);
      const res = await patient(call, pause, "conversations.history", {
        channel,
        oldest: slackTs(since - CATCH_UP.threadLookBackMs),
        limit: 200,
        ...(cursor && { cursor }),
      });
      if (!res.ok) {
        incomplete.push(`${channel}: ${res.error ?? "unknown"}`);
        break;
      }
      for (const raw of Array.isArray(res.messages) ? res.messages : []) {
        const message = raw as Record<string, unknown> | null;
        const ts = typeof message?.ts === "string" ? message.ts : "";
        if (!message || !ts) continue;
        if (tsMs(ts) > since) found.set(ts, message);
        if (message.thread_ts === ts && tsMs(message.latest_reply) > since) threads.push(ts);
      }
      cursor = res.has_more ? cursorOf(res) : "";
      if (!cursor) break;
      if (page === CATCH_UP.pagesPerConversation - 1) incomplete.push(`${channel}: too many`);
    }
    for (const root of threads) {
      if (stopped()) throw new Error("stopped");
      await pause(opts.paceMs);
      const res = await patient(call, pause, "conversations.replies", {
        channel,
        ts: root,
        oldest: slackTs(since),
        limit: 200,
      });
      if (!res.ok) {
        incomplete.push(`${channel}/${root}: ${res.error ?? "unknown"}`);
        continue;
      }
      for (const raw of Array.isArray(res.messages) ? res.messages : []) {
        const message = raw as Record<string, unknown> | null;
        const ts = typeof message?.ts === "string" ? message.ts : "";
        if (message && ts && ts !== root && tsMs(ts) > since) found.set(ts, message);
      }
    }
    for (const [ts, message] of found) {
      const subtype = typeof message.subtype === "string" ? message.subtype : "";
      if (subtype && !HANDLED_SUBTYPES.has(subtype)) continue;
      messages.push(missedMessage(channel, type, message));
    }
  }
  // Slack returns the newest first, and the gateway takes them in as they stand here.
  messages.sort((a, b) => compareTs(a.ts, b.ts));
  return { messages, conversations: conversations.length, incomplete };
}

/** A message of a conversation, as the gateway handles one it did not receive when it was sent. */
export function missedMessage(
  channel: string,
  type: ChannelType,
  message: Record<string, unknown>,
): MissedMessage {
  const subtype = typeof message.subtype === "string" ? message.subtype : "";
  return {
    channel,
    channelType: type,
    ts: typeof message.ts === "string" ? message.ts : "",
    event: { ...message, type: "message", channel, channel_type: type },
    fromPerson:
      !subtype.includes("bot") &&
      !message.bot_id &&
      !message.app_id &&
      typeof message.user === "string" &&
      message.user !== "",
  };
}

function preview(text: unknown): string {
  const flat = (typeof text === "string" ? text : "").replace(/\s+/g, " ").trim();
  if (!flat) return "(no text)";
  return flat.length > 90 ? `${cutWhole(flat, 89)}…` : flat;
}

/** What the owner reads about missed messages that were too old to act on. */
export function missedNotice(listed: MissedMessage[], more: number): string {
  const lines = listed.map((message) => {
    const at = Math.floor(tsMs(message.ts) / 1000);
    const fallback = `${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const where = message.channelType === "im" ? "our DM" : `<#${message.channel}>`;
    return `• ${where}, <!date^${at}^{date_short_pretty} at {time}|${fallback}>: “${preview(message.event.text)}”`;
  });
  if (more > 0) lines.push(`• and ${more} more`);
  const hours = Math.round(CATCH_UP.actWithinMs / 3_600_000);
  const count = listed.length + more;
  return [
    `:zzz: ${MISSED_NOTICE_OPENING} while I was not connected. ${count === 1 ? "It is" : "They are"} more than ${hours} hours old, so I have not acted on ${count === 1 ? "it" : "them"}:`,
    ...lines,
    `Send again ${count === 1 ? "it" : "any"} you still want me to handle.`,
  ].join("\n");
}
