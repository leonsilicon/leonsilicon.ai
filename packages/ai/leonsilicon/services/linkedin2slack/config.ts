import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const linkedinFeed = {
  name: "linkedin2slack",
  network: "linkedin",
  destination: "feed-linkedin",
} as const satisfies NetworkFeed;
