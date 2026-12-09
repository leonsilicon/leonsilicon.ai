import { bindings, defineConfig, exports } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "autolinear",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate.
    domains: ["autolinear.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // One per message: makes each intake happen once, however often it's asked for.
      INTAKE: bindings.durableObject({ worker: "autolinear", exportName: "IntakeObject" }),
      // slack22linear's own Durable Object, for handing it the channels autolinear opens (/adopt).
      SYNC: bindings.durableObject({ worker: "linear-slack-sync", exportName: "SyncObject" }),
      // Every var and secret comes from the root .env.schema (#autolinear, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    exports: {
      IntakeObject: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
