import { bindings, defineConfig, exports, triggers, type WorkerConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

const objects = {
  GROK_RELAY: bindings.durableObject({ worker: "slack22grokbot", exportName: "GrokRelay" }),
  APPROVAL_STATE: bindings.durableObject({
    worker: "slack22grokbot",
    exportName: "GrokApprovalStateObject",
  }),
  GROK_BOX_STATE: bindings.durableObject({ worker: "slack22grokbot", exportName: "GrokBoxRepair" }),
};

const base = {
  name: "slack22grokbot",
  entrypoint: "worker.ts",
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: false,
  previewUrls: false,
  exports: {
    GrokRelay: exports.durableObject({ storage: "sqlite" }),
    GrokApprovalStateObject: exports.durableObject({ storage: "sqlite" }),
    GrokBoxRepair: exports.durableObject({ storage: "sqlite" }),
  },
  observability: { enabled: true, headSamplingRate: 1 },
} satisfies WorkerConfig;

export default defineConfig(({ mode }) => ({
  worker:
    mode === "bootstrap"
      ? // `--mode bootstrap`, the first upload only: the real script and its SQLite classes, with no
        // services, domain, schedule or rate limit.
        { ...base, triggers: [], env: objects }
      : {
          ...base,
          domains: ["slack22grokbot.leonsilicon.ai"],
          triggers: [triggers.scheduled({ schedule: "* * * * *" })],
          // The Beeper status pages (vpr -w build:beeper-sites), through `publicDir` in
          // vite.config.ts. The Worker runs first and serves a page only to browsers; see
          // @-/ai.leonsilicon.configs.cloudflare.
          assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
          env: {
            ...objects,
            ASSETS: bindings.assets(),
            GROK_ENROLL_LIMIT: bindings.rateLimit({
              namespace: "22022026",
              simple: { limit: 12, period: 60 },
            }),
            BEEPER_INBOX: bindings.worker({ worker: "beeper-inbox", exportName: "GrokInbox" }),
            BEEPER_GROK_SENDER: bindings.worker({
              worker: "beeper-inbox",
              exportName: "GrokSender",
            }),
            BEEPER_GROK_RESERVATIONS: bindings.worker({
              worker: "beeper-inbox",
              exportName: "GrokSendReservations",
            }),
            SLACK_PUPPET: bindings.worker({ worker: "slack-as-leon" }),
            GROK_ROSTER: bindings.worker({ worker: "grok-bot-roster" }),
            LINEAR_METADATA: bindings.worker({ worker: "linear-slack-sync" }),
            // This Worker's own entrypoints, by name.
            GROK_APPROVALS: bindings.worker({
              worker: "slack22grokbot",
              exportName: "GrokApprovals",
            }),
            GROK_REPAIR_HOST: bindings.worker({
              worker: "slack22grokbot",
              exportName: "GrokRepairHost",
            }),
            GROK_REPAIR_GATE: bindings.worker({
              worker: "slack22grokbot",
              exportName: "GrokRepairGate",
            }),
            // Every var and secret comes from the root .env.schema (#slack22grokbot, values in
            // Infisical), resolved and uploaded by `_varlock-cf deploy`
            // (@-/ai.leonsilicon.configs.varlock-cf).
            ...varlockBindings(),
          },
        },
}));
