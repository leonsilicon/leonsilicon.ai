import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: {
      // Loaded by the fork's src/modules/leon/index.ts in NanoClaw's host process.
      "leon-host": "host.ts",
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
