import type { SlackPuppet } from "@-/ai.leonsilicon.services.beeper-contracts";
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
  BEEPER_INBOX: FeedInbox;
  SLACK_MARKERS?: Pick<SlackPuppet, "findMarker">;
}

export function feedEngine(
  state: DurableObjectState,
  env: FeedRuntime,
  config: NetworkFeed,
  transport: { slackURL: string; decisionsURL: string; fetch: Transport } = {
    slackURL: "https://slack.com/api",
    decisionsURL: "https://api.openai.com/v1",
    fetch: globalThis.fetch.bind(globalThis),
  },
): FeedEngine {
  const settings = settingsFor(config.name, env);
  return new FeedEngine({
    config,
    settings,
    inbox: env.BEEPER_INBOX,
    database: state.storage,
    alarm: state.storage,
    slack:
      settings &&
      new FeedSlack({
        fetch: transport.fetch,
        baseURL: transport.slackURL,
        token: settings.slackToken,
        markerReader: env.SLACK_MARKERS,
      }),
    decisionsURL: transport.decisionsURL,
    fetch: transport.fetch,
  });
}
