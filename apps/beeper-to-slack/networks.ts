import type { FeedName } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { NetworkFeed } from "@-/ai.leonsilicon.services.beeper-to-slack";
import { discordFeed } from "@-/ai.leonsilicon.services.discord2slack";
import { instagramFeed } from "@-/ai.leonsilicon.services.instagram2slack";
import { linkedinFeed } from "@-/ai.leonsilicon.services.linkedin2slack";
import { redditFeed } from "@-/ai.leonsilicon.services.reddit2slack";
import { wechatFeed } from "@-/ai.leonsilicon.services.wechat2slack";
import { whatsappFeed } from "@-/ai.leonsilicon.services.whatsapp2slack";
import { xFeed } from "@-/ai.leonsilicon.services.x2slack";

export const networks = {
  discord2slack: discordFeed,
  instagram2slack: instagramFeed,
  linkedin2slack: linkedinFeed,
  reddit2slack: redditFeed,
  wechat2slack: wechatFeed,
  whatsapp2slack: whatsappFeed,
  x2slack: xFeed,
} as const satisfies Record<FeedName, NetworkFeed>;
