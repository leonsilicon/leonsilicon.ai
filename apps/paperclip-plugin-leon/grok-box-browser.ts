import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { grokBoxBrowser } from "@-/ai.leonsilicon.configs.leon-policies";
import { GrokRepair, RemoteEndpoint } from "@-/ai.leonsilicon.services.beeper-mcp-client";
import { childEnv } from "#child-env";
import type { LeonPluginConfig } from "#config";
import { runBrowserAction, validateBrowserAction, type BrowserAction } from "#grok-box-cdp";

interface BrowserScope {
  task?: string;
  channel_id?: string;
  run_id?: string;
}

type SessionResult =
  | ({ ok: true } & ReturnType<typeof grokBoxBrowser.sessionInfo>)
  | { ok: false; task?: string; error: string; pending?: true; retry_after_seconds?: number };

const CDP_PATH = /^\/(?:s|r)\/[\w-]+\/devtools\/browser\/[\w-]+$/;
// Leave room for Paperclip's 10-second Tool Gateway deadline.
const BROWSER_TOOL_TIMEOUT_MS = 8_500;
const SESSION_REQUEST_TIMEOUT_MS = 6_000;
const SESSION_HEALTH_TIMEOUT_MS = 1_000;
// Grok Bot's sandbox is frozen for about half a minute every few minutes (measured 2026-12-08:
// every 2.6 minutes, 23 to 38 seconds), so a box that does not answer is paused before it is down.
// Only one that stays out of reach this long gets a repair request.
const REPAIR_AFTER_MS = 120_000;
const RECOVERY_PROBE_MS = 2_000;
const RECOVERY_WATCH_MS = 15 * 60_000;
const WAKE_EVERY_MS = 5_000;
const PAUSED =
  "Grok Bot's cloud computer is paused or reconnecting. This is routine: it pauses for about half a minute every few minutes, and the browser keeps its tabs. Call the same browser action again in 10 seconds, and keep retrying for 3 minutes before treating the browser as unavailable.";
const ACTION_TIMEOUT = "The Grok box browser action timed out. Check the tab before retrying.";

function browserTaskKey(scope: BrowserScope): string {
  return grokBoxBrowser.taskKey(
    "slack",
    scope.task ?? "",
    scope.channel_id ?? "",
    scope.task || scope.run_id || "paperclip",
  );
}

export class GrokBoxBrowserService {
  private readonly config: LeonPluginConfig;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly sharedDir: string;
  private server: net.Server | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private retireTimer: ReturnType<typeof setInterval> | null = null;
  private lastTrafficMs = 0;
  private lastWakeMs = 0;
  private activeTasks = new Set<string>();
  private actionsByTask = new Map<string, Promise<Record<string, unknown>>>();
  private readonly repairAfterMs: number;
  /** When the box first failed to answer in the outage under way, or 0 while it answers. */
  private outageSince = 0;
  private repairRequested = false;
  private recovery: Promise<void> | null = null;
  private stopped = false;

  constructor(opts: {
    config: LeonPluginConfig;
    log: (level: "info" | "warn" | "error", msg: string) => void;
    /** For tests: how long the box may stay out of reach before a repair is requested. */
    repairAfterMs?: number;
  }) {
    this.config = opts.config;
    this.log = opts.log;
    this.repairAfterMs = opts.repairAfterMs ?? REPAIR_AFTER_MS;
    this.sharedDir = path.join(opts.config.dataDir, "grok-box-browser");
    if (!this.config.beeperRemote) mkdirSync(this.sharedDir, { recursive: true, mode: 0o700 });
  }

  start(): void {
    if (!this.config.grokBoxToken) return;
    this.startForwarder();
    this.keepaliveTimer = setInterval(() => {
      if (Date.now() - this.lastTrafficMs < 5 * 60_000) {
        void this.ensureBoxAwake();
      }
    }, 10_000);
    this.retireTimer = setInterval(() => {
      void this.retireCompletedLinearIssues();
    }, 3_600_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.retireTimer) clearInterval(this.retireTimer);
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  private startForwarder(): void {
    if (this.server) return;
    const server = net.createServer((clientSocket) => {
      this.lastTrafficMs = Date.now();
      const args = [
        ...(this.config.grokBoxTailscaleSocket
          ? [`--socket=${this.config.grokBoxTailscaleSocket}`]
          : []),
        "nc",
        this.config.grokBoxHost,
        String(this.config.grokBoxPort),
      ];
      const child = spawn(this.config.grokBoxTailscaleBin, args, {
        env: childEnv(),
        stdio: ["pipe", "pipe", "ignore"],
      });
      clientSocket.pipe(child.stdin);
      child.stdout.pipe(clientSocket);
      const cleanup = () => {
        if (!child.killed) child.kill();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };
      clientSocket.on("close", cleanup);
      clientSocket.on("error", cleanup);
      clientSocket.on("data", () => {
        this.lastTrafficMs = Date.now();
      });
      child.stdin.on("error", cleanup);
      child.stdout.on("error", cleanup);
      child.on("error", (error) => {
        this.log("warn", `grok-box-browser: could not start tailscale nc (${error.message})`);
        cleanup();
      });
    });
    server.on("error", (err) => {
      this.log("warn", `grok-box-browser: forwarder error (${err.message})`);
    });
    server.listen(this.config.grokBoxLocalPort, "127.0.0.1", () => {
      this.log(
        "info",
        `grok-box-browser: forwarding 127.0.0.1:${this.config.grokBoxLocalPort} -> ${this.config.grokBoxHost}:${this.config.grokBoxPort}`,
      );
    });
    this.server = server;
  }

  async ensureBoxAwake(): Promise<boolean> {
    if (!this.config.grokBoxWakeToken) return false;
    if (Date.now() - this.lastWakeMs < WAKE_EVERY_MS) return true;
    this.lastWakeMs = Date.now();
    try {
      const res = await fetch(this.config.grokBoxWakeUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.grokBoxWakeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private readRepairStatus(): Record<string, unknown> | null {
    const file = path.join(this.sharedDir, "repair-status.json");
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private writeRepairRequest(detail: string): void {
    const file = path.join(this.sharedDir, "repair-request.json");
    const temporary = path.join(this.sharedDir, `repair-request.${randomUUID()}.tmp`);
    try {
      // The local handoff uses the same Unix-millisecond `at` field as Hermes.
      writeFileSync(temporary, JSON.stringify({ at: Date.now(), detail }, null, 2), {
        mode: 0o600,
      });
      renameSync(temporary, file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Best-effort cleanup if the request could not be published.
      }
    }
  }

  private repairClient(): GrokRepair {
    const remote = this.config.beeperRemote;
    if (!remote?.repairUrl || !remote.repairToken)
      throw new Error("Remote repair is not configured.");
    return new GrokRepair(new RemoteEndpoint(remote.repairUrl, remote.repairToken));
  }

  private async repairStatus(signal: AbortSignal): Promise<unknown> {
    if (!this.config.beeperRemote) return this.readRepairStatus();
    try {
      return await this.repairClient().status(signal);
    } catch {
      return null;
    }
  }

  /** Asks for the box's setup to be run again, once per outage, and says what the agent is told. */
  private async repairMessage(detail: string, signal: AbortSignal): Promise<string> {
    const first = !this.repairRequested;
    this.repairRequested = true;
    if (!this.config.beeperRemote) {
      if (first) this.writeRepairRequest(detail);
      return grokBoxBrowser.unreachableMessage(detail, this.readRepairStatus(), Date.now());
    }
    try {
      const repair = this.repairClient();
      const status = first
        ? await repair.request(
            { id: randomUUID(), requestedAt: Date.now(), callerProbe: "unreachable", detail },
            signal,
          )
        : await repair.status(signal);
      return grokBoxBrowser.unreachableMessage(detail, status, Date.now());
    } catch {
      // The request may not have arrived: the next failure sends it again.
      if (first) this.repairRequested = false;
      return "The Grok box browser is unreachable. Remote repair could not be confirmed.";
    }
  }

  /** The broker answered: any outage is over. */
  private reachable(): void {
    this.repairRequested = false;
    if (!this.outageSince) return;
    const seconds = Math.round((Date.now() - this.outageSince) / 1000);
    this.log("info", `grok-box-browser: the box answers again after ${seconds} s`);
    this.outageSince = 0;
  }

  /**
   * The box did not answer. A pause ends by itself, so the agent is told to call again while a
   * watch waits for the box. One that stays away gets a repair request.
   */
  private async unreachable(
    task: string,
    detail: string,
    deadline: AbortSignal,
  ): Promise<SessionResult> {
    const now = Date.now();
    // An outage nobody watches any more is over as far as this call can tell: start counting again.
    if (!this.recovery && now - this.outageSince > RECOVERY_WATCH_MS) this.outageSince = 0;
    if (!this.outageSince) {
      this.outageSince = now;
      this.repairRequested = false;
      this.log("warn", `grok-box-browser: the box does not answer (${detail})`);
    }
    this.recovery ??= this.recover(detail).finally(() => {
      this.recovery = null;
    });
    if (now - this.outageSince < this.repairAfterMs)
      return { ok: false, pending: true, task, retry_after_seconds: 10, error: PAUSED };
    return { ok: false, task, error: await this.repairMessage(detail, deadline) };
  }

  /** Wakes and probes the box until it answers, so the agent's next call finds it ready. */
  private async recover(detail: string): Promise<void> {
    while (!this.stopped && this.outageSince) {
      const away = Date.now() - this.outageSince;
      if (away > RECOVERY_WATCH_MS) return;
      void this.ensureBoxAwake();
      const { healthy } = await this.probeBroker(AbortSignal.timeout(RECOVERY_PROBE_MS));
      if (healthy) {
        this.reachable();
        return;
      }
      if (away >= this.repairAfterMs && !this.repairRequested) {
        this.log("warn", `grok-box-browser: out of reach for ${Math.round(away / 1000)} s`);
        await this.repairMessage(detail, AbortSignal.timeout(BROWSER_TOOL_TIMEOUT_MS));
      }
      await delay(RECOVERY_PROBE_MS, undefined, { ref: false });
    }
  }

  async ensureSession(params: BrowserScope): Promise<SessionResult> {
    return this.openSession(
      browserTaskKey(params),
      true,
      AbortSignal.timeout(BROWSER_TOOL_TIMEOUT_MS),
    );
  }

  async act(input: BrowserAction, scope: BrowserScope): Promise<Record<string, unknown>> {
    validateBrowserAction(input);
    const task = browserTaskKey(scope);
    const deadline = AbortSignal.timeout(BROWSER_TOOL_TIMEOUT_MS);
    const timedOut = { ok: false, task, error: ACTION_TIMEOUT };
    // A click or type spans several CDP commands. Keep concurrent calls from changing focus mid-action.
    const action = Promise.resolve(this.actionsByTask.get(task))
      .then(async () => {
        if (deadline.aborted) return timedOut;
        const session = await this.openSession(task, false, deadline);
        if (!session.ok) return session;
        try {
          return { ok: true, task, ...(await runBrowserAction(session.cdp_url, input, deadline)) };
        } catch (error) {
          if (deadline.aborted) return timedOut;
          return { ok: false, task, error: error instanceof Error ? error.message : String(error) };
        }
      })
      .finally(() => {
        if (this.actionsByTask.get(task) === action) this.actionsByTask.delete(task);
      });
    this.actionsByTask.set(task, action);
    const { promise: timeout, resolve } = Promise.withResolvers<typeof timedOut>();
    const onTimeout = () => resolve(timedOut);
    deadline.addEventListener("abort", onTimeout);
    try {
      return await Promise.race([action, timeout]);
    } finally {
      deadline.removeEventListener("abort", onTimeout);
    }
  }

  private async openSession(
    task: string,
    reconnect: boolean,
    deadline: AbortSignal,
  ): Promise<SessionResult> {
    if (this.config.disabledFeatures.has("grok_box_browser"))
      return { ok: false, error: "The Grok box browser feature is disabled." };
    if (!this.config.grokBoxToken) {
      return {
        ok: false,
        error: "grok-box-browser is not configured (missing GROK_BOX_BROWSER_TOKEN).",
      };
    }
    this.lastTrafficMs = Date.now();
    // Begin waking the sandbox while the tailnet connection is being established.
    void this.ensureBoxAwake();
    const sessionDeadline = AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS);
    const patience = AbortSignal.any([deadline, sessionDeadline]);
    try {
      let res: Response;
      for (;;) {
        try {
          res = await fetch(`http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.config.grokBoxToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ task, reconnect }),
            redirect: "error",
            signal: patience,
          });
          break;
        } catch (error) {
          if (patience.aborted) throw error;
          // Refused at once: the box's tailscaled is starting again after a thaw. Try until the deadline.
          await delay(400, undefined, { signal: patience });
        }
      }
      this.reachable();
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (res.status === 503 && /^all \d+ browsers are busy$/.test(body?.error ?? ""))
          return { ok: false, task, error: "All Grok box browsers are busy. Try again shortly." };
        if (res.status === 401)
          return { ok: false, task, error: "The Grok box broker rejected its configured token." };
        const detail = `HTTP ${res.status}`;
        return {
          ok: false,
          task,
          error: await this.repairMessage(detail, deadline),
        };
      }
      const data = (await res.json()) as {
        ws?: string;
        reconnect_ws?: string;
        seeded?: number;
      };
      const ws = (reconnect && data.reconnect_ws) || data.ws;
      if (!ws || !CDP_PATH.test(ws)) {
        const detail = "Broker returned an invalid CDP endpoint.";
        return { ok: false, task, error: await this.repairMessage(detail, deadline) };
      }
      this.activeTasks.add(task);
      return {
        ok: true,
        ...grokBoxBrowser.sessionInfo(task, this.config.grokBoxLocalPort, ws, data.seeded ?? 0),
      };
    } catch {
      if (sessionDeadline.aborted && !deadline.aborted) {
        const { healthy } = await this.probeBroker(
          AbortSignal.any([deadline, AbortSignal.timeout(SESSION_HEALTH_TIMEOUT_MS)]),
        );
        if (healthy) {
          this.reachable();
          return {
            ok: false,
            pending: true,
            task,
            error:
              "Chrome may still be starting. Retry the same browser request with the same task.",
          };
        }
      }
      const detail = this.config.beeperRemote
        ? "broker connection failed"
        : "broker connection timed out";
      return this.unreachable(task, detail, deadline);
    }
  }

  private async probeBroker(
    signal: AbortSignal,
  ): Promise<{ healthy: boolean; healthDetail: unknown }> {
    if (!this.config.grokBoxToken) return { healthy: false, healthDetail: null };
    try {
      const res = await fetch(`http://127.0.0.1:${this.config.grokBoxLocalPort}/health`, {
        headers: { Authorization: `Bearer ${this.config.grokBoxToken}` },
        signal,
      });
      return { healthy: res.ok, healthDetail: await res.json().catch(() => res.status) };
    } catch (err) {
      return { healthy: false, healthDetail: err instanceof Error ? err.message : String(err) };
    }
  }

  async status(): Promise<Record<string, unknown>> {
    const [health, repairStatus] = await Promise.all([
      this.probeBroker(AbortSignal.timeout(5_000)),
      this.repairStatus(AbortSignal.timeout(BROWSER_TOOL_TIMEOUT_MS)),
    ]);
    return {
      configured: Boolean(this.config.grokBoxToken),
      localPort: this.config.grokBoxLocalPort,
      host: `${this.config.grokBoxHost}:${this.config.grokBoxPort}`,
      ...health,
      repairStatus,
      // Seconds since a browser call first found the box out of reach, or null while it answers.
      outOfReachSeconds: this.outageSince
        ? Math.round((Date.now() - this.outageSince) / 1000)
        : null,
      activeTasks: [...this.activeTasks],
    };
  }

  async retire(task: string): Promise<Record<string, unknown>> {
    if (!this.config.grokBoxToken) {
      return { ok: false, error: "GROK_BOX_BROWSER_TOKEN not configured" };
    }
    try {
      const res = await fetch(
        `http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions/${encodeURIComponent(task)}/retire`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${this.config.grokBoxToken}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      this.activeTasks.delete(task);
      return { ok: res.ok, task, status: res.status };
    } catch (err) {
      return {
        ok: false,
        task,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async retireCompletedLinearIssues(): Promise<void> {
    if (!this.config.linearApiKey || !this.config.grokBoxToken) return;
    try {
      const listRes = await fetch(`http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions`, {
        headers: { Authorization: `Bearer ${this.config.grokBoxToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!listRes.ok) return;
      const body = (await listRes.json()) as {
        sessions?: { task?: string; retiredAt?: number | null }[];
      };
      for (const s of body.sessions ?? []) {
        // A retired profile stays listed for a week, until the broker deletes it.
        if (s.retiredAt) continue;
        const task = s.task ?? "";
        const identifier = grokBoxBrowser.issueIdentifier(task);
        if (!identifier) continue;
        const linRes = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            Authorization: this.config.linearApiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `query($id: String!) { issue(id: $id) { state { type } } }`,
            variables: { id: identifier },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!linRes.ok) continue;
        const linData = (await linRes.json()) as {
          data?: { issue?: { state?: { type?: string } } };
        };
        const stateType = linData.data?.issue?.state?.type ?? "";
        if (grokBoxBrowser.shouldRetire(stateType)) {
          await this.retire(task);
          this.log(
            "info",
            `grok-box-browser: retired profile ${task} (${identifier} is ${stateType})`,
          );
        }
      }
    } catch {
      // retry next hour
    }
  }
}
