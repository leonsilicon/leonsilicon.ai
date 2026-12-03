import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const xFeed = {
  name: "x2slack",
  network: "x",
  destination: "feed-x",
} as const satisfies NetworkFeed;
