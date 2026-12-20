import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { affectedWorkers, connectedBeeperApps, readWorkspace } from "#deploy-targets";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const workspace = readWorkspace(root);

test("the Workers are the apps with a cf config, each with a deploy task", () => {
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
    "orcarouter",
    "paperclip-watchdog",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
    "tailscale22dns",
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
    "slack22grokbot",
  ]);
  assert.deepEqual(affected("beeper-sites.vite.config.mjs"), ["beeper-inbox", "slack22grokbot"]);
  assert.deepEqual(affected("apps/landing/cloudflare.config.ts"), ["landing"]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/tailscale22dns/plan.ts"), [
    "tailscale22dns",
  ]);
  // The router's code is in the file the site offers for download.
  assert.deepEqual(affected("packages/ai/leonsilicon/services/orcarouter/fusion.ts"), [
    "orcarouter",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/grok-bot-roster/roster.ts"), [
    "grok-bot-roster",
  ]);
  assert.deepEqual(affected("packages/ai/leonsilicon/services/grokbot22zami/watcher.ts"), [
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
    "orcarouter",
    "paperclip-watchdog",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
    "tailscale22dns",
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
    "orcarouter",
    "paperclip-watchdog",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
    "tailscale22dns",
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
    "orcarouter",
    "paperclip-watchdog",
    "slack-as-leon",
    "slack22grokbot",
    "slack22linear",
    "tailscale22dns",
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
  // Things that don't run on Cloudflare: the Paperclip host, docs and tests.
  assert.deepEqual(affected("apps/beeperd/main.go"), []);
  assert.deepEqual(affected("apps/beeperd/internal/inbox/inbox.go"), []);
  assert.deepEqual(
    affected("apps/beeper-inbox/__tests__/assembly.test.ts", "apps/beeperd/SERVERLESS.md"),
    [],
  );
  assert.deepEqual(affected("apps/orca-device/_orca-device.ts"), []);
  assert.deepEqual(affected("README.md", "apps/slack-as-leon/README.md"), []);
  assert.deepEqual(
    affected("packages/ai/leonsilicon/services/slack-as-leon/__tests__/service.test.ts"),
    [],
  );
});

const planner = fileURLToPath(new URL("../_deploy-targets.ts", import.meta.url));

test("CI holds the three new Workers until bootstrap and never the Slack receiver", () => {
  const all = workspace.workers.map(({ app }) => app);
  const released = [...connectedBeeperApps];
  const fresh = released.filter((app) => app !== "slack22linear");
  const before = all.filter((app) => !fresh.includes(app));
  const plan = (args: string[], release = "", ingress = "") =>
    spawnSync(process.execPath, [planner, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        BEEPER_CONNECTED_RELEASE: release,
        BEEPER_SLACK_INGRESS_RELEASE: ingress,
      },
    });
  assert.ok(before.includes("slack22linear"));
  for (const args of [["--all"], ["--only", "all"], ["--base", "0"]]) {
    const result = plan(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), before);
    // The receiver's release alone lets none of the new Workers through.
    assert.deepEqual(JSON.parse(plan(args, "", "enabled").stdout), before);
  }
  const push = plan(["--base", "HEAD", "--head", "HEAD"]);
  assert.equal(push.status, 0, push.stderr);
  assert.ok(JSON.parse(push.stdout).every((app: string) => !fresh.includes(app)));
  // Asked for by name, the receiver goes whatever the variables say.
  for (const [release, ingress] of [
    ["", ""],
    ["enabled", ""],
    ["", "enabled"],
    ["enabled", "enabled"],
  ]) {
    const alone = plan(["--only", "slack22linear"], release, ingress);
    assert.equal(alone.status, 0, alone.stderr);
    assert.deepEqual(JSON.parse(alone.stdout), ["slack22linear"]);
  }
  const request = ["--only", released.join(",")];
  assert.equal(plan(request).status, 2);
  assert.equal(plan(request, "", "enabled").status, 2);
  assert.equal(plan(["--only", fresh.join(",")]).status, 2);
  assert.deepEqual(JSON.parse(plan(["--only", fresh.join(",")], "enabled").stdout), fresh);
  assert.deepEqual(JSON.parse(plan(request, "enabled").stdout), released);
  assert.deepEqual(JSON.parse(plan(["--all"], "enabled").stdout), all);
  assert.deepEqual(JSON.parse(plan(request, "enabled", "enabled").stdout), released);
  assert.deepEqual(JSON.parse(plan(["--all"], "enabled", "enabled").stdout), all);
});

interface Binding {
  type: string;
  worker?: string;
  exportName?: string;
}

/** The parts of a Worker in `cloudflare.config.ts` the first uploads depend on. */
interface Profile {
  name: string;
  entrypoint: string;
  workersDev?: boolean;
  previewUrls?: boolean;
  domains?: unknown;
  routes?: unknown;
  triggers?: unknown;
  assets?: unknown;
  exports?: unknown;
  env?: Record<string, Binding>;
}

/** The app's Worker as `cf deploy --mode <mode>` sees it. */
async function profile(app: string, mode = "production"): Promise<Profile> {
  const context = { mode, isPreview: false };
  const { default: config } = await import(
    new URL(`apps/${app}/cloudflare.config.ts`, pathToFileURL(root)).href
  );
  const project = await (typeof config === "function" ? config(context) : config);
  return typeof project.worker === "function" ? project.worker(context) : project.worker;
}

/** Runs `body` with the two release variables set as given, and puts back what was there. */
async function released<T>(connected: string, ingress: string, body: () => Promise<T>): Promise<T> {
  const keep = [process.env.BEEPER_CONNECTED_RELEASE, process.env.BEEPER_SLACK_INGRESS_RELEASE];
  process.env.BEEPER_CONNECTED_RELEASE = connected;
  process.env.BEEPER_SLACK_INGRESS_RELEASE = ingress;
  try {
    return await body();
  } finally {
    for (const [index, name] of (
      ["BEEPER_CONNECTED_RELEASE", "BEEPER_SLACK_INGRESS_RELEASE"] as const
    ).entries()) {
      const value = keep[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("the Slack receiver is uploaded without the relay's Workers until both are released", async () => {
  const connected = await released("enabled", "enabled", () => profile("slack22linear"));
  const relays = Object.entries(connected.env ?? {}).filter(
    ([, binding]) => binding.type === "worker",
  );
  assert.deepEqual(
    relays.map(([name, binding]) => [name, binding.worker, binding.exportName]),
    [
      ["SLACK22GROKBOT", "slack22grokbot", "GrokService"],
      ["BEEPER_SLACK_EVENTS", "beeper-inbox", "BeeperSlackEvents"],
    ],
  );
  for (const [release, ingress] of [
    ["", ""],
    ["enabled", ""],
    ["", "enabled"],
    ["true", "true"],
  ] as const) {
    const alone = await released(release, ingress, () => profile("slack22linear"));
    // Nothing that has to exist somewhere else, and everything else as in the connected upload.
    assert.deepEqual(
      Object.values(alone.env ?? {}).filter((binding) => binding.type === "worker"),
      [],
      `${release}/${ingress}`,
    );
    const { SLACK22GROKBOT: _grok, BEEPER_SLACK_EVENTS: _events, ...rest } = connected.env ?? {};
    assert.deepEqual(alone.env, rest, `${release}/${ingress}`);
    assert.deepEqual({ ...alone, env: undefined }, { ...connected, env: undefined });
    assert.deepEqual(
      [alone.env?.SYNC, alone.env?.WAKER],
      [
        { type: "durable-object", worker: "linear-slack-sync", exportName: "SyncObject" },
        { type: "durable-object", worker: "linear-slack-sync", exportName: "WakerObject" },
      ],
    );
  }
});

test("first uploads register real entrypoints and SQLite classes without external dependencies", async () => {
  const available = new Map([
    ["slack-as-leon", "slack-as-leon"],
    ["grok-bot-roster", "grok-bot-roster"],
    ["linear-slack-sync", "slack22linear"],
  ]);
  const bootstrap = ["beeper-inbox", "beeper-to-slack", "slack22grokbot"];
  for (const app of bootstrap) {
    const inert = await profile(app, "bootstrap");
    const connected = await profile(app);
    for (const key of ["name", "entrypoint", "exports"] as const)
      assert.deepEqual(inert[key], connected[key], `${app} ${key}`);
    assert.equal(inert.workersDev, false);
    assert.equal(inert.previewUrls, false);
    assert.deepEqual(inert.triggers, [], app);
    for (const key of ["domains", "routes", "assets"] as const)
      assert.equal(inert[key], undefined, `${app} ${key}`);
    // Only the Worker's own Durable Objects, bound as the connected upload binds them.
    for (const [name, binding] of Object.entries(inert.env ?? {})) {
      assert.deepEqual(
        binding,
        { type: "durable-object", worker: inert.name, exportName: binding.exportName },
        `${app} ${name}`,
      );
      assert.deepEqual(connected.env?.[name], binding, `${app} ${name}`);
    }
    available.set(inert.name, app);
  }
  for (const app of connectedBeeperApps)
    for (const binding of Object.values(
      (await released("enabled", "enabled", () => profile(app))).env ?? {},
    )) {
      if (binding.type !== "worker" || !binding.worker) continue;
      const target = available.get(binding.worker);
      assert.ok(target, `${app} binds unavailable ${binding.worker}`);
      if (binding.exportName) {
        const { entrypoint } = await profile(
          target,
          bootstrap.includes(target) ? "bootstrap" : undefined,
        );
        const source = readFileSync(`${root}apps/${target}/${entrypoint}`, "utf8");
        assert.match(
          source,
          new RegExp(
            `export\\s+(?:class\\s+${binding.exportName}\\b|\\{[^}]*\\b${binding.exportName}\\b)`,
          ),
          `${app} binds unregistered ${binding.worker}.${binding.exportName}`,
        );
      }
    }
});

test("Grok's legacy env contains the full daemon configuration and the Worker uses separate scopes", () => {
  const schema = readFileSync(`${root}.env.schema`, "utf8");
  const tag = (name: string) =>
    Object.keys(
      parseEnv(
        [...schema.matchAll(/^# @tag\(([^)]+)\)[^\n]*\n([A-Z0-9_]+)=.*$/gm)]
          .filter(([, tags]) =>
            tags
              .split(",")
              .map((tag) => tag.trim())
              .includes(name),
          )
          .map(([, , key]) => `${key}=synthetic`)
          .join("\n"),
      ),
    ).sort();
  assert.deepEqual(tag("slack22grokbot-legacy"), [
    "GROK_BOT_ROSTER_MCP_TOKEN",
    "GROK_BOT_ROSTER_PUBLIC_ORIGIN",
    "LINEAR_ISSUE_METADATA_TOKEN",
    "SLACK22GROKBOT_SLACK_APP_TOKEN",
    "SLACK22GROKBOT_SLACK_BOT_TOKEN",
    "SLACK_AS_LEON_MCP_TOKEN",
    "SLACK_AS_LEON_PUBLIC_ORIGIN",
    "SLACK_LEON_USER_ID",
    "SLACK_PAPERCLIP_USER_ID",
  ]);
  const worker = tag("slack22grokbot");
  for (const key of [
    "SLACK22GROKBOT_SLACK_APP_TOKEN",
    "SLACK22GROKBOT_SLACK_BOT_TOKEN",
    "SLACK_AS_LEON_MCP_TOKEN",
    "GROK_BOT_ROSTER_MCP_TOKEN",
  ])
    assert.ok(!worker.includes(key), key);
  for (const key of [
    "SLACK_PUPPET_GROK_RELAY_TOKEN",
    "GROK_ROSTER_RELAY_TOKEN",
    "SLACK22GROKBOT_WORKER_BOT_TOKEN",
  ])
    assert.ok(worker.includes(key), key);
  for (const key of ["SLACK_BOT_TOKEN", "OPENAI_API_KEY", "FEED_INVITE"])
    assert.ok(!tag("beeper-to-slack").includes(key), key);
  for (const app of ["slack22linear", "beeper-inbox", "slack22grokbot"])
    assert.ok(tag(app).includes("LINEAR_ISSUE_METADATA_TOKEN"), app);
  assert.ok(tag("slack22linear").includes("SLACK_RELAY_TEAM_ID"));
  // The outside monitor's health token: the monitor and the three services it unlocks, nobody else.
  for (const name of ["paperclip-watchdog", "slack-as-leon", "grok-bot-roster", "slack22linear"])
    assert.ok(tag(name).includes("PAPERCLIP_WATCHDOG_HEALTH_TOKEN"), name);
  for (const name of ["beeper-inbox", "slack22grokbot", "paperclip-watchdog-host"])
    assert.ok(!tag(name).includes("PAPERCLIP_WATCHDOG_HEALTH_TOKEN"), name);
  for (const name of ["beeper-inbox", "slack-as-leon", "slack22grokbot"])
    assert.ok(!tag(name).includes("SLACK_RELAY_TEAM_ID"), name);
  assert.ok(tag("beeper-inbox").includes("BEEPER_SLACK_TEAM_ID"));
  assert.match(schema, /^SLACK_PUPPET_CODEX_TEAM=\$BEEPER_SLACK_TEAM_ID$/m);
  assert.match(
    schema,
    /^SLACK_PUPPET_RELAY_TEAM=fallback\(infisical\(.*"SLACK_PUPPET_RELAY_TEAM", "\/slack-as-leon"/m,
  );
});
