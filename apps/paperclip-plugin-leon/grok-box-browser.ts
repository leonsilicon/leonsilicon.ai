import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { grokBoxBrowser } from "@-/ai.leonsilicon.configs.leon-policies";
import { GrokRepair, RemoteEndpoint } from "@-/ai.leonsilicon.services.beeper-mcp-client";
import type { LeonPluginConfig } from "#config";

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
      child.on("exit", cleanup);
      child.on("error", cleanup);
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
    try {
      writeFileSync(file, JSON.stringify({ requestedAt: Date.now(), detail }, null, 2), {
        mode: 0o600,
      });
    } catch {
      // ignore
    }
  }

  private repairClient(): GrokRepair {
    const remote = this.config.beeperRemote;
    if (!remote?.repairUrl || !remote.repairToken)
      throw new Error("Remote repair is not configured.");
    return new GrokRepair(new RemoteEndpoint(remote.repairUrl, remote.repairToken));
  }

  private async repairStatus(): Promise<unknown> {
    if (!this.config.beeperRemote) return this.readRepairStatus();
    try {
      return await this.repairClient().status();
    } catch {
      return null;
    }
  }

  private async repairMessage(detail: string): Promise<string> {
    if (!this.config.beeperRemote) {
      this.writeRepairRequest(detail);
      return grokBoxBrowser.unreachableMessage(detail, this.readRepairStatus(), Date.now());
    }
    try {
      const status = await this.repairClient().request({
        id: randomUUID(),
        requestedAt: Date.now(),
        callerProbe: "unreachable",
        detail,
      });
      return grokBoxBrowser.unreachableMessage(detail, status, Date.now());
    } catch {
      return "The Grok box browser is unreachable. Remote repair could not be confirmed.";
    }
  }

  async ensureSession(params: {
    task?: string;
    channel_id?: string;
  }): Promise<Record<string, unknown>> {
    if (!this.config.grokBoxToken) {
      return {
        ok: false,
        error: "grok-box-browser is not configured (missing GROK_BOX_BROWSER_TOKEN).",
      };
    }
    this.lastTrafficMs = Date.now();
    const task = grokBoxBrowser.taskKey(
      "slack",
      params.task ?? "",
      params.channel_id ?? "",
      params.task ?? "paperclip",
    );
    await this.ensureBoxAwake();
    try {
      const res = await fetch(
        `http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions/${encodeURIComponent(task)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.grokBoxToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ task }),
          signal: AbortSignal.timeout(25_000),
        },
      );
      if (!res.ok) {
        const detail = `HTTP ${res.status}`;
        return {
          ok: false,
          task,
          error: await this.repairMessage(detail),
        };
      }
      const data = (await res.json()) as { ws?: string; seeded_cookies?: number };
      this.activeTasks.add(task);
      return {
        ok: true,
        ...grokBoxBrowser.sessionInfo(
          task,
          this.config.grokBoxLocalPort,
          data.ws ?? "",
          data.seeded_cookies ?? 0,
        ),
      };
    } catch (err) {
      const detail = this.config.beeperRemote
        ? "broker connection failed"
        : err instanceof Error
          ? err.message
          : String(err);
      return {
        ok: false,
        task,
        error: await this.repairMessage(detail),
      };
    }
  }

  async status(): Promise<Record<string, unknown>> {
    const configured = Boolean(this.config.grokBoxToken);
    let healthy = false;
    let healthDetail: unknown = null;
    if (configured) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.config.grokBoxLocalPort}/health`, {
          headers: { Authorization: `Bearer ${this.config.grokBoxToken}` },
          signal: AbortSignal.timeout(5_000),
        });
        healthy = res.ok;
        healthDetail = await res.json().catch(() => res.status);
      } catch (err) {
        healthDetail = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      configured,
      localPort: this.config.grokBoxLocalPort,
      host: `${this.config.grokBoxHost}:${this.config.grokBoxPort}`,
      healthy,
      healthDetail,
      repairStatus: await this.repairStatus(),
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
