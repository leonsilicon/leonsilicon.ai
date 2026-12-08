import type { SlackThread, ToolResult } from "@-/ai.leonsilicon.services.beeper-contracts";

type Thread = Pick<SlackThread, "channel" | "root">;

export const isSlackChannel = (value: string) => /^[CG][A-Z0-9]{6,}$/.test(value);
export const isSlackTimestamp = (value: string) => /^\d{9,11}\.\d{6}$/.test(value);
export const slackIdentifier = (thread: Thread) => `slack:${thread.channel}/${thread.root}`;
export const taskName = (thread: Thread) => `Task ${slackIdentifier(thread)}`;
export const isDotNetwork = (network: string) => network === "chatgpt";

export function parseThread(channel: unknown, ts: unknown): ToolResult<Thread> {
  const c = typeof channel === "string" ? channel.trim() : "";
  const root = typeof ts === "string" ? ts.trim() : "";
  const error = (message: string): ToolResult<Thread> => ({
    ok: false,
    error: { code: "bad_argument", message },
  });
  if (!c || !root)
    return error(
      "slack_channel and slack_thread_ts are required: the Slack thread of the task you're working on (your Source line's channel and thread: <ts>). The agent's worker talks to you there.",
    );
  if (/^[@DUW]/.test(c))
    return error(
      "slack_channel must be a channel (C… ID or #name), not a DM: agents can only post in channel threads. Use the task's issue channel.",
    );
  if (!isSlackChannel(c) && !/^#[a-z0-9][a-z0-9._-]{0,79}$/.test(c))
    return error("slack_channel must be a channel ID (C…) or #channel-name");
  if (!isSlackTimestamp(root))
    return error("slack_thread_ts must be a Slack ts such as 1795280000.123456");
  return { ok: true, value: { channel: c, root } };
}

/** What follows Paperclip's text in every task for Silicon Dot, in Leon's voice like the rest. */
export function codexHandoffBlock(thread: Thread): string {
  const identifier = slackIdentifier(thread);
  const name = taskName(thread);
  return `---
Slack thread for this task: ${identifier}
It's a delegated task, so (my standing rule):
- Start a new Codex session for it, titled exactly "${name}" (the title tells it where to report), with the task and this whole block in its first message. There is one session per Slack thread: if a session with that exact title is already running, pass this to it instead of starting another.
- Reply here as soon as it's running, with a real, clickable link to that session.
- The Codex session does the task and works with Paperclip, my assistant, in that Slack thread, with its slack-puppet tools: paperclip_thread_send (channel ${thread.channel}, thread_ts ${thread.root}, from_bot "${name}") to post, and paperclip_thread_read to wait for answers (its paperclip-slack-thread skill says how). It posts when it starts, at material milestones, when blocked, and when done. Read replies in this Codex conversation. If the same Slack message arrives through Silicon Dot, use it once. Paperclip shares any relevant findings from other agents. Paperclip coordinates the work and keeps the issue updated.`;
}

export function codexFollowUpBlock(thread: Thread): string {
  return `Pass the Slack reply above to the existing Codex session titled "${taskName(thread)}". The Slack message ID identifies this follow-up if the session already read it through Slack Puppet. Have Codex reply in that Slack thread. If the session is unavailable, report that here.`;
}

export function formatCodexDispatch(text: string, thread: Thread, followUp = false) {
  return {
    text: `${text.trim()}\n\n${followUp ? codexFollowUpBlock(thread) : codexHandoffBlock(thread)}`,
    slack_identifier: slackIdentifier(thread),
    codex_session_title: taskName(thread),
  };
}
