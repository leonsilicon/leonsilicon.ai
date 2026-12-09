import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSyncVarlock, VarlockExecError } from "varlock/exec-sync-varlock";
import { VARLOCK_CF_ENV, type VarlockItems } from "#bindings";

/** One item of `varlock load --format json-full`. */
interface GraphItem {
  value?: unknown;
  isSensitive?: boolean;
}

/** The app's vars, and its secrets with their values. Items without a value are left out. */
export interface SplitItems {
  vars: Record<string, string>;
  secrets: Record<string, string>;
}

/** Splits a loaded graph the way varlock-wrangler did: sensitive items are secrets, the rest vars. */
export function splitItems(config: Record<string, GraphItem>): SplitItems {
  const vars: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [key, item] of Object.entries(config)) {
    if (item.value === undefined || item.value === null) continue;
    const value = typeof item.value === "string" ? item.value : JSON.stringify(item.value);
    if (item.isSensitive) secrets[key] = value;
    else vars[key] = value;
  }
  return { vars, secrets };
}

/** varlock couldn't resolve the app's items. Its message is varlock's own redacted summary. */
export class VarlockLoadError extends Error {}

/**
 * Resolves the app's items with varlock, which reads its tag filter from the app's package.json. A
 * failure keeps only varlock's redacted summary: its JSON output can hold the values it did resolve.
 */
export function loadItems(cwd: string): SplitItems {
  let stdout: string;
  try {
    ({ stdout } = execSyncVarlock("load --format json-full --compact", {
      cwd,
      callerDir: import.meta.dirname,
      fullResult: true,
    }) as { stdout: string });
  } catch (error) {
    if (error instanceof VarlockExecError)
      throw new VarlockLoadError(
        error.stderr.trim() || `varlock load exited with ${error.exitCode}`,
      );
    throw new VarlockLoadError("varlock load failed to run");
  }
  const graph = JSON.parse(stdout) as { config: Record<string, GraphItem> };
  return splitItems(graph.config);
}

export interface DeployOptions {
  /** The Worker's directory: where `cloudflare.config.ts` and the app's varlock filter are. */
  cwd: string;
  /** Build and check everything, secrets included, without uploading. */
  dryRun: boolean;
  /** cf's `--mode`, which `cloudflare.config.ts` and the Vite build see. cf's default if omitted. */
  mode?: string;
}

/**
 * Runs `cf deploy` in the Worker's directory with the app's items: the vars and secret names reach
 * `cloudflare.config.ts` through `VARLOCK_CF` (see `varlockBindings`), and the secret values go to
 * `--secrets-file`, a file only this user can read that is removed when cf exits. Returns cf's exit
 * code.
 */
export async function deploy({ cwd, dryRun, mode }: DeployOptions): Promise<number> {
  const cf = join(cwd, "node_modules", ".bin", "cf");
  if (!existsSync(cf)) throw new Error(`${cwd} has no cf: add it to the Worker's devDependencies`);
  const { vars, secrets } = loadItems(cwd);
  const items: VarlockItems = { vars, secrets: Object.keys(secrets) };
  console.log(
    `varlock-cf: ${Object.keys(vars).length} var(s), ${items.secrets.length} secret(s) from .env.schema`,
  );
  const dir = await mkdtemp(join(tmpdir(), "varlock-cf-"));
  try {
    const secretsFile = join(dir, "secrets.json");
    await writeFile(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    const args = [
      "deploy",
      "--secrets-file",
      secretsFile,
      ...(mode ? ["--mode", mode] : []),
      ...(dryRun ? ["--dry-run"] : []),
    ];
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(cf, args, {
        cwd,
        stdio: "inherit",
        env: { ...process.env, [VARLOCK_CF_ENV]: JSON.stringify(items) },
      });
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
