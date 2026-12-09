import { bindings, defineConfig, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "grok-bot-roster",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate. The Worker kept its first name,
    // grok-bot-roster; its host has been grokbot-admin since 2026-11-21.
    domains: ["grokbot-admin.leonsilicon.ai"],
    // Daily: refresh the sign-in once it has less than 30 days of its 60 left.
    triggers: [triggers.scheduled({ schedule: "17 9 * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // `session`: Leon's Grok Bot sign-in for this service (written at setup, then by each refresh).
      STATE: bindings.kv({ id: "d3d601cd3e194d688510d90f77c1daf0" }),
      // Every var and secret comes from the root .env.schema (#grok-bot-roster, values in Infisical), resolved and
      // uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
