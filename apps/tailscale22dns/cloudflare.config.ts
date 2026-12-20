import { bindings, defineConfig, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "tailscale22dns",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-12-19",
    workersDev: false,
    previewUrls: false,
    // For its page and /healthz; the work is the schedule's.
    domains: ["tailscale22dns.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    // Every five minutes: a new or renamed machine has its name within minutes. A run that finds the
    // zone in step changes nothing.
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    env: {
      ASSETS: bindings.assets(),
      // Every var and secret comes from the root .env.schema (#tailscale22dns, values in Infisical),
      // resolved and uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
