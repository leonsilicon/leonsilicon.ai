import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const whatsappFeed = {
  name: "whatsapp2slack",
  network: "whatsapp",
  destination: "feed-whatsapp",
} as const satisfies NetworkFeed;
