import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "linear-metadata-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    PUBLISHER: bindings.durableObject({
      worker: "linear-metadata-test",
      exportName: "TestPublisher",
    }),
  },
  exports: {
    TestPublisher: exports.durableObject({ storage: "sqlite" }),
  },
});
