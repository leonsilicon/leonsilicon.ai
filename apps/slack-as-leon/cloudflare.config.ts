import { bindings, defineConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "slack-as-leon",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate. slack-puppet is the name since
    // 2026-11-19; slack-as-leon stays as a second route until no client uses it.
    domains: ["slack-puppet.leonsilicon.ai", "slack-as-leon.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      RATE: bindings.kv({ id: "62f151bf8e494860a63306319290ab8b" }),
      // Every var and secret comes from the root .env.schema (#slack-as-leon, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
