import { randomUUID } from "node:crypto";

/**
 * First group of the `client_msg_id` on every message this service posts. Slack keeps the id and
 * delivers it in the message event. Everything that reacts to Leon's own messages skips posts that
 * carry it (autolinear, slack22linear, the Paperclip plugin's autolinear feature): they are not his
 * words. Messages Leon types get a random UUID from his Slack client. Keep in sync with `marker`
 * and `groups` in `@-/ai.leonsilicon.configs.leon-policies`, which the Paperclip plugin's
 * `slack_as_leon_guard` and `autolinear` use.
 */
export const CLIENT_MSG_ID_PREFIX = "de1e6a7e";

/**
 * Who a post is for: Paperclip's own posts as Leon, or another agent's posts to Paperclip in the
 * Slack thread of a task Paperclip handed it (a Grok Bot bot, or a Codex session Silicon Dot
 * started).
 */
export type Poster = "paperclip" | "grok" | "codex";

/** An agent that talks to Paperclip in a task thread. */
export type Agent = Exclude<Poster, "paperclip">;

/**
 * Second group on an agent's posts (`de1e6a7e-b075-…` for a Grok bot, `de1e6a7e-c0de-…` for Codex).
 * The Paperclip plugin's `slack_as_leon_guard` drops Paperclip's own posts but lets these through,
 * labelled as the agent's, so Paperclip answers them; Paperclip's own posts never use either group.
 */
export const AGENT_GROUPS: Readonly<Record<Agent, string>> = { grok: "b075", codex: "c0de" };

/** The Grok bots' second group (`AGENT_GROUPS.grok`). */
export const GROK_BOT_GROUP = AGENT_GROUPS.grok;

/** Reserved UUID group for Grok messages delivered by slack22grokbot. */
export const GROK_BRIDGE_GROUP = "4b22";
export const AGENT_POST = "leonsilicon_agent_post/";

/** Slack may omit client_msg_id on a bot post. Its first block then carries the same marker. */
export function slackAgentMarker(message: {
  client_msg_id?: unknown;
  bot_id?: unknown;
  blocks?: unknown;
}): string | undefined {
  if (typeof message.client_msg_id === "string" && isMarked(message.client_msg_id))
    return message.client_msg_id;
  if (!message.bot_id || !Array.isArray(message.blocks)) return undefined;
  for (const block of message.blocks) {
    const id: unknown = block?.block_id;
    if (typeof id === "string" && id.startsWith(AGENT_POST)) return id.slice(AGENT_POST.length);
  }
  return undefined;
}

/** A fresh UUID whose first group is the marker (and, for an agent's post, the second too). */
export function newClientMsgId(poster: Poster = "paperclip"): string {
  const rest = randomUUID().slice(8); // "-xxxx-4xxx-yxxx-xxxxxxxxxxxx"
  if (poster === "grok" && rest.slice(5).startsWith(`-${GROK_BRIDGE_GROUP}-`))
    return newClientMsgId(poster);
  if (poster !== "paperclip")
    return `${CLIENT_MSG_ID_PREFIX}-${AGENT_GROUPS[poster]}${rest.slice(5)}`;
  if (Object.values(AGENT_GROUPS).some((group) => rest.startsWith(`-${group}-`)))
    return newClientMsgId(poster);
  return `${CLIENT_MSG_ID_PREFIX}${rest}`;
}

/** True when a message's `client_msg_id` says this service posted it, for Paperclip or an agent. */
export function isMarked(clientMsgId: unknown): boolean {
  return typeof clientMsgId === "string" && clientMsgId.startsWith(`${CLIENT_MSG_ID_PREFIX}-`);
}

/** Which agent posted it through this service; null for Paperclip's and everyone else's posts. */
export function agentOf(clientMsgId: unknown): Agent | null {
  if (typeof clientMsgId !== "string") return null;
  for (const [agent, group] of Object.entries(AGENT_GROUPS) as [Agent, string][])
    if (clientMsgId.startsWith(`${CLIENT_MSG_ID_PREFIX}-${group}-`)) return agent;
  return null;
}

/** True when a Grok bot posted it through this service, to talk to Paperclip. */
export const isGrokBotPost = (clientMsgId: unknown): boolean => agentOf(clientMsgId) === "grok";

/** True when an agent (a Grok bot or a Codex session) posted it, to talk to Paperclip. */
export const isAgentPost = (clientMsgId: unknown): boolean => agentOf(clientMsgId) !== null;
