import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "leonsilicon-landing",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-11",
    workersDev: false,
    previewUrls: false,
    domains: ["leonsilicon.ai"],
  },
});
