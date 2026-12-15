// The Paperclip host as the check reaches it: Paperclip's API from inside its container (the
// watchdog's admin token, through `docker exec … curl`), the plugin's env file for Slack, and the
// state file. The same places and settings as the watchdog's (apps/paperclip-watchdog/src).

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord, type Json } from "#decide";

export const DEFAULT_CONFIG = {
  container: "paperclip-microvm-snda-paperclip-1",
  apiUrl: "http://127.0.0.1:3100",
  // Read from the plugin's env file when empty.
  companyId: "",
  tokenFile: "/etc/paperclip-watchdog/token",
  pauseFile: "/etc/paperclip-watchdog/paused",
  // The plugin's env file on the host, for the Slack tokens. Found through Docker when empty.
  pluginEnvFile: "",
  volume: "",
  slackChannel: "",
  // The bot that reports, then the one that reports when Slack refuses the first.
  slackTokenNames: ["SLACK_BOT_TOKEN", "SLACK22MUSE_BOT_TOKEN"],
  // "off" leaves the agent and Leon's default alone.
  failover: "on",
  // The ChatGPT subscription's grant and the Claude subscription's. Found when empty: Leon's one
  // OpenAI subscription, and the one Anthropic subscription connection.
  failoverPrimaryGrant: "",
  failoverClaudeGrant: "",
  // How Claude runs the agent: its model (Sonnet 5.5, Leon's choice on 2026-12-15; "" for the
  // adapter's default, which is Opus) and effort (never "max").
  failoverClaudeModel: "claude-sonnet-5-5",
  failoverClaudeEffort: "high",
  // What is in use, for watchdog.py: "active" ("primary" or "backup") and "since" (unix seconds),
  // beside this check's own state.
  failoverStateFile: "/var/lib/paperclip-watchdog/provider-failover.json",
};

export type Config = typeof DEFAULT_CONFIG;

export function loadJson(path: string): Json {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/** Written whole or not at all, readable by root only, as the watchdog writes its own. */
export function saveJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 1));
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function loadConfig(path: string): Config {
  return { ...DEFAULT_CONFIG, ...(loadJson(path) as Partial<Config>) };
}

function run(command: string[], env: Record<string, string> = {}, timeoutMs = 30_000, input = "") {
  const done = spawnSync(command[0]!, command.slice(1), {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: timeoutMs,
    input,
    // The agents' list holds each one's whole configuration.
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: done.status ?? 255, out: (done.stdout ?? "").trim() };
}

function readEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return values;
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const key = line
      .slice(0, at)
      .replace(/^export /, "")
      .trim();
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && value[0] === value.at(-1) && `"'`.includes(value[0]!)) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export interface Paperclip {
  api(
    method: string,
    path: string,
    body?: unknown,
    timeoutSec?: number,
  ): { status: number; body: unknown };
  companyId(): string;
  notify(text: string): Promise<boolean>;
}

/** Paperclip and Slack as the host reaches them. */
export function hostPaperclip(config: Config): Paperclip {
  let token = "";
  try {
    token = readFileSync(config.tokenFile, "utf8").trim();
  } catch {}
  let pluginEnv: Record<string, string> | undefined;
  const plugin = () => {
    if (pluginEnv) return pluginEnv;
    let path = config.pluginEnvFile;
    if (!path) {
      let volume = config.volume;
      if (!volume) {
        const format =
          '{{range .Mounts}}{{if eq .Destination "/paperclip"}}{{.Source}}{{end}}{{end}}';
        const found = run(["docker", "inspect", "--format", format, config.container]);
        volume = found.code === 0 ? found.out : "";
      }
      path = volume ? join(volume, "leon-plugin", "env") : "";
    }
    pluginEnv = path ? readEnvFile(path) : {};
    return pluginEnv;
  };
  const script =
    'curl -sS -m "$W" -o /dev/stdout -w "\\n%{http_code}" -X "$M" ' +
    '-H "Authorization: Bearer $T" -H "Content-Type: application/json" ' +
    // The body comes on stdin: an env value is capped at 128 KiB, an agent's settings may not be.
    '${B:+--data-binary @-} "$U"';
  return {
    api(method, path, body, timeoutSec = 20) {
      const done = run(
        [
          "docker",
          "exec",
          "-i",
          "-e",
          "T",
          "-e",
          "M",
          "-e",
          "U",
          "-e",
          "B",
          "-e",
          "W",
          config.container,
          "sh",
          "-c",
          script,
        ],
        {
          T: token,
          M: method,
          U: `${config.apiUrl}${path}`,
          B: body === undefined ? "" : "1",
          W: String(timeoutSec),
        },
        (timeoutSec + 10) * 1000,
        body === undefined ? "" : JSON.stringify(body),
      );
      if (done.code !== 0) return { status: 0, body: null };
      const at = done.out.lastIndexOf("\n");
      const text = at >= 0 ? done.out.slice(0, at) : "";
      const status = Number(at >= 0 ? done.out.slice(at + 1) : done.out);
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      return { status: Number.isInteger(status) ? status : 0, body: parsed };
    },
    companyId() {
      return config.companyId || plugin().LEON_PAPERCLIP_COMPANY_ID || "";
    },
    async notify(text) {
      const channel = config.slackChannel || plugin().AUTODEPLOY_SLACK_CHANNEL;
      if (!channel) return false;
      for (const name of config.slackTokenNames) {
        const bot = plugin()[name];
        if (!bot) continue;
        try {
          const response = await fetch("https://slack.com/api/chat.postMessage", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${bot}`,
              "Content-Type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({
              channel,
              text: `*Paperclip watchdog*\n${text}`,
              unfurl_links: false,
            }),
            signal: AbortSignal.timeout(20_000),
          });
          const answer: unknown = await response.json();
          if (isRecord(answer) && answer.ok === true) return true;
        } catch {}
      }
      return false;
    },
  };
}

export const paused = (config: Config) => existsSync(config.pauseFile);
