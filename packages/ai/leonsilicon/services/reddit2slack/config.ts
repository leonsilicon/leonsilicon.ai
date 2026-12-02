import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const redditFeed = {
  name: "reddit2slack",
  network: "reddit",
  destination: "feed-reddit",
} as const satisfies NetworkFeed;
