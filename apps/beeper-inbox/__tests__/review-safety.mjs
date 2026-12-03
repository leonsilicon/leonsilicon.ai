import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createWorkerdHarness } from "@-/ai.leonsilicon.testing.beeper-integrations";

test("inbox reader bindings do not return a raw account capability", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.wrangler/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "safety-review-"));
  const harness = await createWorkerdHarness();
  t.after(async () => {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  });

  const common = {
    compatibility_date: "2026-11-11",
    compatibility_flags: ["nodejs_compat"],
  };
  const inbox = join(dir, "inbox.json");
  const caller = join(dir, "caller.json");
  await writeFile(
    inbox,
    JSON.stringify({
      ...common,
      name: "review-inbox",
      main: fileURLToPath(new URL("../worker.ts", import.meta.url)),
      durable_objects: { bindings: [{ name: "ACCOUNT", class_name: "BeeperAccount" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["BeeperAccount"] }],
    }),
  );
  await writeFile(
    caller,
    JSON.stringify({
      ...common,
      name: "review-caller",
      main: "caller.mjs",
      services: [
        { binding: "FEEDS", service: "review-inbox", entrypoint: "InboxService" },
        { binding: "GROK", service: "review-inbox", entrypoint: "GrokInbox" },
      ],
    }),
  );
  await writeFile(
    join(dir, "caller.mjs"),
    `
export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/healthz") return new Response("ok");
    const peers = [env.FEEDS, env.GROK];
    const modes = await Promise.all(peers.map((peer) => peer.mode()));
    const hasAccount = await Promise.all(peers.map(async (peer) => {
      try {
        using account = await peer.account;
        return account != null;
      } catch {
        return false;
      }
    }));
    return Response.json({ modes, hasAccount });
  },
};
`,
  );
  const runtime = await harness.start({ configs: [caller, inbox] });
  const response = await runtime.fetch(runtime.origin + "/check");
  assert.equal(response.status, 200, runtime.diagnostics());
  const { modes, hasAccount } = await response.json();
  assert.deepEqual(modes, [
    { mode: "off", generation: 0 },
    { mode: "off", generation: 0 },
  ]);
  assert.deepEqual(hasAccount, [false, false]);
});
