import { bindings, defineConfig, exports, triggers, type WorkerConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

const objects = {
  SLACK_FEEDS: bindings.durableObject({ worker: "beeper-to-slack", exportName: "SlackFeed" }),
};

const base = {
  name: "beeper-to-slack",
  entrypoint: "worker.ts",
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  // No public routing: Beeper Inbox reaches it through service bindings.
  workersDev: false,
  previewUrls: false,
  exports: { SlackFeed: exports.durableObject({ storage: "sqlite" }) },
  observability: { enabled: true, headSamplingRate: 1 },
} satisfies WorkerConfig;

export default defineConfig(({ mode }) => ({
  worker:
    mode === "bootstrap"
      ? // `--mode bootstrap`, the first upload only: the real script and its SQLite class, with no
        // services or schedule.
        { ...base, triggers: [], env: objects }
      : {
          ...base,
          triggers: [triggers.scheduled({ schedule: "* * * * *" })],
          env: {
            ...objects,
            BEEPER_INBOX: bindings.worker({
              worker: "beeper-inbox",
              exportName: "BeeperFeedReader",
            }),
            SLACK_MARKER_READER: bindings.worker({ worker: "slack-as-leon" }),
            // Every var and secret comes from the root .env.schema (#beeper-to-slack, values in
            // Infisical), resolved and uploaded by `_varlock-cf deploy`
            // (@-/ai.leonsilicon.configs.varlock-cf).
            ...varlockBindings(),
          },
        },
}));
