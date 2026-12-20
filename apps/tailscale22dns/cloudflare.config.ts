import { defineConfig, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "tailscale22dns",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-12-19",
    workersDev: false,
    previewUrls: false,
    // Only for /healthz; the work is the schedule's.
    domains: ["tailscale22dns.leonsilicon.ai"],
    // Every five minutes: a new or renamed machine has its name within minutes. A run that finds the
    // zone in step changes nothing.
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    env: {
      // Every var and secret comes from the root .env.schema (#tailscale22dns, values in Infisical),
      // resolved and uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
