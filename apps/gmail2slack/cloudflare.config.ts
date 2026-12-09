import { bindings, defineConfig, exports, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    // Keep the deployed script name so redeploys reuse FeedObject and its stored Gmail state.
    name: "gmail-feed",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate.
    domains: ["gmail2slack.leonsilicon.ai"],
    // Hourly backstop if the Durable Object loses its alarm.
    triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      FEED: bindings.durableObject({ worker: "gmail-feed", exportName: "FeedObject" }),
      // Every var and secret comes from the root .env.schema (#gmail2slack, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    exports: {
      FeedObject: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
