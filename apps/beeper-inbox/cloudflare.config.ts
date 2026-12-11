import { bindings, defineConfig, exports, triggers, type WorkerConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

const objects = {
  ACCOUNT: bindings.durableObject({
    worker: "beeper-inbox",
    exportName: "BeeperAccount",
  }),
  CODEX: bindings.durableObject({
    worker: "beeper-inbox",
    exportName: "CodexRelay",
  }),
  LINEAR: bindings.durableObject({
    worker: "beeper-inbox",
    exportName: "LinearMetadata",
  }),
};

const base = {
  name: "beeper-inbox",
  entrypoint: "worker.ts",
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: false,
  previewUrls: false,
  exports: {
    BeeperAccount: exports.durableObject({ storage: "sqlite" }),
    CodexRelay: exports.durableObject({ storage: "sqlite" }),
    LinearMetadata: exports.durableObject({ storage: "sqlite" }),
  },
  observability: { enabled: true, headSamplingRate: 1 },
} satisfies WorkerConfig;

/** The shadow profile's bindings (Stage 1 of the Beeper move, SERVERLESS-RUNBOOK.md). */
export const shadowEnv = {
  ...objects,
  BEEPER_MATRIX_PUSH_LIMIT: bindings.rateLimit({
    namespace: "22032026",
    simple: { limit: 120, period: 60 },
  }),
  BEEPER_MATRIX_ORIGIN: bindings.text("https://matrix.beeper.com"),
  BEEPER_INBOX_PUBLIC_ORIGIN: bindings.text("https://beeper-inbox.leonsilicon.ai"),
  BEEPER_INBOX_ADMIN_TOKEN: bindings.secret(),
  BEEPER_INBOX_SESSION_WRAP_KEY: bindings.secret(),
  BEEPER_INBOX_PUSH_KEY: bindings.secret(),
  // Last, so nothing can replace it: the Worker answers only its shadow admin routes and its cron
  // only keeps retention, so it posts and sends nothing.
  BEEPER_SHADOW_ONLY: bindings.text("1"),
};

export default defineConfig(({ mode }) => ({
  worker:
    mode === "bootstrap"
      ? // `--mode bootstrap`, the first upload only: the real script and its SQLite classes, with no
        // services, domain, schedule or resources.
        { ...base, triggers: [], env: objects }
      : mode === "shadow"
        ? // `--mode shadow`, Stage 1: the inbox reads alongside the host daemon and writes nothing.
          // Its domain and minute cron, its Durable Objects and push rate limit, and exactly the three
          // secrets the runbook names. No queues, bucket, assets, services or Varlock items, so it
          // reaches no other Worker. Uploaded by .github/workflows/beeper-stage1.yml.
          {
            ...base,
            domains: ["beeper-inbox.leonsilicon.ai"],
            triggers: [triggers.scheduled({ schedule: "* * * * *" })],
            env: shadowEnv,
          }
        : {
            ...base,
            domains: ["beeper-inbox.leonsilicon.ai"],
            triggers: [
              triggers.scheduled({ schedule: "* * * * *" }),
              triggers.queue({
                name: "beeper-journal-wake",
                maxBatchSize: 10,
                maxBatchTimeout: 1,
                maxRetries: 5,
                deadLetterQueue: "beeper-journal-wake-dlq",
              }),
              triggers.queue({
                name: "beeper-journal-wake-dlq",
                maxBatchSize: 10,
                maxBatchTimeout: 5,
                maxRetries: 5,
              }),
            ],
            // The Beeper status pages (vpr -w build:beeper-sites), through `publicDir` in
            // vite.config.ts. The Worker runs first and serves a page only to browsers; see
            // @-/ai.leonsilicon.configs.cloudflare.
            assets: {
              runWorkerFirst: true,
              htmlHandling: "none",
              notFoundHandling: "none",
            },
            env: {
              ...objects,
              ASSETS: bindings.assets(),
              BEEPER_ATTACHMENTS: bindings.r2({ name: "beeper-attachments" }),
              BEEPER_MATRIX_PUSH_LIMIT: bindings.rateLimit({
                namespace: "22032026",
                simple: { limit: 120, period: 60 },
              }),
              BEEPER_JOURNAL_WAKE: bindings.queue({
                name: "beeper-journal-wake",
              }),
              BEEPER_TO_SLACK: bindings.worker({
                worker: "beeper-to-slack",
                exportName: "FeedWakes",
              }),
              FEED_CONTROLS: bindings.worker({
                worker: "beeper-to-slack",
                exportName: "FeedControls",
              }),
              SLACK22GROKBOT: bindings.worker({
                worker: "slack22grokbot",
                exportName: "GrokJournalWakes",
              }),
              GROK_CONTROLS: bindings.worker({
                worker: "slack22grokbot",
                exportName: "GrokControls",
              }),
              SLACK_PUPPET: bindings.worker({ worker: "slack-as-leon" }),
              LINEAR_SNAPSHOT: bindings.worker({ worker: "linear-slack-sync" }),
              // Every var and secret comes from the root .env.schema (#beeper-inbox, values in
              // Infisical), resolved and uploaded by `_varlock-cf deploy`
              // (@-/ai.leonsilicon.configs.varlock-cf).
              ...varlockBindings(),
            },
          },
}));
