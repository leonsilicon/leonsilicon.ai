import { bindings, defineConfig, exports, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "dailylinear",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate.
    domains: ["dailylinear.leonsilicon.ai"],
    // The safety net, hourly: a run does only what's missing, and sets the midnight alarm again should
    // it have been lost. The day itself starts on the Durable Object's alarm.
    triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // One instance (`daily`): it runs one day at a time and wakes itself at midnight in Toronto.
      DAILY: bindings.durableObject({ worker: "dailylinear", exportName: "DailyObject" }),
      // Every var and secret comes from the root .env.schema (#dailylinear, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    exports: {
      DailyObject: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
