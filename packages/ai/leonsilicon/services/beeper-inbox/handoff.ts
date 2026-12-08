import { InboxToolError, str } from "#args";

export function codexHandoff(channelInput: unknown, rootInput: unknown, followUp: boolean) {
  const channel = str(channelInput).trim();
  const root = str(rootInput).trim();
  const prefix = "This is Silicon Dot's chat. ";
  if (!channel || !root)
    throw new InboxToolError(
      "bad_argument",
      prefix +
        "slack_channel and slack_thread_ts are required: the Slack thread of the task you're working on (your Source line's channel and thread: <ts>). The agent's worker talks to you there.",
    );
  if (/^[@DUW]/.test(channel))
    throw new InboxToolError(
      "bad_argument",
      prefix +
        "slack_channel must be a channel (C… ID or #name), not a DM: agents can only post in channel threads. Use the task's issue channel.",
    );
  if (!/^(?:[CG][A-Z0-9]{6,}|#[a-z0-9][a-z0-9._-]{0,79})$/.test(channel)) {
    throw new InboxToolError(
      "bad_argument",
      prefix + "slack_channel must be a channel ID (C…) or #channel-name",
    );
  }
  if (!/^\d{9,11}\.\d{6}$/.test(root)) {
    throw new InboxToolError(
      "bad_argument",
      prefix + "slack_thread_ts must be a Slack ts such as 1795280000.123456",
    );
  }
  const identifier = "slack:" + channel + "/" + root;
  const title = "Task " + identifier;
  const block = followUp
    ? 'Pass the Slack reply above to the existing Codex session titled "' +
      title +
      '". The Slack message ID identifies this follow-up if the session already read it through Slack Puppet. ' +
      "Have Codex reply in that Slack thread. If the session is unavailable, report that here."
    : "---\n" +
      "Slack thread for this task: " +
      identifier +
      "\n" +
      "It's a delegated task, so (my standing rule):\n" +
      '- Start a new Codex session for it, titled exactly "' +
      title +
      '" (the title tells it where to report), with the task and this whole block in its first message. There is one session per Slack thread: if a session with that exact title is already running, pass this to it instead of starting another.\n' +
      "- Reply here as soon as it's running, with a real, clickable link to that session.\n" +
      "- The Codex session does the task and works with Paperclip, my assistant, in that Slack thread, with its slack-puppet tools: paperclip_thread_send (channel " +
      channel +
      ", thread_ts " +
      root +
      ', from_bot "' +
      title +
      '") to post, and paperclip_thread_read to wait for answers (its paperclip-slack-thread skill says how). It posts when it starts, at material milestones, when blocked, and when done. Read replies in this Codex conversation. If the same Slack message arrives through Silicon Dot, use it once. Paperclip shares any relevant findings from other agents. Paperclip coordinates the work and keeps the issue updated.';
  return { channel, root, title, identifier, block };
}
