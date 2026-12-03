import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { affectedWorkers, readWorkspace } from "#deploy-targets";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const workspace = readWorkspace(root);

test("the Workers are the apps with a wrangler.jsonc, each with a deploy task", () => {
  const apps = workspace.workers.map((worker) => worker.app);
  assert.deepEqual(apps, [
    "autolinear",
    "beeper-inbox",
    "beeper-to-slack",
    "cronometer",
    "dailylinear",
    "feedwaker",
    "gmail2slack",
    "grok-bot-roster",
    "grokbot22zami",
    "kvm-pilot",
    "landing",
    "orcahermes-reference",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
  ]);
  const config = readFileSync(`${root}vite.config.ts`, "utf8");
  for (const app of apps)
    assert.ok(config.includes(`"deploy:${app}"`), `vite.config.ts has deploy:${app}`);
});

test("a change deploys exactly the Workers whose build it reaches", () => {
  const affected = (...files: string[]) => affectedWorkers(workspace, files);
  // Its own app and service.
  assert.deepEqual(affected("apps/gmail2slack/worker.ts"), ["gmail2slack"]);
  assert.deepEqual(affected("apps/feedwaker/worker.ts"), ["feedwaker"]);
  assert.deepEqual(affected("apps/beeper-inbox/worker.ts"), ["beeper-inbox"]);
  assert.deepEqual(affected("apps/beeper-to-slack/worker.ts"), ["beeper-to-slack"]);
  assert.deepEqual(affected("apps/slack22grokbot/worker.ts"), ["slack22grokbot"]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/beeper-matrix/client.ts"), [
    "beeper-inbox",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/grok-slack-approvals/approvals.ts"), [
    "beeper-inbox",
    "slack22grokbot",
  ]);
  assert.deepEqual(affected("apps/landing/wrangler.jsonc"), ["landing"]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/grok-bot-roster/roster.ts"), [
    "grok-bot-roster",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/grokbot22zami/watcher.ts"), [
    "beeper-inbox",
    "grokbot22zami",
    "slack22grokbot",
  ]);
  // A Python Worker: its entry, the upstream source it carries and its Python lockfile.
  assert.deepEqual(affected("apps/cronometer/src/serve.py"), ["cronometer"]);
  assert.deepEqual(affected("apps/cronometer/src/cronometer_mcp/client.py"), ["cronometer"]);
  assert.deepEqual(affected("apps/cronometer/uv.lock"), ["cronometer"]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/autolinear/intake.ts"), [
    "autolinear",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/dailylinear/daily.ts"), [
    "dailylinear",
  ]);
  // autolinear and dailylinear build on slack22linear's Linear client and helpers, so all go.
  assert.deepEqual(affected("packages/ai/leonsilicon/services/slack22linear/sync.ts"), [
    "autolinear",
    "beeper-to-slack",
    "dailylinear",
    "feedwaker",
    "slack22linear",
  ]);
  // They all import slack-as-leon's session client.
  assert.deepEqual(affected("packages/ai/leonsilicon/services/slack-as-leon/slack.ts"), [
    "autolinear",
    "beeper-to-slack",
    "dailylinear",
    "feedwaker",
    "slack-as-leon",
    "slack22linear",
  ]);
  // Shared inputs reach every Worker: the pages, the lockfile, the env schema.
  assert.deepEqual(affected("www/ai/leonsilicon/cronometer/index.html"), [
    "autolinear",
    "beeper-inbox",
    "beeper-to-slack",
    "cronometer",
    "dailylinear",
    "feedwaker",
    "gmail2slack",
    "grok-bot-roster",
    "grokbot22zami",
    "kvm-pilot",
    "landing",
    "orcahermes-reference",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
  ]);
  assert.deepEqual(affected("bun.lock"), [
    "autolinear",
    "beeper-inbox",
    "beeper-to-slack",
    "cronometer",
    "dailylinear",
    "feedwaker",
    "gmail2slack",
    "grok-bot-roster",
    "grokbot22zami",
    "kvm-pilot",
    "landing",
    "orcahermes-reference",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/configs/cloudflare/page.ts"), [
    "autolinear",
    "beeper-inbox",
    "beeper-to-slack",
    "cronometer",
    "dailylinear",
    "feedwaker",
    "gmail2slack",
    "grok-bot-roster",
    "grokbot22zami",
    "kvm-pilot",
    "landing",
    "orcahermes-reference",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/feed-common/decisions.ts"), [
    "beeper-to-slack",
    "feedwaker",
    "gmail2slack",
    "slack22linear",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/waker/waker.ts"), [
    "beeper-to-slack",
    "feedwaker",
    "slack22linear",
  ]);
  // Things that don't run on Cloudflare: the mini, Hermes, docs and tests.
  assert.deepEqual(affected("apps/beeperd/main.go"), []);
  assert.deepEqual(affected("apps/beeperd/internal/inbox/inbox.go"), []);
  assert.deepEqual(
    affected("apps/beeper-inbox/__tests__/assembly.test.ts", "apps/beeperd/SERVERLESS.md"),
    [],
  );
  assert.deepEqual(affected("apps/hermes-plugin-leon/slack_as_leon_guard/__init__.py"), []);
  assert.deepEqual(affected("README.md", "apps/slack-as-leon/README.md"), []);
  assert.deepEqual(
    affected("packages/ai/leonsilicon/services/slack-as-leon/__tests__/service.test.ts"),
    [],
  );
});
