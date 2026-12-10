import { bindings, defineConfig, exports, triggers } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

/**
 * The relay's two Workers exist only once the Beeper rollout has uploaded them, and a binding to a
 * Worker that does not exist fails the upload. Until both release variables say so, the sync is
 * uploaded without them: `relayWorkspace()` in worker.ts then finds no relay, and Slack and Linear
 * are handled as before the relay was written.
 */
export const relayReleased = (env: Record<string, string | undefined> = process.env): boolean =>
  env.BEEPER_CONNECTED_RELEASE === "enabled" && env.BEEPER_SLACK_INGRESS_RELEASE === "enabled";

export default defineConfig(() => ({
  worker: {
    // Deploy to the existing script so SyncObject keeps its queue and mappings.
    name: "linear-slack-sync",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    workersDev: false,
    previewUrls: false,
    // A Custom Domain per hostname; Cloudflare issues its certificate.
    domains: ["linear-slack.leonsilicon.ai"],
    // Once a day (08:00 UTC, 03:00 or 04:00 in Toronto), the safety net: repairs anything a missed
    // webhook left behind and resets every issue's timer. Times themselves go off on the Durable
    // Object's alarm.
    triggers: [triggers.scheduled({ schedule: "0 8 * * *" })],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      ...(relayReleased()
        ? {
            SLACK22GROKBOT: bindings.worker({
              worker: "slack22grokbot",
              exportName: "GrokService",
            }),
            BEEPER_SLACK_EVENTS: bindings.worker({
              worker: "beeper-inbox",
              exportName: "BeeperSlackEvents",
            }),
          }
        : {}),
      SYNC: bindings.durableObject({ worker: "linear-slack-sync", exportName: "SyncObject" }),
      WAKER: bindings.durableObject({ worker: "linear-slack-sync", exportName: "WakerObject" }),
      // Every var and secret comes from the root .env.schema (#slack22linear, values in Infisical),
      // resolved and uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    // The live classes. Wrangler's migrations created SyncObject (v1) and AutotriggerObject (v2) and
    // renamed AutotriggerObject to WakerObject (v3, Leon, 2026-11-28), keeping each object's storage;
    // all three are applied.
    exports: {
      SyncObject: exports.durableObject({ storage: "sqlite" }),
      WakerObject: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
}));
