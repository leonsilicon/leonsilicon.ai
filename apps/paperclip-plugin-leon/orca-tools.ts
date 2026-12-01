import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv } from "#child-env";
import type { LeonPluginConfig } from "#config";

const execFileAsync = promisify(execFile);

export class OrcaToolsService {
  private readonly config: LeonPluginConfig;

  constructor(config: LeonPluginConfig) {
    this.config = config;
  }

  private cliPath(): string {
    return path.join(this.config.orcaDeviceDir, "bin", "orca");
  }

  async runCli(params: {
    args: string[];
    environment?: string;
    timeout_seconds?: number;
  }): Promise<unknown> {
    const cli = this.cliPath();
    if (!existsSync(cli)) {
      return {
        error: `OrcaHermes Device CLI not found at ${cli}. Complete Tailscale + Orca device pairing on the host.`,
      };
    }
    const args = [...params.args];
    if (params.environment && !args.includes("--environment")) {
      args.push("--environment", params.environment);
    }
    const timeoutMs = Math.min(170, Math.max(5, params.timeout_seconds ?? 60)) * 1000;
    try {
      const { stdout, stderr } = await execFileAsync(cli, args, {
        // The CLI is a wrapper that finds its Node and pairing store under ORCA_DEVICE_HOME.
        env: childEnv({
          ORCA_DEVICE_HOME: this.config.orcaDeviceDir,
          ORCA_USER_DATA: path.join(this.config.orcaDeviceDir, "data"),
          ORCA_USER_DATA_PATH: path.join(this.config.orcaDeviceDir, "data"),
        }),
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      const text = stdout.trim();
      try {
        return JSON.parse(text);
      } catch {
        return { stdout: text, ...(stderr.trim() ? { stderr: stderr.trim() } : {}) };
      }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        error: (e.stderr || e.stdout || e.message || String(err)).trim().slice(0, 2000),
      };
    }
  }

  async guide(): Promise<unknown> {
    const cli = this.cliPath();
    const deviceFile = path.join(this.config.orcaDeviceDir, "device.json");
    let device: unknown = null;
    if (existsSync(deviceFile)) {
      try {
        device = JSON.parse(readFileSync(deviceFile, "utf8"));
      } catch {
        device = null;
      }
    }
    return {
      installed: existsSync(cli),
      cli,
      device,
      usage:
        "Use orca_cli with args like ['repo', 'list', '--json'] or ['worktree', 'list', '--json']. " +
        "Default target is Mac mini; pass environment='MacBook' to target the MacBook. " +
        "Either Mac may be asleep or offline; return connection errors accurately.",
    };
  }

  async projects(environment?: string): Promise<unknown> {
    return this.runCli({ args: ["repo", "list", "--json"], environment, timeout_seconds: 20 });
  }
}
