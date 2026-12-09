import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports, triggers } from "cf/config";

export default defineWorker({
  name: "beeper-account-test",
  entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-07",
  compatibilityFlags: ["nodejs_compat"],
  triggers: [triggers.queue({ name: "beeper-account-test-wakes", maxBatchTimeout: 1 })],
  env: {
    ACCOUNT: bindings.durableObject({
      worker: "beeper-account-test",
      exportName: "AccountFixture",
    }),
    WAKES: bindings.queue({ name: "beeper-account-test-wakes" }),
  },
  exports: {
    AccountFixture: exports.durableObject({ storage: "sqlite" }),
  },
});
