import { bindings, defineConfig, exports, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "paperclip-watchdog",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    // node:crypto's timingSafeEqual, for the bearer token.
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    // A Custom Domain; Cloudflare creates its DNS record and certificate on the first deploy.
    domains: ["paperclip-watchdog.leonsilicon.ai"],
    // The check. The object's alarm repeats it if this stops.
    triggers: [triggers.scheduled({ schedule: "*/2 * * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // One object, "paperclip": when the host last reported, and the messages Slack has not taken yet.
      MONITOR: bindings.durableObject({
        worker: "paperclip-watchdog",
        exportName: "MonitorObject",
      }),
      // And one "paperclip" BackupStore: the host's daily backup files, in its SQLite database.
      BACKUPS: bindings.durableObject({ worker: "paperclip-watchdog", exportName: "BackupStore" }),
      // Every var and secret comes from the root .env.schema (#paperclip-watchdog, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    exports: {
      MonitorObject: exports.durableObject({ storage: "sqlite" }),
      BackupStore: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
