import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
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
  | { ok: false; task?: string; error: string; pending?: true };

const CDP_PATH = /^\/(?:s|r)\/[\w-]+\/devtools\/browser\/[\w-]+$/;
// Leave room for Paperclip's 10-second Tool Gateway deadline.
const BROWSER_TOOL_TIMEOUT_MS = 8_500;
const SESSION_REQUEST_TIMEOUT_MS = 6_000;
const SESSION_HEALTH_TIMEOUT_MS = 1_000;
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

  constructor(opts: {
    config: LeonPluginConfig;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.log = opts.log;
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
    if (Date.now() - this.lastWakeMs < 15_000) return true;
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

  private async repairMessage(detail: string, signal: AbortSignal): Promise<string> {
    if (!this.config.beeperRemote) {
      this.writeRepairRequest(detail);
      return grokBoxBrowser.unreachableMessage(detail, this.readRepairStatus(), Date.now());
    }
    try {
      const status = await this.repairClient().request(
        { id: randomUUID(), requestedAt: Date.now(), callerProbe: "unreachable", detail },
        signal,
      );
      return grokBoxBrowser.unreachableMessage(detail, status, Date.now());
    } catch {
      return "The Grok box browser is unreachable. Remote repair could not be confirmed.";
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
    try {
      const res = await fetch(`http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.grokBoxToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ task, reconnect }),
        redirect: "error",
        signal: AbortSignal.any([deadline, sessionDeadline]),
      });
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
      if (!ws || !CDP_PATH.test(ws)) throw new Error("Broker returned an invalid CDP endpoint.");
      this.activeTasks.add(task);
      return {
        ok: true,
        ...grokBoxBrowser.sessionInfo(task, this.config.grokBoxLocalPort, ws, data.seeded ?? 0),
      };
    } catch (err) {
      if (sessionDeadline.aborted && !deadline.aborted) {
        const { healthy } = await this.probeBroker(
          AbortSignal.any([deadline, AbortSignal.timeout(SESSION_HEALTH_TIMEOUT_MS)]),
        );
        if (healthy) {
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
        : sessionDeadline.aborted
          ? "broker connection timed out"
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        ok: false,
        task,
        error: await this.repairMessage(detail, deadline),
      };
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
      const body = (await listRes.json()) as { sessions?: { task?: string }[] };
      for (const s of body.sessions ?? []) {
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
