import { bindings, defineConfig, exports, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "grokbot22zami",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain; Cloudflare creates its DNS record and certificate on the first deploy.
    domains: ["grokbot22zami.leonsilicon.ai"],
    // Re-arms the watcher's alarm if a deploy or an eviction dropped it.
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // One watcher: the 1Password requests it follows and the Zami devices to notify.
      WATCHER: bindings.durableObject({ worker: "grokbot22zami", exportName: "WatcherObject" }),
      // Every var and secret comes from the root .env.schema (#grokbot22zami, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    exports: {
      WatcherObject: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
