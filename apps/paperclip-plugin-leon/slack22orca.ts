import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { slack22orca } from "@-/ai.leonsilicon.configs.leon-policies";
import { openAgentThread } from "#agent-threads";
import { childEnv } from "#child-env";
import type { LeonPluginConfig } from "#config";
import { SlackWebClient } from "#slack-client";
import type { SlackTurnContext } from "#slack-gateway";

const execFileAsync = promisify(execFile);

const TARGETS = ["macbook", "mini", "cloud", "desktop"];
const TASK_LIMIT = 12_000;
const POLL_SECONDS = 5;
const READ_LIMIT = 60;

interface StoredJob {
  id: string;
  team: string;
  channel: string;
  thread_ts: string;
  message_ts: string;
  actor: string;
  use_orca_bot: number;
  state: string;
  due: number;
  repo: string;
  target: string;
  host: string;
  repo_id: string | null;
  operation: string | null;
  prompt: string | null;
  session: string | null;
  previous_json: string;
  recovery_attempts: number;
  read_unavailable: number;
}

export class Slack22OrcaService {
  private readonly config: LeonPluginConfig;
  private readonly slack: SlackWebClient;
  private readonly orcaSlack: SlackWebClient;
  private readonly getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly db: DatabaseSync;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(opts: {
    config: LeonPluginConfig;
    slack: SlackWebClient;
    getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.slack = opts.slack;
    this.orcaSlack = opts.config.slack22orcaBotToken
      ? new SlackWebClient(opts.config.slack22orcaBotToken)
      : opts.slack;
    this.getActiveTurn = opts.getActiveTurn;
    this.log = opts.log;

    const dir = path.join(opts.config.dataDir, "slack22orca");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dir, "relay.db"));
    this.migrateLegacyHermesSchema();
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        actor TEXT NOT NULL,
        use_orca_bot INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        due REAL NOT NULL DEFAULT 0,
        repo TEXT NOT NULL,
        target TEXT NOT NULL,
        host TEXT NOT NULL DEFAULT '',
        repo_id TEXT,
        operation TEXT,
        prompt TEXT,
        session TEXT,
        previous_json TEXT NOT NULL DEFAULT '[]',
        recovery_attempts INTEGER NOT NULL DEFAULT 0,
        read_unavailable INTEGER NOT NULL DEFAULT 0,
        UNIQUE(channel, message_ts)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        text TEXT NOT NULL,
        sent INTEGER NOT NULL DEFAULT 0,
        due REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS inbox (
        job_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        text TEXT NOT NULL,
        sent INTEGER NOT NULL DEFAULT 0,
        due REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, ts)
      );
    `);
  }

  private tableColumns(table: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
    return new Set(rows.map((r) => String(r.name ?? "")).filter(Boolean));
  }

  private migrateLegacyHermesSchema(): void {
    const outboxCols = this.tableColumns("outbox");
    if (outboxCols.size > 0 && !outboxCols.has("id")) {
      this.db.exec(`
        BEGIN;
        ALTER TABLE jobs RENAME TO jobs_hermes_legacy;
        ALTER TABLE outbox RENAME TO outbox_hermes_legacy;
        ALTER TABLE inbox RENAME TO inbox_hermes_legacy;
        COMMIT;
      `);
      this.log("info", "slack22orca: archived legacy Hermes tables for fresh Paperclip schema");
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 3_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  private async runOrcaCommand<T>(
    host: string,
    args: string[],
    timeoutSec: number,
  ): Promise<{ value: T; error?: undefined } | { error: string; retry?: string }> {
    const isCloud = host === "cloud";
    const cli = isCloud ? this.config.slack22orcaCloudCli : this.config.slack22orcaDeviceCli;
    if (!existsSync(cli)) {
      return { error: `CLI missing at ${cli}` };
    }
    const finalArgs = [...args, "--json"];
    if (!isCloud) {
      const envName =
        host === "macbook" ? this.config.slack22orcaMacbook : this.config.slack22orcaMini;
      finalArgs.push("--environment", envName);
    }
    let stdout: string;
    let processError: string | undefined;
    try {
      ({ stdout } = await execFileAsync(cli, finalArgs, {
        env: childEnv({
          ORCA_DEVICE_HOME: this.config.orcaDeviceDir,
          ORCA_USER_DATA: this.config.slack22orcaDeviceProfile,
          ORCA_USER_DATA_PATH: this.config.slack22orcaDeviceProfile,
        }),
        timeout: timeoutSec * 1000,
        maxBuffer: 8 * 1024 * 1024,
      }));
    } catch (err) {
      const e = err as { stdout?: string; code?: string | number; killed?: boolean };
      stdout = e.stdout ?? "";
      // The execFile error message can contain the prompt in the command line.
      processError = e.killed ? "Orca CLI timed out" : `Orca CLI failed (${e.code ?? "unknown"})`;
    }

    // Both local and paired CLI commands return a runtime envelope. Failed commands can
    // still write a receipt to stdout, including the ID needed for a replay-only retry.
    const invalidResponse = { error: processError ?? "Invalid Orca CLI response" };
    try {
      const envelope = JSON.parse(stdout) as {
        ok?: boolean;
        result?: T;
        error?: { code?: string; data?: { operationId?: string } };
      } | null;
      if (envelope?.ok === false) {
        const retry = envelope.error?.data?.operationId;
        return {
          error: envelope.error?.code || invalidResponse.error,
          ...(typeof retry === "string" && retry ? { retry } : {}),
        };
      }
      if (
        !processError &&
        envelope?.ok === true &&
        envelope.result &&
        typeof envelope.result === "object" &&
        !Array.isArray(envelope.result)
      ) {
        return { value: envelope.result };
      }
    } catch {
      return invalidResponse;
    }
    return invalidResponse;
  }

  private entryKeys(entries: { kind?: string; role?: string; text?: string }[]): string[] {
    return entries.map((e, i) =>
      createHash("sha256")
        .update(`${i}:${e.kind ?? ""}:${e.role ?? ""}:${e.text ?? ""}`)
        .digest("hex")
        .slice(0, 16),
    );
  }

  async handleCommand(params: {
    team: string;
    channel: string;
    threadTs: string;
    messageTs: string;
    actor: string;
    rawArgs: string;
  }): Promise<string | null> {
    const parsed = slack22orca.command(params.rawArgs, TARGETS);
    const repo = parsed.repo || this.config.slack22orcaRepo;
    const validated = slack22orca.delegation(
      {
        channel: params.channel,
        thread: params.threadTs,
        message: params.messageTs,
        actor: params.actor,
        target: parsed.target,
        repo,
        task: parsed.task,
      },
      this.config.slack22orcaUserId,
      TARGETS,
      TASK_LIMIT,
    );
    if ("error" in validated && validated.error) {
      return validated.error;
    }
    const jobId = randomBytes(4).toString("hex");
    try {
      this.db
        .prepare(
          `INSERT INTO jobs(
            id, team, channel, thread_ts, message_ts, actor, use_orca_bot,
            state, due, repo, target, host, prompt
          ) VALUES (?, ?, ?, ?, ?, ?, 0, 'queued', 0, ?, ?, '', ?)`,
        )
        .run(
          jobId,
          params.team,
          params.channel,
          params.threadTs,
          params.messageTs,
          params.actor,
          repo,
          parsed.target,
          validated.prompt ?? null,
        );
    } catch {
      return null; // deduplicated by (channel, message_ts)
    }
    void this.tick();
    return `Queued Orca task \`${jobId}\` (target: ${parsed.target}, repo: ${repo}).`;
  }

  async delegateTool(
    params: {
      task: string;
      repo?: string;
      target?: string;
      channel?: string;
      thread_ts?: string;
    },
    runId?: string,
  ): Promise<unknown> {
    const turn = this.getActiveTurn(runId);
    const channel = params.channel || turn?.chat_id || "";
    const sourceTs = params.thread_ts || turn?.thread_id || turn?.message_id || "";
    const target = params.target || "macbook";
    const repo = params.repo || this.config.slack22orcaRepo;
    const actor = this.config.slack22orcaUserId || turn?.user_id || "";

    const validated = slack22orca.delegation(
      {
        channel,
        thread: sourceTs,
        message: sourceTs,
        actor,
        target,
        repo,
        task: params.task,
      },
      actor,
      TARGETS,
      TASK_LIMIT,
    );
    if ("error" in validated && validated.error) {
      return { ok: false, error: validated.error };
    }

    // For explicit macbook/mini/cloud targets, preflight before opening a thread so caller can fall back
    let preflightedHost = "";
    let preflightedRepoId: string | null = null;
    if (target !== "desktop") {
      const candidates = target === "auto" ? ["macbook", "mini", "cloud"] : [target];
      const placement = await slack22orca.findPlacement(
        {
          command: (host, args, timeout) => this.runOrcaCommand(host, args, timeout),
          log: (m) => this.log("info", `slack22orca: ${m}`),
        },
        candidates,
        repo,
      );
      if ("failures" in placement) {
        return {
          ok: false,
          status: target === "macbook" ? "desktop_unavailable" : "unavailable",
          failures: placement.failures,
          note:
            target === "macbook"
              ? "MacBook Orca unavailable; you may delegate to Silicon Dot / Codex cloud instead."
              : "No target Orca host available.",
        };
      }
      preflightedHost = placement.name;
      preflightedRepoId = placement.repoId ?? null;
    }

    const jobId = randomBytes(4).toString("hex");
    let threadRoot = sourceTs;
    let team = turn?.scope_id || "";
    if (this.slack.token && !this.config.disabledFeatures.has("agent_threads")) {
      const id = await this.slack.authTest();
      team = team || id.teamId;
      threadRoot = await openAgentThread(this.slack, team, channel, sourceTs, "Orca", jobId);
    }

    this.db
      .prepare(
        `INSERT INTO jobs(
          id, team, channel, thread_ts, message_ts, actor, use_orca_bot,
          state, due, repo, target, host, repo_id, prompt
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        team,
        channel,
        threadRoot,
        `${sourceTs}:${jobId}`,
        actor,
        repo,
        preflightedHost || target,
        preflightedHost,
        preflightedRepoId,
        validated.prompt ?? null,
      );
    void this.tick();
    return {
      ok: true,
      job_id: jobId,
      target: preflightedHost || target,
      repo,
      slack_channel: channel,
      slack_thread_ts: threadRoot,
      slack_identifier: `slack:${channel}/${threadRoot}`,
    };
  }

  receiveSlackReply(
    event: Record<string, unknown>,
    _team: string,
    channel: string,
    root: string,
    ts: string,
    _actor: string,
    text: string,
  ): boolean {
    if (event.bot_id) return false;
    const job = this.db
      .prepare(
        "SELECT id, session, host FROM jobs WHERE channel=? AND thread_ts=? AND session IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .get(channel, root) as { id?: string; session?: string; host?: string } | undefined;
    if (!job?.id) return false;
    this.db
      .prepare("INSERT OR IGNORE INTO inbox(job_id, ts, text, sent, due) VALUES (?, ?, ?, 0, 0)")
      .run(job.id, ts, text);
    return true;
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now() / 1000;

      // 1. Advance due jobs
      const dueJobs = this.db
        .prepare(
          "SELECT * FROM jobs WHERE state IN ('queued','launching','reading') AND due <= ? LIMIT 4",
        )
        .all(now) as unknown as StoredJob[];

      for (const row of dueJobs) {
        const jobObj = {
          id: row.id,
          state: row.state,
          due: row.due,
          repo: row.repo,
          target: row.target,
          host: row.host,
          repo_id: row.repo_id ?? undefined,
          operation: row.operation,
          prompt: row.prompt ?? undefined,
          session: row.session ?? undefined,
          previous: JSON.parse(row.previous_json) as string[],
          recovery_attempts: row.recovery_attempts,
          read_unavailable: Boolean(row.read_unavailable),
        };
        await slack22orca.advance(
          {
            command: (host, args, timeout) => this.runOrcaCommand(host, args, timeout),
            save: async (next, messages) => {
              this.db
                .prepare(
                  `UPDATE jobs SET state=?, due=?, host=?, repo_id=?, operation=?, prompt=?,
                   session=?, previous_json=?, recovery_attempts=?, read_unavailable=? WHERE id=?`,
                )
                .run(
                  next.state,
                  next.due,
                  next.host,
                  next.repo_id ?? null,
                  next.operation ?? null,
                  next.prompt ?? null,
                  next.session ?? null,
                  JSON.stringify(next.previous ?? []),
                  next.recovery_attempts ?? 0,
                  next.read_unavailable ? 1 : 0,
                  next.id,
                );
              for (const msg of messages) {
                this.db
                  .prepare("INSERT INTO outbox(job_id, text, sent, due) VALUES (?, ?, 0, 0)")
                  .run(next.id, msg);
              }
            },
            keys: async (entries) => this.entryKeys(entries),
            now: () => Date.now() / 1000,
            log: (msg) => this.log("info", `slack22orca: ${msg}`),
          },
          jobObj,
          ["macbook", "mini", "cloud"],
          POLL_SECONDS,
          READ_LIMIT,
        );
      }

      // 2. Deliver Slack outbox
      const outRows = this.db
        .prepare(
          `SELECT o.id, o.job_id, o.text, j.channel, j.thread_ts, j.use_orca_bot
           FROM outbox o JOIN jobs j ON j.id = o.job_id
           WHERE o.sent = 0 AND o.due <= ? ORDER BY o.id LIMIT 8`,
        )
        .all(now) as {
        id: number;
        job_id: string;
        text: string;
        channel: string;
        thread_ts: string;
        use_orca_bot: number;
      }[];

      for (const out of outRows) {
        const client = out.use_orca_bot ? this.orcaSlack : this.slack;
        const res = await client.postMessage({
          channel: out.channel,
          thread_ts: out.thread_ts,
          text: out.text,
        });
        if (res.ok) {
          this.db.prepare("UPDATE outbox SET sent = 1 WHERE id = ?").run(out.id);
        } else {
          const delay = slack22orca.slackRetry(res.retryAfter ?? "");
          this.db
            .prepare("UPDATE outbox SET due = ? WHERE id = ?")
            .run(Date.now() / 1000 + delay, out.id);
        }
      }

      // 3. Forward Slack follow-up replies to running Orca sessions
      const inRows = this.db
        .prepare(
          `SELECT i.job_id, i.ts, i.text, j.host, j.session
           FROM inbox i JOIN jobs j ON j.id = i.job_id
           WHERE i.sent = 0 AND i.due <= ? AND j.session IS NOT NULL LIMIT 4`,
        )
        .all(now) as {
        job_id: string;
        ts: string;
        text: string;
        host: string;
        session: string;
      }[];

      for (const item of inRows) {
        const res = await this.runOrcaCommand(
          item.host,
          ["orchestration", "send", `orca_session_id:${item.session}`, "--prompt", item.text],
          30,
        );
        if (res.error === undefined) {
          this.db
            .prepare("UPDATE inbox SET sent = 1 WHERE job_id = ? AND ts = ?")
            .run(item.job_id, item.ts);
          this.db
            .prepare("UPDATE jobs SET state = 'reading', due = 0 WHERE id = ?")
            .run(item.job_id);
        } else {
          this.db
            .prepare("UPDATE inbox SET due = ? WHERE job_id = ? AND ts = ?")
            .run(Date.now() / 1000 + 20, item.job_id, item.ts);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
