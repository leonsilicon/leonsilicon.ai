export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** One SQL statement against SQLite: a Durable Object's `storage.sql`, or `node:sqlite` in tests. */
export interface Sql {
  exec(query: string, ...params: SqlValue[]): Row[];
}

export interface IssueRecord {
  issueId: string;
  identifier: string;
  title: string;
  stateName: string;
  channelId: string;
  channelName: string;
  /** The sidebar section the channel was last put in. */
  section: string | null;
  topic: string | null;
  archived: boolean;
}

export interface CommentRecord {
  commentId: string;
  issueId: string;
  channelId: string;
  slackTs: string;
  /** The Slack thread the message is in, when it's a reply. */
  threadTs: string | null;
  /** The top-level Linear comment of its thread (itself when top-level). */
  rootCommentId: string;
  origin: "linear" | "slack";
}

export interface ProjectRecord {
  projectId: string;
  name: string;
  statusName: string;
  /** The channel Linear connected to the project; null until it has one. */
  channelId: string | null;
  /** The sidebar section the channel was last put in. */
  section: string | null;
  archived: boolean;
  /** When the sync last asked Linear to create the channel (ms), so it doesn't ask twice. */
  requestedAt: number | null;
}

export interface ProjectAppearance {
  channelId: string;
  color: string | null;
  icon: string | null;
}

/**
 * Paperclip's 👀 moved an issue to Executing: the status it had before, and when the move was
 * done (ms; null while it's under way). Autolinear uses the previous status for `stay`.
 */
export interface AckRecord {
  issueId: string;
  fromState: string;
  at: number | null;
  /** The message Paperclip took up, or its thread parent for acknowledgements saved by older versions. */
  messageTs: string | null;
}

/** A command that changes state, saved before the Linear write so a webhook can finish the sync. */
export interface CommandMove {
  issueId: string;
  ts: string;
  by: "paperclip" | "leon";
  fromState: string;
  toState: string;
}

/**
 * A question the Waker asks a watcher in its channel (`Sync.onWakerAsk`): waiting its turn until
 * `questionTs` is set, then open until the watcher answers or it expires. `nudges` counts the times
 * the Waker asked again for an answer it could read.
 */
export interface WakerAskRecord {
  id: string;
  channelId: string;
  payload: string;
  questionTs: string | null;
  nudges: number;
  /** When the Waker handed it over (ms). */
  createdAt: number;
}

export interface Job {
  id: string;
  kind: string;
  payload: string;
  attempts: number;
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS issues (
    issue_id TEXT PRIMARY KEY, identifier TEXT NOT NULL, title TEXT NOT NULL, state_name TEXT NOT NULL,
    channel_id TEXT NOT NULL, channel_name TEXT NOT NULL, section TEXT, topic TEXT, archived INTEGER NOT NULL DEFAULT 0)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS issues_channel ON issues (channel_id)`,
  `CREATE TABLE IF NOT EXISTS comments (
    comment_id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, channel_id TEXT NOT NULL, slack_ts TEXT NOT NULL,
    thread_ts TEXT, root_comment_id TEXT NOT NULL, origin TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS comments_slack ON comments (channel_id, slack_ts)`,
  `CREATE TABLE IF NOT EXISTS names (user_id TEXT PRIMARY KEY, name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS queue (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    not_before INTEGER NOT NULL, created_at INTEGER NOT NULL, last_error TEXT)`,
  `CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS dead (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, error TEXT, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS counts (name TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY, name TEXT NOT NULL, status_name TEXT NOT NULL, channel_id TEXT,
    section TEXT, archived INTEGER NOT NULL DEFAULT 0, requested_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS project_visibility (
    id INTEGER PRIMARY KEY CHECK (id = 1), closed_channel_ids TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS matrix_project_appearance (
    channel_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, color TEXT, icon TEXT)`,
  `CREATE TABLE IF NOT EXISTS fired (key TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS acks (issue_id TEXT PRIMARY KEY, from_state TEXT NOT NULL, at INTEGER, thread_ts TEXT)`,
  `CREATE TABLE IF NOT EXISTS command_moves (
    issue_id TEXT PRIMARY KEY, ts TEXT NOT NULL, caller TEXT NOT NULL,
    from_state TEXT NOT NULL, to_state TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS progress_edits (
    channel_id TEXT NOT NULL, message_ts TEXT NOT NULL, revision TEXT NOT NULL, answer_digest TEXT NOT NULL,
    PRIMARY KEY (channel_id, message_ts))`,
  `CREATE TABLE IF NOT EXISTS waker_asks (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, payload TEXT NOT NULL, question_ts TEXT,
    nudges INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS waker_asks_channel ON waker_asks (channel_id, created_at)`,
];

const MAX_ATTEMPTS = 6;
const SEEN_TTL_MS = 3 * 24 * 3600_000;

const toIssue = (r: Row): IssueRecord => ({
  issueId: r.issue_id as string,
  identifier: r.identifier as string,
  title: r.title as string,
  stateName: r.state_name as string,
  channelId: r.channel_id as string,
  channelName: r.channel_name as string,
  section: (r.section as string | null) ?? null,
  topic: (r.topic as string | null) ?? null,
  archived: Number(r.archived) === 1,
});

const toProject = (r: Row): ProjectRecord => ({
  projectId: r.project_id as string,
  name: r.name as string,
  statusName: r.status_name as string,
  channelId: (r.channel_id as string | null) ?? null,
  section: (r.section as string | null) ?? null,
  archived: Number(r.archived) === 1,
  requestedAt:
    r.requested_at === null || r.requested_at === undefined ? null : Number(r.requested_at),
});

const toWakerAsk = (r: Row): WakerAskRecord => ({
  id: r.id as string,
  channelId: r.channel_id as string,
  payload: r.payload as string,
  questionTs: (r.question_ts as string | null) ?? null,
  nudges: Number(r.nudges ?? 0),
  createdAt: Number(r.created_at),
});

const toComment = (r: Row): CommentRecord => ({
  commentId: r.comment_id as string,
  issueId: r.issue_id as string,
  channelId: r.channel_id as string,
  slackTs: r.slack_ts as string,
  threadTs: (r.thread_ts as string | null) ?? null,
  rootCommentId: r.root_comment_id as string,
  origin: r.origin as "linear" | "slack",
});

/**
 * Issue ↔ channel, project ↔ channel and comment ↔ message mappings, plus the durable job queue,
 * whose delayed jobs double as timers.
 */
export class Store {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
    for (const statement of MIGRATIONS) sql.exec(statement);
    if (!sql.exec(`PRAGMA table_info(acks)`).some((column) => column.name === "thread_ts"))
      sql.exec(`ALTER TABLE acks ADD COLUMN thread_ts TEXT`);
  }

  issue(issueId: string): IssueRecord | null {
    const row = this.#sql.exec(`SELECT * FROM issues WHERE issue_id = ?`, issueId)[0];
    return row ? toIssue(row) : null;
  }

  issueByChannel(channelId: string): IssueRecord | null {
    const row = this.#sql.exec(`SELECT * FROM issues WHERE channel_id = ?`, channelId)[0];
    return row ? toIssue(row) : null;
  }

  allIssues(): IssueRecord[] {
    return this.#sql.exec(`SELECT * FROM issues`).map(toIssue);
  }

  putIssue(r: IssueRecord): void {
    this.#sql.exec(
      `DELETE FROM issues WHERE channel_id = ? AND issue_id != ?`,
      r.channelId,
      r.issueId,
    );
    this.#sql.exec(
      `INSERT INTO issues (issue_id, identifier, title, state_name, channel_id, channel_name, section, topic, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue_id) DO UPDATE SET identifier = excluded.identifier, title = excluded.title,
         state_name = excluded.state_name, channel_id = excluded.channel_id, channel_name = excluded.channel_name,
         section = excluded.section, topic = excluded.topic, archived = excluded.archived`,
      r.issueId,
      r.identifier,
      r.title,
      r.stateName,
      r.channelId,
      r.channelName,
      r.section,
      r.topic,
      r.archived ? 1 : 0,
    );
  }

  project(projectId: string): ProjectRecord | null {
    const row = this.#sql.exec(`SELECT * FROM projects WHERE project_id = ?`, projectId)[0];
    return row ? toProject(row) : null;
  }

  /** The open project whose channel this is. */
  projectByChannel(channelId: string): ProjectRecord | null {
    const row = this.#sql.exec(
      `SELECT * FROM projects WHERE channel_id = ? AND archived = 0`,
      channelId,
    )[0];
    return row ? toProject(row) : null;
  }

  projectVisibility(): string[] | null {
    const row = this.#sql.exec(`SELECT closed_channel_ids FROM project_visibility WHERE id = 1`)[0];
    return row ? (JSON.parse(row.closed_channel_ids as string) as string[]) : null;
  }

  saveProjectVisibility(closedChannelIds: string[]): void {
    this.#sql.exec(
      `INSERT INTO project_visibility (id, closed_channel_ids) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET closed_channel_ids = excluded.closed_channel_ids
       WHERE project_visibility.closed_channel_ids != excluded.closed_channel_ids`,
      JSON.stringify(closedChannelIds),
    );
  }

  allProjects(): ProjectRecord[] {
    return this.#sql.exec(`SELECT * FROM projects`).map(toProject);
  }

  projectAppearances(): ProjectAppearance[] {
    return this.#sql
      .exec(`SELECT channel_id, color, icon FROM matrix_project_appearance ORDER BY channel_id`)
      .map((r) => ({
        channelId: r.channel_id as string,
        color: r.color as string | null,
        icon: r.icon as string | null,
      }));
  }

  saveProjectAppearance(projectId: string, { channelId, color, icon }: ProjectAppearance): void {
    // Keep an empty record for a former channel so the publisher can clear it after a restart.
    this.#sql.exec(
      `UPDATE matrix_project_appearance SET color = NULL, icon = NULL
       WHERE project_id = ? AND channel_id != ? AND (color IS NOT NULL OR icon IS NOT NULL)`,
      projectId,
      channelId,
    );
    this.#sql.exec(
      `INSERT INTO matrix_project_appearance (channel_id, project_id, color, icon) VALUES (?, ?, ?, ?)
       ON CONFLICT (channel_id) DO UPDATE SET project_id = excluded.project_id,
         color = excluded.color, icon = excluded.icon
       WHERE project_id IS NOT excluded.project_id OR color IS NOT excluded.color OR icon IS NOT excluded.icon`,
      channelId,
      projectId,
      color,
      icon,
    );
  }

  putProject(r: ProjectRecord): void {
    this.#sql.exec(
      `INSERT INTO projects (project_id, name, status_name, channel_id, section, archived, requested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET name = excluded.name, status_name = excluded.status_name,
         channel_id = excluded.channel_id, section = excluded.section, archived = excluded.archived,
         requested_at = excluded.requested_at`,
      r.projectId,
      r.name,
      r.statusName,
      r.channelId,
      r.section,
      r.archived ? 1 : 0,
      r.requestedAt,
    );
  }

  comment(commentId: string): CommentRecord | null {
    const row = this.#sql.exec(`SELECT * FROM comments WHERE comment_id = ?`, commentId)[0];
    return row ? toComment(row) : null;
  }

  commentBySlack(channelId: string, slackTs: string): CommentRecord | null {
    const row = this.#sql.exec(
      `SELECT * FROM comments WHERE channel_id = ? AND slack_ts = ?`,
      channelId,
      slackTs,
    )[0];
    return row ? toComment(row) : null;
  }

  putComment(c: CommentRecord): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO comments (comment_id, issue_id, channel_id, slack_ts, thread_ts, root_comment_id, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      c.commentId,
      c.issueId,
      c.channelId,
      c.slackTs,
      c.threadTs,
      c.rootCommentId,
      c.origin,
    );
  }

  deleteComment(commentId: string): void {
    this.#sql.exec(`DELETE FROM comments WHERE comment_id = ?`, commentId);
  }

  name(userId: string): string | null {
    return (
      (this.#sql.exec(`SELECT name FROM names WHERE user_id = ?`, userId)[0]?.name as string) ??
      null
    );
  }

  putName(userId: string, name: string): void {
    this.#sql.exec(`INSERT OR REPLACE INTO names (user_id, name) VALUES (?, ?)`, userId, name);
  }

  /**
   * Queues a job unless one with the same ID was already queued recently. True when queued. It runs
   * at `notBefore`, which defaults to now.
   */
  enqueue(id: string, kind: string, payload: unknown, now: number, notBefore = now): boolean {
    this.#sql.exec(`DELETE FROM seen WHERE at < ?`, now - SEEN_TTL_MS);
    if (this.#sql.exec(`SELECT id FROM seen WHERE id = ?`, id).length) return false;
    this.#sql.exec(`INSERT INTO seen (id, at) VALUES (?, ?)`, id, now);
    this.#sql.exec(
      `INSERT INTO queue (id, kind, payload, not_before, created_at) VALUES (?, ?, ?, ?, ?)`,
      id,
      kind,
      JSON.stringify(payload),
      notBefore,
      now,
    );
    return true;
  }

  /**
   * Sets when `key` goes off: one job of `kind`, run at `at` in place of any other time set for
   * `key`. Null clears it. Its job ID is `key@at`, so setting the same time again changes nothing,
   * however long ago it was set (unlike `enqueue`, whose dedupe lasts three days).
   */
  setTimer(key: string, kind: string, payload: unknown, at: number | null, now: number): void {
    const prefix = `${key}@`;
    const id = at === null ? null : `${prefix}${at}`;
    this.#sql.exec(
      `DELETE FROM queue WHERE substr(id, 1, ?) = ? AND id IS NOT ?`,
      prefix.length,
      prefix,
      id,
    );
    if (id === null) return;
    this.#sql.exec(
      `INSERT OR IGNORE INTO queue (id, kind, payload, not_before, created_at) VALUES (?, ?, ?, ?, ?)`,
      id,
      kind,
      JSON.stringify(payload),
      at,
      now,
    );
  }

  /** Moves each timer whose key starts with `prefix` and goes off before `at` to `at`. */
  postponeTimers(prefix: string, at: number, now: number): void {
    const rows = this.#sql.exec(
      `SELECT id, kind, payload FROM queue WHERE substr(id, 1, ?) = ? AND not_before < ?`,
      prefix.length,
      prefix,
      at,
    );
    for (const row of rows) {
      const id = row.id as string;
      const key = id.slice(0, id.lastIndexOf("@"));
      this.setTimer(key, row.kind as string, JSON.parse(row.payload as string), at, now);
    }
  }

  /** When `key` goes off next (ms), or null when it isn't set. */
  timer(key: string): number | null {
    const prefix = `${key}@`;
    const row = this.#sql.exec(
      `SELECT MIN(not_before) AS t FROM queue WHERE substr(id, 1, ?) = ?`,
      prefix.length,
      prefix,
    )[0];
    return row?.t === null || row?.t === undefined ? null : Number(row.t);
  }

  /** The current timer and its payload, including a retry's next run time. */
  timerJob<T>(key: string): { id: string; at: number; payload: T } | null {
    const prefix = `${key}@`;
    const row = this.#sql.exec(
      `SELECT id, not_before, payload FROM queue WHERE substr(id, 1, ?) = ? LIMIT 1`,
      prefix.length,
      prefix,
    )[0];
    return row
      ? {
          id: row.id as string,
          at: Number(row.not_before),
          payload: JSON.parse(row.payload as string),
        }
      : null;
  }

  /** Saves a job's progress without changing its run time or retry count. */
  saveJobPayload(id: string, payload: unknown): void {
    this.#sql.exec(`UPDATE queue SET payload = ? WHERE id = ?`, JSON.stringify(payload), id);
  }

  /** Remember the newest card revision. Agent-report edits carry the same answer digest. */
  progressAnswerChanged(channel: string, ts: string, revision: string, digest: string): boolean {
    const prior = this.#sql.exec(
      `SELECT revision, answer_digest FROM progress_edits WHERE channel_id = ? AND message_ts = ?`,
      channel,
      ts,
    )[0];
    if (prior && String(prior.revision) >= revision) return false;
    this.#sql.exec(
      `INSERT INTO progress_edits (channel_id, message_ts, revision, answer_digest) VALUES (?, ?, ?, ?)
       ON CONFLICT (channel_id, message_ts) DO UPDATE SET
         revision = excluded.revision, answer_digest = excluded.answer_digest`,
      channel,
      ts,
      revision,
      digest,
    );
    return prior ? prior.answer_digest !== digest : Boolean(digest);
  }

  /** Whether something that should happen once, such as an issue's due notice, already has. */
  fired(key: string): boolean {
    return this.#sql.exec(`SELECT key FROM fired WHERE key = ?`, key).length > 0;
  }

  /** What happened once since `since` (ms) whose key starts with `prefix`, oldest first. */
  firedSince(prefix: string, since: number): { key: string; at: number }[] {
    return this.#sql
      .exec(
        `SELECT key, at FROM fired WHERE substr(key, 1, ?) = ? AND at > ? ORDER BY at`,
        prefix.length,
        prefix,
        since,
      )
      .map((r) => ({ key: r.key as string, at: Number(r.at) }));
  }

  /** Whether a person wrote in the channel after the message `ts` (their messages become comments). */
  spokeAfter(channelId: string, ts: string): boolean {
    return (
      this.#sql.exec(
        `SELECT 1 FROM comments WHERE channel_id = ? AND origin = 'slack' AND slack_ts > ? LIMIT 1`,
        channelId,
        ts,
      ).length > 0
    );
  }

  /** The ts of the newest message a person wrote in the channel (mirrored as a comment), or null. */
  lastSpoke(channelId: string): string | null {
    const row = this.#sql.exec(
      `SELECT MAX(slack_ts) AS ts FROM comments WHERE channel_id = ? AND origin = 'slack'`,
      channelId,
    )[0];
    return typeof row?.ts === "string" ? row.ts : null;
  }

  ack(issueId: string): AckRecord | null {
    const row = this.#sql.exec(
      `SELECT from_state, at, thread_ts FROM acks WHERE issue_id = ?`,
      issueId,
    )[0];
    if (!row) return null;
    return {
      issueId,
      fromState: row.from_state as string,
      at: row.at === null || row.at === undefined ? null : Number(row.at),
      messageTs: (row.thread_ts as string | null) ?? null,
    };
  }

  putAck(ack: AckRecord): void {
    // Older versions wrote the thread parent to this column. It still gives pending moves a target.
    this.#sql.exec(
      `INSERT INTO acks (issue_id, from_state, at, thread_ts) VALUES (?, ?, ?, ?)
       ON CONFLICT (issue_id) DO UPDATE SET from_state = excluded.from_state, at = excluded.at,
         thread_ts = excluded.thread_ts`,
      ack.issueId,
      ack.fromState,
      ack.at,
      ack.messageTs,
    );
  }

  dropAck(issueId: string): void {
    this.#sql.exec(`DELETE FROM acks WHERE issue_id = ?`, issueId);
  }

  commandMove(issueId: string): CommandMove | null {
    const row = this.#sql.exec(`SELECT * FROM command_moves WHERE issue_id = ?`, issueId)[0];
    return row
      ? {
          issueId,
          ts: row.ts as string,
          by: row.caller as CommandMove["by"],
          fromState: row.from_state as string,
          toState: row.to_state as string,
        }
      : null;
  }

  putCommandMove(move: CommandMove): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO command_moves (issue_id, ts, caller, from_state, to_state)
       VALUES (?, ?, ?, ?, ?)`,
      move.issueId,
      move.ts,
      move.by,
      move.fromState,
      move.toState,
    );
  }

  dropCommandMove(issueId: string, ts: string): void {
    this.#sql.exec(`DELETE FROM command_moves WHERE issue_id = ? AND ts = ?`, issueId, ts);
  }

  /** Queues a question for a watcher's channel. False when it was queued before. */
  addWakerAsk(id: string, channelId: string, payload: unknown, now: number): boolean {
    if (this.#sql.exec(`SELECT id FROM waker_asks WHERE id = ?`, id).length) return false;
    this.#sql.exec(
      `INSERT INTO waker_asks (id, channel_id, payload, created_at) VALUES (?, ?, ?, ?)`,
      id,
      channelId,
      JSON.stringify(payload),
      now,
    );
    return true;
  }

  wakerAsk(id: string): WakerAskRecord | null {
    const row = this.#sql.exec(`SELECT * FROM waker_asks WHERE id = ?`, id)[0];
    return row ? toWakerAsk(row) : null;
  }

  /** The question asked in the channel and not yet answered: at most one per channel. */
  openWakerAsk(channelId: string): WakerAskRecord | null {
    const row = this.#sql.exec(
      `SELECT * FROM waker_asks WHERE channel_id = ? AND question_ts IS NOT NULL
       ORDER BY created_at LIMIT 1`,
      channelId,
    )[0];
    return row ? toWakerAsk(row) : null;
  }

  /** The oldest question still waiting its turn in the channel. */
  nextWakerAsk(channelId: string): WakerAskRecord | null {
    const row = this.#sql.exec(
      `SELECT * FROM waker_asks WHERE channel_id = ? AND question_ts IS NULL
       ORDER BY created_at, id LIMIT 1`,
      channelId,
    )[0];
    return row ? toWakerAsk(row) : null;
  }

  markWakerAsked(id: string, questionTs: string): void {
    this.#sql.exec(`UPDATE waker_asks SET question_ts = ? WHERE id = ?`, questionTs, id);
  }

  nudgeWakerAsk(id: string): void {
    this.#sql.exec(`UPDATE waker_asks SET nudges = nudges + 1 WHERE id = ?`, id);
  }

  dropWakerAsk(id: string): void {
    this.#sql.exec(`DELETE FROM waker_asks WHERE id = ?`, id);
  }

  markFired(key: string, now: number): void {
    this.#sql.exec(`INSERT OR IGNORE INTO fired (key, at) VALUES (?, ?)`, key, now);
  }

  /** Records that something that keeps happening, such as the gateway's report, just did. */
  markLatest(key: string, now: number): void {
    this.#sql.exec(
      `INSERT INTO fired (key, at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET at = excluded.at`,
      key,
      now,
    );
  }

  dueJobs(now: number, limit: number, lane?: "legacy" | "relay"): Job[] {
    const filter =
      lane === "legacy"
        ? " AND kind NOT IN ('relay-grok','relay-codex')"
        : lane === "relay"
          ? " AND kind IN ('relay-grok','relay-codex')"
          : "";

    return this.#sql
      .exec(
        `SELECT id, kind, payload, attempts FROM queue WHERE not_before <= ?${filter} ORDER BY created_at, id LIMIT ?`,
        now,
        limit,
      )
      .map((r) => ({
        id: r.id as string,
        kind: r.kind as string,
        payload: r.payload as string,
        attempts: Number(r.attempts),
      }));
  }

  finish(id: string): void {
    this.#sql.exec(`DELETE FROM queue WHERE id = ?`, id);
  }

  /** Records a failure; retries with backoff, and gives up into `dead` after six attempts. */
  fail(job: Job, error: string, now: number): void {
    const attempts = job.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      const deaths = this.deaths() + 1;
      this.#sql.exec(`DELETE FROM queue WHERE id = ?`, job.id);
      this.#sql.exec(
        `INSERT OR REPLACE INTO dead (id, kind, payload, error, at) VALUES (?, ?, ?, ?, ?)`,
        job.id,
        job.kind,
        job.payload,
        error,
        now,
      );
      this.#sql.exec(`INSERT OR REPLACE INTO counts (name, n) VALUES ('deaths', ?)`, deaths);
      return;
    }
    this.#sql.exec(
      `UPDATE queue SET attempts = ?, last_error = ?, not_before = ? WHERE id = ?`,
      attempts,
      error,
      now + 30_000 * 2 ** (attempts - 1),
      job.id,
    );
  }

  /**
   * How many times a job has failed for good. It only rises, and a job that dies again counts
   * again, so whoever watches it sees every death. `dead` cannot say that: it keeps one row per job
   * ID, and a timer that fails every day keeps its ID.
   */
  deaths(): number {
    const counted = this.#sql.exec(`SELECT n FROM counts WHERE name = 'deaths'`)[0];
    if (counted) return Number(counted.n);
    // Nothing has died since the count began: the rows from before are the count.
    return Number(this.#sql.exec(`SELECT COUNT(*) AS n FROM dead`)[0]?.n ?? 0);
  }

  /** When the next queued job is due, or null when the queue is empty. */
  nextDue(): number | null {
    const row = this.#sql.exec(`SELECT MIN(not_before) AS t FROM queue`)[0];
    return row?.t === null || row?.t === undefined ? null : Number(row.t);
  }

  stats(): {
    queued: number;
    jobs: { id: string; kind: string; attempts: number; notBefore: number; error: string | null }[];
    /** The newest 20 jobs that failed for good. */
    dead: { id: string; kind: string; error: string | null; at: number }[];
    /** How many times a job has failed for good; see `deaths`. */
    deaths: number;
  } {
    const jobs = this.#sql
      .exec(
        `SELECT id, kind, attempts, not_before, last_error FROM queue ORDER BY created_at LIMIT 20`,
      )
      .map((r) => ({
        id: r.id as string,
        kind: r.kind as string,
        attempts: Number(r.attempts),
        notBefore: Number(r.not_before),
        error: (r.last_error as string | null) ?? null,
      }));
    const queued = Number(this.#sql.exec(`SELECT COUNT(*) AS n FROM queue`)[0]?.n ?? 0);
    const dead = this.#sql
      .exec(`SELECT id, kind, error, at FROM dead ORDER BY at DESC LIMIT 20`)
      .map((r) => ({
        id: r.id as string,
        kind: r.kind as string,
        error: r.error as string | null,
        at: Number(r.at),
      }));
    return { queued, jobs, dead, deaths: this.deaths() };
  }
}
