import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { CodexSlackReader, CodexSlackReply } from "#types";

function isReply(reply: unknown): reply is CodexSlackReply {
  return (
    isRecord(reply) &&
    typeof reply.ts === "string" &&
    typeof reply.actor === "string" &&
    (reply.principal === "owner" ||
      reply.principal === "workspace_bot" ||
      reply.principal === "participant") &&
    typeof reply.text === "string" &&
    Array.isArray(reply.files) &&
    reply.files.every((file) => typeof file === "string")
  );
}

/** The fetch function must be the private Slack Puppet service binding. */
export function createCodexSlackReader(
  binding: { fetch(request: Request): Promise<Response> },
  token: string,
): CodexSlackReader {
  return {
    async thread({ team, channel, root }, after, exactTs) {
      if (!token) throw new Error("Codex Slack read is disabled");
      const response = await binding.fetch(
        new Request("https://slack-puppet.internal/internal/beeper/codex-thread", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ thread: { team, channel, root }, after, exactTs }),
          signal: AbortSignal.timeout(12_000),
        }),
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Codex Slack thread unavailable");
      }
      const value: unknown = await response.json();
      if (
        !isRecord(value) ||
        value.channel !== channel ||
        typeof value.cursor !== "string" ||
        typeof value.dedicated !== "boolean" ||
        typeof value.archived !== "boolean" ||
        typeof value.more !== "boolean" ||
        !Array.isArray(value.replies) ||
        value.replies.length > 40 ||
        !value.replies.every(isReply)
      )
        throw new Error("Invalid Codex Slack page");
      return {
        channel,
        cursor: value.cursor,
        dedicated: value.dedicated,
        archived: value.archived,
        more: value.more,
        replies: value.replies,
      };
    },
  };
}
