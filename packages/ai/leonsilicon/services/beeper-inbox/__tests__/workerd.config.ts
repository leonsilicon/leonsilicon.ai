import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-inbox-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-07",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    DEVICE: bindings.durableObject({ worker: "beeper-inbox-test", exportName: "InboxTestObject" }),
    MEDIA: bindings.r2({ name: "beeper-inbox-test-media" }),
  },
  exports: {
    InboxTestObject: exports.durableObject({ storage: "sqlite" }),
  },
});
