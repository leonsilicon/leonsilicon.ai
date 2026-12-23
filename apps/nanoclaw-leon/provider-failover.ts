/**
 * The provider switch (services/paperclip-failover), for NanoClaw: when a run fails on Codex's usage
 * limit, the agent group moves to Claude; once the limit resets it moves back to Codex.
 *
 * NanoClaw holds the provider per agent group, and its model credentials are OneCLI's, so a move
 * is one call (`setProvider`), which also restarts the group's containers. A move back waits until
 * no run is live, so it ends nobody's turn. The switch never makes a credential: Claude runs on
 * what OneCLI holds for it, so it is turned on (`LEON_FAILOVER=claude`) once Leon has signed in
 * to Claude with his subscription.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

type Log = (level: "info" | "warn" | "error", message: string) => void;

export const PRIMARY = "codex";
export const CHECK_MS = 2 * 60_000;
/** When the provider did not say when its limit resets, Codex is tried again after this long. */
export const RETRY_UNKNOWN_MS = 3 * 60 * 60_000;
/** Codex's usage limit says when it resets to the minute; this much after, it is tried again. */
const RESET_MARGIN_MS = 2 * 60_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The offset of `timeZone` from UTC at an instant, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(new Date(instant))
      .map((part) => [part.type, part.value]),
  );
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return wall - Math.floor(instant / 1000) * 1000;
}

/**
 * When a usage limit resets, from the provider's words: Codex says "… try again at Dec 21st, 2026
 * 2:51 PM.", in the agent's time zone (the container's TZ).
 */
export function parseResetTime(text: string, timeZone: string): number | null {
  const match = text.match(
    /try again at ([A-Za-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*([AP]M)/i,
  );
  if (!match) return null;
  const [, monthName, day, year, hour, minute, half] = match;
  const month = MONTHS.indexOf(monthName!.toLowerCase());
  if (month < 0) return null;
  let hours = Number(hour) % 12;
  if (half!.toUpperCase() === "PM") hours += 12;
  const wall = Date.UTC(Number(year), month, Number(day), hours, Number(minute));
  // The instant whose wall time there is `wall`: one correction covers a change of offset.
  let instant = wall - offsetAt(wall, timeZone);
  instant = wall - offsetAt(instant, timeZone);
  return instant;
}

export interface FailoverState {
  active: "primary" | "backup";
  since: number;
  /** When Codex is tried again, while on the backup. */
  retryAt?: number;
  /** What the provider said, the last time it moved the agent. */
  reason?: string;
  /** Codex's model, which the backup does not know, to be set again on the way back. */
  primaryModel?: string | null;
}

export interface FailoverOptions {
  agentGroupId: string;
  /** The provider taken over by; empty leaves the agent on Codex. */
  backup: string;
  /** The backup's model; empty is the provider's default. */
  backupModel?: string;
  timeZone: string;
  dataDir: string;
  log: Log;
  /** `model` null is the provider's default. */
  setProvider: (agentGroupId: string, provider: string, model: string | null) => Promise<void>;
  getProvider: (agentGroupId: string) => Promise<{ provider: string; model?: string | null }>;
  /** Whether a run is live now: a move back waits until none is. */
  busy: () => boolean;
  /** Tells Leon of a move. */
  notify?: (text: string) => Promise<void> | void;
  now?: () => number;
}

export class ProviderFailover {
  private readonly opts: FailoverOptions;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private moving: Promise<void> | null = null;

  constructor(opts: FailoverOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  private get file(): string {
    return path.join(this.opts.dataDir, "provider-failover.json");
  }

  state(): FailoverState {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as FailoverState;
      if (saved.active === "primary" || saved.active === "backup") return saved;
    } catch {
      // No move yet.
    }
    return { active: "primary", since: 0 };
  }

  private save(state: FailoverState): void {
    const part = `${this.file}.part`;
    writeFileSync(part, JSON.stringify(state, null, 1), { mode: 0o600 });
    renameSync(part, this.file);
  }

  /** Called with each run that ends failed. A usage limit on Codex moves the agent. */
  runFailed(run: { errorCode: string; error: string }): Promise<void> {
    if (!this.opts.backup || run.errorCode !== "provider_quota") return Promise.resolve();
    return this.serialize(async () => {
      const { provider, model } = await this.opts.getProvider(this.opts.agentGroupId);
      const state = this.state();
      if (provider !== PRIMARY) {
        // Already off Codex: a limit there too is the gateway's to report, and the retry stands.
        if (state.active === "backup") return;
        this.opts.log(
          "warn",
          `failover: a usage limit on ${provider}, which this switch did not choose`,
        );
        return;
      }
      const resets = parseResetTime(run.error, this.opts.timeZone);
      const retryAt = resets !== null ? resets + RESET_MARGIN_MS : this.now() + RETRY_UNKNOWN_MS;
      // On record first: a process that ends between the two leaves a move that `check` takes
      // back, and not an agent on the backup that nothing would ever move back.
      this.save({
        active: "backup",
        since: this.now(),
        retryAt,
        reason: run.error.slice(0, 300),
        primaryModel: model ?? null,
      });
      try {
        await this.opts.setProvider(
          this.opts.agentGroupId,
          this.opts.backup,
          this.opts.backupModel || null,
        );
      } catch (err) {
        this.save(state);
        throw err;
      }
      const back = new Date(retryAt).toLocaleString("en-US", {
        timeZone: this.opts.timeZone,
        dateStyle: "medium",
        timeStyle: "short",
      });
      this.opts.log(
        "info",
        `failover: Codex reached its usage limit; on ${this.opts.backup} until ${back}`,
      );
      await this.tell(
        `Codex reached its usage limit, so I run on ${this.opts.backup === "claude" ? "Claude" : this.opts.backup} until it resets, around ${back}. Messages sent meanwhile are answered there.`,
      );
    });
  }

  /** Moves back to Codex once its limit has reset and no run is live. */
  check(): Promise<void> {
    const state = this.state();
    if (state.active !== "backup" || this.now() < (state.retryAt ?? 0) || this.opts.busy())
      return Promise.resolve();
    // One move at a time: a slow one is not queued behind again at every check.
    if (this.moving) return this.moving;
    return this.serialize(async () => {
      const { active, primaryModel } = this.state();
      if (active !== "backup") return;
      await this.opts.setProvider(this.opts.agentGroupId, PRIMARY, primaryModel ?? null);
      this.save({ active: "primary", since: this.now() });
      this.opts.log("info", "failover: back on Codex");
      await this.tell("Codex's usage limit has reset, so I run on Codex again.");
    });
  }

  private async tell(text: string): Promise<void> {
    try {
      await this.opts.notify?.(text);
    } catch (err) {
      this.opts.log(
        "warn",
        `failover: telling Leon failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private serialize(step: () => Promise<void>): Promise<void> {
    const next = (this.moving ?? Promise.resolve())
      .then(step)
      .catch((err: unknown) => {
        this.opts.log("error", `failover: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (this.moving === next) this.moving = null;
      });
    this.moving = next;
    return next;
  }

  start(): void {
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
