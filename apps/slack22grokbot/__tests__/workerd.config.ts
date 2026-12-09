import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "slack22grokbot-workerd",
  entrypoint: fileURLToPath(new URL("workerd-fixture.ts", import.meta.url)),
  compatibilityDate: "2026-11-04",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    SLACK22GROKBOT_TEAM_ID: bindings.text("T00000001"),
    SLACK22GROKBOT_MCP_TOKEN: bindings.text("offline-mcp"),
    SLACK22GROKBOT_ADMIN_TOKEN: bindings.text("offline-admin"),
    SLACK_AS_LEON_PUBLIC_ORIGIN: bindings.text("https://slack.invalid"),
    SLACK_PUPPET_GROK_RELAY_TOKEN: bindings.text("offline-slack"),
    SLACK_PUPPET_GROK_MARKER_TOKEN: bindings.text("offline-slack-marker"),
    GROK_BOT_ROSTER_PUBLIC_ORIGIN: bindings.text("https://grok.invalid"),
    GROK_ROSTER_RELAY_TOKEN: bindings.text("offline-roster"),
    GROK_RELAY: bindings.durableObject({
      worker: "slack22grokbot-workerd",
      exportName: "GrokRelay",
    }),
    BEEPER_INBOX: bindings.worker({ worker: "slack22grokbot-workerd", exportName: "Inbox" }),
    BEEPER_GROK_SENDER: bindings.worker({ worker: "slack22grokbot-workerd", exportName: "Sender" }),
    BEEPER_GROK_RESERVATIONS: bindings.worker({
      worker: "slack22grokbot-workerd",
      exportName: "Sender",
    }),
    SLACK_PUPPET: bindings.worker({ worker: "slack22grokbot-workerd", exportName: "Upstreams" }),
    GROK_ROSTER: bindings.worker({ worker: "slack22grokbot-workerd", exportName: "Upstreams" }),
  },
  exports: {
    GrokRelay: exports.durableObject({ storage: "sqlite" }),
  },
});
