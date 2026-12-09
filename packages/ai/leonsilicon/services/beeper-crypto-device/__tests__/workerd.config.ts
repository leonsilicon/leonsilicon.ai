import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-crypto-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-07",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    DEVICE: bindings.durableObject({ worker: "beeper-crypto-test", exportName: "TestDevice" }),
  },
  exports: {
    TestDevice: exports.durableObject({ storage: "sqlite" }),
  },
});
