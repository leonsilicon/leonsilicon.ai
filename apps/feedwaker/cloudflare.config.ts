import { bindings, defineConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "feedwaker",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    domains: ["feedwaker.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      SYNC: bindings.durableObject({ worker: "linear-slack-sync", exportName: "SyncObject" }),
      // Every var and secret comes from the root .env.schema (#feedwaker, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
