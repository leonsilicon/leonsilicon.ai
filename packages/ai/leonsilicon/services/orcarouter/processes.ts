import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { EXTRA_PATH } from "#config";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  input?: string;
}

/** The router's own script, so a search for `copilot` never finds the router in its place. */
function self(): string | undefined {
  try {
    return realpathSync(process.argv[1] ?? "");
  } catch {
    return undefined;
  }
}

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A shell command that runs this router again with `flag`, for the hooks it gives agents. */
export function selfCommand(flag: string): string {
  return `${shellQuote(process.execPath)} ${shellQuote(self() ?? process.argv[1] ?? "")} ${flag}`;
}

/**
 * Wraps a command so it ends when the router does, even if the router is killed: a background
 * loop watches the router's process (`ORCAROUTER_PARENT`) and stops the command once it's gone.
 */
export const GUARD =
  '(while kill -0 "$ORCAROUTER_PARENT" 2>/dev/null && kill -0 $$ 2>/dev/null; do sleep 5; done; ' +
  "kill -TERM $$ 2>/dev/null) </dev/null >/dev/null 2>&1 &";

/** `spawn` arguments for `command args` under the guard. */
export function guarded(command: string, args: readonly string[]): [string, string[]] {
  return ["/bin/sh", ["-c", `${GUARD} exec "$0" "$@"`, command, ...args]];
}

export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const me = self();
  for (const directory of [...(env.PATH ?? "").split(delimiter).filter(Boolean), ...EXTRA_PATH]) {
    const candidate = join(directory, name);
    if (runnable(candidate) && realpathSync(candidate) !== me) return candidate;
  }
  return undefined;
}

/** The environment for child processes: this one, with the agent CLIs' directories on PATH. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const path = [...parts, ...EXTRA_PATH.filter((directory) => !parts.includes(directory))];
  return { ...process.env, PATH: path.join(delimiter), ...extra };
}

/** Runs a command to completion. Never rejects: a missing binary is code 127, a timeout 124. */
export function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, {
      env: options.env ?? childEnv(),
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: 124, stdout, stderr: `timed out after ${options.timeoutMs / 1000}s` });
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish({ code: 127, stdout, stderr: error.message }));
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

/** The real Copilot CLI, which Orca's `--version` check, terminal mode and the Fusion probes use. */
export function realCopilot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.ORCAROUTER_REAL_COPILOT || which("copilot", env);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reads a nested value out of parsed JSON without trusting its shape. */
export function dig(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function number(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
    return Number(value);
  return undefined;
}
