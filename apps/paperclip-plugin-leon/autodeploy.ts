import { timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  PluginApiRequestInput,
  PluginApiResponse,
} from "@-/com.npmjs.paperclipai__plugin-sdk";
import { autodeploy as autodeployPolicy } from "@-/ai.leonsilicon.configs.leon-policies";
import type { LeonPluginConfig } from "#config";
import type { SlackWebClient } from "#slack-client";

export interface DeployRecord {
  id: string;
  status: "done" | "failed" | "queued";
  startedAt: string;
  finishedAt?: string;
  source?: string;
  run?: string;
  log: string;
  details?: unknown;
}

function bearerMatches(authHeader: string | undefined, expected: string): boolean {
  if (!expected || expected.length < 32 || !authHeader) return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const given = Buffer.from(authHeader.slice(prefix.length).trim(), "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}

export class AutodeployService {
  private readonly config: LeonPluginConfig;
  private readonly slack: SlackWebClient;
  private readonly deploysDir: string;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;

  constructor(opts: {
    config: LeonPluginConfig;
    slack: SlackWebClient;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.slack = opts.slack;
    this.log = opts.log;
    this.deploysDir = path.join(opts.config.dataDir, "autodeploy", "deploys");
    mkdirSync(this.deploysDir, { recursive: true, mode: 0o700 });
  }

  private authHeader(input: PluginApiRequestInput): string | undefined {
    const headers = input.headers ?? {};
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "authorization") {
        return Array.isArray(v) ? v[0] : v;
      }
    }
    return undefined;
  }

  private saveRecord(record: DeployRecord): void {
    writeFileSync(
      path.join(this.deploysDir, `${record.id}.json`),
      JSON.stringify(record, null, 2),
      { mode: 0o600 },
    );
  }

  private latestRecord(id?: string): DeployRecord | null {
    if (id && /^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      const target = path.join(this.deploysDir, `${id}.json`);
      try {
        return JSON.parse(readFileSync(target, "utf8")) as DeployRecord;
      } catch {
        return null;
      }
    }
    try {
      const files = readdirSync(this.deploysDir)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .reverse();
      if (!files[0]) return null;
      return JSON.parse(readFileSync(path.join(this.deploysDir, files[0]), "utf8")) as DeployRecord;
    } catch {
      return null;
    }
  }

  async notifyWorkerRestart(lines: string[], logPath: string): Promise<void> {
    if (!this.config.autodeploySlackChannel || !this.slack.token) return;
    const msg = autodeployPolicy.workerMessage(lines, logPath);
    if (!msg) return;
    await this.slack.postMessage({
      channel: this.config.autodeploySlackChannel,
      text: msg,
    });
  }

  async handleDeployGet(input: PluginApiRequestInput): Promise<PluginApiResponse> {
    if (!bearerMatches(this.authHeader(input), this.config.autodeployToken)) {
      return { status: 401, body: { error: "Unauthorized" } };
    }
    const id = typeof input.query?.id === "string" ? input.query.id : undefined;
    const rec = this.latestRecord(id);
    if (!rec) return { status: 404, body: { error: "No deploy record found" } };
    return { status: 200, body: rec };
  }

  async handleDeployPost(input: PluginApiRequestInput): Promise<PluginApiResponse> {
    if (!bearerMatches(this.authHeader(input), this.config.autodeployToken)) {
      return { status: 401, body: { error: "Unauthorized" } };
    }
    const body = (input.body ?? {}) as autodeployPolicy.DeployRequest & {
      source?: string;
      run?: string;
    };
    const id = `dep_${Date.now()}`;
    const record: DeployRecord = {
      id,
      status: "done",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      source: body.source,
      run: body.run,
      log: "autodeploy: recorded Paperclip plugin deploy request",
      details: { plugins: body.plugins ?? [] },
    };
    this.saveRecord(record);
    this.log("info", `autodeploy: accepted deploy request ${id}`);
    return { status: 200, body: record };
  }
}
