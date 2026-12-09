import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { FIVE_HOURS, LIMIT_TIMEOUT_MS, type Pool, POOLS, VERSION, WEEK } from "#config";
import { childEnv, dig, number, parseJson, run, text, which } from "#processes";

/** One usage limit of a plan. Times are in seconds since the epoch. */
export interface LimitWindow {
  name: string;
  used: number;
  resetsAt: number | undefined;
  length: number;
  /** A model family the limit applies to alone, such as "fable"; undefined for all models. */
  scope: string | undefined;
}

export interface PoolState {
  windows?: LimitWindow[];
  reached?: boolean;
  error?: string;
}

export type Limits = Partial<Record<Pool, PoolState>>;

export function limitWindow(
  name: string,
  used: number,
  resetsAt?: number,
  length = WEEK,
  scope?: string,
): LimitWindow {
  return { name, used, resetsAt, length, scope };
}

/** The config dir of the Claude account Orca launches with. */
export async function orcaClaudeHome(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  const orca = which("orca");
  if (!orca) return undefined;
  const { stdout } = await run(orca, ["account", "list", "--json"], { timeoutMs: 15_000 });
  const claude = dig(parseJson(stdout), "result", "claude");
  const accounts = dig(claude, "accounts");
  if (!Array.isArray(accounts)) return undefined;
  const active = dig(claude, "activeAccountId");
  for (const account of accounts) {
    if (dig(account, "id") === active) return text(dig(account, "home"));
  }
  return undefined;
}

const CLAUDE_RESET =
  /(?:(?<mon>[A-Z][a-z]{2})\s+(?<day>\d{1,2})(?:,\s*(?<year>\d{4}))?\s+at\s+)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<ampm>am|pm)\s*\((?<zone>[^)]+)\)/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function wallTime(epochMs: number, zone: string): WallTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(epochMs));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: part("year"),
    month: part("month"),
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
  };
}

/** Milliseconds since the epoch of a wall-clock time in a time zone. */
function zonedEpochMs(time: WallTime, zone: string): number {
  const asUtc = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute);
  let epoch = asUtc;
  // Twice, so a guess on the far side of a daylight-saving change corrects itself.
  for (let pass = 0; pass < 2; pass++) {
    const seen = wallTime(epoch, zone);
    const seenAsUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
    epoch += asUtc - seenAsUtc;
  }
  return epoch;
}

/** When a Claude limit resets, from text like "resets Dec 15 at 1am (America/Toronto)". In seconds. */
export function parseClaudeReset(
  textValue: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  const groups = CLAUDE_RESET.exec(textValue ?? "")?.groups;
  if (!groups?.hour || !groups.ampm || !groups.zone) return undefined;
  const zone = groups.zone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    return undefined;
  }
  const now = wallTime(nowMs, zone);
  const hour = (Number(groups.hour) % 12) + (groups.ampm === "pm" ? 12 : 0);
  const minute = Number(groups.minute ?? 0);
  let moment: number;
  if (groups.mon && groups.day) {
    const month = MONTHS.indexOf(groups.mon) + 1;
    if (month === 0) return undefined;
    const year = groups.year ? Number(groups.year) : now.year;
    const day = Number(groups.day);
    moment = zonedEpochMs({ year, month, day, hour, minute }, zone);
    if (moment < nowMs - 24 * 3600 * 1000 && !groups.year) {
      moment = zonedEpochMs({ year: year + 1, month, day, hour, minute }, zone);
    }
  } else {
    moment = zonedEpochMs({ ...now, hour, minute }, zone);
    if (moment < nowMs) moment = zonedEpochMs({ ...now, day: now.day + 1, hour, minute }, zone);
  }
  return moment / 1000;
}

const USAGE_LINE =
  /^\s*Current (?<name>[^:]+):\s*(?<used>\d+(?:\.\d+)?)% used(?:\s*·\s*(?<reset>.*))?$/;

/** Claude's plan, from `claude -p /usage` with Orca's active Claude account: no model call. */
export function parseClaudeUsage(output: string, nowMs = Date.now()): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const line of output.split("\n")) {
    const groups = USAGE_LINE.exec(line)?.groups;
    if (!groups?.name || !groups.used) continue;
    const name = groups.name.trim();
    const scoped = /\(([^)]+)\)/.exec(name)?.[1];
    const scope =
      scoped && scoped.toLowerCase() !== "all models" ? scoped.toLowerCase() : undefined;
    const length = name.toLowerCase().includes("session") ? FIVE_HOURS : WEEK;
    windows.push(
      limitWindow(name, Number(groups.used), parseClaudeReset(groups.reset, nowMs), length, scope),
    );
  }
  return windows;
}

export async function claudeLimits(): Promise<PoolState> {
  const claude = which("claude");
  if (!claude) return { error: "claude isn't installed" };
  const home = await orcaClaudeHome();
  const { stdout, stderr } = await run(
    claude,
    ["-p", "/usage", "--setting-sources", "", "--no-session-persistence"],
    { timeoutMs: LIMIT_TIMEOUT_MS, env: childEnv(home ? { CLAUDE_CONFIG_DIR: home } : {}) },
  );
  const windows = parseClaudeUsage(stdout);
  if (windows.length === 0)
    return { error: (stderr || stdout || "no usage lines").trim().slice(0, 200) };
  return { windows };
}

/** Codex, from `codex app-server`'s `account/rateLimits/read`: no model call. */
export function parseCodexLimits(answer: unknown): PoolState {
  const limits = dig(answer, "result", "rateLimits");
  if (limits === null || typeof limits !== "object") {
    return { error: JSON.stringify(dig(answer, "error") ?? "no answer").slice(0, 200) };
  }
  const windows: LimitWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const used = number(dig(limits, key, "usedPercent"));
    if (used === undefined) continue;
    const minutes = number(dig(limits, key, "windowDurationMins")) ?? 10_080;
    const name = minutes >= 1440 * 6 ? "week" : minutes <= 300 ? "5-hour" : `${minutes}-minute`;
    windows.push(limitWindow(name, used, number(dig(limits, key, "resetsAt")), minutes * 60));
  }
  return { windows, reached: Boolean(dig(limits, "rateLimitReachedType")) };
}

export async function codexLimits(): Promise<PoolState> {
  const codex = which("codex");
  if (!codex) return { error: "codex isn't installed" };
  const child = spawn(codex, ["app-server"], {
    env: childEnv(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const answer = await new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), LIMIT_TIMEOUT_MS);
    const done = (value: unknown) => {
      clearTimeout(timer);
      resolve(value);
    };
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", () => done(undefined));
    child.on("close", () => done(undefined));
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = parseJson(line);
      if (dig(message, "id") === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: {} });
      } else if (dig(message, "id") === 2) {
        done(message);
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "orcarouter", version: VERSION } },
    });
  });
  child.kill("SIGKILL");
  return parseCodexLimits(answer);
}

/** Antigravity's two pools (Gemini, and Claude/GPT), from `agy usage --json`: no model call. */
export function parseAntigravityUsage(output: string, error = ""): Limits {
  const groups = dig(parseJson(output), "command", "data", "groups");
  if (!Array.isArray(groups)) {
    const message = (error || output || "no answer").trim().slice(0, 200);
    return { "agy-gemini": { error: message }, "agy-claude": { error: message } };
  }
  const pools: Limits = {};
  for (const group of groups) {
    const pool: Pool = (text(dig(group, "name")) ?? "").toLowerCase().includes("gemini")
      ? "agy-gemini"
      : "agy-claude";
    const windows: LimitWindow[] = [];
    const buckets = dig(group, "buckets");
    for (const bucket of Array.isArray(buckets) ? buckets : []) {
      const remaining = number(dig(bucket, "remaining_fraction"));
      if (remaining === undefined) continue;
      const reset = Date.parse(text(dig(bucket, "reset_time")) ?? "");
      const weekly = dig(bucket, "window") === "weekly";
      windows.push(
        limitWindow(
          weekly ? "week" : "5-hour",
          (1 - remaining) * 100,
          Number.isNaN(reset) ? undefined : reset / 1000,
          weekly ? WEEK : FIVE_HOURS,
        ),
      );
    }
    pools[pool] = { windows };
  }
  pools["agy-gemini"] ??= { error: "not in agy usage" };
  pools["agy-claude"] ??= { error: "not in agy usage" };
  return pools;
}

export async function antigravityLimits(): Promise<Limits> {
  const agy = which("agy");
  if (!agy)
    return {
      "agy-gemini": { error: "agy isn't installed" },
      "agy-claude": { error: "agy isn't installed" },
    };
  const { stdout, stderr } = await run(agy, ["usage", "--json"], { timeoutMs: LIMIT_TIMEOUT_MS });
  return parseAntigravityUsage(stdout, stderr);
}

/** The limits of `pools` (by default every plan), read at the same time. */
export async function readLimits(pools: readonly Pool[] = POOLS): Promise<Limits> {
  const has = (pool: Pool) => pools.includes(pool);
  const [claude, codex, antigravity] = await Promise.all([
    has("claude") ? claudeLimits() : undefined,
    has("codex") ? codexLimits() : undefined,
    has("agy-claude") || has("agy-gemini") ? antigravityLimits() : undefined,
  ]);
  const limits: Limits = {};
  if (claude) limits.claude = claude;
  if (codex) limits.codex = codex;
  for (const pool of ["agy-claude", "agy-gemini"] as const) {
    const state = antigravity?.[pool];
    if (has(pool) && state) limits[pool] = state;
  }
  return limits;
}
