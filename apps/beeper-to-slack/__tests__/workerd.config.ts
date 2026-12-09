import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-feeds-test",
  entrypoint: fileURLToPath(new URL("workerd-worker.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
  env: {
    SLACK_FEEDS: bindings.durableObject({
      worker: "beeper-feeds-test",
      exportName: "TestSlackFeed",
    }),
    FIXTURE_INBOX: bindings.worker({
      worker: "beeper-feeds-test-inbox",
      exportName: "FixtureInbox",
    }),
  },
  exports: {
    TestSlackFeed: exports.durableObject({ storage: "sqlite" }),
  },
});
