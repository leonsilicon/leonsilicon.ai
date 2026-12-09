import { bindings, defineConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "cronometer",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    // node:crypto's timingSafeEqual, for the bearer token.
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    // A Custom Domain; Cloudflare issues its certificate. Until 2026-11-21 this hostname belonged to
    // the ai-edge Worker (since removed), which forwarded it to the Mac mini.
    domains: ["cronometer.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // Workers VPC service "paperclip-cronometer": HTTP to 127.0.0.1:7901 (src/serve.py) on the
      // Paperclip host, through Cloudflare Tunnel "paperclip-host" (3cae68bd-b634-4b60-953d-3d6196f9735e).
      // The tunnel has no public hostname: this binding is the only way in.
      PAPERCLIP: bindings.vpcService({
        id: "01a233cd-d3f8-76a3-a441-d893cda21e5d",
        dev: { remote: true },
      }),
      // The Worker's one secret, CRONOMETER_HTTP_TOKEN, from the root .env.schema (#cronometer, value in
      // Infisical), resolved and uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
