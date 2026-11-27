Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const groups = {
	grok: "b075",
	codex: "c0de"
};
function agentGroup(id) {
	if (typeof id === "string") return Object.values(groups).find((group) => id.startsWith("de1e6a7e-" + group + "-"));
}
function issueChannel(name, prefix) {
	if (!name.startsWith(prefix + "-")) return false;
	return /^\p{Decimal_Number}+(?:-|$)/u.test(name.slice(prefix.length + 1));
}
// autolinear/policy.ts
/**
* Where Leon's messages become new issues: his DM with Hermes and project channels (`project-…`).
* Anywhere else, task channels included, Hermes answers in place. A channel whose name couldn't be
* read (Hermes then has only its ID) never qualifies.
*/
const projectPrefix = "project-";
function intakeChannel(channel, name) {
	if (channel.startsWith("D")) return true;
	return Boolean(name) && name !== channel && name.startsWith("project-");
}
function ordinary(event) {
	return !(event._hermes_reaction || event._hermes_force_process || event.bot_id || typeof event.client_msg_id === "string" && event.client_msg_id.startsWith("de1e6a7e-"));
}
function answersForSure(event, user, bot) {
	if (event._slack_changed_event_ts || event.user !== user || !ordinary(event)) return false;
	const text = String(event.text || "");
	const command = bot ? text.replaceAll("<@" + bot + ">", "") : text;
	return !/^[!/]/.test(command.trimStart()) && [...text.matchAll(/<@([UW][A-Z0-9]+)/g)].every((match) => match[1] === bot);
}
function where(event, channel, name) {
	const kind = event.channel_type || (channel.startsWith("D") ? "im" : "");
	let place = "a channel";
	if (kind === "im") place = "a DM with Hermes";
	else if (kind === "mpim") place = "a group DM";
	else if (name && name !== channel) place = "#" + name;
	return event.thread_ts && event.thread_ts !== event.ts ? "a thread in " + place : place;
}
function intakeResponse(attempt, status, accepted) {
	if ((status === 0 || status >= 500) && attempt === 1) return "retry";
	if (status !== 200) return "fail";
	return accepted ? "accept" : "decline";
}
function issueNote(result) {
	return "[autolinear: Leon sent this in " + (result.source || "Slack") + ". It is now " + result.issue.identifier + " (" + result.issue.url + "), and this is its channel, #" + result.channel.name + ": answer here and keep the conversation here.]";
}
function copiedMessage(event, result, from, ts, omit) {
	return {
		...Object.fromEntries(Object.entries(event).filter(([key]) => !omit.includes(key))),
		channel: result.channel.id,
		ts: result.ts,
		event_ts: result.ts,
		channel_type: "group",
		_autolinear: {
			from_channel: from,
			from_ts: ts,
			issue: result.issue.identifier
		}
	};
}
function taskPrompt(inIssue, report) {
	if (!inIssue) return "";
	return "Keep this Linear issue's title and Slack channel name. Create a separate Linear issue for new work, link it to this issue, and let the sync open its own Slack channel. " + (report ? "This is a report from an agent already assigned to the task. Coordinate with them when needed. If there is no action or meaningful update for Leon, return NO_REPLY. Change the issue status only when the report changes what happens next. " : "This is a Linear issue's channel. Choose and coordinate agents as the work requires. ") + "Use the `slack_task_status` tool to set the status with a reaction on the original request. Use `executing` while you or a delegated agent is actively working, `clarification` when you need Leon to answer a question, `leon` when a result is ready for his review or he has the next action, and `watcher` to wait for a specific event in an incoming #feed- channel. Describe the trigger in the issue before setting Watcher. A matching event moves this same issue to Awaiting Hermes. After handling it, set Watcher again only if it should keep monitoring. Tell Leon what you're waiting for or what he can review in your normal reply, and mention him when you need a response. Leon closes the issue after his review. Leave completed work in Awaiting Leon, with the channel open so he can read your answer. Use reactions for status updates and omit AutoLinear mentions and commands from Slack messages.";
}
function applyPrompt(current, inIssue, event) {
	const report = Boolean(agentGroup(event?.client_msg_id));
	return {
		prompt: [current, taskPrompt(inIssue, report)].filter(Boolean).join("\n\n"),
		silent: inIssue && report
	};
}
async function requestIntake(host) {
	for (const attempt of [1, 2]) {
		const { status, body } = await host.post();
		const action = intakeResponse(attempt, status, Boolean(body?.ok));
		if (action === "retry") await host.retry();
		else if (status === 0) return { networkError: true };
		else if (action === "fail") return { error: "autolinear answered " + status + ": " + (body?.error ?? "None") };
		else if (action === "accept") return { accepted: body };
		else return { skipped: body?.skipped };
	}
	return {};
}
function files(event) {
	if (!Array.isArray(event.files)) return [];
	return event.files.filter((file) => Boolean(file) && typeof file === "object" && !Array.isArray(file));
}
function intakePayload(event, channel, ts, name) {
	const attachments = files(event).map((file) => ({
		name: file.name || "",
		title: file.title || "",
		permalink: file.permalink || ""
	}));
	return {
		channel,
		ts,
		thread_ts: event.thread_ts && event.thread_ts !== ts ? event.thread_ts : null,
		user: String(event.user || ""),
		text: String(event.text || ""),
		where: where(event, channel, name),
		...Array.isArray(event.blocks) ? { blocks: event.blocks } : {},
		...attachments.length ? { files: attachments } : {}
	};
}
function canMove(event, sender, owner, command) {
	return Boolean(owner && sender === owner && !command && event && ordinary(event));
}
function shouldReact(event, ts) {
	return Boolean(ts && !event?._slack_changed_event_ts);
}
async function buildReply(host, event, sender, owner, command) {
	if (!canMove(event, sender, owner, command)) await host.build("local");
	else if (!await host.move() || !await host.build("moved")) await host.build("local");
}
exports.answersForSure = answersForSure;
exports.applyPrompt = applyPrompt;
exports.buildReply = buildReply;
exports.canMove = canMove;
exports.copiedMessage = copiedMessage;
exports.intakeChannel = intakeChannel;
exports.intakePayload = intakePayload;
exports.intakeResponse = intakeResponse;
exports.issueChannel = issueChannel;
exports.issueNote = issueNote;
exports.ordinary = ordinary;
exports.projectPrefix = projectPrefix;
exports.requestIntake = requestIntake;
exports.shouldReact = shouldReact;
exports.taskPrompt = taskPrompt;
exports.where = where;
