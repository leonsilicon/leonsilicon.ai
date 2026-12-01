import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: {
      manifest: "manifest.ts",
      worker: "worker.ts",
    },
    format: "esm",
    platform: "node",
    outDir: "dist",
    clean: true,
    dts: false,
    fixedExtension: false,
    deps: {
      alwaysBundle: [/.*/],
      onlyBundle: false,
    },
  },
});
