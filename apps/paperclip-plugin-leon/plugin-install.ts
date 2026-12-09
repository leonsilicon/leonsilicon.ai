/**
 * Installs a built plugin bundle on the Paperclip host without breaking the running gateway.
 *
 * Paperclip watches a local plugin's files and bounces its worker when one changes. The bounce
 * disposes the host services the new worker depends on, and every agent message is refused
 * until the plugin is disabled and enabled again. So the bundle is only ever replaced while the
 * plugin is disabled: wait for running agents, disable, swap `dist`, enable, verify, and put the
 * previous bundle back when the new one does not come up healthy.
 *
 * This file runs inside the Paperclip container with plain Node and no dependencies, so it must
 * not import from the workspace. It is configured by environment variables (see `main`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface InstallOptions {
  apiUrl: string;
  /** A board API key of an instance admin. */
  apiKey: string;
  pluginKey: string;
  companyId: string;
  /** The installed plugin package, whose `dist` is replaced. */
  pluginDir: string;
  /** Where earlier bundles are kept, under `plugin-installs`. */
  dataDir: string;
  /** The new `dist`. Leave out, with `rollback`, to put the previous bundle back. */
  incomingDir?: string;
  rollback?: boolean;
  /** Install even while agents are running. Their plugin tool calls fail during the swap. */
  force?: boolean;
  /** Recorded with the install, e.g. the commit the bundle was built from. */
  label?: string;
  waitIdleMs?: number;
  /** How long to wait for Slack turns the gateway still has in hand once no agent runs. */
  waitTurnsMs?: number;
  settleMs?: number;
  verifyMs?: number;
  pollMs?: number;
  keep?: number;
  log?: (line: string) => void;
}

export interface InstallResult {
  ok: boolean;
  /** The previous bundle was put back because the new one did not come up. */
  rolledBack: boolean;
  message: string;
}

interface ApiResult {
  ok: boolean;
  status: number;
  body: unknown;
}

const INSTALLS_DIR = "plugin-installs";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** `KEY=value` lines, with optional quotes, as the plugin's own env file is written. */
export function readEnvFile(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  let content = "";
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return values;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
    }
    values[match[1] ?? ""] = value;
  }
  return values;
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Why a directory cannot be installed as the plugin's `dist`, or null when it can. */
export async function bundleProblem(dir: string, pluginKey: string): Promise<string | null> {
  for (const name of ["manifest.js", "worker.js"]) {
    if (!existsSync(path.join(dir, name))) return `${dir} has no ${name}`;
  }
  const checked = spawnSync(process.execPath, ["--check", path.join(dir, "worker.js")], {
    encoding: "utf8",
  });
  if (checked.status !== 0) {
    return `worker.js does not parse: ${(checked.stderr || "").trim().split("\n")[0] ?? ""}`;
  }
  try {
    const url = pathToFileURL(path.join(dir, "manifest.js"));
    url.searchParams.set("check", String(Date.now()));
    const mod = (await import(url.href)) as Record<string, unknown>;
    const manifest = record(mod.default ?? mod);
    if (manifest.id !== pluginKey) {
      return `manifest is for "${String(manifest.id)}", not "${pluginKey}"`;
    }
  } catch (err) {
    return `manifest.js does not load: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/** The kept installs, newest first. */
function keptInstalls(installsDir: string): string[] {
  if (!existsSync(installsDir)) return [];
  return readdirSync(installsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{8}T\d{9}Z/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .map((name) => path.join(installsDir, name));
}

function replaceDist(pluginDir: string, sourceDir: string, stamp: string): void {
  const dist = path.join(pluginDir, "dist");
  const staged = path.join(pluginDir, `.dist-staged-${stamp}`);
  const retired = path.join(pluginDir, `.dist-retired-${stamp}`);
  rmSync(staged, { recursive: true, force: true });
  cpSync(sourceDir, staged, { recursive: true });
  if (existsSync(dist)) renameSync(dist, retired);
  renameSync(staged, dist);
  rmSync(retired, { recursive: true, force: true });
}

export async function installPlugin(opts: InstallOptions): Promise<InstallResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const pollMs = opts.pollMs ?? 5_000;
  const settleMs = opts.settleMs ?? 3_000;
  const verifyMs = opts.verifyMs ?? 120_000;
  const waitIdleMs = opts.waitIdleMs ?? 15 * 60_000;
  const waitTurnsMs = opts.waitTurnsMs ?? 60_000;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const plugin = encodeURIComponent(opts.pluginKey);
  const company = encodeURIComponent(opts.companyId);
  const installsDir = path.join(opts.dataDir, INSTALLS_DIR);
  const dist = path.join(opts.pluginDir, "dist");
  const fail = (message: string, rolledBack = false): InstallResult => {
    log(`FAILED: ${message}`);
    return { ok: false, rolledBack, message };
  };

  const api = async (method: string, pathname: string): Promise<ApiResult> => {
    try {
      const res = await fetch(`${base}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
        },
        ...(method === "GET" ? {} : { body: "{}" }),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { ok: res.ok, status: res.status, body };
    } catch (err) {
      return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
    }
  };
  const describe = (res: ApiResult): string => {
    const error = record(res.body).error;
    const detail = typeof error === "string" ? error : JSON.stringify(res.body);
    return `HTTP ${res.status}${detail ? ` ${String(detail).slice(0, 300)}` : ""}`;
  };
  const pluginStatus = async (): Promise<string> => {
    const res = await api("GET", `/api/plugins/${plugin}`);
    const status = record(res.body).status;
    return res.ok && typeof status === "string" ? status : "";
  };
  const gatewayStatus = async (): Promise<Record<string, unknown> | null> => {
    const res = await api("GET", `/api/plugins/${plugin}/api/status?companyId=${company}&brief=1`);
    return res.ok ? record(record(res.body).gateway) : null;
  };

  /** Disable the plugin, unless it is already stopped. Returns a problem, or null. */
  const disable = async (): Promise<string | null> => {
    const status = await pluginStatus();
    if (!status) return "could not read the plugin's status from Paperclip";
    if (status !== "ready") {
      log(`plugin is "${status}", so there is no worker to stop`);
      return null;
    }
    const res = await api("POST", `/api/plugins/${plugin}/disable`);
    if (!res.ok) return `Paperclip refused to disable the plugin: ${describe(res)}`;
    log("plugin disabled");
    return null;
  };

  /** Enable the plugin and wait until it serves. Returns a problem, or null. */
  const enableAndVerify = async (expectGateway: boolean): Promise<string | null> => {
    // The file watcher's debounce must run out while the plugin is still disabled.
    await sleep(settleMs);
    const enabledAt = Date.now();
    let enabled = false;
    let last = "";
    for (let attempt = 0; attempt < 5 && !enabled; attempt++) {
      if (attempt) await sleep(Math.min(pollMs, 3_000));
      const res = await api("POST", `/api/plugins/${plugin}/enable`);
      enabled = res.ok || (await pluginStatus()) === "ready";
      if (!enabled) last = describe(res);
    }
    if (!enabled) return `Paperclip could not enable the plugin: ${last}`;
    log("plugin enabled; waiting for it to serve");

    const deadline = Date.now() + verifyMs;
    let seen = "no status yet";
    while (Date.now() < deadline) {
      const status = await pluginStatus();
      const gateway = status === "ready" ? await gatewayStatus() : null;
      if (status && status !== "ready") {
        seen = `plugin status "${status}"`;
      } else if (gateway) {
        if (!expectGateway && typeof gateway.hostState !== "string") return null;
        const startedAt = Date.parse(
          typeof gateway.startedAt === "string" ? gateway.startedAt : "",
        );
        const fresh = Number.isFinite(startedAt) && startedAt >= enabledAt - 5_000;
        const socketOk = gateway.socketModeEnabled !== true || gateway.socketConnected === true;
        if (fresh && gateway.hostState === "ok" && gateway.healthy === true && socketOk) {
          return null;
        }
        seen = `hostState=${String(gateway.hostState)} healthy=${String(gateway.healthy)} socketConnected=${String(gateway.socketConnected)} startedAt=${String(gateway.startedAt)}`;
      }
      await sleep(Math.min(pollMs, 2_000));
    }
    return `the plugin did not come up healthy within ${Math.round(verifyMs / 1000)}s (${seen})`;
  };

  if (!opts.apiKey) return fail("no Paperclip API key (LEON_PAPERCLIP_API_KEY)");
  if (!opts.companyId) return fail("no company id (LEON_PAPERCLIP_COMPANY_ID)");

  let sourceDir = opts.incomingDir ?? "";
  if (opts.rollback) {
    const previous = keptInstalls(installsDir)
      .map((dir) => path.join(dir, "previous"))
      .find((dir) => existsSync(path.join(dir, "worker.js")));
    if (!previous) return fail(`no earlier bundle is kept under ${installsDir}`);
    sourceDir = previous;
    log(`rolling back to ${previous}`);
  }
  if (!sourceDir) return fail("no bundle to install (INSTALL_INCOMING)");
  const problem = await bundleProblem(sourceDir, opts.pluginKey);
  if (problem) return fail(problem);

  if (!opts.force) {
    const deadline = Date.now() + waitIdleMs;
    let turnsDeadline = 0;
    for (;;) {
      const res = await api("GET", `/api/companies/${company}/live-runs`);
      if (!res.ok || !Array.isArray(res.body)) {
        return fail(`could not read the running agents: ${describe(res)}`);
      }
      if (res.body.length === 0) {
        // A run that has just ended leaves its reply to post. The gateway would finish that from
        // its record after the swap, but a swap at a quiet moment asks nothing of that. Not
        // waited for long: a turn can also stay in hand for a reason no wait cures.
        const turns = Number((await gatewayStatus())?.activeTurns ?? 0);
        if (!(turns > 0)) break;
        turnsDeadline ||= Date.now() + waitTurnsMs;
        if (Date.now() >= turnsDeadline) {
          log(
            `${turns} Slack turn(s) still in hand after ${Math.round(waitTurnsMs / 1000)}s; the gateway finishes them from its record`,
          );
          break;
        }
        log(`waiting for ${turns} Slack turn(s) to finish`);
        await sleep(pollMs);
        continue;
      }
      if (Date.now() >= deadline) {
        return fail(
          `${res.body.length} agent run(s) still active after ${Math.round(waitIdleMs / 60_000)} min; try later, or force the install`,
        );
      }
      log(`waiting for ${res.body.length} running agent(s) to finish`);
      await sleep(pollMs);
    }
    if (opts.rollback) {
      // The earlier build reads the gateway's record as it knew it. A turn this build holds
      // behind a run, or follows, may mean something else to it: it could send a message into a
      // run that is going. A plugin that does not serve says nothing, and is rolled back.
      const gateway = await gatewayStatus();
      const open = Math.max(
        Number(gateway?.openTurns ?? 0),
        Number(gateway?.queuedTurns ?? 0) + Number(gateway?.followedTurns ?? 0),
      );
      if (open > 0) {
        return fail(
          `${open} Slack turn(s) wait or are followed on the gateway's record, which the earlier build may read differently; roll back when they have ended, or force it`,
        );
      }
    }
  }

  // Two installs in the same second must not share a directory: the second would overwrite the
  // bundle the first one kept.
  let stamp = new Date().toISOString().replace(/[-:.]/g, "");
  while (existsSync(path.join(installsDir, stamp))) stamp += "x";
  const installDir = path.join(installsDir, stamp);
  const previousDir = path.join(installDir, "previous");
  mkdirSync(installDir, { recursive: true, mode: 0o700 });

  const disableProblem = await disable();
  if (disableProblem) return fail(disableProblem);

  const hadPrevious = existsSync(path.join(dist, "worker.js"));
  try {
    if (hadPrevious) cpSync(dist, previousDir, { recursive: true, preserveTimestamps: true });
    replaceDist(opts.pluginDir, sourceDir, stamp);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Whatever is in place now is what runs again.
    const enabled = await enableAndVerify(false);
    return fail(
      `could not replace ${dist}: ${message}${enabled ? `; and ${enabled}` : "; the plugin is running what was there"}`,
    );
  }
  log(`installed ${sourceDir} → ${dist}`);

  const installProblem = await enableAndVerify(!opts.rollback);
  if (installProblem) {
    if (!hadPrevious || opts.rollback) return fail(installProblem);
    log(`new bundle rejected: ${installProblem}`);
    log("putting the previous bundle back");
    const stopProblem = await disable();
    if (stopProblem) log(stopProblem);
    try {
      replaceDist(opts.pluginDir, previousDir, `${stamp}-rollback`);
    } catch (err) {
      return fail(
        `${installProblem}; and the previous bundle could not be restored: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const restoreProblem = await enableAndVerify(false);
    return fail(
      restoreProblem
        ? `${installProblem}; and after restoring the previous bundle: ${restoreProblem}`
        : `${installProblem}. The previous bundle is running again.`,
      !restoreProblem,
    );
  }

  writeFileSync(
    path.join(installsDir, "current.json"),
    `${JSON.stringify(
      {
        installedAt: new Date().toISOString(),
        label: opts.label ?? "",
        rollback: Boolean(opts.rollback),
        workerSha256: sha256(path.join(dist, "worker.js")),
        install: installDir,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  for (const old of keptInstalls(installsDir).slice(opts.keep ?? 5)) {
    rmSync(old, { recursive: true, force: true });
  }
  const message = opts.rollback
    ? "previous bundle restored and serving"
    : "new bundle installed and serving";
  log(`OK: ${message}`);
  return { ok: true, rolledBack: false, message };
}

/**
 * Settings, all from the environment:
 * - `INSTALL_INCOMING`: directory holding the new `dist` (manifest.js, worker.js and chunks).
 * - `INSTALL_ROLLBACK=1`: put the previous bundle back instead.
 * - `INSTALL_FORCE=1`: do not wait for running agents.
 * - `INSTALL_LABEL`: recorded with the install.
 * - `LEON_PLUGIN_DATA_DIR` (default /paperclip/leon-plugin), `PAPERCLIP_PLUGIN_DIR`
 *   (default /paperclip/custom-plugins/paperclip-plugin-leon), `PAPERCLIP_API_URL`.
 * The API key and company come from the plugin's env file in the data directory, unless
 * `LEON_PAPERCLIP_API_KEY` or `LEON_PAPERCLIP_COMPANY_ID` is set.
 */
async function main(): Promise<void> {
  const env = process.env;
  const dataDir = env.LEON_PLUGIN_DATA_DIR || "/paperclip/leon-plugin";
  const file = readEnvFile(path.join(dataDir, "env"));
  // Also kept in a file: the install carries on when the session that started it drops.
  const logFile = path.join(dataDir, INSTALLS_DIR, "install.log");
  mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const log = (line: string): void => {
    console.log(line);
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // the console has it
    }
  };
  const result = await installPlugin({
    apiUrl: env.PAPERCLIP_API_URL || file.PAPERCLIP_API_URL || "http://127.0.0.1:3100",
    apiKey: env.LEON_PAPERCLIP_API_KEY || file.LEON_PAPERCLIP_API_KEY || "",
    pluginKey: "leonsilicon.leon",
    companyId: env.LEON_PAPERCLIP_COMPANY_ID || file.LEON_PAPERCLIP_COMPANY_ID || "",
    pluginDir: env.PAPERCLIP_PLUGIN_DIR || "/paperclip/custom-plugins/paperclip-plugin-leon",
    dataDir,
    incomingDir: env.INSTALL_INCOMING || undefined,
    rollback: env.INSTALL_ROLLBACK === "1",
    force: env.INSTALL_FORCE === "1",
    label: env.INSTALL_LABEL || "",
    log,
  });
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
