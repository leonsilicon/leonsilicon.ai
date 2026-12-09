import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-codex-relay-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    RELAY: bindings.durableObject({ worker: "beeper-codex-relay-test", exportName: "TestCodex" }),
  },
  exports: {
    TestCodex: exports.durableObject({ storage: "sqlite" }),
  },
});
