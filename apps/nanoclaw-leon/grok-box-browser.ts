import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { grokBoxBrowser } from "@-/ai.leonsilicon.configs.leon-policies";
import { GrokRepair, RemoteEndpoint } from "@-/ai.leonsilicon.services.beeper-mcp-client";
import { childEnv } from "#child-env";
import type { LeonPluginConfig } from "#config";
import { validateBrowserAction, type BrowserAction } from "#grok-box-action";

interface BrowserScope {
  task?: string;
  channel_id?: string;
  run_id?: string;
}

/** Not a failure: the box is paused or still working, and the same call made again goes on. */
type Pending = {
  ok: false;
  pending: true;
  task: string;
  retry_after_seconds: number;
  message: string;
};

type SessionResult =
  | ({ ok: true } & ReturnType<typeof grokBoxBrowser.sessionInfo>)
  | { ok: false; task?: string; error: string }
  | Pending;

/** One browser action the box was sent, or is about to be, under an id of this plugin's choosing. */
interface Job {
  id: string;
  /** The action, as text: the same call made again finds its job by it. */
  key: string;
  at: number;
  /** The broker has answered for this id, so the action runs or has run. */
  sent: boolean;
  /** Calls waiting on it at this moment. */
  callers: number;
  /**
   * Taken by the plugin itself, not by a call of the agent (a screenshot for Slack): it is not
   * a sign that the agent went on to something else, and the agent's calls do not end it.
   */
  background?: boolean;
}

// A hibernation takes its snapshot a few seconds before the sandbox stops, and the sandbox comes
// back as it was then: an action answered in between is undone, in the page and in the broker's
// memory alike (measured 2026-12-09: a job answered "done" was unknown to the broker 15 seconds
// later, and a click it had answered was gone from the page). So every action names the task's last
// answered ones, and a broker that no longer knows one carries it out again first and says so.
// An action that changes the page or the tabs is named to be carried out again. A snapshot is named
// to be taken again: its refs are element ids Chrome hands out for it, and the Chrome that came
// back has not handed them out (measured 2026-12-09: the first click after a page's first snapshot
// could not be carried out again). Each is named with what it showed (`sum`), and every action
// with a ref names the snapshot the ref is from (`from`), so the box uses a ref only when that
// snapshot is one it knows, or one that shows the same when taken again. A click or a key that
// made the page send something other than a read (a form, a save) is answered with `sent`, and is
// named with it: the box does not carry it out a second time, and tells the agent to check.
/** Text as Slack shows it, never as markup: no mention, link or channel from `<…>`. */
const slackText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** How long a screenshot waits for a paused box before it gives up. */
const SCREENSHOT_PATIENCE_MS = 180_000;
const CHANGING_ACTIONS = new Set([
  "navigate",
  "click",
  "type",
  "press",
  "new_tab",
  "close_tab",
  "logins",
]);
/** How many of a task's last answered actions are named, and how many snapshots' refs are kept. */
const ANSWERED_MAX = 16;
const SNAPSHOTS_MAX = 6;
/** Answered actions this close to the task's last one are named with it: the snapshot is never older. */
const UNDONE_WINDOW_MS = 15_000;
/** The broker knows an answered action's id for twelve hours. Older ones are not named. */
const ANSWERED_KEEP_MS = 6 * 3_600_000;

// An undone action is carried out again when the task's next action names it. A task's last
// action has no next one (the click that sends the form), so the plugin asks by itself once the
// hibernation that could have undone it is over: the sandbox stops within ten seconds of its
// snapshot and, while the browser is in use, is woken at once.
const CONFIRM_AFTER_MS = 25_000;
/** How long a confirmation keeps asking a box that does not answer. */
const CONFIRM_FOR_MS = 150_000;

/**
 * A task's last answered actions that changed something or were snapshots, the refs its last
 * snapshots gave, and the broker process that answered.
 */
interface Answered {
  epoch: string;
  actions: {
    id: string;
    action: BrowserAction;
    at: number;
    from?: string;
    sum?: string;
    sent?: string[];
  }[];
  snapshots: { id: string; at: number; refs: Set<number> }[];
}

const CDP_PATH = /^\/(?:s|r)\/[\w-]+\/devtools\/browser\/[\w-]+$/;
// Leave room for Paperclip's 10-second Tool Gateway deadline.
const BROWSER_TOOL_TIMEOUT_MS = 8_500;
const SESSION_REQUEST_TIMEOUT_MS = 6_000;
const SESSION_HEALTH_TIMEOUT_MS = 1_000;
// Grok Bot hibernates its sandbox every two and a half minutes unless one of its bots is running,
// and leaves it frozen until somebody asks for it (measured 2026-12-08: 23 to 38 seconds with a
// wake every 10 seconds or less often). So a box that does not answer is paused before it is down.
// Only one that stays out of reach this long gets a repair request.
const REPAIR_AFTER_MS = 120_000;
const RECOVERY_PROBE_MS = 2_000;
const RECOVERY_WATCH_MS = 15 * 60_000;
// A wake request made while the sandbox hibernates waits at Grok Bot and resumes the sandbox the
// moment it can be: with one asked every 2 seconds, a freeze lasted 3 to 12 seconds (2026-12-08).
// So while the browser is in use, there is always one waiting. Each can take 20 seconds to answer,
// and Grok Bot leaves some unanswered (2026-12-08), so a few wait at once.
const WAKE_EVERY_MS = 2_000;
const WAKE_TIMEOUT_MS = 25_000;
const WAKES_AT_ONCE = 6;
const IN_USE_MS = 3 * 60_000;
// As often as the box is woken it is told that this plugin's next call is due within HOLD_MS. A call
// that does not come is the one sign the box has that nobody reaches it any more, and it starts a
// new tailscaled (apps/grok-box-browser, "When the sandbox is frozen"). When the use ends the box
// is told that too, in up to RELEASE_TRIES tries.
const HOLD_MS = 10_000;
const HOLD_TIMEOUT_MS = 2_500;
const RELEASE_TRIES = 5;
// The box runs a browser action and keeps its result (apps/grok-box-browser). A request waits this
// long for the result, then asks again: one that got no answer this long after its wait was cut off
// by a freeze, and a new connection is the fastest way to find the box thawed.
const ACTION_WAIT_MS = 1_000;
const ACTION_ANSWER_MS = 1_200;
// The end of a call is kept for telling the agent what to do next.
const ACTION_REPLY_MS = 600;
// How long an action that outlasted its call can be collected by making the same call again.
const ACTION_COLLECT_MS = 3 * 60_000;
const PAUSED =
  "Grok Bot's cloud computer is paused or reconnecting and has not answered. This is routine: it pauses for a few seconds every few minutes, and the browser keeps its tabs. Call the same browser action again now: that continues this call, and the action is never run twice. Keep calling for 3 minutes before treating the browser as unavailable.";
const RUNNING =
  "The browser has this action and is still working on it, or its computer paused before the result came back. Call the same browser action again now to get the result: it is not run a second time.";
const OLD_BROKER =
  "The Grok box runs an older broker that cannot run browser actions for this plugin. Tell Leon the box needs its setup run again (apps/grok-box-browser).";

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
  private readonly servers = new Set<net.Server>();
  private readonly relisten = new Set<ReturnType<typeof setTimeout>>();
  private readonly carriers = new Set<ChildProcessByStdio<Writable, Readable, null>>();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private retireTimer: ReturnType<typeof setInterval> | null = null;
  /** When a tool call or a DevTools connection last used the browser. */
  private lastUseMs = 0;
  private wakes = 0;
  /** How often the box is still to be told that the use has ended. */
  private releases = 0;
  private activeTasks = new Set<string>();
  /** Per task: the actions sent whose results no call has returned yet. */
  private jobs = new Map<string, Job[]>();
  private answered = new Map<string, Answered>();
  private confirmations = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the box said to a confirmation, kept for the agent: said with the task's next action. */
  private notices = new Map<string, string>();
  /** Null until the service runs: one that was only constructed asks nothing by itself. */
  private confirmAfterMs: number | null;
  private readonly repairAfterMs: number;
  private readonly callMs: number;
  private readonly inUseMs: number;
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
    /** For tests: how long one tool call may take. */
    callMs?: number;
    /** For tests: how long after its last use the browser counts as in use. */
    inUseMs?: number;
    /** For tests: how long after an answered action the box is asked whether it still has it. */
    confirmAfterMs?: number;
  }) {
    this.config = opts.config;
    this.log = opts.log;
    this.repairAfterMs = opts.repairAfterMs ?? REPAIR_AFTER_MS;
    this.callMs = opts.callMs ?? BROWSER_TOOL_TIMEOUT_MS;
    this.inUseMs = opts.inUseMs ?? IN_USE_MS;
    this.confirmAfterMs = opts.confirmAfterMs ?? null;
    this.sharedDir = path.join(opts.config.dataDir, "grok-box-browser");
    if (!this.config.beeperRemote) mkdirSync(this.sharedDir, { recursive: true, mode: 0o700 });
  }

  start(): void {
    if (!this.config.grokBoxToken) return;
    this.startForwarder();
    this.confirmAfterMs ??= CONFIRM_AFTER_MS;
    this.keepaliveTimer = setInterval(() => this.tend(), WAKE_EVERY_MS);
    this.retireTimer = setInterval(() => {
      void this.retireCompletedLinearIssues();
    }, 3_600_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.retireTimer) clearInterval(this.retireTimer);
    for (const timer of this.confirmations.values()) clearTimeout(timer);
    this.confirmations.clear();
    for (const timer of this.relisten) clearTimeout(timer);
    for (const server of this.servers) server.close();
    this.servers.clear();
    for (const child of this.carriers) child.kill();
  }

  private startForwarder(): void {
    for (const host of new Set(["127.0.0.1", this.config.grokBoxAgentHost ?? "127.0.0.1"])) {
      this.listen(host);
    }
  }

  private listen(host: string, tries = 0): void {
    if (this.stopped) return;
    const server = net.createServer((clientSocket) => {
      const opened = Date.now();
      const args = [
        ...(this.config.grokBoxTailscaleSocket
          ? [`--socket=${this.config.grokBoxTailscaleSocket}`]
          : []),
        "nc",
        this.config.grokBoxHost,
        String(this.config.grokBoxPort),
      ];
      clientSocket.on("error", () => clientSocket.destroy());
      let child: ChildProcessByStdio<Writable, Readable, null>;
      try {
        child = spawn(this.config.grokBoxTailscaleBin, args, {
          env: childEnv(),
          stdio: ["pipe", "pipe", "ignore"],
        });
        clientSocket.pipe(child.stdin);
        child.stdout.pipe(clientSocket);
      } catch (error) {
        // Out of file descriptors or processes: this connection fails, and the host goes on.
        this.log("warn", `grok-box-browser: could not start tailscale nc (${String(error)})`);
        clientSocket.destroy();
        return;
      }
      this.carriers.add(child);
      child.on("close", () => {
        this.carriers.delete(child);
        clientSocket.destroy();
      });
      const cleanup = () => {
        if (!child.killed) child.kill();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };
      clientSocket.on("close", cleanup);
      clientSocket.on("error", cleanup);
      clientSocket.on("data", () => {
        // A connection this old is a DevTools socket an agent drives Chrome over. This plugin's own
        // requests, the hourly list and a status check among them, are over within seconds.
        if (Date.now() - opened > 5_000) this.lastUseMs = Date.now();
      });
      child.stdin.on("error", cleanup);
      child.stdout.on("error", cleanup);
      child.on("error", (error) => {
        this.log("warn", `grok-box-browser: could not start tailscale nc (${error.message})`);
        cleanup();
      });
    });
    server.on("error", (err) => {
      if (tries === 0) this.log("warn", `grok-box-browser: forwarder error (${err.message})`);
      if (server.listening || this.stopped) return;
      // The port is still held by the process before this one, or Docker's bridge is not up yet.
      this.servers.delete(server);
      const timer = setTimeout(
        () => {
          this.relisten.delete(timer);
          this.listen(host, tries + 1);
        },
        Math.min(60_000, 2_000 * 2 ** Math.min(tries, 5)),
      );
      timer.unref();
      this.relisten.add(timer);
    });
    server.listen(this.config.grokBoxLocalPort, host, () => {
      this.log(
        "info",
        `grok-box-browser: forwarding ${host}:${this.config.grokBoxLocalPort} -> ${this.config.grokBoxHost}:${this.config.grokBoxPort}`,
      );
    });
    this.servers.add(server);
  }

  /**
   * The timer's work every WAKE_EVERY_MS. While the browser is in use the box is kept awake and
   * told when to expect this plugin again, and when the use has ended it is told that.
   */
  tend(): void {
    if (Date.now() - this.lastUseMs < this.inUseMs) {
      this.releases = RELEASE_TRIES;
      void this.ensureBoxAwake();
      void this.hold(HOLD_MS);
    } else if (this.releases > 0) {
      this.releases--;
      void this.hold(0).then((told) => {
        if (told) this.releases = 0;
      });
    }
  }

  /** Tells the box that this plugin's next call is due within `forMs`, or with 0 that none is. */
  private hold(forMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: this.config.grokBoxLocalPort,
          path: "/v1/hold",
          method: "POST",
          // A connection of its own: one kept open would pass for a DevTools socket in use.
          agent: false,
          headers: {
            Authorization: `Bearer ${this.config.grokBoxToken}`,
            "Content-Type": "application/json",
            Connection: "close",
          },
          signal: AbortSignal.timeout(HOLD_TIMEOUT_MS),
        },
        (response) => {
          response.resume();
          // A broker older than 1.4.0 has no such route and waits for nobody: there is nothing to tell it.
          resolve(response.statusCode === 200 || response.statusCode === 404);
        },
      );
      request.on("error", () => resolve(false));
      request.end(JSON.stringify({ for_ms: forMs }));
    });
  }

  /**
   * Asks Grok Bot for the sandbox. While it hibernates the request waits there and resumes it at
   * the first moment, so several are left waiting at once and none is waited for here.
   */
  async ensureBoxAwake(): Promise<boolean> {
    if (!this.config.grokBoxWakeToken) return false;
    if (this.wakes >= WAKES_AT_ONCE) return true;
    this.wakes++;
    try {
      const res = await fetch(this.config.grokBoxWakeUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.grokBoxWakeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    } finally {
      this.wakes--;
    }
  }

  /** A tool call uses the browser: the box is woken now and kept awake while the calls go on. */
  private inUse(): void {
    this.lastUseMs = Date.now();
    void this.ensureBoxAwake();
  }

  private unavailable(): { ok: false; error: string } | null {
    if (this.config.disabledFeatures.has("grok_box_browser"))
      return { ok: false, error: "The Grok box browser feature is disabled." };
    if (!this.config.grokBoxToken)
      return {
        ok: false,
        error: "grok-box-browser is not configured (missing GROK_BOX_BROWSER_TOKEN).",
      };
    return null;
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
      // beeperd's keeper reads the request's `at` in Unix milliseconds.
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
      return { ok: false, pending: true, task, retry_after_seconds: 2, message: PAUSED };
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

  /**
   * The job for this call: a new one, or the one an earlier call with the same action left running
   * when it ran out of time. A call with another action means the agent has moved on, so what
   * nobody waits for any more is dropped (the box still finishes it, in order).
   */
  private jobFor(task: string, input: BrowserAction, background = false): Job {
    const now = Date.now();
    const key = JSON.stringify(input, Object.keys(input).sort());
    const open = (this.jobs.get(task) ?? []).filter((job) => now - job.at < ACTION_COLLECT_MS);
    // Two calls under way at once are two actions, even when alike: only a left one is picked up.
    let job = open.find(
      (candidate) =>
        candidate.key === key &&
        candidate.callers === 0 &&
        Boolean(candidate.background) === background,
    );
    // An agent's call for another action means it went on: what it left is dropped. The plugin's
    // own actions say nothing of the agent, and are never dropped by it.
    const kept =
      job || background
        ? open
        : open.filter((candidate) => candidate.callers > 0 || candidate.background);
    if (!job) {
      job = { id: randomUUID(), key, at: now, sent: false, callers: 0, background };
      kept.push(job);
    }
    this.jobs.set(task, kept);
    return job;
  }

  /**
   * What an action request says came before it, and the snapshot the action's own ref is from:
   * see `CHANGING_ACTIONS`.
   */
  private followed(
    task: string,
    input?: BrowserAction,
  ): {
    epoch?: string;
    after?: { id: string; action: BrowserAction; from?: string; sum?: string; sent?: string[] }[];
    from?: string;
  } {
    const known = this.answered.get(task);
    const last = known?.actions.at(-1);
    if (!known || !last) return {};
    if (Date.now() - last.at > ANSWERED_KEEP_MS) {
      this.answered.delete(task);
      return {};
    }
    const from = input && this.snapshotOf(task, input);
    return {
      epoch: known.epoch,
      after: known.actions
        .filter((earlier) => last.at - earlier.at <= UNDONE_WINDOW_MS)
        .map(({ id, action, from, sum, sent }) => ({ id, action, from, sum, sent })),
      ...(from ? { from } : {}),
    };
  }

  /** The task's latest snapshot that gave the action's ref, if it is one of its last. */
  private snapshotOf(task: string, action: BrowserAction): string | undefined {
    const ref = action.ref;
    if (ref === undefined) return undefined;
    return this.answered
      .get(task)
      ?.snapshots.findLast(
        (snapshot) => snapshot.refs.has(ref) && Date.now() - snapshot.at <= ANSWERED_KEEP_MS,
      )?.id;
  }

  private remember(
    task: string,
    job: Job,
    action: BrowserAction,
    epoch: unknown,
    outcome: Record<string, unknown>,
  ): void {
    const looked = action.action === "snapshot";
    if (typeof epoch !== "string" || !(looked || CHANGING_ACTIONS.has(action.action))) return;
    const known = this.answered.get(task);
    // Another broker process has other tabs: what the one before it answered is not its to redo.
    const { actions, snapshots }: Pick<Answered, "actions" | "snapshots"> =
      known?.epoch === epoch ? known : { actions: [], snapshots: [] };
    const at = Date.now();
    if (looked) {
      // A box that sends no sum takes no snapshot again: nothing to name.
      if (typeof outcome.sum !== "string" || !Array.isArray(outcome.snapshot)) return;
      const refs = new Set<number>();
      for (const node of outcome.snapshot as { ref?: unknown }[])
        if (typeof node?.ref === "number") refs.add(node.ref);
      snapshots.push({ id: job.id, at, refs });
      actions.push({ id: job.id, action, at, sum: outcome.sum });
    } else {
      const sent = Array.isArray(outcome.sent)
        ? outcome.sent.filter((line): line is string => typeof line === "string").slice(0, 4)
        : [];
      actions.push({
        id: job.id,
        action,
        at,
        from: this.snapshotOf(task, action),
        ...(sent.length ? { sent } : {}),
      });
    }
    this.answered.set(task, {
      epoch,
      actions: actions.slice(-ANSWERED_MAX),
      snapshots: snapshots.slice(-SNAPSHOTS_MAX),
    });
    // A snapshot changed nothing: the task's last change is still the one to ask about.
    if (looked) return;
    clearTimeout(this.confirmations.get(task));
    if (this.confirmAfterMs === null || this.stopped) return;
    const timer = setTimeout(() => {
      this.confirmations.delete(task);
      void this.confirm(task);
    }, this.confirmAfterMs);
    timer.unref();
    this.confirmations.set(task, timer);
  }

  /**
   * Asks the box, with an action that changes nothing, whether it still has the task's last
   * answered actions. A box that came back without them carries them out again on being asked.
   */
  private async confirm(task: string): Promise<void> {
    const follows = this.followed(task);
    const last = follows.after?.at(-1)?.id;
    const id = randomUUID();
    const until = Date.now() + CONFIRM_FOR_MS;
    while (last && !this.stopped && Date.now() < until) {
      // A later action of the task has named them since, or the task's browser is given up.
      if (this.answered.get(task)?.actions.at(-1)?.id !== last || !this.activeTasks.has(task))
        return;
      try {
        const res = await fetch(
          `http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions/${encodeURIComponent(task)}/actions`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.config.grokBoxToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              id,
              action: { action: "tabs" },
              wait_ms: ACTION_WAIT_MS,
              ...follows,
              // Only a question: what the box will not carry out again (an action that had
              // sent a form, or one that fails) it leaves for the agent's own next action,
              // which is then the one kept back and told.
              ask: true,
            }),
            redirect: "error",
            signal: AbortSignal.timeout(ACTION_WAIT_MS + ACTION_ANSWER_MS),
          },
        );
        const body = (await res.json()) as {
          state?: string;
          outcome?: { ok?: boolean; notice?: unknown; error?: unknown };
        } | null;
        if (!res.ok) return;
        if (body?.state === "done") {
          // Said once by the box, and here to nobody: the agent hears it with its next action.
          const said = body.outcome?.notice ?? (body.outcome?.ok ? undefined : body.outcome?.error);
          if (typeof said === "string" && said) {
            this.notices.set(task, said);
            this.log("warn", `grok-box-browser: ${task}: ${said.slice(0, 160)}`);
          }
          return;
        }
      } catch {
        // Frozen or thawing: ask again.
      }
      await delay(2_000);
    }
  }

  /** Kept for the agent's next action on the task, after anything kept before it. */
  private keepNotice(task: string, said: string): void {
    const before = this.notices.get(task);
    this.notices.set(task, before && before !== said ? `${before} ${said}` : said);
  }

  private forget(task: string, job: Job): void {
    const left = (this.jobs.get(task) ?? []).filter((candidate) => candidate !== job);
    if (left.length) this.jobs.set(task, left);
    else this.jobs.delete(task);
  }

  /**
   * Runs one browser action. The box does the work beside its Chrome and keeps the result under an
   * id chosen here, so a frozen sandbox or a lost connection can delay the answer and can neither
   * lose the action nor run it twice: every request is safe to send again. A call that runs out of
   * time answers `pending`, and the same call made again goes on where it stopped.
   */
  async act(
    input: BrowserAction,
    scope: BrowserScope,
    background = false,
  ): Promise<Record<string, unknown>> {
    validateBrowserAction(input);
    const task = browserTaskKey(scope);
    const unavailable = this.unavailable();
    if (unavailable) return unavailable;
    const deadline = AbortSignal.timeout(this.callMs);
    const patience = AbortSignal.timeout(this.callMs - ACTION_REPLY_MS);
    this.inUse();
    const job = this.jobFor(task, input, background);
    job.callers++;
    const follows = this.followed(task, input);
    // After a request that got no answer, the next ones only ask whether the box is back.
    let waitMs = ACTION_WAIT_MS;
    try {
      while (!patience.aborted) {
        let res: Response;
        let body: {
          state?: string;
          outcome?: Record<string, unknown>;
          error?: string;
          epoch?: unknown;
        } | null;
        try {
          res = await fetch(
            `http://127.0.0.1:${this.config.grokBoxLocalPort}/v1/sessions/${encodeURIComponent(task)}/actions`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${this.config.grokBoxToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ id: job.id, action: input, wait_ms: waitMs, ...follows }),
              redirect: "error",
              signal: AbortSignal.any([patience, AbortSignal.timeout(waitMs + ACTION_ANSWER_MS)]),
            },
          );
          body = (await res.json()) as typeof body;
        } catch {
          // No answer: frozen, thawing, or its tailscaled starting again. Ask again until the deadline.
          waitMs = 0;
          await delay(200, undefined, { signal: patience }).catch(() => {});
          continue;
        }
        waitMs = ACTION_WAIT_MS;
        this.reachable();
        if (res.ok && body?.state === "done" && body.outcome) {
          this.forget(task, job);
          this.activeTasks.add(task);
          // These are for this plugin, to say to a box that lost the action: what a snapshot
          // showed, and what a click made the page send.
          const { ok, sum: _sum, sent: _sent, ...rest } = body.outcome;
          if (ok === true) this.remember(task, job, input, body.epoch, body.outcome);
          // What the box says is for the agent: the plugin's own action keeps it for the agent's
          // next one, as the plugin's own question to the box does.
          if (background) {
            const said = rest.notice ?? (ok === true ? undefined : rest.error);
            if (typeof said === "string" && said) this.keepNotice(task, said);
            return { ok: ok === true, task, ...rest };
          }
          const said = this.notices.get(task);
          if (said) {
            this.notices.delete(task);
            rest.notice = typeof rest.notice === "string" ? `${said} ${rest.notice}` : said;
          }
          return { ok: ok === true, task, ...rest };
        }
        if (res.ok && body?.state === "running") {
          job.sent = true;
          continue;
        }
        this.forget(task, job);
        if (res.status === 401)
          return { ok: false, task, error: "The Grok box broker rejected its configured token." };
        if (res.status === 400 && body?.error) return { ok: false, task, error: body.error };
        if (res.status === 404) return { ok: false, task, error: OLD_BROKER };
        return {
          ok: false,
          task,
          error: await this.repairMessage(`HTTP ${res.status}`, deadline),
        };
      }
      if (job.sent)
        return { ok: false, pending: true, task, retry_after_seconds: 2, message: RUNNING };
      return await this.unreachable(task, "broker connection timed out", deadline);
    } finally {
      job.callers--;
    }
  }

  /**
   * A picture of a task's tab, as a file for the Slack thread of the request (`shareReplyFile`).
   * The picture is taken once per key, however often the agent calls while the box is paused: the
   * same action is collected until it answers, for three minutes at most. It never reaches the
   * agent, which only learns whether it was posted.
   */
  screenshotFile(
    input: { tab_id?: string; caption: string },
    scope: BrowserScope,
    stillWanted: () => boolean = () => true,
  ): {
    key: string;
    read: () => Promise<{ filename: string; bytes: Buffer<ArrayBuffer>; comment: string }>;
  } {
    const caption = input.caption.trim();
    if (!caption) throw new Error("Pass a caption that says what the screenshot shows.");
    if (caption.length > 500) throw new Error("Pass a caption of at most 500 characters.");
    const task = browserTaskKey(scope);
    const action: BrowserAction = { action: "screenshot", tab_id: input.tab_id };
    return {
      key: `grok-box-screenshot:${task}:${input.tab_id ?? ""}:${caption}`,
      read: async () => {
        const started = Date.now();
        let result: Record<string, unknown>;
        for (;;) {
          if (!stillWanted()) throw new Error("The Slack request ended. No screenshot was posted.");
          result = await this.act(action, scope, true);
          if (!result.pending) break;
          if (Date.now() - started > SCREENSHOT_PATIENCE_MS)
            throw new Error("The Grok box did not answer for 3 minutes. No screenshot was posted.");
          await delay(1_000);
        }
        if (result.ok !== true)
          throw new Error(
            typeof result.error === "string" ? result.error : "The screenshot failed.",
          );
        // The tabs may be gone, or the page back where it was a few seconds earlier: the agent
        // must hear it, and this picture may not show what the caption says.
        if (typeof result.notice === "string")
          throw new Error(
            `${result.notice} No screenshot was posted: take it again once the page is right.`,
          );
        const image = typeof result.image === "string" ? result.image : "";
        const bytes = Buffer.from(image, "base64");
        if (!bytes.length) throw new Error("The Grok box sent no picture.");
        const host =
          URL.parse(typeof result.url === "string" ? result.url : "")?.hostname || "page";
        const stamp = new Date().toISOString().slice(11, 19).replaceAll(":", "");
        // A page names its own title: as plain text, it can neither mention nor link anyone.
        const title =
          typeof result.title === "string"
            ? slackText(
                result.title
                  .replace(/[_*~`]/g, "")
                  .trim()
                  .slice(0, 150),
              )
            : "";
        return {
          filename: `browser-${host}-${stamp}.jpg`,
          bytes,
          comment: `${slackText(caption)}\n_${title ? `${title} · ` : ""}${host}_`,
        };
      },
    };
  }

  private async openSession(
    task: string,
    reconnect: boolean,
    deadline: AbortSignal,
  ): Promise<SessionResult> {
    const unavailable = this.unavailable();
    if (unavailable) return unavailable;
    // Begin waking the sandbox while the tailnet connection is being established.
    this.inUse();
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
        ...grokBoxBrowser.sessionInfo(
          task,
          this.config.grokBoxLocalPort,
          ws,
          data.seeded ?? 0,
          this.config.grokBoxAgentHost,
        ),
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
            retry_after_seconds: 2,
            message:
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
