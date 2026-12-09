import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-slack-ingress-test",
  // The app's relay handler, wrapped with a test SQLite object.
  entrypoint: fileURLToPath(
    new URL("../../../../../../apps/slack22linear/__tests__/relay-worker.ts", import.meta.url),
  ),
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    SLACK_RELAY_TEAM_ID: bindings.text("TLOCAL"),
    SLACK_LEON_USER_ID: bindings.text("UOWNER"),
    SLACK_PAPERCLIP_USER_ID: bindings.text("UPAPERCLIP"),
    LINEAR_SYNC_SLACK_SIGNING_SECRET: bindings.text("signed-slack-fixture"),
    LINEAR_WEBHOOK_SECRET: bindings.text("signed-linear-fixture"),
    LINEAR_SYNC_ADMIN_TOKEN: bindings.text("admin-fixture"),
    SYNC: bindings.durableObject({ worker: "beeper-slack-ingress-test", exportName: "TestSync" }),
  },
  exports: {
    TestSync: exports.durableObject({ storage: "sqlite" }),
  },
});
