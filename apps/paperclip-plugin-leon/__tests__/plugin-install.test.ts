import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { installPlugin, readEnvFile, type InstallOptions } from "#plugin-install";

const PLUGIN = "leonsilicon.leon";
const COMPANY = "company-1";

interface Host {
  options: (overrides?: Partial<InstallOptions>) => InstallOptions;
  /** API calls that changed the plugin, each with the worker that was on disk at the time. */
  calls: string[];
  lines: string[];
  dist: string;
  dataDir: string;
  incoming: string;
  liveRuns: unknown[];
  /** The bundles whose gateway never becomes healthy. */
  broken: Set<string>;
  pluginStatus: string;
}

function writeBundle(dir: string, worker: string, id = PLUGIN): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "manifest.js"), `export default { id: ${JSON.stringify(id)} };\n`);
  writeFileSync(path.join(dir, "worker.js"), `// ${worker}\n`);
}

/** A Paperclip that serves one plugin installed from a directory, as the installer sees it. */
async function host(t: TestContext): Promise<Host> {
  const root = mkdtempSync(path.join(os.tmpdir(), "plugin-install-"));
  const pluginDir = path.join(root, "plugin");
  const dataDir = path.join(root, "data");
  const incoming = path.join(root, "incoming");
  const dist = path.join(pluginDir, "dist");
  writeBundle(dist, "old");
  writeBundle(incoming, "new");
  mkdirSync(dataDir, { recursive: true });

  const worker = (): string =>
    readFileSync(path.join(dist, "worker.js"), "utf8").replace("// ", "").trim();
  const state: Host = {
    options: (overrides = {}) => ({
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      apiKey: "key",
      pluginKey: PLUGIN,
      companyId: COMPANY,
      pluginDir,
      dataDir,
      incomingDir: incoming,
      settleMs: 5,
      verifyMs: 400,
      waitIdleMs: 60,
      pollMs: 10,
      log: (line) => state.lines.push(line),
      ...overrides,
    }),
    calls: [],
    lines: [],
    dist,
    dataDir,
    incoming,
    liveRuns: [],
    broken: new Set(),
    pluginStatus: "ready",
  };
  let startedAt = new Date(0).toISOString();
  let running = worker();

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer key") return send(401, { error: "Unauthorized" });
    const url = new URL(req.url ?? "/", "http://paperclip.test");
    const route = `${req.method} ${url.pathname}`;
    if (route === `GET /api/companies/${COMPANY}/live-runs`) return send(200, state.liveRuns);
    if (route === `GET /api/plugins/${PLUGIN}`) return send(200, { status: state.pluginStatus });
    if (route === `POST /api/plugins/${PLUGIN}/disable`) {
      state.calls.push(`disable:${worker()}`);
      if (state.pluginStatus !== "ready") return send(400, { error: "Cannot disable plugin" });
      state.pluginStatus = "disabled";
      return send(200, {});
    }
    if (route === `POST /api/plugins/${PLUGIN}/enable`) {
      state.calls.push(`enable:${worker()}`);
      state.pluginStatus = "ready";
      running = worker();
      startedAt = new Date().toISOString();
      return send(200, {});
    }
    if (route === `GET /api/plugins/${PLUGIN}/api/status`) {
      if (state.pluginStatus !== "ready") return send(503, { error: "Plugin is not ready" });
      const healthy = !state.broken.has(running);
      return send(200, {
        gateway: {
          healthy,
          hostState: healthy ? "ok" : "disposed",
          socketModeEnabled: true,
          socketConnected: true,
          startedAt,
        },
      });
    }
    return send(404, { error: `no route ${route}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return state;
}

function onDisk(h: Host): string {
  return readFileSync(path.join(h.dist, "worker.js"), "utf8").trim();
}

test("a bundle is only replaced while the plugin is disabled, and the old one is kept", async (t) => {
  const h = await host(t);
  const result = await installPlugin(h.options({ label: "abc1234" }));

  assert.equal(result.ok, true, h.lines.join("\n"));
  assert.deepEqual(h.calls, ["disable:old", "enable:new"]);
  assert.equal(onDisk(h), "// new");
  const current = JSON.parse(
    readFileSync(path.join(h.dataDir, "plugin-installs", "current.json"), "utf8"),
  ) as { label: string; install: string; workerSha256: string };
  assert.equal(current.label, "abc1234");
  assert.match(current.workerSha256, /^[0-9a-f]{64}$/);
  assert.equal(
    readFileSync(path.join(current.install, "previous", "worker.js"), "utf8").trim(),
    "// old",
  );
});

test("a bundle that does not come up healthy is replaced by the previous one", async (t) => {
  const h = await host(t);
  h.broken.add("new");
  const result = await installPlugin(h.options());

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.message, /did not come up healthy.*previous bundle is running again/);
  assert.deepEqual(h.calls, ["disable:old", "enable:new", "disable:new", "enable:old"]);
  assert.equal(onDisk(h), "// old");
  assert.equal(existsSync(path.join(h.dataDir, "plugin-installs", "current.json")), false);
});

test("an install waits for running agents, and refuses when they do not finish", async (t) => {
  const h = await host(t);
  h.liveRuns = [{ id: "run-1" }];
  const refused = await installPlugin(h.options());
  assert.equal(refused.ok, false);
  assert.match(refused.message, /1 agent run\(s\) still active/);
  assert.deepEqual(h.calls, []);
  assert.equal(onDisk(h), "// old");

  setTimeout(() => {
    h.liveRuns = [];
  }, 30);
  const waited = await installPlugin(h.options({ waitIdleMs: 2_000 }));
  assert.equal(waited.ok, true, h.lines.join("\n"));
  assert.deepEqual(h.calls, ["disable:old", "enable:new"]);

  h.liveRuns = [{ id: "run-2" }];
  writeBundle(h.incoming, "newer");
  const forced = await installPlugin(h.options({ force: true }));
  assert.equal(forced.ok, true, h.lines.join("\n"));
  assert.equal(onDisk(h), "// newer");
});

test("a rollback restores the bundle that ran before the last install", async (t) => {
  const h = await host(t);
  assert.equal((await installPlugin(h.options())).ok, true);
  assert.equal(onDisk(h), "// new");

  const result = await installPlugin(h.options({ incomingDir: undefined, rollback: true }));
  assert.equal(result.ok, true, h.lines.join("\n"));
  assert.equal(onDisk(h), "// old");
  assert.deepEqual(h.calls.slice(2), ["disable:new", "enable:old"]);
});

test("a stopped plugin is installed and started without a disable", async (t) => {
  const h = await host(t);
  h.pluginStatus = "error";
  const result = await installPlugin(h.options());
  assert.equal(result.ok, true, h.lines.join("\n"));
  assert.deepEqual(h.calls, ["enable:new"]);
});

test("a bundle that cannot run is refused before the plugin is touched", async (t) => {
  const h = await host(t);

  writeBundle(h.incoming, "new", "someone.else");
  const wrongPlugin = await installPlugin(h.options());
  assert.match(wrongPlugin.message, /manifest is for "someone.else"/);

  writeBundle(h.incoming, "new");
  writeFileSync(path.join(h.incoming, "worker.js"), "this is not javascript (\n");
  const broken = await installPlugin(h.options());
  assert.match(broken.message, /worker\.js does not parse/);

  rmSync(path.join(h.incoming, "worker.js"));
  const missing = await installPlugin(h.options());
  assert.match(missing.message, /has no worker\.js/);

  assert.deepEqual(h.calls, []);
  assert.equal(onDisk(h), "// old");
});

test("the plugin's env file is read with or without quotes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plugin-install-env-"));
  try {
    const file = path.join(dir, "env");
    writeFileSync(file, "# comment\nA=one\nB='two words'\nexport C=\"three\"\n\nD=\n");
    assert.deepEqual(readEnvFile(file), { A: "one", B: "two words", C: "three", D: "" });
    assert.deepEqual(readEnvFile(path.join(dir, "missing")), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
