import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const instagramFeed = {
  name: "instagram2slack",
  network: "instagram",
  destination: "feed-instagram",
} as const satisfies NetworkFeed;
