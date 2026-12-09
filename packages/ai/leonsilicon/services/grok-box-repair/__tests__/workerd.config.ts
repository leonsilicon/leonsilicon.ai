import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-box-repair-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
  env: {
    BOX: bindings.durableObject({ worker: "beeper-box-repair-test", exportName: "TestBox" }),
  },
  exports: {
    TestBox: exports.durableObject({ storage: "sqlite" }),
  },
});
