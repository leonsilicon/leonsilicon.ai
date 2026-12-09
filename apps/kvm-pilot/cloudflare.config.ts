import { bindings, defineConfig } from "cf/config";
import { varlockBindings } from "@-/ai.leonsilicon.configs.varlock-cf";

export default defineConfig({
  worker: {
    name: "kvm-pilot",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-08",
    // node:crypto's timingSafeEqual, for the bearer token.
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    // A Custom Domain; Cloudflare creates its DNS record and certificate on the first deploy.
    domains: ["kvm-pilot.leonsilicon.ai"],
    // The Vite build of www/ (vp build), through `publicDir` in vite.config.ts. The Worker runs first
    // and serves a page only to browsers; see @-/ai.leonsilicon.configs.cloudflare.
    assets: { runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      // Workers VPC service "paperclip-kvm-pilot": HTTP to 127.0.0.1:7902 (src/serve.py) on the
      // Paperclip host, through Cloudflare Tunnel "paperclip-host" (3cae68bd-b634-4b60-953d-3d6196f9735e),
      // which apps/cronometer shares. The tunnel has no public hostname: this binding is the only way in.
      PAPERCLIP: bindings.vpcService({
        id: "01a23748-b141-7782-a037-1b6a3150f0e7",
        dev: { remote: true },
      }),
      // The Worker's one secret, KVM_PILOT_HTTP_TOKEN, from the root .env.schema (#kvm-pilot, value in
      // Infisical), resolved and uploaded by `_varlock-cf deploy` (@-/ai.leonsilicon.configs.varlock-cf).
      ...varlockBindings(),
    },
    observability: { enabled: true, headSamplingRate: 1 },
  },
});
