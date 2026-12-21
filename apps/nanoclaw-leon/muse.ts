import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { paperclip22muse } from "@-/ai.leonsilicon.configs.leon-policies";
import { openAgentThread } from "#agent-threads";
import type { LeonPluginConfig } from "#config";
import {
  markdownToSlack,
  mayHaveTaken,
  passing,
  type SlackApiResponse,
  SlackWebClient,
  splitSlackMrkdwn,
} from "#slack-client";
import type { SlackTurnContext } from "#slack-gateway";

const execFileAsync = promisify(execFile);

const CALLER = "paperclip22muse";
const STAMP = `⟦via muse-mcp · from ${CALLER}⟧ `;
const HISTORY_LIMIT = 50;
const TITLE_PREFIX = "Paperclip handoff: ";
// Schedules made by an earlier agent carry its own name in the prefix, so any one-word name counts.
const HANDOFF_TITLE = /^[A-Z][a-z]+ handoff: /;
const TRIGGER_PROMPT =
  "Acknowledge this scheduled trigger with the exact text 'Paperclip handoff due'. Use no tools and take no other action.";
const SCHEDULE_ID_RE = /^[A-Za-z0-9_.-]{1,200}$/;
const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
// Paperclip's Tool Gateway times out after 10 seconds by default. Leave time
// for dispatch and Slack calls, and let the relay continue between tool calls.
const MAX_TOOL_WAIT_SECONDS = 5;

function toolWaitSeconds(seconds = MAX_TOOL_WAIT_SECONDS): number {
  return Math.min(MAX_TOOL_WAIT_SECONDS, Math.max(0, seconds));
}

/** Why Slack did not take a call. */
function slackError(res: SlackApiResponse): string {
  return res.error ?? (res.requestFailed ? "request_failed" : "unknown_error");
}

/** Whose post a channel's card is, by when it was put on record as being opened (seconds). */
function cardOwner(channel: string, since: number): string {
  return `card:${channel}:${since}`;
}

/** How far this machine's clock may be ahead of Slack's, in seconds, when Slack is asked for a card. */
const CARD_CLOCK_SECONDS = 30;

/**
 * After this many turns in a row at which Slack could not say whether it has a card that is on
 * record as being opened, a card is opened all the same.
 */
const CARD_ASKS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function scheduleRequestText(title: string, when?: string, scheduleId?: string): string {
  const cleanTitle = title.trim().replace(/\s+/g, " ");
  if (!cleanTitle || cleanTitle.length > 200) {
    throw new Error("Use a short schedule title (1 to 200 characters).");
  }
  const cleanWhen = (when ?? "").trim().replace(/\s+/g, " ");
  let request: string;
  if (scheduleId !== undefined && scheduleId !== "") {
    if (!SCHEDULE_ID_RE.test(scheduleId) || cleanWhen) {
      throw new Error("To update a trigger, pass its Muse schedule ID without a new time.");
    }
    request =
      `I want to update my existing scheduled task with ID "${scheduleId}" in place. ` +
      "Keep its ID, timing, time zone, enabled state, and recurrence exactly as they are.";
  } else if (!cleanWhen || cleanWhen.length > 300) {
    throw new Error("Pass the schedule's time, time zone, and recurrence if any.");
  } else {
    request = `I want to create a scheduled task that fires ${cleanWhen}.`;
  }
  return (
    `${request}\nSet its title to "${TITLE_PREFIX}${cleanTitle}". Replace the entire scheduled prompt ` +
    `with exactly this text:\n\n${TRIGGER_PROMPT}\n\n` +
    "Set up the trigger only. Do not run it now. Do not add any work instructions or actions " +
    "to the schedule. Return the schedule ID, title, prompt and timing so I can verify them."
  );
}

// Muse chat IDs must be UUIDs: Muse answers HTTP 400 for anything else (the
// 2026-12-01 port used "h_<hex>" and no handoff reached Muse). A UUIDv5 in the
// URL namespace, so the same parts always give the same ID.
const URL_NAMESPACE = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function operationId(...parts: string[]): string {
  const bytes = createHash("sha1")
    .update(URL_NAMESPACE)
    .update("paperclip22muse/" + parts.join("/"))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isMuseChatId(id: string): boolean {
  return UUID_RE.test(id);
}

class MuseHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`muse-mcp HTTP ${status}: ${body.slice(0, 200)}`);
    this.status = status;
  }
}

/** What muse-mcp gave as the reason a call did not work. */
function reasonOf(res: Record<string, unknown>, fallback: string): string {
  return typeof res.error === "string" && res.error ? res.error.slice(0, 300) : fallback;
}

/** While Muse is out of reach, it is asked this often whether it is back. */
const LINK_PROBE_SECONDS = 60;
/** A message Muse did not take within a day is given up, as a chat idle for a day stops being polled. */
const GIVE_UP_SECONDS = 86_400;
/** Schedules are read once a minute. */
const SCHEDULE_LOOKBACK_SECONDS = 120;

class MuseMcpClient {
  private readonly url: string;
  private readonly secret: string;
  private sessionId = "";
  private nextId = 1;

  constructor(url: string, secret: string) {
    this.url = url;
    this.secret = secret;
  }

  available(): boolean {
    return Boolean(this.url && this.secret.length >= 32);
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Origin-Secret": this.secret,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (!res.ok) throw new MuseHttpError(res.status, text);
    let jsonText = text.trim();
    if (jsonText.startsWith("event:") || jsonText.includes("\ndata:")) {
      const dataLines = jsonText
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      jsonText = dataLines.at(-1) ?? "{}";
    }
    const parsed = JSON.parse(jsonText) as {
      result?: Record<string, unknown>;
      error?: { message?: string };
    };
    if (parsed.error) throw new Error(parsed.error.message ?? "muse-mcp error");
    return parsed.result ?? {};
  }

  async ensureInit(): Promise<void> {
    if (this.sessionId) return;
    await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "paperclip-plugin-leon", version: "1.0.0" },
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureInit();
    const result = await this.rpc("tools/call", { name, arguments: args }).catch(async (err) => {
      // muse-mcp ends a session after 30 idle minutes and knows none from before its restart. It
      // ran nothing, so the call is made again in a new session.
      if (!(err instanceof MuseHttpError) || err.status !== 404) throw err;
      this.sessionId = "";
      await this.ensureInit();
      return this.rpc("tools/call", { name, arguments: args });
    });
    if (result.isError) throw new Error(`${name} returned an MCP error`);
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent as Record<string, unknown>;
    }
    const content = Array.isArray(result.content)
      ? (result.content as { type?: string; text?: string }[])
      : [];
    if (content.length === 1 && content[0]?.type === "text" && content[0].text) {
      return JSON.parse(content[0].text) as Record<string, unknown>;
    }
    return result;
  }

  async ensureRegistered(chatId: string): Promise<void> {
    const current = await this.callTool("muse_directory_get", { chat: chatId });
    const action = paperclip22muse.directoryRegistration(current);
    if ("error" in action && action.error) throw new Error(action.error);
    if (!("revision" in action) || !action.revision) return;
    const setRes = await this.callTool("muse_directory_set", {
      chat_id: chatId,
      base_revision: action.revision,
      name: `Paperclip ${chatId}`,
      kind: "side",
      purpose: "Linked to a Paperclip Slack handoff",
      from: CALLER,
    });
    if (!setRes.ok) throw new Error("side chat registration failed");
  }

  async exists(chatId: string): Promise<boolean> {
    const res = await this.callTool("muse_chat_exists", { chat: chatId, from: CALLER });
    if (!res.ok || typeof res.exists !== "boolean") {
      throw new Error(reasonOf(res, "side chat existence unknown"));
    }
    return res.exists;
  }

  async send(chatId: string, text: string): Promise<string> {
    const res = await this.callTool("muse_chat_send", { chat: chatId, text, from: CALLER });
    const id = typeof res.message_id === "string" ? res.message_id : "";
    if (!res.ok || res.session_id !== chatId || !id) {
      throw new Error(reasonOf(res, "side chat send returned no matching receipt"));
    }
    return id;
  }

  /** Why nothing can reach Muse now, or null when the link is up. */
  async linkProblem(): Promise<string | null> {
    try {
      const res = await this.callTool("muse_link_status", {});
      if (!res.paired) return "not paired";
      return res.vm_fetch_status === 200 ? null : `VM lookup: ${String(res.vm_fetch_status)}`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async pendingApprovals(chatId: string): Promise<number | null> {
    const res = await this.callTool("muse_chat_status", {
      chat: chatId,
      history_limit: 1,
      snapshot_seconds: 3,
      from: CALLER,
    });
    return paperclip22muse.mcpPendingApprovals(res);
  }

  async history(chatId: string) {
    const res = await this.callTool("muse_chat_history", {
      chat: chatId,
      limit: HISTORY_LIMIT,
      from: CALLER,
    });
    const parsed = paperclip22muse.history(res, chatId, HISTORY_LIMIT);
    if ("error" in parsed && parsed.error) throw new Error(reasonOf(res, parsed.error));
    return parsed as {
      messages: { id: string; role: string; text: string }[];
      full: boolean;
      busy: boolean;
    };
  }
}

/**
 * What went wrong in the Muse app client: the exception Python ends its report with. Node's own
 * message is the whole command, with the program and what was sent to Muse in it.
 */
export function museAppProblem(err: unknown): string {
  const failed = err as { stderr?: unknown; killed?: boolean; code?: unknown };
  if (failed.killed) return "the Muse app did not answer within 45 seconds";
  const report = typeof failed.stderr === "string" ? failed.stderr.trimEnd() : "";
  const last = report.slice(report.lastIndexOf("\n") + 1).trim();
  return last || `the Muse app client ended with ${String(failed.code ?? "no word why")}`;
}

export class MuseService {
  private readonly config: LeonPluginConfig;
  private readonly slack: SlackWebClient;
  private readonly museSlack: SlackWebClient;
  private readonly mcp: MuseMcpClient;
  private readonly getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private routineSyncTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** Set while Muse is out of reach: since when, and when it is asked again (ms). */
  private linkDown: { problem: string; since: number; askAt: number } | null = null;
  private pollingSchedules = false;
  private readonly problems = new Map<string, string>();
  private readonly startingSchedules = new Map<string, Promise<string>>();
  /** How often in a row Slack could not say whether it has a channel's card. */
  private readonly cardAsks = new Map<string, number>();
  private rekeyed: { id: string; channel: string; root: string | null }[] = [];
  private routesCache: { method: string; http: string; path: string }[] | null = null;

  constructor(opts: {
    config: LeonPluginConfig;
    slack: SlackWebClient;
    getActiveTurn: (runId?: string) => SlackTurnContext | undefined;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.slack = opts.slack;
    this.museSlack = opts.config.slack22museBotToken
      ? new SlackWebClient(opts.config.slack22museBotToken)
      : opts.slack;
    this.mcp = new MuseMcpClient(opts.config.museMcpUrl, opts.config.museMcpSecret);
    this.getActiveTurn = opts.getActiveTurn;
    this.log = opts.log;
    this.dataDir = path.join(opts.config.dataDir, "paperclip22muse");
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    this.db = new DatabaseSync(path.join(this.dataDir, "relay.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        request TEXT NOT NULL,
        root TEXT,
        actor TEXT NOT NULL,
        busy INTEGER NOT NULL DEFAULT 0,
        polled REAL NOT NULL DEFAULT 0,
        changed REAL NOT NULL DEFAULT 0,
        next_poll REAL NOT NULL DEFAULT 0,
        approvals_count INTEGER,
        approvals_checked REAL NOT NULL DEFAULT 0,
        approvals_wanted REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS inbound (
        handoff_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        text TEXT NOT NULL,
        attempted INTEGER NOT NULL DEFAULT 0,
        receipt TEXT,
        due REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (handoff_id, ts)
      );
      CREATE TABLE IF NOT EXISTS transcript (
        handoff_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (handoff_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS posted (
        handoff_id TEXT NOT NULL,
        post_key TEXT NOT NULL,
        PRIMARY KEY (handoff_id, post_key)
      );
      CREATE TABLE IF NOT EXISTS task_progress (
        channel TEXT PRIMARY KEY,
        root_ts TEXT NOT NULL,
        request_ts TEXT NOT NULL,
        quick_answer TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        reports_json TEXT NOT NULL DEFAULT '[]',
        answer TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        notice TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS task_progress_opening (
        channel TEXT PRIMARY KEY,
        since REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS muse_schedules (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        since REAL NOT NULL,
        trigger_only INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS muse_schedule_runs (
        schedule_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        due REAL NOT NULL,
        text TEXT NOT NULL,
        trigger_only INTEGER NOT NULL DEFAULT 1,
        receipt TEXT,
        routine_receipt TEXT,
        PRIMARY KEY (schedule_id, run_id)
      );
    `);
    if (!this.tableColumns("task_progress").has("notice")) {
      this.db.exec("ALTER TABLE task_progress ADD COLUMN notice TEXT NOT NULL DEFAULT ''");
    }
    if (!this.tableColumns("inbound").has("failures")) {
      this.db.exec("ALTER TABLE inbound ADD COLUMN failures INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE inbound ADD COLUMN gave_up INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE inbound ADD COLUMN queued_at REAL NOT NULL DEFAULT 0");
      // Its key is the Slack message's time, in every row there is.
      this.db.exec("UPDATE inbound SET queued_at = CAST(ts AS REAL)");
      // Muse was out of reach for days before this was kept. What piled up is out of date, and a
      // notice in each of its threads now would be too.
      const { changes } = this.db
        .prepare("UPDATE inbound SET gave_up = 1 WHERE receipt IS NULL AND queued_at < ?")
        .run(Date.now() / 1000 - GIVE_UP_SECONDS);
      if (changes) {
        this.log(
          "warn",
          `paperclip22muse: ${changes} message(s) from before today never reached Muse and are given up`,
        );
      }
    }
    if (!this.tableColumns("handoffs").has("failures")) {
      this.db.exec("ALTER TABLE handoffs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0");
    }
    this.rekeyed = this.rekeyNonUuidHandoffs();
  }

  // Handoffs made before Muse chat IDs were UUIDs can never reach Muse; give
  // each a UUID (stable per old ID) so its queued messages go out.
  private rekeyNonUuidHandoffs(): { id: string; channel: string; root: string | null }[] {
    const rows = this.db.prepare("SELECT id, channel, root FROM handoffs").all() as {
      id: string;
      channel: string;
      root: string | null;
    }[];
    const moved: { id: string; channel: string; root: string | null }[] = [];
    for (const row of rows) {
      if (isMuseChatId(row.id)) continue;
      const id = operationId("rekey", row.id);
      this.db.exec("BEGIN");
      try {
        for (const [table, column] of [
          ["handoffs", "id"],
          ["inbound", "handoff_id"],
          ["transcript", "handoff_id"],
          ["posted", "handoff_id"],
        ] as const) {
          this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(id, row.id);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      this.log("info", `paperclip22muse: re-keyed handoff ${row.id} → ${id}`);
      moved.push({ id, channel: row.channel, root: row.root });
    }
    return moved;
  }

  private tableColumns(table: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
    return new Set(rows.map((r) => String(r.name ?? "")).filter(Boolean));
  }

  start(): void {
    for (const moved of this.rekeyed.splice(0)) {
      if (!moved.root || !this.slack.token) continue;
      void this.slack
        .postMessage({
          channel: moved.channel,
          thread_ts: moved.root,
          text: `Side chat (corrected): ${paperclip22muse.sideChat(moved.id)}`,
          unfurl_links: false,
        })
        .catch(() => undefined);
    }
    if (this.mcp.available()) {
      this.pollTimer = setInterval(() => void this.pollTick(), 3_000);
    }
    if (this.hasMuseApp()) {
      this.scheduleTimer = setInterval(() => void this.pollSchedules(), 60_000);
      this.routineSyncTimer = setInterval(() => void this.syncRoutinesToAutolinear(), 600_000);
    }
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    if (this.routineSyncTimer) clearInterval(this.routineSyncTimer);
    // Stopped twice is no error.
    if (this.db.isOpen) this.db.close();
  }

  private hasMuseApp(): boolean {
    return (
      existsSync(this.config.musePythonBin) &&
      existsSync(this.config.museWebScript) &&
      existsSync(path.join(this.dataDir, "muse-login.json"))
    );
  }

  private async callMuseWeb(action: string, payload: Record<string, unknown>): Promise<unknown> {
    if (!this.hasMuseApp()) {
      return {
        error:
          "Muse app gateway (museweb) is not set up: it needs its Python environment and museweb.py (both installed by the module's deploy script), and a saved muse.ai login (muse-login.json in the module's data directory).",
      };
    }
    const runner = `
import base64, hashlib, json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(sys.argv[1]).parent))
import museweb
action = sys.argv[2]
payload = json.loads(sys.argv[3])
data_dir = pathlib.Path(sys.argv[4])
client = museweb.MuseWeb(data_dir)
if action == "call":
    ans = client.call(payload["method"], payload.get("params") or None)
    if isinstance(ans.get("body"), (bytes, bytearray)):
        ans = {**ans, "body_base64": base64.b64encode(ans["body"]).decode("ascii"), "body": f"<{len(ans['body'])} bytes>"}
    print(json.dumps(ans))
elif action == "file":
    ctype, data = client.download(payload["path"])
    out_dir = data_dir / "files"
    out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    raw_name = pathlib.Path(str(payload["path"]).split("?")[0]).name or "download"
    safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in raw_name)[:80]
    digest = hashlib.sha256(data).hexdigest()[:10]
    dest = out_dir / f"{digest}-{safe}"
    dest.write_bytes(data)
    print(json.dumps({"saved_to": str(dest), "content_type": ctype, "bytes": len(data)}))
`;
    const { stdout } = await execFileAsync(
      this.config.musePythonBin,
      ["-c", runner, this.config.museWebScript, action, JSON.stringify(payload), this.dataDir],
      { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 },
    ).catch((err: unknown) => {
      throw new Error(museAppProblem(err));
    });
    return JSON.parse(stdout.trim());
  }

  private loadRoutes(): { method: string; http: string; path: string }[] {
    if (this.routesCache) return this.routesCache;
    if (!existsSync(this.config.museRoutesJson)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.config.museRoutesJson, "utf8")) as {
        method: string;
        http: string;
        path: string;
      }[];
      this.routesCache = Array.isArray(parsed) ? parsed : [];
      return this.routesCache;
    } catch {
      return [];
    }
  }

  // ── Task Progress Card Lifecycle ───────────────────────────────────────────

  async onStartTaskThread(turn: SlackTurnContext): Promise<{
    progressTs?: string;
    needsPlan?: boolean;
    followUp?: boolean;
    taskThread?: boolean;
    existingHandoff?: {
      id: string;
      channel: string;
      root: string | null;
      actor: string;
      request: string;
    };
  }> {
    const existingHandoff = this.findHandoff(
      turn.scope_id,
      turn.chat_id,
      turn.message_id,
      turn.thread_id,
    );
    const existingCard = this.db
      .prepare("SELECT * FROM task_progress WHERE channel = ?")
      .get(turn.chat_id) as
      | {
          channel: string;
          root_ts: string;
          request_ts: string;
          quick_answer: string;
        }
      | undefined;

    if (
      !existingCard &&
      turn.is_issue_channel &&
      turn.user_id === this.config.slackOwnerUserId &&
      !turn.thread_id
    ) {
      // Open a new Task Progress card in this issue channel
      const rendered = paperclip22muse.progressMessage(turn.chat_id, null, "", [], "", "", 1) as {
        text: string;
        blocks: unknown[];
      };
      // A card Slack took and nobody recorded, because its answer was lost or the worker ended
      // just then, is taken up again: a second one would leave the first saying "Thinking…" for
      // good. A card is on record as being opened from before its post until it is recorded, so
      // whichever turn comes next in the channel asks Slack for it, also a later message's.
      const opening = this.db
        .prepare("SELECT since FROM task_progress_opening WHERE channel = ?")
        .get(turn.chat_id) as { since: number } | undefined;
      const posted = (since: number): Promise<string | null | undefined> =>
        this.slack.findOwnPost({
          channel: turn.chat_id,
          since: since - CARD_CLOCK_SECONDS,
          text: rendered.text,
          as: cardOwner(turn.chat_id, since),
        });
      let cardTs: string | undefined;
      // Slack cannot say whether it has the card: none is opened on top, and this turn has none.
      let unsure = false;
      if (opening) {
        const found = await posted(opening.since);
        cardTs = found ?? undefined;
        // After `CARD_ASKS` turns in a row without an answer, one is opened all the same.
        const asks = found === undefined ? (this.cardAsks.get(turn.chat_id) ?? 0) + 1 : 0;
        unsure = asks > 0 && asks < CARD_ASKS;
        if (unsure) this.cardAsks.set(turn.chat_id, asks);
        else this.cardAsks.delete(turn.chat_id);
      }
      if (!cardTs && !unsure) {
        const since = Math.floor(Date.now() / 1000);
        this.db
          .prepare("INSERT OR REPLACE INTO task_progress_opening(channel, since) VALUES (?, ?)")
          .run(turn.chat_id, since);
        const res = await this.slack.postMessage(
          { channel: turn.chat_id, text: rendered.text, blocks: rendered.blocks },
          { as: cardOwner(turn.chat_id, since) },
        );
        if (res.ok && typeof res.ts === "string") cardTs = res.ts;
        else if (mayHaveTaken(res)) {
          const found = await posted(since);
          unsure = found === undefined;
          cardTs = found ?? undefined;
        }
      }
      if (cardTs) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db
            .prepare(
              "INSERT OR REPLACE INTO task_progress(channel, root_ts, request_ts, quick_answer, summary, reports_json, answer, revision) VALUES (?, ?, ?, '', '', '[]', '', 1)",
            )
            .run(turn.chat_id, cardTs, turn.message_id);
          this.db.prepare("DELETE FROM task_progress_opening WHERE channel = ?").run(turn.chat_id);
          this.db.exec("COMMIT");
        } catch (err) {
          this.db.exec("ROLLBACK");
          throw err;
        }
        return {
          progressTs: cardTs,
          needsPlan: true,
          taskThread: true,
          existingHandoff,
        };
      }
      // Slack refused the card, or says it has none.
      if (!unsure) {
        this.db.prepare("DELETE FROM task_progress_opening WHERE channel = ?").run(turn.chat_id);
      }
    }

    if (existingCard) {
      // The turn of a newer message can take over the turn of the card's request, which then
      // ended without an answer. Its answer is the request's, and belongs on the card.
      const answersRequest = [turn.message_id, ...(turn.earlier_message_ids ?? [])].includes(
        existingCard.request_ts,
      );
      const isTopLevelFollowUp = !turn.thread_id && !answersRequest && !turn.is_agent_report;
      return {
        progressTs: existingCard.root_ts,
        needsPlan: !existingCard.quick_answer && !isTopLevelFollowUp && !turn.is_agent_report,
        followUp: isTopLevelFollowUp,
        taskThread: !isTopLevelFollowUp,
        existingHandoff,
      };
    }

    return { existingHandoff };
  }

  async onPeerReportEdit(channel: string, event: Record<string, unknown>): Promise<void> {
    const parsed = paperclip22muse.peerReport(event);
    if (!parsed) return;
    const card = this.db.prepare("SELECT * FROM task_progress WHERE channel = ?").get(channel) as
      | {
          root_ts: string;
          quick_answer: string;
          summary: string;
          reports_json: string;
          answer: string;
          revision: number;
        }
      | undefined;
    if (!card) return;
    const reports = JSON.parse(card.reports_json) as {
      agent: string;
      text: string;
      ts: string;
    }[];
    const idx = reports.findIndex((r) => r.ts === parsed.ts);
    const entry = { agent: parsed.agent, text: parsed.text, ts: parsed.ts };
    if (idx >= 0) reports[idx] = entry;
    else reports.push(entry);
    const rev = card.revision + 1;
    this.db
      .prepare("UPDATE task_progress SET reports_json = ?, revision = ? WHERE channel = ?")
      .run(JSON.stringify(reports), rev, channel);
    await this.renderProgressCard(channel);
  }

  /**
   * Show a notice on the Task Progress card in place of "Thinking…" while the card has no answer,
   * or clear it with null. Resolves to whether the card is showing the notice.
   */
  async onTaskTurnNotice(turn: SlackTurnContext, notice: string | null): Promise<boolean> {
    const read = (): { answer: string; notice: string } | undefined =>
      this.db
        .prepare("SELECT answer, notice FROM task_progress WHERE channel = ?")
        .get(turn.chat_id) as { answer: string; notice: string } | undefined;
    // A card Slack took without saying so is taken up for the notice as it is for the answer.
    const card = read() ?? ((await this.takeUpOpenedCard(turn)) ? read() : undefined);
    if (!card) return false;
    const next = notice ?? "";
    const shown = Boolean(next) && !card.answer;
    if (card.notice === next) return shown;
    this.db
      .prepare("UPDATE task_progress SET notice = ?, revision = revision + 1 WHERE channel = ?")
      .run(next, turn.chat_id);
    if (!card.answer) await this.renderProgressCard(turn.chat_id);
    return shown;
  }

  /**
   * Show a turn's answer on the task's card, or as a channel message when it pings the owner.
   * `failed` says why Slack did not take it. The caller then calls again later, which is safe:
   * nothing is recorded as shown until Slack took it. `unsure` with it says Slack may have taken
   * a message all the same. With `since` (seconds), an earlier try may have posted the message
   * from then on: Slack is asked before it is posted, and while it cannot say, nothing is.
   */
  async onTaskTurnFinished(
    turn: SlackTurnContext,
    finalText: string,
    opts: { since?: number } = {},
  ): Promise<{ handled: boolean; postedTs?: string; failed?: string; unsure?: boolean }> {
    if (!paperclip22muse.publishTaskAnswer(finalText)) return { handled: false };
    const card =
      (this.db.prepare("SELECT * FROM task_progress WHERE channel = ?").get(turn.chat_id) as
        | { root_ts: string; revision: number }
        | undefined) ?? (await this.takeUpOpenedCard(turn));
    if (!card) return { handled: false };

    // Top-level follow-up messages post a fresh channel message (Leon's rule, 2026-11-26)
    if (turn.is_top_level_follow_up) return { handled: false };

    // Answers mentioning Leon MUST go out as a new channel message so Slack notifies him (2026-11-27)
    if (paperclip22muse.pingsOwner(finalText, this.config.slackOwnerUserId)) {
      const text = markdownToSlack(finalText);
      // Whose post the answer is: the one answer to this message.
      const as = `answer:${turn.chat_id}:${turn.message_id}`;
      let postedTs: string | undefined;
      if (opts.since !== undefined) {
        const found = await this.slack.findOwnPost({
          channel: turn.chat_id,
          since: opts.since,
          text,
          as,
        });
        if (found === undefined) return { handled: false, failed: "no_answer", unsure: true };
        postedTs = found ?? undefined;
      }
      if (!postedTs) {
        const res = await this.slack.postMessage({ channel: turn.chat_id, text }, { as });
        // Not taken: the gateway posts the answer itself, later when Slack was only busy.
        if (!res.ok) {
          return {
            handled: false,
            ...(passing(res) && { failed: slackError(res), unsure: mayHaveTaken(res) }),
          };
        }
        postedTs = typeof res.ts === "string" ? res.ts : undefined;
      }
      const note = paperclip22muse.pingedOwnerNote(turn.chat_id, postedTs);
      this.db
        .prepare(
          "UPDATE task_progress SET answer = ?, notice = '', revision = revision + 1 WHERE channel = ?",
        )
        .run(note, turn.chat_id);
      await this.renderProgressCard(turn.chat_id);
      return { handled: true, postedTs };
    }

    this.db
      .prepare(
        "UPDATE task_progress SET answer = ?, notice = '', revision = revision + 1 WHERE channel = ?",
      )
      .run(finalText, turn.chat_id);
    // A card Slack did not update still says "Thinking…", so the answer is not shown yet. When
    // Slack was only busy the caller calls again. When Slack will not update this card, e.g. it
    // was deleted, the answer goes out as a message instead.
    const refused = await this.renderProgressCard(turn.chat_id);
    if (refused)
      return { handled: false, ...(passing(refused) && { failed: slackError(refused) }) };
    return { handled: true, postedTs: card.root_ts };
  }

  /**
   * The card of a channel that is on record as being opened and nowhere else: Slack took it, its
   * answer was lost, and Slack could not say so when it was asked right after. It is looked for
   * once more now that the turn has an answer, and taken up, so it does not go on saying
   * "Thinking…" under an answer posted as a message. Nothing when Slack has no such card, or
   * still cannot say, which leaves it to the channel's next turn.
   */
  private async takeUpOpenedCard(
    turn: SlackTurnContext,
  ): Promise<{ root_ts: string; revision: number } | undefined> {
    const opening = this.db
      .prepare("SELECT since FROM task_progress_opening WHERE channel = ?")
      .get(turn.chat_id) as { since: number } | undefined;
    if (!opening) return undefined;
    const rendered = paperclip22muse.progressMessage(turn.chat_id, null, "", [], "", "", 1) as {
      text: string;
    };
    const found = await this.slack.findOwnPost({
      channel: turn.chat_id,
      since: opening.since - CARD_CLOCK_SECONDS,
      text: rendered.text,
      as: cardOwner(turn.chat_id, opening.since),
    });
    if (found === undefined) return undefined;
    if (found === null) {
      this.db.prepare("DELETE FROM task_progress_opening WHERE channel = ?").run(turn.chat_id);
      return undefined;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO task_progress(channel, root_ts, request_ts, quick_answer, summary, reports_json, answer, revision) VALUES (?, ?, ?, '', '', '[]', '', 1)",
        )
        .run(turn.chat_id, found, turn.message_id);
      this.db.prepare("DELETE FROM task_progress_opening WHERE channel = ?").run(turn.chat_id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.cardAsks.delete(turn.chat_id);
    return { root_ts: found, revision: 1 };
  }

  /** Draw the card from what is recorded. Resolves to Slack's answer when it did not take it. */
  private async renderProgressCard(channel: string): Promise<SlackApiResponse | undefined> {
    const card = this.db.prepare("SELECT * FROM task_progress WHERE channel = ?").get(channel) as
      | {
          root_ts: string;
          quick_answer: string;
          summary: string;
          reports_json: string;
          answer: string;
          revision: number;
          notice: string;
        }
      | undefined;
    if (!card) return undefined;
    const reports = JSON.parse(card.reports_json) as {
      agent: string;
      text: string;
      ts: string;
    }[];
    // Until there is an answer, the card says why there isn't one yet.
    const answer = markdownToSlack(card.answer || card.notice);
    const answerParts = splitSlackMrkdwn(answer, 2800);
    const rendered = paperclip22muse.progressMessage(
      channel,
      null,
      card.summary,
      reports,
      answer,
      card.quick_answer,
      card.revision,
      answerParts,
    ) as { text: string; blocks: unknown[] };
    const res = await this.slack.updateMessage({
      channel,
      ts: card.root_ts,
      text: rendered.text,
      blocks: rendered.blocks,
    });
    return res.ok ? undefined : res;
  }

  async slackTaskProgressTool(
    params: {
      quick_answer?: string;
      summary?: string;
      command?: string;
      channel?: string;
      thread_ts?: string;
    },
    runId?: string,
  ): Promise<unknown> {
    const turn = this.getActiveTurn(runId);
    const channel = params.channel || turn?.chat_id || "";
    if (!channel) return { ok: false, error: "No active Slack channel for slack_task_progress." };

    if (params.command) {
      const card = this.db
        .prepare("SELECT root_ts FROM task_progress WHERE channel = ?")
        .get(channel) as { root_ts?: string } | undefined;
      const parentTs = params.thread_ts || card?.root_ts || turn?.thread_id || turn?.message_id;
      const mention = this.config.autolinearBotUserId
        ? `<@${this.config.autolinearBotUserId}>`
        : "@Autolinear";
      const text = `${mention} ${params.command.trim()}`;
      const res = await this.slack.postMessage({
        channel,
        thread_ts: parentTs,
        text,
      });
      return { ok: res.ok, posted: text, channel, thread_ts: parentTs, ts: res.ts };
    }

    if (turn?.is_top_level_follow_up) {
      return { ok: false, message: paperclip22muse.followUpProgress() };
    }

    const card = this.db.prepare("SELECT * FROM task_progress WHERE channel = ?").get(channel) as
      | { root_ts: string; summary: string }
      | undefined;
    if (!card) {
      if (params.summary) {
        const res = await this.slack.postMessage({
          channel,
          thread_ts: params.thread_ts || turn?.thread_id || turn?.message_id,
          text: markdownToSlack(params.summary),
        });
        return { ok: res.ok, ts: res.ts };
      }
      return { ok: false, error: "No Task Progress card exists for this channel." };
    }

    if (params.quick_answer) {
      this.db
        .prepare(
          "UPDATE task_progress SET quick_answer = ?, revision = revision + 1 WHERE channel = ?",
        )
        .run(params.quick_answer.trim(), channel);
    }
    if (params.summary) {
      this.db
        .prepare("UPDATE task_progress SET summary = ?, revision = revision + 1 WHERE channel = ?")
        .run(params.summary.trim(), channel);
      await this.slack.postMessage({
        channel,
        thread_ts: card.root_ts,
        text: markdownToSlack(params.summary.trim()),
      });
    }
    await this.renderProgressCard(channel);
    return { ok: true, channel, progress_ts: card.root_ts };
  }

  // ── Handoffs & Relay ───────────────────────────────────────────────────────

  private lookupHandoff(id: string) {
    return this.db
      .prepare("SELECT id, team, channel, request, root, actor FROM handoffs WHERE id = ?")
      .get(id) as
      | {
          id: string;
          team: string;
          channel: string;
          request: string;
          root: string | null;
          actor: string;
        }
      | undefined;
  }

  private findHandoff(team: string, channel: string, request?: string, thread?: string) {
    if (thread) {
      const byRoot = this.db
        .prepare(
          "SELECT id, team, channel, request, root, actor FROM handoffs WHERE team=? AND channel=? AND root=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(team, channel, thread) as
        | {
            id: string;
            team: string;
            channel: string;
            request: string;
            root: string | null;
            actor: string;
          }
        | undefined;
      if (byRoot) return byRoot;
    }
    if (request) {
      return this.db
        .prepare(
          "SELECT id, team, channel, request, root, actor FROM handoffs WHERE team=? AND channel=? AND request=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(team, channel, request) as
        | {
            id: string;
            team: string;
            channel: string;
            request: string;
            root: string | null;
            actor: string;
          }
        | undefined;
    }
    return undefined;
  }

  receiveSlackReply(
    event: Record<string, unknown>,
    team: string,
    channel: string,
    root: string,
    ts: string,
    _actor: string,
    text: string,
  ): boolean {
    if (event.bot_id) return false;
    const job = this.findHandoff(team, channel, undefined, root);
    if (!job) return false;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO inbound(handoff_id, ts, text, attempted, due, queued_at) VALUES (?, ?, ?, 0, 0, unixepoch('subsec'))",
      )
      .run(job.id, ts, text);
    this.db.prepare("UPDATE handoffs SET next_poll = 0 WHERE id = ?").run(job.id);
    return true;
  }

  private toolHost() {
    return {
      lookup: async (id: string) => this.lookupHandoff(id),
      find: async (team: string, channel: string, request?: string, thread?: string) =>
        this.findHandoff(team, channel, request, thread),
      handoffId: (team: string, channel: string, message: string) =>
        operationId(team, channel, message),
      newHandoffId: () => randomUUID(),
      create: async (
        team: string,
        channel: string,
        request: string,
        thread: string,
        actor: string,
        museText: string,
        threadText: string,
        jobId?: string,
      ) => {
        const id = jobId ?? randomUUID();
        let root: string | null = thread;
        if (
          /^[CG]/.test(channel) &&
          this.slack.token &&
          !this.config.disabledFeatures.has("agent_threads")
        ) {
          root = await openAgentThread(this.slack, team, channel, request, "Muse", id);
        }
        const nowSec = Date.now() / 1000;
        this.db
          .prepare(
            "INSERT OR IGNORE INTO handoffs(id, team, channel, request, root, actor, busy, polled, changed, next_poll) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 0)",
          )
          .run(id, team, channel, request, root, actor, nowSec);
        this.db
          .prepare(
            "INSERT OR IGNORE INTO inbound(handoff_id, ts, text, attempted, due, queued_at) VALUES (?, ?, ?, 0, 0, unixepoch('subsec'))",
          )
          .run(id, request, museText);
        if (root && this.slack.token) {
          await this.slack.postMessage({ channel, thread_ts: root, text: threadText });
        }
        void this.pollTick();
        return id;
      },
      followUp: async (id: string, text: string, threadText: string) => {
        const job = this.lookupHandoff(id);
        // In Slack's form, microseconds, so that it sorts among the messages written in Slack.
        const at = Date.now();
        const ts = `${Math.floor(at / 1000)}.${String(at % 1000).padStart(3, "0")}000`;
        this.db
          .prepare(
            "INSERT OR IGNORE INTO inbound(handoff_id, ts, text, attempted, due, queued_at) VALUES (?, ?, ?, 0, 0, unixepoch('subsec'))",
          )
          .run(id, ts, text);
        this.db.prepare("UPDATE handoffs SET next_poll = 0 WHERE id = ?").run(id);
        if (job?.root && this.slack.token) {
          await this.slack.postMessage({
            channel: job.channel,
            thread_ts: job.root,
            text: threadText,
          });
        }
        void this.pollTick();
      },
      answer: async (id: string) => {
        const job = this.db
          .prepare("SELECT busy, polled, changed FROM handoffs WHERE id = ?")
          .get(id) as { busy: number; polled: number; changed: number } | undefined;
        // An answer is to the newest message: until Muse has that, what it said is to an older one.
        const newest = this.db
          .prepare(
            "SELECT receipt, gave_up FROM inbound WHERE handoff_id = ? ORDER BY ts DESC LIMIT 1",
          )
          .get(id) as { receipt: string | null; gave_up: number } | undefined;
        if (newest?.gave_up) return { status: "given_up", messages: [] };
        const rows = this.db
          .prepare("SELECT role, text FROM transcript WHERE handoff_id = ? ORDER BY rowid ASC")
          .all(id) as { role: string; text: string }[];
        return paperclip22muse.answerRows(
          job ? { busy: Boolean(job.busy), polled: job.polled, changed: job.changed } : undefined,
          newest?.receipt ?? undefined,
          rows,
          3,
        );
      },
      approvals: async (id: string) => {
        const row = this.db
          .prepare(
            "SELECT approvals_count, approvals_checked, approvals_wanted, changed FROM handoffs WHERE id = ?",
          )
          .get(id) as
          | {
              approvals_count: number | null;
              approvals_checked: number;
              approvals_wanted: number;
              changed: number;
            }
          | undefined;
        return {
          count: row?.approvals_count ?? null,
          checked: row?.approvals_checked ?? 0,
          wanted: row?.approvals_wanted ?? 0,
          changed: row?.changed ?? 0,
        };
      },
      wantApprovals: async (id: string) => {
        this.db
          .prepare("UPDATE handoffs SET approvals_wanted = ?, next_poll = 0 WHERE id = ?")
          .run(Date.now() / 1000, id);
      },
      clearApprovals: async (id: string) => {
        this.db.prepare("UPDATE handoffs SET approvals_count = NULL WHERE id = ?").run(id);
      },
      touch: async (id: string) => {
        this.db.prepare("UPDATE handoffs SET next_poll = 0 WHERE id = ?").run(id);
      },
      logHandoff: (ch: string, msg: string, job: string) => {
        this.log("info", `paperclip22muse: handoff ${job} for ${ch}/${msg}`);
      },
      now: () => performance.now() / 1000,
      clock: () => Date.now() / 1000,
      sleep: () => sleep(1_500),
    };
  }

  private async resolveTurnForTool(
    overrides: { channel?: string; message_ts?: string; thread_ts?: string },
    runId?: string,
  ): Promise<SlackTurnContext | undefined> {
    const active = this.getActiveTurn(runId);
    if (overrides.channel && overrides.message_ts) {
      const id = this.slack.token ? await this.slack.authTest().catch(() => null) : null;
      return {
        platform: "slack",
        user_id: this.config.slackOwnerUserId,
        scope_id: active?.scope_id || id?.teamId || "",
        chat_id: overrides.channel,
        channel_name: overrides.channel,
        thread_id: overrides.thread_ts,
        message_id: overrides.message_ts,
        is_dm: overrides.channel.startsWith("D"),
        is_issue_channel: false,
        is_agent_report: false,
      };
    }
    return active;
  }

  async handoff(
    params: {
      task: string;
      channel?: string;
      message_ts?: string;
      thread_ts?: string;
      wait_seconds?: number;
    },
    runId?: string,
  ): Promise<unknown> {
    const session = await this.resolveTurnForTool(params, runId);
    return paperclip22muse.runTool(
      this.mcp.available() ? this.toolHost() : undefined,
      "handoff",
      { task: params.task },
      session,
      this.config.slackOwnerUserId,
      toolWaitSeconds(params.wait_seconds),
      this.hasMuseApp(),
    );
  }

  async schedule(
    params: {
      title: string;
      when?: string;
      schedule_id?: string;
      channel?: string;
      message_ts?: string;
      wait_seconds?: number;
    },
    runId?: string,
  ): Promise<unknown> {
    try {
      const task = scheduleRequestText(params.title, params.when, params.schedule_id);
      const owner = this.config.slackOwnerUserId;
      const turn = paperclip22muse.slackTurn(await this.resolveTurnForTool(params, runId), owner);
      if (!turn) return { error: "muse_schedule only accepts Leon's own Slack requests." };
      if (!this.mcp.available() || !this.hasMuseApp()) {
        return {
          error: "Muse scheduling needs both the Muse relay and the signed-in app gateway.",
        };
      }

      const { scope_id: team, chat_id: channel, message_id: message } = turn;
      const id = operationId("schedule", team, channel, message, task);
      let starting = this.startingSchedules.get(id);
      if (!starting && !this.lookupHandoff(id)) {
        const host = this.toolHost();
        const texts = paperclip22muse.handoffTexts(task, channel, message, id);
        starting = host
          .create(
            team,
            channel,
            message,
            turn.thread_id ?? message,
            owner,
            texts.muse,
            texts.thread,
            id,
          )
          .then((handoff) => {
            host.logHandoff(channel, message, handoff);
            return handoff;
          })
          .finally(() => this.startingSchedules.delete(id));
        this.startingSchedules.set(id, starting);
      }
      await starting;
      return await this.wait({ handoff: id, wait_seconds: params.wait_seconds ?? 0 }, runId);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async reply(
    params: { text: string; handoff?: string; wait_seconds?: number },
    runId?: string,
  ): Promise<unknown> {
    const session = this.getActiveTurn(runId);
    return paperclip22muse.runTool(
      this.mcp.available() ? this.toolHost() : undefined,
      "reply",
      { text: params.text, handoff: params.handoff },
      session,
      this.config.slackOwnerUserId,
      toolWaitSeconds(params.wait_seconds),
      this.hasMuseApp(),
    );
  }

  async wait(
    params: { handoff?: string; wait_seconds?: number },
    runId?: string,
  ): Promise<unknown> {
    const session = this.getActiveTurn(runId);
    return paperclip22muse.runTool(
      this.mcp.available() ? this.toolHost() : undefined,
      "wait",
      { handoff: params.handoff },
      session,
      this.config.slackOwnerUserId,
      toolWaitSeconds(params.wait_seconds),
      this.hasMuseApp(),
    );
  }

  async approvals(handoff?: string): Promise<unknown> {
    const raw = await this.callMuseWeb("call", { method: "egress.approvals", params: {} });
    if (raw && typeof raw === "object" && "error" in raw) return raw;
    return paperclip22muse.approvalList(raw, handoff);
  }

  async approve(params: {
    approval_id: string;
    decision: string;
    leon_confirmed?: boolean;
  }): Promise<unknown> {
    const raw = await this.callMuseWeb("call", { method: "egress.approvals", params: {} });
    if (raw && typeof raw === "object" && "error" in raw) return raw;
    const plan = paperclip22muse.approvalDecide(
      raw,
      params.approval_id,
      params.decision,
      Boolean(params.leon_confirmed),
    );
    if ("error" in plan && plan.error) return { error: plan.error };
    const result = await this.callMuseWeb("call", {
      method: "egress.approval.decide",
      params: plan.params,
    });
    return { ok: true, summary: plan.summary, result };
  }

  appMethods(query = ""): unknown {
    return paperclip22muse.methodSearch(this.loadRoutes(), query);
  }

  async appCall(params: {
    method: string;
    params?: Record<string, unknown>;
    leon_confirmed?: boolean;
  }): Promise<unknown> {
    const blocked = paperclip22muse.methodGuard(params.method, Boolean(params.leon_confirmed));
    if (blocked) return { error: blocked };
    const raw = await this.callMuseWeb("call", {
      method: params.method,
      params: params.params ?? {},
    });
    return paperclip22muse.clipAnswer(raw, 28_000);
  }

  async downloadFile(filePath: string): Promise<unknown> {
    const { agentFiles } = this.config;
    const saved = await this.callMuseWeb("file", { path: filePath });
    const file = (saved as { saved_to?: unknown } | null)?.saved_to;
    if (!agentFiles || typeof file !== "string") return saved;
    const given = await agentFiles.give(file, "muse");
    // Muse's own copy has no reader here.
    await rm(file, { force: true }).catch(() => {});
    return { ...(saved as Record<string, unknown>), saved_to: given };
  }

  // ── Background Relay Loops ─────────────────────────────────────────────────

  private async pollTick(): Promise<void> {
    if (this.polling || !this.mcp.available()) return;
    this.polling = true;
    try {
      await this.giveUpOldMessages();
      if (this.linkDown) {
        if (Date.now() < this.linkDown.askAt || !(await this.linkIsBack())) return;
      }
      const now = Date.now() / 1000;

      const receipts = (id: string) =>
        new Set(
          (
            this.db
              .prepare("SELECT receipt FROM inbound WHERE handoff_id = ? AND receipt IS NOT NULL")
              .all(id) as { receipt: string }[]
          ).map((r) => r.receipt),
        );

      // 1. Send pending inbound messages to Muse, each chat's in order
      const pendingInbound = this.db
        .prepare(
          `SELECT * FROM inbound i WHERE receipt IS NULL AND gave_up = 0 AND due <= ?
             AND NOT EXISTS (SELECT 1 FROM inbound e WHERE e.handoff_id = i.handoff_id
                             AND e.receipt IS NULL AND e.gave_up = 0 AND e.ts < i.ts)
           ORDER BY due, ts LIMIT 4`,
        )
        .all(now) as {
        failures: number;
        handoff_id: string;
        ts: string;
        text: string;
        attempted: number;
      }[];

      for (const entry of pendingInbound) {
        const job = this.lookupHandoff(entry.handoff_id);
        if (!job) continue;
        try {
          await paperclip22muse.sendInbound(
            {
              register: (id) => this.mcp.ensureRegistered(id),
              exists: (id) => this.mcp.exists(id),
              // The receipt of an earlier message with the same words is not this one's.
              history: async (id) => {
                const taken = receipts(id);
                return (await this.mcp.history(id)).messages.filter((m) => !taken.has(m.id));
              },
              attempted: async (id, ts) => {
                this.db
                  .prepare("UPDATE inbound SET attempted = 1 WHERE handoff_id = ? AND ts = ?")
                  .run(id, ts);
              },
              accepted: async (id, ts, receipt) => {
                this.db
                  .prepare("UPDATE inbound SET receipt = ? WHERE handoff_id = ? AND ts = ?")
                  .run(receipt, id, ts);
                // Muse has something to answer: the chat is in use again, however old it is.
                this.db
                  .prepare(
                    "UPDATE handoffs SET changed = ?, next_poll = 0, failures = 0 WHERE id = ?",
                  )
                  .run(Date.now() / 1000, id);
              },
              send: (id, text) => this.mcp.send(id, text),
              byteLength: (t) => Buffer.byteLength(t, "utf8"),
              clipUtf8: (t, max) => Buffer.from(t, "utf8").subarray(0, max).toString("utf8"),
            },
            // The first message Muse takes opens the chat, also when the one before was given up.
            receipts(entry.handoff_id).size ? job : { ...job, request: entry.ts },
            { ts: entry.ts, text: entry.text, attempted: Boolean(entry.attempted) },
            STAMP,
          );
        } catch (err) {
          if (!this.db.isOpen || (await this.linkIsDown())) return;
          this.db
            .prepare(
              "UPDATE inbound SET due = ?, failures = failures + 1 WHERE handoff_id = ? AND ts = ?",
            )
            .run(
              Date.now() / 1000 + paperclip22muse.retryDelay(entry.failures, ""),
              entry.handoff_id,
              entry.ts,
            );
          if (!entry.failures) {
            this.log(
              "warn",
              `paperclip22muse: a message for ${entry.handoff_id} did not reach Muse, trying again (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        }
      }

      // 2. Poll due handoffs for Muse replies & approvals
      const dueHandoffs = this.db
        .prepare(
          // Muse has no chat for a handoff whose first message it has not taken.
          `SELECT * FROM handoffs h WHERE next_poll <= ? AND EXISTS (
             SELECT 1 FROM inbound i WHERE i.handoff_id = h.id AND i.receipt IS NOT NULL)
           ORDER BY next_poll LIMIT 4`,
        )
        .all(now) as {
        failures: number;
        id: string;
        channel: string;
        root: string | null;
        busy: number;
        changed: number;
        approvals_checked: number;
        approvals_wanted: number;
      }[];

      for (const h of dueHandoffs) {
        try {
          const hist = await this.mcp.history(h.id);
          const existing = this.db
            .prepare("SELECT msg_id AS id, text FROM transcript WHERE handoff_id = ?")
            .all(h.id) as { id: string; text: string }[];
          const posted = (
            this.db.prepare("SELECT post_key FROM posted WHERE handoff_id = ?").all(h.id) as {
              post_key: string;
            }[]
          ).map((r) => r.post_key);
          const echoed = (
            this.db
              .prepare("SELECT receipt FROM inbound WHERE handoff_id = ? AND receipt IS NOT NULL")
              .all(h.id) as { receipt: string }[]
          ).map((r) => r.receipt);

          const plan = paperclip22muse.collectPlan(
            hist.messages,
            existing,
            posted,
            echoed,
            hist.full,
            hist.busy,
            Boolean(h.busy),
          );

          // What Slack does not take now stays off the record, so the next poll posts it.
          const unposted = new Set<string>();
          for (const out of plan.output) {
            let taken = true;
            for (const [index, part] of out.parts.entries()) {
              const key = out.parts.length > 1 ? `${out.id}#${index}` : out.id;
              if (posted.includes(key) || !h.root || !this.museSlack.token) continue;
              const res = await this.museSlack.postMessage({
                channel: h.channel,
                thread_ts: h.root,
                text: part,
              });
              if (!res.ok && passing(res)) {
                taken = false;
                break;
              }
              if (!res.ok)
                this.log(
                  "warn",
                  `paperclip22muse: Slack refused Muse's reply (${slackError(res)})`,
                );
              this.db
                .prepare("INSERT OR IGNORE INTO posted(handoff_id, post_key) VALUES (?, ?)")
                .run(h.id, key);
            }
            if (taken) {
              this.db
                .prepare("INSERT OR IGNORE INTO posted(handoff_id, post_key) VALUES (?, ?)")
                .run(h.id, out.id);
            } else unposted.add(out.id.replace(/^update\/(.*)\/\d+$/, "$1"));
          }
          for (const row of plan.rows) {
            if (unposted.has(row.id)) continue;
            this.db
              .prepare(
                "INSERT OR REPLACE INTO transcript(handoff_id, msg_id, role, text) VALUES (?, ?, ?, ?)",
              )
              .run(h.id, row.id, row.role, row.text);
          }
          for (const upd of plan.updates) {
            if (unposted.has(upd.id)) continue;
            this.db
              .prepare("UPDATE transcript SET text = ? WHERE handoff_id = ? AND msg_id = ?")
              .run(upd.text, h.id, upd.id);
          }

          if (h.approvals_wanted > h.approvals_checked) {
            const count = await this.mcp.pendingApprovals(h.id);
            this.db
              .prepare(
                "UPDATE handoffs SET approvals_count = ?, approvals_checked = ? WHERE id = ?",
              )
              .run(count, Date.now() / 1000, h.id);
          }

          const updatedChanged = plan.activity ? Date.now() / 1000 : h.changed;
          const idleSec = Math.max(0, Date.now() / 1000 - updatedChanged);
          const delay = paperclip22muse.pollDelay(idleSec, hist.busy, 1e12);
          this.db
            .prepare(
              "UPDATE handoffs SET busy = ?, polled = ?, changed = ?, next_poll = ?, failures = 0 WHERE id = ?",
            )
            .run(
              hist.busy ? 1 : 0,
              Date.now() / 1000,
              updatedChanged,
              Date.now() / 1000 + delay,
              h.id,
            );
        } catch (err) {
          if (!this.db.isOpen || (await this.linkIsDown())) return;
          // Like a chat that answers, one idle for a day is not asked again until it is used.
          const idle = Date.now() / 1000 - h.changed >= GIVE_UP_SECONDS;
          this.db
            .prepare("UPDATE handoffs SET next_poll = ?, failures = failures + 1 WHERE id = ?")
            .run(
              idle ? 1e12 : Date.now() / 1000 + paperclip22muse.retryDelay(h.failures, ""),
              h.id,
            );
          if (!h.failures) {
            this.log(
              "warn",
              `paperclip22muse: poll failed for ${h.id}, trying again (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        }
      }
    } catch (err) {
      // Nothing waits for this pass. A failure that got here must not end the host.
      if (this.db.isOpen) {
        this.log(
          "error",
          `paperclip22muse: a pass failed (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    } finally {
      this.polling = false;
    }
  }

  /** After a failure: whether Muse itself is out of reach, which holds everything until it is back. */
  private async linkIsDown(): Promise<boolean> {
    const problem = await this.mcp.linkProblem();
    if (!this.db.isOpen) return true;
    if (!problem) return false;
    this.linkDown = {
      problem,
      since: Date.now(),
      askAt: Date.now() + LINK_PROBE_SECONDS * 1000,
    };
    this.log(
      "warn",
      `paperclip22muse: Muse is out of reach (${problem}); messages wait, asking again every ${LINK_PROBE_SECONDS} s`,
    );
    return true;
  }

  private async linkIsBack(): Promise<boolean> {
    if (await this.mcp.linkProblem()) {
      this.linkDown!.askAt = Date.now() + LINK_PROBE_SECONDS * 1000;
      return false;
    }
    const minutes = Math.round((Date.now() - this.linkDown!.since) / 60_000);
    this.linkDown = null;
    // Nothing waits out a delay from before.
    this.db.exec("UPDATE inbound SET due = 0 WHERE receipt IS NULL");
    this.db.exec("UPDATE handoffs SET next_poll = 0 WHERE failures > 0 AND next_poll < 1e12");
    this.log("info", `paperclip22muse: Muse is back after ${minutes} min`);
    return true;
  }

  /** A message Muse did not take within a day is not sent any more, and its thread is told once. */
  private async giveUpOldMessages(): Promise<void> {
    const old = this.db
      .prepare(
        "SELECT handoff_id, MIN(ts) AS ts, COUNT(*) AS n FROM inbound WHERE receipt IS NULL AND gave_up = 0 AND queued_at < ? AND due <= ? GROUP BY handoff_id LIMIT 4",
      )
      .all(Date.now() / 1000 - GIVE_UP_SECONDS, Date.now() / 1000) as {
      handoff_id: string;
      n: number;
    }[];
    for (const { handoff_id: id, n } of old) {
      const job = this.lookupHandoff(id);
      if (job?.root && this.slack.token) {
        const res = await this.slack.postMessage({
          channel: job.channel,
          thread_ts: job.root,
          text: `Not sent to Muse: ${n > 1 ? `${n} messages` : "the message"} above waited a day without reaching Muse and will not be sent any more. Write here again to send it.`,
        });
        if (!res.ok && passing(res)) {
          this.db
            .prepare("UPDATE inbound SET due = ? WHERE handoff_id = ? AND receipt IS NULL")
            .run(Date.now() / 1000 + 60, id);
          continue;
        }
      }
      this.db
        .prepare(
          "UPDATE inbound SET gave_up = 1 WHERE handoff_id = ? AND receipt IS NULL AND queued_at < ?",
        )
        .run(id, Date.now() / 1000 - GIVE_UP_SECONDS);
      this.log("warn", `paperclip22muse: gave up on ${n} message(s) for ${id}`);
    }
  }

  private async listSchedules() {
    type ScheduleList = {
      schedules?: Record<string, unknown>[];
      jobs?: Record<string, unknown>[];
      tasks?: Record<string, unknown>[];
      invalid?: unknown[];
    };
    const raw = (await this.callMuseWeb("call", { method: "tasks.list", params: {} })) as
      | (ScheduleList & { body?: ScheduleList })
      | null;
    const body = raw?.body ?? raw;
    const schedules = body?.schedules ?? body?.jobs ?? body?.tasks;
    if (!Array.isArray(schedules)) throw new Error("Muse's tasks.list returned no schedule list");
    return { schedules, invalid: Array.isArray(body?.invalid) ? body.invalid : [] };
  }

  private async pollSchedules(): Promise<void> {
    if (this.pollingSchedules || !this.hasMuseApp()) return;
    this.pollingSchedules = true;
    try {
      const { schedules } = await this.listSchedules();
      const runsRaw = (await this.callMuseWeb("call", {
        method: "tasks.runs",
        params: { limit: 100 },
      })) as { body?: { runs?: Record<string, unknown>[] }; runs?: Record<string, unknown>[] };
      const runs = (runsRaw.body ?? runsRaw).runs;
      if (!Array.isArray(runs)) throw new Error("Muse's tasks.runs returned no run list");
      const now = Date.now() / 1000;

      for (const s of schedules) {
        if (!s || typeof s !== "object") continue;
        const job = typeof s.id === "string" ? s.id : "";
        if (!SCHEDULE_ID_RE.test(job)) continue;
        const rawTitle = typeof s.title === "string" ? s.title : "";
        const cadence = s.cadence as { kind?: string } | undefined;
        const key = typeof s.schedule_key === "string" ? s.schedule_key : "";
        const runOnce = cadence?.kind === "runonce" || key.startsWith("runonce@");
        const triggerOnly = HANDOFF_TITLE.test(rawTitle) ? 1 : 0;
        if (s.is_heartbeat || s.mode === "heartbeat" || (runOnce && !triggerOnly)) {
          this.db.prepare("DELETE FROM muse_schedules WHERE id = ?").run(job);
          continue;
        }
        const title =
          rawTitle.replace(HANDOFF_TITLE, "").trim().replace(/\s+/g, " ").slice(0, 200) || job;
        const kind = runOnce ? "reminder" : "routine";
        this.db
          .prepare(
            `INSERT INTO muse_schedules(id, title, kind, since, trigger_only) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, trigger_only=excluded.trigger_only`,
          )
          // One that was made, and fell due, since the last look is not one from before.
          .run(job, title, kind, now - SCHEDULE_LOOKBACK_SECONDS, triggerOnly);
      }

      const known = new Map<
        string,
        { id: string; title: string; kind: string; since: number; trigger_only: number }
      >();
      for (const row of this.db.prepare("SELECT * FROM muse_schedules").all() as {
        id: string;
        title: string;
        kind: string;
        since: number;
        trigger_only: number;
      }[]) {
        known.set(row.id, row);
      }

      for (const run of runs) {
        if (!run || typeof run !== "object") continue;
        const jobId = typeof run.job_id === "string" ? run.job_id : "";
        const sched = known.get(jobId);
        const runId = typeof run.run_id === "string" ? run.run_id : "";
        const due = typeof run.scheduled_for_utc === "number" ? run.scheduled_for_utc : -1;
        const reason = typeof run.trigger_reason === "string" ? run.trigger_reason : "";
        if (
          !sched ||
          !reason ||
          reason === "retry" ||
          reason === "dependency_probe" ||
          !RUN_ID_RE.test(runId) ||
          due < sched.since ||
          due > now
        ) {
          continue;
        }
        const text = `Muse ${sched.kind} due: ${sched.title}\nMuse schedule: ${sched.id}\nMuse run: ${runId}`;
        this.db
          .prepare(
            "INSERT OR IGNORE INTO muse_schedule_runs(schedule_id, run_id, due, text, trigger_only) VALUES (?, ?, ?, ?, ?)",
          )
          .run(sched.id, runId, due, text, sched.trigger_only);
      }

      // Deliver pending trigger-only runs to #feed-muse
      const pending = this.db
        .prepare(
          "SELECT * FROM muse_schedule_runs WHERE trigger_only=1 AND receipt IS NULL ORDER BY due",
        )
        .all() as { schedule_id: string; run_id: string; text: string }[];
      if (pending.length && this.slack.token) {
        const feedCh = await this.findChannelByName("feed-muse");
        for (const run of pending) {
          let refused = "";
          // A reminder #feed-muse does not take goes to Leon himself.
          for (const channel of [feedCh, this.config.slackOwnerUserId]) {
            if (!channel) continue;
            const res = await this.slack.postMessage({
              channel,
              text: run.text,
              client_msg_id: operationId("schedule", run.schedule_id, run.run_id),
            });
            if (!res.ok && passing(res)) throw new Error(`Slack: ${slackError(res)}`);
            if (res.ok && typeof res.ts === "string") {
              this.db
                .prepare(
                  "UPDATE muse_schedule_runs SET receipt = ? WHERE schedule_id = ? AND run_id = ?",
                )
                .run(res.ts, run.schedule_id, run.run_id);
              refused = "";
              break;
            }
            refused = slackError(res);
          }
          if (refused) throw new Error(`Slack refused a reminder: ${refused}`);
        }
      }

      // Deliver pending routine runs to linked Routine project channel as Muse
      const pendingRoutines = this.db
        .prepare(
          `SELECT r.schedule_id, r.run_id, r.text FROM muse_schedule_runs r
           JOIN muse_schedules s ON s.id = r.schedule_id
           WHERE s.kind='routine' AND r.routine_receipt IS NULL ORDER BY r.due`,
        )
        .all() as { schedule_id: string; run_id: string; text: string }[];
      if (pendingRoutines.length && this.config.autolinearToken && this.museSlack.token) {
        const base = this.config.autolinearUrl.replace(/\/intake\/?$/, "");
        const mapRes = await fetch(`${base}/routine-channels`, {
          headers: { Authorization: `Bearer ${this.config.autolinearToken}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!mapRes.ok) throw new Error(`Autolinear's routine channels: HTTP ${mapRes.status}`);
        {
          const mapping = (await mapRes.json()) as { channels?: Record<string, string> };
          for (const run of pendingRoutines) {
            const ch = mapping.channels?.[run.schedule_id];
            if (!ch) continue;
            await this.museSlack.call("conversations.join", { channel: ch });
            const res = await this.museSlack.postMessage({ channel: ch, text: run.text });
            if (!res.ok) throw new Error(`Slack did not take a routine's run: ${slackError(res)}`);
            if (typeof res.ts === "string") {
              this.db
                .prepare(
                  "UPDATE muse_schedule_runs SET routine_receipt = ? WHERE schedule_id = ? AND run_id = ?",
                )
                .run(res.ts, run.schedule_id, run.run_id);
            }
          }
        }
      }
      this.said("schedules");
    } catch (err) {
      // Read again next minute.
      this.said("schedules", err);
    } finally {
      this.pollingSchedules = false;
    }
  }

  private async syncRoutinesToAutolinear(): Promise<void> {
    if (!this.hasMuseApp() || !this.config.autolinearToken) return;
    try {
      const snapshot = { at: Date.now(), ...(await this.listSchedules()) };
      const base = this.config.autolinearUrl.replace(/\/intake\/?$/, "");
      await fetch(`${base}/routines`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.autolinearToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(snapshot),
        signal: AbortSignal.timeout(15_000),
      });
      this.said("routine list");
    } catch (err) {
      // Sent again in 10 minutes.
      this.said("routine list", err);
    }
  }

  /** What goes wrong in the background is logged when it starts and when it is over, not each time. */
  /** What of Muse does not work now, and why. */
  troubles(): Record<string, string> {
    return {
      ...Object.fromEntries([...this.problems].filter(([, problem]) => problem)),
      ...(this.linkDown
        ? {
            link: `${this.linkDown.problem}, since ${new Date(this.linkDown.since).toISOString()}: messages wait`,
          }
        : {}),
    };
  }

  private said(what: string, err?: unknown): void {
    if (!this.db.isOpen) return;
    const problem = err === undefined ? "" : err instanceof Error ? err.message : String(err);
    const before = this.problems.get(what) ?? "";
    this.problems.set(what, problem);
    if (problem && problem !== before) {
      this.log("warn", `paperclip22muse: ${what} failed, trying again (${problem.slice(0, 300)})`);
    } else if (!problem && before) this.log("info", `paperclip22muse: ${what} works again`);
  }

  private async findChannelByName(name: string): Promise<string | null> {
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const res = await this.slack.call("conversations.list", {
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) return null;
      const list = Array.isArray(res.channels)
        ? (res.channels as { id?: string; name?: string }[])
        : [];
      const found = list.find((c) => c.name === name);
      if (found?.id) return found.id;
      const next = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next) break;
      cursor = next;
    }
    return null;
  }
}
