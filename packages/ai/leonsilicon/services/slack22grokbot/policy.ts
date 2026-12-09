import type { SlackReply, SlackThread } from "@-/ai.leonsilicon.services.beeper-contracts";

export const maxText = 8_000;
export const hourMs = 3_600_000;
export const busyWindow = 25 * 60_000;
export const maxQueueAge = 20 * 60_000;
export const hotLease = 10 * 60_000;
export const validSlackTs = (value: string) => /^\d{9,11}\.\d{6}$/.test(value);
export const validChannel = (value: string) => /^[CG][A-Z0-9]{6,}$/.test(value);
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const sortKey = (at: number, id: string) => String(at).padStart(13, "0") + ":" + id;
export const iso = (at: number) => new Date(at).toISOString();
export const slackTs = (at: number) => (at / 1_000).toFixed(6);

export function prefix(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
}

export async function hash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function parseThread(team: string, channel: unknown, root: unknown): SlackThread {
  const c = typeof channel === "string" ? channel.trim() : "";
  const ts = typeof root === "string" ? root.trim() : "";
  if (!c || !ts) {
    throw new Error(
      "slack_channel and slack_thread_ts are required: the Slack thread of the task you're working on (your Source line's channel and thread: <ts>). The agent's worker talks to you there.",
    );
  }
  if (/^[@DUW]/.test(c)) {
    throw new Error(
      "slack_channel must be a channel (C… ID or #name), not a DM: agents can only post in channel threads. Use the task's issue channel.",
    );
  }
  if (!validChannel(c) && !/^#[a-z0-9][a-z0-9._-]{0,79}$/.test(c)) {
    throw new Error("slack_channel must be a channel ID (C…) or #channel-name");
  }
  if (!validSlackTs(ts))
    throw new Error("slack_thread_ts must be a Slack ts such as 1795280000.123456");
  return { team, channel: c, root: ts };
}

export const identifier = (thread: SlackThread) => `slack:${thread.channel}/${thread.root}`;
export const taskName = (thread: SlackThread) => "Task " + identifier(thread);

export function parseTaskName(team: string, name: string): SlackThread | undefined {
  const match = /^Task slack:([CG][A-Z0-9]{6,})\/(\d{9,11}\.\d{6})$/.exec(name);
  if (match) return { team, channel: match[1], root: match[2] };
}

export function handoffBlock(thread: SlackThread, items: number[]): string {
  const id = identifier(thread);
  const what = items.length
    ? `item${items.length > 1 ? "s" : ""} ${items.join(", ")}`
    : "this task";
  return `---
Slack thread for ${what}: ${id}
It's a delegated task, so (my standing rule):
- Don't do any of it in this chat, even a quick sign-in, setup step or check: every request gets its own task bot. Create a new bot for it named exactly "${taskName(thread)}"; the name tells it where to report. If a bot with that exact name already exists, send this to it instead of making another.
- Give that bot the task and this whole block when you create it (in its description), and send them again as your first message to it, with anything else it needs from your memory or files, since it starts with none of your context. Then reply here only with the task bot's name.
- The task bot reports by replying in its own Grok chat. Beeper copies each reply to Slack thread ${id} and brings the thread's replies back here: mine as my own messages, anyone else's starting with their name. Report the start, material browser milestones, blockers, and the result in this chat. Follow my directions. Use replies from Muse or Codex as peer input, and prefix a question for one collaborator with To Muse: or To Codex:. Respond when a message concerns your browser assignment or needs your input.
- I retire the task bot after reviewing its final result. Leave the bot intact and wait for Slack replies in this chat.`;
}

export interface QueueItem {
  text: string;
  at: string;
  thread: SlackThread;
  followUp: boolean;
}

export function compose(items: QueueItem[], handoffFirst = false): string {
  const kept = items
    .map((item) => ({ ...item, text: item.text.trim() }))
    .filter((item) => item.text);
  const body =
    kept.length > 1
      ? "a few more things, in order:\n\n" +
        kept.map((item, i) => `${i + 1}. ${item.text}`).join("\n\n")
      : (kept[0]?.text ?? "");
  const groups = new Map<string, { thread: SlackThread; indexes: number[]; followUp: boolean }>();
  for (const [i, item] of kept.entries()) {
    const key = identifier(item.thread);
    const group = groups.get(key) ?? { thread: item.thread, indexes: [], followUp: true };
    group.indexes.push(i + 1);
    group.followUp &&= item.followUp;
    groups.set(key, group);
  }
  const routing = Array.from(groups, ([id, group]) =>
    group.followUp
      ? `---\nFollow-up for ${id}. Reply in this Grok chat. Beeper copies your replies to Slack and brings Slack replies back here. I handle cleanup after reviewing the result.`
      : handoffBlock(group.thread, groups.size > 1 ? group.indexes : []),
  );
  return (
    handoffFirst && kept.some((item) => !item.followUp) ? [...routing, body] : [body, ...routing]
  ).join("\n\n");
}

export interface ChatMessage {
  id: string;
  sortKey: string;
  timestamp: string;
  text: string;
  isSender: boolean;
  isDeleted?: boolean;
  type?: string;
}

export const ordered = (messages: ChatMessage[]) =>
  messages.filter((message) => !message.isDeleted).sort((a, b) => compare(a.sortKey, b.sortKey));

export function isAck(text: string): boolean {
  const start = text.replace(/^[\s"'*_>]+/, "");
  return (
    start.length < 200 &&
    /^(on it|checking|looking|i['’]ll|i will|i['’]m (checking|looking|pulling|working|on it|going|starting|reading)|i am (checking|looking|pulling|working)|working on|got it|sure|let me|one moment|give me a (moment|sec|second|minute))/i.test(
      start,
    )
  );
}

export function plain(html: string): string {
  return html
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gis, (_, href: string, label: string) =>
      label.replace(/<[^>]+>/g, "") === href ? href : `${label} (${href})`,
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/(p|li|ul|ol|h\d|pre|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\n\s*\n- /g, "\n- ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function busy(messages: ChatMessage[], now: number, windowed: boolean) {
  const list = ordered(messages);
  const index = list.findLastIndex((message) => message.isSender);
  const age = (message: ChatMessage) => now - Date.parse(message.timestamp);
  const seconds = (ms: number) => Math.round(ms / 1000) + "s";
  const stillSending = (quiet: number) => ({
    busy: true,
    reason: `the bot posted ${seconds(quiet)} ago and may still be sending`,
  });
  if (index < 0) {
    const last = list.at(-1);
    if (windowed && last && age(last) < 60_000) return stillSending(age(last));
    return {
      busy: false,
      reason: windowed
        ? "nothing from Leon in this chat lately, and the bot is quiet"
        : "no message from Leon in this chat yet",
    };
  }
  const outAge = age(list[index]);
  const replies = list.slice(index + 1);
  if (!replies.length) {
    return outAge < hotLease
      ? { busy: true, reason: `no reply yet to the last message, sent ${seconds(outAge)} ago` }
      : {
          busy: false,
          reason: `the last message got no reply in ${seconds(outAge)}; treating the bot as idle`,
        };
  }
  const quiet = age(replies[replies.length - 1]);
  if (quiet < 60_000) return stillSending(quiet);
  if (quiet < 5 * 60_000 && outAge < maxQueueAge && replies.every((line) => isAck(line.text))) {
    return {
      busy: true,
      reason: `the bot has only acknowledged so far (${seconds(quiet)} ago) and is probably still working`,
    };
  }
  return { busy: false, reason: `the bot finished replying ${seconds(quiet)} ago` };
}

export function guardBot(name: string, justification: unknown) {
  if (
    ["linear bot", "todoist bot"].includes(name.toLowerCase()) &&
    (typeof justification !== "string" || justification.trim().length < 20)
  ) {
    throw new Error(
      "Linear and Todoist go through your own linear/todoist MCP tools (Leon's rule, 2026-11-07), not this bot. Only message it for something those tools can't do, and say what in needs_bot_because.",
    );
  }
}

// Slack Puppet already filters these using raw bot provenance. Keep the check for normalized Paperclip replies too.
// The last alternatives are the Paperclip gateway's notices (apps/paperclip-plugin-leon/turn-failures.ts).
const gatewayNotice =
  /^\s*(?::[a-z0-9_+-]+:|\p{Extended_Pictographic}\uFE0F?)\s*(?:Interrupting current task|Queued for the next turn|Steered into current run|Redirected current run|Subagent working|Compressing context|Gateway (?:restarting|shutting down|is )|Working —|Agent is running|Another turn is still running|Turn setup stalled|Still starting this turn|This agent is draining|I couldn['’]t (?:start on this yet|answer this|complete this|post (?:my reply|this))|I can['’]t answer yet|I hit a temporary problem|I gave up on this message|I lost track of this run|Slack messages I missed)/u;

export function slackReply(
  reply: SlackReply,
  paperclipUserId?: string,
): { label: string; body: string } {
  const paperclip =
    reply.from === "paperclip" || Boolean(paperclipUserId && reply.userId === paperclipUserId);
  if (reply.from === "grok" || (paperclip && !reply.files.length && gatewayNotice.test(reply.text)))
    return { label: "", body: "" };
  const mine = paperclip || reply.from === "leon";
  const label = mine
    ? ""
    : reply.from === "codex"
      ? "Slack reply from Codex (collaborator):\n"
      : `Slack reply from ${reply.author.trim().replace(/\s+/g, " ")} (other Slack participant):\n`;
  const text = mine ? reply.text.replace(/^\s*to grok bot:\s*/i, "") : reply.text;
  return {
    label,
    body: [text, ...reply.files.map((file) => "Slack attachment: " + file)]
      .filter(Boolean)
      .join("\n"),
  };
}

export function* slackChunks(text: string): Generator<{ part: string; offset: number }> {
  let offset = 0;
  while (text.length) {
    const part = prefix(text, maxText);
    yield { part, offset };
    offset += part.length;
    text = text.slice(part.length);
  }
}
