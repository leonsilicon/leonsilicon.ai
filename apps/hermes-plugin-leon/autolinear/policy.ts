import { agentGroup, issueChannel, marker } from "#slack";

export { issueChannel };

type Message = Record<string, unknown> & {
  client_msg_id?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
  user?: string;
  text?: string;
};

interface Result {
  source?: string;
  issue: { identifier: string; url: string };
  channel: { id: string; name: string };
  ts: string;
}

const issueScope =
  "Keep this Linear issue's title and Slack channel name. Create a separate Linear issue " +
  "for new work, link it to this issue, and let the sync open its own Slack channel.";

/**
 * Where Leon's messages become new issues: his DM with Hermes and project channels (`project-…`).
 * Anywhere else, task channels included, Hermes answers in place. A channel whose name couldn't be
 * read (Hermes then has only its ID) never qualifies.
 */
export const projectPrefix = "project-";

export function intakeChannel(channel: string, name: string) {
  if (channel.startsWith("D")) return true;
  return Boolean(name) && name !== channel && name.startsWith(projectPrefix);
}

export function ordinary(event: Message) {
  return !(
    event._hermes_reaction ||
    event._hermes_force_process ||
    event.bot_id ||
    (typeof event.client_msg_id === "string" && event.client_msg_id.startsWith(marker + "-"))
  );
}

export function answersForSure(event: Message, user: string, bot?: string) {
  if (event._slack_changed_event_ts || event.user !== user || !ordinary(event)) return false;
  const text = String(event.text || "");
  const command = bot ? text.replaceAll("<@" + bot + ">", "") : text;
  return (
    !/^[!/]/.test(command.trimStart()) &&
    [...text.matchAll(/<@([UW][A-Z0-9]+)/g)].every((match) => match[1] === bot)
  );
}

export function where(event: Message, channel: string, name: string) {
  const kind = event.channel_type || (channel.startsWith("D") ? "im" : "");
  let place = "a channel";
  if (kind === "im") place = "a DM with Hermes";
  else if (kind === "mpim") place = "a group DM";
  else if (name && name !== channel) place = "#" + name;
  return event.thread_ts && event.thread_ts !== event.ts ? "a thread in " + place : place;
}

export function intakeResponse(attempt: number, status: number, accepted: boolean) {
  if ((status === 0 || status >= 500) && attempt === 1) return "retry";
  if (status !== 200) return "fail";
  return accepted ? "accept" : "decline";
}

export function issueNote(result: Result) {
  return (
    "[autolinear: Leon sent this in " +
    (result.source || "Slack") +
    ". It is now " +
    result.issue.identifier +
    " (" +
    result.issue.url +
    "), and this is its channel, #" +
    result.channel.name +
    ": answer here and keep the conversation here.]"
  );
}

export function copiedMessage(
  event: Message,
  result: Result,
  from: string,
  ts: string,
  omit: string[],
) {
  return {
    ...Object.fromEntries(Object.entries(event).filter(([key]) => !omit.includes(key))),
    channel: result.channel.id,
    ts: result.ts,
    event_ts: result.ts,
    channel_type: "group",
    _autolinear: { from_channel: from, from_ts: ts, issue: result.issue.identifier },
  };
}

export function taskPrompt(inIssue: boolean, report: boolean) {
  if (!inIssue) return "";
  const context = report
    ? "This is a report from an agent already assigned to the task. Coordinate with them when needed. " +
      "If there is no action or meaningful update for Leon, return NO_REPLY. " +
      "Change the issue status only when the report changes what happens next. "
    : "This is a Linear issue's channel. Choose and coordinate agents as the work requires. ";
  return (
    issueScope +
    " " +
    context +
    "Use the `slack_task_status` tool to set the status with a reaction on the original request. " +
    "Use `executing` while you or a delegated agent is actively working, `clarification` when you " +
    "need Leon to answer a question, `leon` when a result is ready for his review or he has the " +
    "next action, and `watcher` to wait for a specific event in an incoming #feed- channel. " +
    "Describe the trigger in the issue before setting Watcher. A matching event moves this same issue to Awaiting Hermes. " +
    "After handling it, set Watcher again only if it should keep monitoring. Tell Leon what you're " +
    "waiting for or what he can review in your normal reply, and mention him when you need a response. " +
    "Leon closes the issue after his review. Leave completed work in Awaiting Leon, with the " +
    "channel open so he can read your answer. Use reactions for status updates and omit AutoLinear " +
    "mentions and commands from Slack messages."
  );
}

export function applyPrompt(
  current: string | undefined,
  inIssue: boolean,
  event: Message | undefined,
) {
  const report = Boolean(agentGroup(event?.client_msg_id));
  return {
    prompt: [current, taskPrompt(inIssue, report)].filter(Boolean).join("\n\n"),
    silent: inIssue && report,
  };
}

interface IntakeHost {
  post(): Promise<{
    status: number;
    body?: Result & { ok?: boolean; error?: string; skipped?: string };
  }>;
  retry(): Promise<void>;
}

export async function requestIntake(host: IntakeHost) {
  for (const attempt of [1, 2]) {
    const { status, body } = await host.post();
    const action = intakeResponse(attempt, status, Boolean(body?.ok));
    if (action === "retry") {
      await host.retry();
    } else if (status === 0) {
      return { networkError: true };
    } else if (action === "fail") {
      return { error: "autolinear answered " + status + ": " + (body?.error ?? "None") };
    } else if (action === "accept") {
      return { accepted: body };
    } else {
      return { skipped: body?.skipped };
    }
  }
  return {};
}

interface Attachment {
  name?: string;
  title?: string;
  permalink?: string;
}

function files(event: Message): Attachment[] {
  if (!Array.isArray(event.files)) return [];
  return event.files.filter(
    (file): file is Attachment => Boolean(file) && typeof file === "object" && !Array.isArray(file),
  );
}

export function intakePayload(event: Message, channel: string, ts: string, name: string) {
  const attachments = files(event).map((file) => ({
    name: file.name || "",
    title: file.title || "",
    permalink: file.permalink || "",
  }));
  return {
    channel,
    ts,
    thread_ts: event.thread_ts && event.thread_ts !== ts ? event.thread_ts : null,
    user: String(event.user || ""),
    text: String(event.text || ""),
    where: where(event, channel, name),
    ...(Array.isArray(event.blocks) ? { blocks: event.blocks } : {}),
    ...(attachments.length ? { files: attachments } : {}),
  };
}

export function canMove(
  event: Message | undefined,
  sender: string,
  owner: string | undefined,
  command: boolean,
) {
  return Boolean(owner && sender === owner && !command && event && ordinary(event));
}

export function shouldReact(event: Message, ts: string) {
  return Boolean(ts && !event?._slack_changed_event_ts);
}

interface BuildHost {
  build(mode: "local" | "moved"): Promise<boolean>;
  move(): Promise<boolean>;
}

export async function buildReply(
  host: BuildHost,
  event: Message | undefined,
  sender: string,
  owner: string | undefined,
  command: boolean,
) {
  if (!canMove(event, sender, owner, command)) {
    await host.build("local");
  } else if (!(await host.move()) || !(await host.build("moved"))) {
    await host.build("local");
  }
}
