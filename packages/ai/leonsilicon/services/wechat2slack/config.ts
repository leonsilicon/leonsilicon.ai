import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";

export const wechatFeed = {
  name: "wechat2slack",
  network: "wechat",
  destination: "feed-wechat",
} as const satisfies NetworkFeed;
