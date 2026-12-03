import { timingSafeEqual } from "node:crypto";
import {
  isRecord,
  readBoundedJson,
  type SlackMarker,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { agentOf, isMarked, slackAgentMarker } from "#marker";
import { isGatewayNotice, isTaskProgressNote, Refused, tsKey } from "#service";
import type { SlackCall } from "#slack";

const channelId = /^[CG][A-Z0-9]{6,63}$/;
const markerChannelId = /^[CGD][A-Z0-9]{6,63}$/;
const timestamp = /^\d{9,11}\.\d{6}$/;
const workspaceId = /^T[A-Z0-9]{1,63}$/;
const markerKey = /^[A-Za-z0-9_.:@!#+=/\-$]{1,128}$/;
const codexPath = "/internal/beeper/codex-thread";
const markerPath = "/internal/beeper/slack-marker";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const later = (a: string, b: string) => tsKey(a) > tsKey(b);
const refused = () => new Refused("Slack target is outside this capability");

export interface PrivateSlackReadSettings {
  team?: string;
  codexToken?: string;
  codexAppUsers?: string;
  markerToken?: string;
  markerChannels?: string;
  markerWriters?: string;
}

function ids(source: string | undefined, pattern: RegExp): Set<string> {
  return new Set((source ?? "").split(/[\s,]+/).filter((id) => pattern.test(id)));
}

function slackPage(page: Record<string, unknown>) {
  if (!Array.isArray(page.messages) || page.messages.some((message) => !isRecord(message)))
    throw new Error("Slack returned incomplete history");
  const metadata = isRecord(page.response_metadata) ? page.response_metadata : {};
  const next = text(metadata.next_cursor);
  return { messages: list(page.messages), more: page.has_more === true || Boolean(next), next };
}

function matchesMarker(message: Record<string, unknown>, marker: SlackMarker): boolean {
  const { key, appId, eventType } = marker;
  const metadata = isRecord(message.metadata) ? message.metadata : {};
  const payload = isRecord(metadata.event_payload) ? metadata.event_payload : {};
  if (appId && message.app_id !== appId) return false;
  if (eventType) return metadata.event_type === eventType && payload.key === key;
  return (
    message.client_msg_id === key ||
    list(message.blocks).some(
      (block) => block.block_id === key || block.block_id === `leonsilicon_agent_post/${key}`,
    ) ||
    payload.marker === key
  );
}

export function createPrivateSlackReads(
  settings: PrivateSlackReadSettings,
  openSlack: () => SlackCall,
) {
  const team = settings.team ?? "";
  const actorId = /^[UBW][A-Z0-9]{1,63}$/;
  const codexAppUsers = ids(settings.codexAppUsers, /^[UW][A-Z0-9]{1,63}$/);
  const markerChannels = ids(settings.markerChannels, markerChannelId);
  const markerWriters = ids(settings.markerWriters, actorId);
  const codexToken = workspaceId.test(team) && codexAppUsers.size ? settings.codexToken : undefined;
  const markerToken =
    workspaceId.test(team) && markerChannels.size && markerWriters.size
      ? settings.markerToken
      : undefined;

  async function localChannel(
    slack: SlackCall,
    channel: string,
  ): Promise<{ owner: string; archived: boolean }> {
    const [identity, info] = await Promise.all([
      slack("auth.test"),
      slack("conversations.info", { channel }),
    ]);
    const found = info.channel;
    if (
      identity.team_id !== team ||
      !actorId.test(text(identity.user_id)) ||
      !isRecord(found) ||
      found.id !== channel ||
      found.is_ext_shared ||
      found.is_pending_ext_shared ||
      found.is_shared ||
      (found.context_team_id !== undefined && found.context_team_id !== team)
    )
      throw refused();
    return { owner: text(identity.user_id), archived: found.is_archived === true };
  }

  async function codexThread(slack: SlackCall, input: Record<string, unknown>) {
    const thread = isRecord(input.thread) ? input.thread : {};
    const channel = text(thread.channel);
    const root = text(thread.root);
    const after = input.after === undefined ? undefined : text(input.after);
    const exactTs = input.exactTs === undefined ? undefined : text(input.exactTs);
    if (
      thread.team !== team ||
      !channelId.test(channel) ||
      !timestamp.test(root) ||
      (after !== undefined && (!timestamp.test(after) || later(root, after))) ||
      (exactTs !== undefined && (!after || !timestamp.test(exactTs) || !later(exactTs, after)))
    )
      throw refused();
    const { owner, archived } = await localChannel(slack, channel);
    const exact = slackPage(await slack("conversations.replies", { channel, ts: root, limit: 1 }));
    const parent = exact.messages.find((message) => message.ts === root);
    if (
      !parent ||
      (parent.thread_ts !== undefined && parent.thread_ts !== root) ||
      !codexAppUsers.has(text(parent.user)) ||
      !list(parent.blocks).some((block) => block.block_id === "leonsilicon_agent_thread/codex")
    )
      throw refused();
    if (after === undefined || archived)
      return {
        channel,
        cursor: after ?? root,
        replies: [],
        dedicated: true,
        archived,
        more: false,
      };
    const page = slackPage(
      await slack("conversations.replies", {
        channel,
        ts: root,
        ...(exactTs
          ? { oldest: exactTs, latest: exactTs, inclusive: true, limit: 2 }
          : { oldest: after, limit: 40 }),
      }),
    );
    let cursor = after;
    const replies = [];
    const seen = new Set<string>();
    for (const message of page.messages) {
      const ts = text(message.ts);
      if (!timestamp.test(ts)) throw new Error("Slack returned an invalid reply timestamp");
      if (exactTs ? ts !== exactTs : !later(ts, after)) continue;
      if (message.thread_ts !== root || seen.has(ts))
        throw new Error("Slack returned inconsistent thread history");
      seen.add(ts);
      if (later(ts, cursor)) cursor = ts;
      const actor = text(message.user ?? message.bot_id);
      const subtype = message.subtype;
      const blocks = list(message.blocks).map((block) => ({ block_id: text(block.block_id) }));
      const files = list(message.files);
      const raw = {
        bot_id: text(message.bot_id),
        subtype: text(subtype),
        blocks,
        text: text(message.text),
        files,
      };
      const marker = slackAgentMarker(message);
      if (
        !actorId.test(actor) ||
        (subtype != null &&
          !["bot_message", "thread_broadcast", "file_share"].includes(text(subtype))) ||
        agentOf(marker) === "codex" ||
        isGatewayNotice(raw) ||
        isTaskProgressNote(raw)
      )
        continue;
      const principal = codexAppUsers.has(actor)
        ? "workspace_bot"
        : actor === owner && !message.bot_id && !message.app_id && !isMarked(marker)
          ? "owner"
          : "participant";
      const attachments = files
        .map((file) => text(file.permalink ?? file.title ?? file.name))
        .filter(Boolean);
      if (raw.text.trim() || attachments.length)
        replies.push({ ts, actor, principal, text: raw.text, files: attachments });
    }
    if (exactTs && page.more) throw new Error("Slack exact reply read was incomplete");
    return { channel, cursor, replies, dedicated: true, archived, more: page.more };
  }

  async function findMarker(slack: SlackCall, input: Record<string, unknown>) {
    const { appId, eventType, writerId } = input;
    if (
      (writerId !== undefined && (typeof writerId !== "string" || !markerWriters.has(writerId))) ||
      (appId !== undefined && (typeof appId !== "string" || !/^A[A-Z0-9]{1,63}$/.test(appId))) ||
      (eventType !== undefined &&
        eventType !== "beeper_feed_delivery" &&
        eventType !== "grok_card_approval") ||
      (eventType === "grok_card_approval" && (!appId || input.threadTs !== undefined))
    )
      throw refused();
    const marker: SlackMarker = {
      channel: text(input.channel),
      threadTs: input.threadTs === undefined ? undefined : text(input.threadTs),
      key: text(input.key),
      since: text(input.since),
      appId,
      writerId,
      eventType,
    };
    const { channel, threadTs, key, since } = marker;
    if (
      !markerChannels.has(channel) ||
      !markerKey.test(key) ||
      !timestamp.test(since) ||
      (threadTs !== undefined && !timestamp.test(threadTs))
    )
      throw refused();
    try {
      await localChannel(slack, channel);
      let cursor: string | undefined;
      let found: string | undefined;
      const seen = new Set<string>();
      for (let pages = 0; pages < 4; pages++) {
        const method = threadTs ? "conversations.replies" : "conversations.history";
        const page = slackPage(
          await slack(method, {
            channel,
            ts: threadTs,
            oldest: since,
            inclusive: true,
            cursor,
            limit: 40,
            include_all_metadata: true,
          }),
        );
        for (const message of page.messages) {
          const ts = text(message.ts);
          if (!timestamp.test(ts)) return { uncertain: true };
          if (
            (threadTs
              ? message.thread_ts !== threadTs || ts === threadTs
              : Boolean(message.thread_ts && message.thread_ts !== ts)) ||
            later(since, ts) ||
            !markerWriters.has(text(message.bot_id ?? message.user)) ||
            (writerId && text(message.bot_id ?? message.user) !== writerId) ||
            !matchesMarker(message, marker)
          )
            continue;
          if (found && found !== ts) return { uncertain: true };
          found = ts;
        }
        if (!page.more) return found ? { ts: found } : { missing: true };
        if (!page.next || seen.has(page.next)) break;
        seen.add(page.next);
        cursor = page.next;
      }
      return { uncertain: true };
    } catch (error) {
      if (error instanceof Refused) throw error;
      return { uncertain: true };
    }
  }

  return async (request: Request): Promise<Response | undefined> => {
    const path = new URL(request.url).pathname;
    const token = path === codexPath ? codexToken : path === markerPath ? markerToken : undefined;
    if (!token) return undefined;
    const actual = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    const respond = (value: unknown, status = 200) =>
      Response.json(value, { status, headers: { "cache-control": "no-store" } });
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return respond({ error: "unauthorized" }, 401);
    if (request.method !== "POST") return respond({ error: "method_not_allowed" }, 405);
    if (request.headers.has("origin")) return respond({ error: "origin_denied" }, 403);
    let input: unknown;
    try {
      input = await readBoundedJson(request, 4096);
    } catch {
      return respond({ error: "invalid_json" }, 400);
    }
    if (!isRecord(input)) return respond({ error: "invalid_json" }, 400);
    try {
      const slack = openSlack();
      return respond(
        path === codexPath ? await codexThread(slack, input) : await findMarker(slack, input),
      );
    } catch (error) {
      return error instanceof Refused
        ? respond({ error: "target_denied" }, 403)
        : respond({ error: "slack_unavailable" }, 502);
    }
  };
}
