import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createWorkerdHarness } from "@-/ai.leonsilicon.testing.beeper-integrations";

void test("bootstrap handlers serve only health and inactive responses without credentials", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.wrangler/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "bootstrap-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(dir, "feed-probe.json");
  await writeFile(
    probe,
    JSON.stringify({
      name: "bootstrap-review-probe",
      main: "feed-probe.mjs",
      compatibility_date: "2026-11-11",
      services: [{ binding: "FEED", service: "beeper-to-slack" }],
    }),
  );
  await writeFile(
    join(dir, "feed-probe.mjs"),
    `export default { fetch(request, env) {
      return new URL(request.url).pathname === "/healthz"
        ? new Response("ready") : env.FEED.fetch(request);
    }};`,
  );
  const profiles = {
    "beeper-inbox": [
      ["GET", "/healthz", 200],
      ["GET", "/", 404],
      ["POST", "/_matrix/push/v1/notify", 503],
      ["POST", "/mcp", 401],
      ["GET", "/admin/status", 401],
      ["POST", "/routes/codex", 401],
    ],
    "beeper-to-slack": [
      ["GET", "/", 404],
      ["POST", "/admin/deliveries", 404],
    ],
    slack22grokbot: [
      ["GET", "/healthz", 200],
      ["GET", "/", 404],
      ["POST", "/mcp", 404],
      ["POST", "/slack/interactivity", 404],
      ["POST", "/repair/request", 404],
      ["POST", "/box/enroll", 404],
    ],
  } as const;
  for (const [app, routes] of Object.entries(profiles)) {
    const harness = await createWorkerdHarness();
    try {
      const config = `apps/${app}/wrangler.bootstrap.jsonc`;
      const runtime = await harness.start({
        configs: app === "beeper-to-slack" ? [probe, config] : [config],
      });
      for (const [method, path, status] of routes) {
        const response = await runtime.fetch(new URL(path, runtime.origin), {
          method,
          ...(method === "POST"
            ? {
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: "{}",
              }
            : {}),
        });
        const body = await response.text();
        assert.equal(response.status, status, `${app} ${method} ${path} ${body}`);
        if (path === "/healthz") assert.equal(JSON.parse(body).up, true);
      }
    } finally {
      await harness.close();
    }
  }
});
