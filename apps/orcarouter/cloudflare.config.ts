import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "orcarouter",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-11",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain; Cloudflare creates its DNS record and certificate on the first deploy.
    domains: ["orcarouter.leonsilicon.ai"],
    // The Vite build of www/ (vp build), with the router's one-file build beside the page
    // (bundle.vite.config.ts), through `publicDir` in vite.config.ts. The Worker runs first and
    // serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
