// Which plans this machine can use: those whose agent CLI is installed, narrowed by the config
// file, so the router works for whoever has any of Claude Code, Codex and Antigravity.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Pool, POOL_CLIS, POOLS } from "#config";
import { dig, parseJson, which } from "#processes";

export interface RouterConfig {
  /** The plans to route to; the rest are never used, even when installed. */
  pools?: Pool[];
}

/** `ORCAROUTER_CONFIG`, else `config.json` in `$XDG_CONFIG_HOME/orcarouter` or `~/.config/orcarouter`. */
export function configFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORCAROUTER_CONFIG) return env.ORCAROUTER_CONFIG;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "orcarouter", "config.json");
}

function isPool(value: unknown): value is Pool {
  return typeof value === "string" && (POOLS as readonly string[]).includes(value);
}

/** The config file, if there is one; anything it doesn't understand is ignored. */
export function readConfig(env: NodeJS.ProcessEnv = process.env): RouterConfig {
  let raw: string;
  try {
    raw = readFileSync(configFile(env), "utf8");
  } catch {
    return {};
  }
  const pools = dig(parseJson(raw), "pools");
  return Array.isArray(pools) ? { pools: pools.filter(isPool) } : {};
}

/** The plans the router may use here, in `POOLS` order. */
export function availablePools(
  env: NodeJS.ProcessEnv = process.env,
  installed: (cli: string) => boolean = (cli) => which(cli, env) !== undefined,
): Pool[] {
  const wanted = readConfig(env).pools ?? POOLS;
  return POOLS.filter((pool) => wanted.includes(pool) && installed(POOL_CLIS[pool]));
}
