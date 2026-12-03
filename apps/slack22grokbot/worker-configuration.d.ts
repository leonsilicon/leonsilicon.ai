// Wrangler-generated binding shape, kept in module scope so Node tests retain their own globals.
import type { DurableObjectNamespace } from "@cloudflare/workers-types/index.ts";
import type { GrokRelay } from "#worker";

export interface Slack22GrokbotBindings {
  GROK_RELAY: DurableObjectNamespace<GrokRelay>;
}
