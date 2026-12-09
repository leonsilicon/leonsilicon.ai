import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-foundation-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
  env: {
    SMOKE: bindings.durableObject({ worker: "beeper-foundation-test", exportName: "SmokeObject" }),
  },
  exports: { SmokeObject: exports.durableObject({ storage: "sqlite" }) },
});
