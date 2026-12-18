import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The parts of Paperclip's REST API the plugin uses where its own host connection can't help:
 * reading how a run ended after its event stream was lost, finding the run Paperclip started to
 * retry a failed one, finding the session it holds for a task key, and reloading the plugin when
 * the host handed the worker services that are already disposed.
 */

export interface RunInfo {
  id: string;
  /** Paperclip's run status, e.g. queued, running, scheduled_retry, succeeded, failed, cancelled. */
  status: string;
  terminal: boolean;
  succeeded: boolean;
  /** The agent's final reply, when the run succeeded and wrote one. */
  finalText: string;
  error: string;
  errorCode: string;
  /** The run this one retries, if Paperclip started it as a retry. */
  retryOfRunId: string;
  scheduledRetryAt: Date | null;
  createdAt: Date | null;
  /** When Paperclip took the run up to work on it: null while it waits to start, or to be tried again. */
  startedAt: Date | null;
  finishedAt: Date | null;
  /** The task key of the session the run belongs to, and the reason it was woken with. */
  taskKey: string;
  wakeReason: string;
}

const TERMINAL_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);

export const SELF_RELOAD_MIN_INTERVAL_MS = 10 * 60_000;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function date(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

function toRunInfo(raw: unknown): RunInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const run = raw as Record<string, unknown>;
  const id = text(run.id);
  const status = text(run.status);
  if (!id || !status) return null;
  const result =
    run.resultJson && typeof run.resultJson === "object"
      ? (run.resultJson as Record<string, unknown>)
      : {};
  const context =
    run.contextSnapshot && typeof run.contextSnapshot === "object"
      ? (run.contextSnapshot as Record<string, unknown>)
      : {};
  // Paperclip's event stream carries the reply it resolved from these same fields.
  const reply = text(result.summary) || text(result.result) || text(result.message);
  return {
    id,
    status,
    terminal: TERMINAL_STATUSES.has(status),
    succeeded: status === "succeeded",
    finalText: status === "succeeded" ? reply.trim() : "",
    error: text(run.error),
    errorCode: text(run.errorCode),
    retryOfRunId: text(run.retryOfRunId),
    scheduledRetryAt: date(run.scheduledRetryAt),
    createdAt: date(run.createdAt),
    startedAt: date(run.startedAt),
    finishedAt: date(run.finishedAt),
    taskKey: text(context.taskKey),
    wakeReason: text(context.wakeReason),
  };
}

export class PaperclipApi {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: { baseUrl: string; apiKey: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
  }

  available(): boolean {
    return Boolean(this.baseUrl && this.apiKey);
  }

  private async get(pathname: string, timeoutMs = 15_000): Promise<unknown> {
    if (!this.available()) return null;
    try {
      const res = await fetch(`${this.baseUrl}${pathname}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * Ask Paperclip to stop a run, as a board operator does, so its recovery does not wake the agent
   * again. Returns how the run stands right after the request, which may still be `running` while
   * the process stops. Null when Paperclip refused. `undefined` when the request got no answer,
   * which is not a refusal: Paperclip may have taken it. The same for a server error, which can
   * come after the stop was recorded. Also `undefined` when Paperclip answers that the stop is
   * recorded and still pending (a session that is still opening, an adapter that is still
   * settling): it answers that as a conflict, and the run stops all the same.
   */
  async cancelRun(runId: string): Promise<RunInfo | null | undefined> {
    if (!this.available() || !/^[0-9a-f-]{36}$/i.test(runId)) return null;
    try {
      const res = await fetch(`${this.baseUrl}/api/heartbeat-runs/${runId}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const said = res.status === 409 ? await res.text().catch(() => "") : "";
        if (res.status !== 409) await res.body?.cancel().catch(() => {});
        if (res.status >= 500) return undefined;
        return /"(?:native|adapter)_stop_pending"/.test(said) ? undefined : null;
      }
      return toRunInfo(await res.json());
    } catch {
      return undefined;
    }
  }

  /** How a run stands now. Null when the API can't say (not configured, unreachable, unknown run). */
  async getRun(runId: string): Promise<RunInfo | null> {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
    return toRunInfo(await this.get(`/api/heartbeat-runs/${runId}`));
  }

  /**
   * The wake reasons a run was started with. Paperclip records once, when it hands a run to the
   * agent (`adapter.invoke`, among the run's first events), the context the run begins with. That
   * record is not changed by a message folded into the run later, unlike the context a run is
   * listed with. Null when the API can't say, or has no such record of the run.
   */
  async startReasons(runId: string): Promise<string[] | null> {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
    const events = await this.get(`/api/heartbeat-runs/${runId}/events?limit=100`, 5_000);
    if (!Array.isArray(events)) return null;
    const reasons: string[] = [];
    for (const event of events as unknown[]) {
      if (typeof event !== "object" || event === null) continue;
      const { eventType, payload } = event as Record<string, unknown>;
      if (eventType !== "adapter.invoke" || typeof payload !== "object" || payload === null)
        continue;
      const { context } = payload as Record<string, unknown>;
      if (typeof context !== "object" || context === null) continue;
      const reason = text((context as Record<string, unknown>).wakeReason);
      if (reason) reasons.push(reason);
    }
    return reasons.length > 0 ? reasons : null;
  }

  /** The agent's most recent runs, newest first. Null when the API can't say. */
  async listRuns(companyId: string, agentId: string, limit = 200): Promise<RunInfo[] | null> {
    if (!companyId || !agentId) return null;
    const query = new URLSearchParams({ agentId, limit: String(limit) });
    const rows = await this.get(
      `/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?${query}`,
    );
    if (!Array.isArray(rows)) return null;
    return rows.map(toRunInfo).filter((run): run is RunInfo => run !== null);
  }

  /**
   * The ID of the session Paperclip holds for one of the agent's task keys: the one last used,
   * when an agent whose adapter changed has several. "" when it holds none, and null when the API
   * can't say.
   */
  async findTaskSession(agentId: string, taskKey: string): Promise<string | null> {
    if (!agentId || !taskKey) return null;
    const rows = await this.get(`/api/agents/${encodeURIComponent(agentId)}/task-sessions`);
    if (!Array.isArray(rows)) return null;
    let found = "";
    let foundAt = -1;
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as Record<string, unknown>;
      if (text(row.taskKey) !== taskKey || !text(row.id)) continue;
      const at = (date(row.updatedAt) ?? date(row.createdAt))?.getTime() ?? 0;
      if (at > foundAt) {
        found = text(row.id);
        foundAt = at;
      }
    }
    return found;
  }

  /**
   * Ask Paperclip to unload and load this plugin again, which gives the worker fresh host
   * services. Disabling stops this worker, so a detached process makes both calls. Returns
   * false when a reload was requested too recently or the API key is missing.
   */
  requestSelfReload(opts: { pluginKey: string; dataDir: string; reason: string }): boolean {
    if (!this.available()) return false;
    const stampPath = path.join(opts.dataDir, "self-reload.json");
    try {
      const last = JSON.parse(readFileSync(stampPath, "utf8")) as { at?: number };
      if (typeof last.at === "number" && Date.now() - last.at < SELF_RELOAD_MIN_INTERVAL_MS) {
        return false;
      }
    } catch {
      // no earlier reload on record
    }
    mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(stampPath, JSON.stringify({ at: Date.now(), reason: opts.reason }), {
      mode: 0o600,
    });

    const script = `
      const [base, key] = [process.env.RELOAD_BASE, process.env.RELOAD_PLUGIN];
      const headers = { Authorization: "Bearer " + process.env.RELOAD_TOKEN, "Content-Type": "application/json" };
      const call = async (action) => {
        const res = await fetch(base + "/api/plugins/" + key + "/" + action, {
          method: "POST", headers, body: "{}", signal: AbortSignal.timeout(60000),
        });
        console.log(new Date().toISOString(), action, res.status);
        return res.ok;
      };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await sleep(500);
      await call("disable").catch((err) => console.log("disable failed", String(err)));
      await sleep(2000);
      for (let attempt = 0; attempt < 10; attempt++) {
        if (await call("enable").catch(() => false)) break;
        await sleep(3000);
      }
    `;
    try {
      const log = openSync(path.join(opts.dataDir, "self-reload.log"), "a", 0o600);
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        detached: true,
        stdio: ["ignore", log, log],
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          RELOAD_BASE: this.baseUrl,
          RELOAD_PLUGIN: opts.pluginKey,
          RELOAD_TOKEN: this.apiKey,
        },
      });
      child.unref();
      closeSync(log);
      return true;
    } catch {
      return false;
    }
  }
}
