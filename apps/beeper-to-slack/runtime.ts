import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import {
  isRecord,
  readBoundedJson,
  type AccountMode,
  type FeedDeliveryReader,
  type FeedName,
  type InboxTool,
  type SlackPuppet,
  type ToolInput,
  type ToolOutput,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  FeedEngine,
  FeedSlack,
  settingsFor,
  type FeedInbox,
  type FeedVariables,
  type NetworkFeed,
  type Transport,
} from "@-/ai.leonsilicon.services.beeper-to-slack";

export interface FeedRuntime extends FeedVariables {
  BEEPER_INBOX?: FeedDeliveryReader &
    Pick<FeedInbox, "mode" | "journalHead" | "journalRetentionFloor"> & {
      consumerMode(feed: FeedName): Promise<AccountMode>;
      feedChanges(
        feed: FeedName,
        input: Parameters<FeedInbox["changes"]>[0],
      ): ReturnType<FeedInbox["changes"]>;
      rooms(feed: FeedName, ids: string[]): ReturnType<FeedInbox["rooms"]>;
      senderNames(feed: FeedName, ids: string[]): ReturnType<FeedInbox["senderNames"]>;
      refreshDirectory(feed: FeedName): Promise<ToolResult<ToolOutput["list_conversations"]>>;
    };
  SLACK_MARKERS?: Pick<SlackPuppet, "findMarker">;
  SLACK_MARKER_READER?: { fetch(request: Request): Promise<Response> };
  SLACK_PUPPET_MARKER_READ_TOKEN?: string;
  BEEPER_FEED_ADMIN_TOKEN?: string;
  FEED_UPSTREAM?: { fetch(request: Request): Promise<Response> };
}

function markerReader(env: FeedRuntime): FeedRuntime["SLACK_MARKERS"] {
  const binding = env.SLACK_MARKER_READER;
  const token = env.SLACK_PUPPET_MARKER_READ_TOKEN;
  if (!binding || !token) return env.SLACK_MARKERS;
  return {
    async findMarker(marker) {
      const response = await binding.fetch(
        new Request("https://slack-puppet.internal/internal/beeper/slack-marker", {
          method: "POST",
          signal: AbortSignal.timeout(5_000),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(marker),
        }),
      );
      if (!response.ok) {
        await response.body?.cancel();
        return { uncertain: true };
      }
      const data = await readBoundedJson(response, 4096);
      if (isRecord(data) && typeof data.ts === "string") return { ts: data.ts };
      if (isRecord(data) && data.missing === true) return { missing: true };
      return { uncertain: true };
    },
  };
}

export function feedEngine(
  state: DurableObjectState,
  env: FeedRuntime,
  config: NetworkFeed,
  transportOverride?: { slackURL: string; decisionsURL: string; fetch: Transport },
): FeedEngine {
  const configured = settingsFor(config.name, env);
  const settings = transportOverride || configured?.destination ? configured : null;
  const transport = transportOverride ?? {
    slackURL: "https://slack.com/api",
    decisionsURL: "https://api.openai.com/v1",
    fetch: globalThis.fetch.bind(globalThis),
  };
  const inbox = env.BEEPER_INBOX;
  const unavailable = () => Promise.reject(new Error("Inbox is unavailable"));
  return new FeedEngine({
    config,
    settings,
    inbox: {
      mode: () =>
        inbox?.consumerMode(config.name) ?? Promise.resolve({ mode: "off", generation: 0 }),
      journalHead: () => inbox?.journalHead() ?? unavailable(),
      changes: (input) => inbox?.feedChanges(config.name, input) ?? unavailable(),
      deliverySnapshot: (input) => inbox?.feedDeliverySnapshot(config.name, input) ?? unavailable(),
      journalRetentionFloor: inbox?.journalRetentionFloor
        ? () => inbox.journalRetentionFloor!()
        : undefined,
      rooms: (ids) => inbox?.rooms(config.name, ids) ?? unavailable(),
      senderNames: (ids) => inbox?.senderNames(config.name, ids) ?? unavailable(),
      async callInbox<N extends InboxTool>(
        name: N,
        input: ToolInput[N],
      ): Promise<ToolResult<ToolOutput[N]>> {
        if (
          name !== "list_conversations" ||
          !(input as ToolInput["list_conversations"]).refresh ||
          !inbox
        )
          return { ok: false, error: { code: "refused", message: "Use the feed refresh scope" } };
        const result = await inbox.refreshDirectory(config.name);
        return result as ToolResult<ToolOutput[N]>;
      },
    },
    database: state.storage,
    alarm: state.storage,
    slack:
      settings &&
      new FeedSlack({
        fetch: transport.fetch,
        baseURL: transport.slackURL,
        token: settings.slackToken,
        markerReader: markerReader(env),
      }),
    decisionsURL: transport.decisionsURL,
    fetch: transport.fetch,
  });
}
