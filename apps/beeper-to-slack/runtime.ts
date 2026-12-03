import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import {
  isRecord,
  readBoundedJson,
  type AccountMode,
  type FeedDeliveryReader,
  type FeedName,
  type SlackPuppet,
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
  BEEPER_INBOX: Omit<FeedInbox, "deliverySnapshot"> &
    Partial<FeedDeliveryReader> & {
      consumerMode?(feed: FeedName): Promise<AccountMode>;
      feedChanges?(
        feed: FeedName,
        input: Parameters<FeedInbox["changes"]>[0],
      ): ReturnType<FeedInbox["changes"]>;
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
  return new FeedEngine({
    config,
    settings,
    inbox: {
      mode: () => inbox.consumerMode?.(config.name) ?? inbox.mode(),
      journalHead: () => inbox.journalHead(),
      changes: (input) => inbox.feedChanges?.(config.name, input) ?? inbox.changes(input),
      deliverySnapshot: async (input) => {
        if (!inbox.feedDeliverySnapshot) throw new Error("Feed dispatch snapshot unavailable");
        return inbox.feedDeliverySnapshot(config.name, input);
      },
      journalRetentionFloor: inbox.journalRetentionFloor
        ? () => inbox.journalRetentionFloor!()
        : undefined,
      rooms: (ids) => inbox.rooms(ids),
      senderNames: (ids) => inbox.senderNames(ids),
      callInbox: (name, input) => inbox.callInbox(name, input),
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
