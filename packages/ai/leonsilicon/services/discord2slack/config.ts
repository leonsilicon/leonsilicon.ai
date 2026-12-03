import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const discordFeed = {
  name: "discord2slack",
  network: "discord",
  destination: "feed-discord",
} as const satisfies NetworkFeed;
