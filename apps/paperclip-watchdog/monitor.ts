/**
 * The rules of the outside monitor: what to tell Leon when the Paperclip host stops reporting.
 *
 * The watchdog on the host reports here once a minute (`beat`). The Worker checks every two
 * minutes (`tick`), and asks Paperclip's public address at the same time. Both take the state and
 * the time and return the new state and the messages to send, with no side effects.
 */

/** The host reports once a minute. This long without a report is silence. */
export const SILENT_AFTER_MS = 6 * 60_000;
/** A problem that lasts is repeated once a day. */
export const REMIND_AFTER_MS = 24 * 60 * 60_000;
/** Checks are two minutes apart, so this many failures in a row is about five minutes. */
export const PROBE_FAILURES_TO_REPORT = 3;
/** A host whose last report is this recent is reporting. Between this and silence, wait and see. */
export const REPORTING_WITHIN_MS = 3 * 60_000;
/** The host reports once a minute. What it holds or fails at is told while its last report is this recent. */
export const HEARD_WITHIN_MS = 2 * 60_000;
/** Checks are two minutes apart. This long without one, the monitor itself has stopped. */
export const CHECKS_STOPPED_AFTER_MS = 15 * 60_000;
/** A paused watchdog repairs and reports nothing. Left paused this long, it was forgotten. */
export const PAUSED_REPORT_AFTER_MS = 2 * 60 * 60_000;
/** The host's watchdog tries its unsent messages again at every check. Unsent this long, Leon is told here. */
export const MUTE_REPORT_AFTER_MS = 10 * 60_000;
/** The host tells Leon of a failed check itself, when it can. This many failed in a row are told here. */
export const FAILING_CHECKS_TO_REPORT = 5;
/** The checks are a minute apart. Reports for this long after the last one that failed, and it is over. */
export const FAILING_OVER_AFTER_MS = 3 * 60_000;
/** The services Paperclip relies on are asked this often, and reported after this many failures in a row. */
export const SERVICES_EVERY_MS = 4 * 60_000;
export const SERVICE_FAILURES_TO_REPORT = 3;
/** A set of backup files is kept this long, and the newest few are kept whatever their age. */
export const BACKUPS_KEPT_MS = 14 * 24 * 60 * 60_000;
export const BACKUPS_ALWAYS_KEPT = 3;
/** A set that was never completed is removed after this long. */
export const UNFINISHED_BACKUP_KEPT_MS = 2 * 24 * 60 * 60_000;
/** The most all sets together may hold. The oldest go first, down to the newest two. */
export const BACKUPS_MAX_BYTES = 2 * 1024 ** 3;
/** The host sends a set a day. This long without one, Leon is told. */
export const BACKUP_LATE_AFTER_MS = 36 * 60 * 60_000;

/** One answer from Paperclip's public address. */
export interface Probe {
  ok: boolean;
  /** Why not, for Leon: "HTTP 502", "no answer in 15 s". */
  detail: string;
}

/** What the host's watchdog says in a report. */
export interface Report {
  /** The problems it sees now, by key. It reports them to Leon itself. */
  problems: string[];
  /** Whether it is paused (/etc/paperclip-watchdog/paused on the host). */
  paused: boolean;
  /** How many messages for Leon its last check could not hand to Slack. Null when it does not say. */
  unsent: number | null;
  /** Why its check could not finish, when it could not. Such a report says nothing else. */
  failed: string;
}

/** What a service's health check answered. */
export interface ServiceProbe {
  /** The service's name, as Leon knows it. */
  name: string;
  /** What stops working without it, as a sentence. Empty when `detail` says it already. */
  effect: string;
  ok: boolean;
  /** Why not: "HTTP 503", "no answer in 10 s". */
  detail: string;
  /** Counts the health check reports that should never rise, such as jobs that failed for good. */
  counts: { key: string; label: string; value: number }[];
}

/** A rule about a health check's answer: what is wrong with it, for Leon, or "" when nothing is. */
export type Judge = (body: Record<string, unknown>, now: number) => string;

export interface ServiceState {
  failures: number;
  since: number | null;
  detail: string;
  reportedAt: number | null;
  counts: Record<string, number>;
}

/** One set of backup files in the offsite store. */
export interface BackupSet {
  /** Its name, which is when the host made it: "2026-12-07T0920Z". */
  id: string;
  bytes: number;
  /** Whether the host finished it. */
  complete: boolean;
}

export interface MonitorState {
  /** When the first report arrived. Nothing is said before it. */
  armedAt: number | null;
  lastBeatAt: number | null;
  lastBeat: Report | null;
  lastTickAt: number | null;
  /** Set while a silence lasts: its start, its last message, and whether the address failed too. */
  silence: { since: number; reportedAt: number; unreachable: boolean } | null;
  probe: { failures: number; since: number | null; detail: string; reportedAt: number | null };
  paused: { since: number; reportedAt: number | null } | null;
  /** Set while the host's watchdog holds messages Slack does not take from it, and how many. */
  mute: { since: number; reportedAt: number | null; unsent: number } | null;
  /** Set while the host's check fails: since when, the last failure and what it said. */
  failing: {
    since: number;
    lastAt: number;
    /** The checks that have failed in a row. */
    count: number;
    reportedAt: number | null;
    detail: string;
  } | null;
  /** The services Paperclip relies on, by name, and when they were last asked. */
  services: Record<string, ServiceState>;
  servicesCheckedAt: number | null;
  /** The newest finished set of backup files. */
  backup: { id: string; at: number; bytes: number } | null;
  /** When sets were first expected, and the last message about their absence. */
  backupsExpectedSince: number | null;
  backupLateReportedAt: number | null;
  /** Messages Slack has not taken yet, oldest first. */
  outbox: string[];
  slackError: string | null;
}

export interface Outcome {
  state: MonitorState;
  messages: string[];
}

export const emptyState = (): MonitorState => ({
  armedAt: null,
  lastBeatAt: null,
  lastBeat: null,
  lastTickAt: null,
  silence: null,
  probe: { failures: 0, since: null, detail: "", reportedAt: null },
  paused: null,
  mute: null,
  failing: null,
  services: {},
  servicesCheckedAt: null,
  backup: null,
  backupsExpectedSince: null,
  backupLateReportedAt: null,
  outbox: [],
  slackError: null,
});

/** Whether the monitor still checks. The host's watchdog is told, and reports a monitor that stopped. */
export const checking = (state: MonitorState, now: number): boolean =>
  now - (state.lastTickAt ?? state.armedAt ?? now) < CHECKS_STOPPED_AFTER_MS;

/** "7 min", "5 h", "3 days". */
export function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

/** A time Slack shows in the reader's own time zone. */
const at = (ms: number): string =>
  `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} at {time}|${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC>`;

const copy = (state: MonitorState): MonitorState => structuredClone(state);

/**
 * The field must say exactly this, such as a session that is "ok". A field that is gone fails too:
 * a health check that stopped saying it proves nothing about it.
 */
export const says =
  (field: string, value: string, what: string): Judge =>
  (body) => {
    const said = body[field];
    if (said === value) return "";
    return said === undefined || said === null
      ? `its health check no longer reports ${what}`
      : `its health check says ${what} is ${JSON.stringify(said).slice(0, 80)}`;
  };

/** The field may be absent, but must not say this. For a field an older deploy does not have yet. */
export const neverSays =
  (field: string, value: string, why: string): Judge =>
  (body) =>
    body[field] === value ? why : "";

/** The field holds a time in milliseconds, and it must be this recent: the service's last piece of work. */
export const recent =
  (field: string, withinMs: number, what: string): Judge =>
  (body, now) => {
    const time = body[field];
    if (typeof time !== "number" || !Number.isFinite(time))
      return `its health check does not say when ${what}`;
    return now - time <= withinMs ? "" : `${what} ${span(now - time)} ago`;
  };

/**
 * The field holds a time in milliseconds that must stay this far ahead, such as a subscription the
 * service renews. `when` says which answers the rule is for.
 */
export const ahead =
  (
    field: string,
    byMs: number,
    what: string,
    when: (body: Record<string, unknown>) => boolean = () => true,
  ): Judge =>
  (body, now) => {
    if (!when(body)) return "";
    const time = body[field];
    if (typeof time !== "number" || !Number.isFinite(time))
      return `its health check does not say when ${what} runs out`;
    if (time - now >= byMs) return "";
    return time <= now
      ? `${what} ran out ${span(now - time)} ago`
      : `${what} runs out in ${span(time - now)} and is not being renewed`;
  };

/**
 * The field counts something by the length of a list the service keeps this short, so it can go no
 * higher: at the limit, one more is no longer seen. `when` says which answers count that way.
 */
export const belowLimit =
  (
    field: string,
    limit: number,
    what: string,
    when: (body: Record<string, unknown>) => boolean = () => true,
  ): Judge =>
  (body) => {
    const count = body[field];
    return when(body) && typeof count === "number" && count >= limit
      ? `it counts ${count} ${what}, and the build that runs cannot count past ${limit}: the next one will not be reported`
      : "";
  };

/** Every rule must pass. The first that does not is the reason given. */
export const every =
  (...judges: Judge[]): Judge =>
  (body, now) => {
    for (const judge of judges) {
      const wrong = judge(body, now);
      if (wrong) return wrong;
    }
    return "";
  };

/**
 * Reads a health check's answer: whether it passes, why not, and the counts it reports. It passes
 * when it says neither `ok` nor `up` is false, its service's own rule holds, and every count the
 * monitor watches is there.
 */
export function judged(
  body: Record<string, unknown> | null,
  rules: { judge?: Judge; partial?: Judge; counts?: Record<string, string> },
  now: number,
): Pick<ServiceProbe, "ok" | "detail" | "counts"> & { partial: boolean } {
  if (!body || body.ok === false || body.up === false)
    return { ok: false, detail: "its health check does not say ok", counts: [], partial: false };
  const counts: ServiceProbe["counts"] = [];
  let missing = "";
  for (const [key, label] of Object.entries(rules.counts ?? {})) {
    const value = body[key];
    if (typeof value === "number" && Number.isFinite(value)) counts.push({ key, label, value });
    else missing ||= `its health check no longer reports its ${label}`;
  }
  const wrong = rules.judge?.(body, now) || missing;
  // Wrong in part: the service still does its work, and the rule itself says what suffers.
  const part = wrong ? "" : (rules.partial?.(body, now) ?? "");
  return { ok: !wrong && !part, detail: wrong || part, counts, partial: part !== "" };
}

/** Reads a report as the host sent it. Anything unexpected in it is dropped. */
export function parseReport(text: string): Report {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const problems = Array.isArray(fields.problems)
    ? fields.problems
        .filter((key): key is string => typeof key === "string")
        .map((key) => key.slice(0, 80))
        .slice(0, 40)
    : [];
  const unsent =
    typeof fields.unsent === "number" && Number.isFinite(fields.unsent) && fields.unsent >= 0
      ? Math.min(Math.floor(fields.unsent), 99)
      : null;
  // It is quoted to Leon as code, so it is one line without backticks.
  const failed =
    typeof fields.failed === "string"
      ? fields.failed
          .replace(/[`\s]+/g, " ")
          .trim()
          .slice(0, 200)
      : "";
  return { problems, paused: fields.paused === true, unsent, failed };
}

/** The problems the host's watchdog last reported, as a sentence for a message about that watchdog. */
function seen(report: Report | null): string {
  if (!report) return "";
  if (report.problems.length === 0) return " It reports no problem on the server at the moment.";
  const keys = report.problems.slice(0, 12).map((key) => `\`${key.replaceAll("`", "")}\``);
  const more = report.problems.length > keys.length ? " and more" : "";
  return ` What it sees on the server now: ${keys.join(", ")}${more}.`;
}

/** A report arrived from the host's watchdog. */
export function beat(state: MonitorState, report: Report, now: number): Outcome {
  const next = copy(state);
  const messages: string[] = [];
  // After a silence, what Leon was not yet told of starts anew: the host may send what it held at
  // this very check, and a check that failed before the silence is not in a row with one after it.
  if (state.lastBeatAt !== null && now - state.lastBeatAt >= SILENT_AFTER_MS) {
    if (next.mute?.reportedAt === null) next.mute = null;
    if (next.failing?.reportedAt === null) next.failing = null;
  }
  next.lastBeatAt = now;
  // A check that failed knows neither the problems nor the pause, so what was known is kept.
  if (!report.failed) next.lastBeat = report;

  if (next.armedAt === null) {
    next.armedAt = now;
    messages.push(
      `:satellite_antenna: I now hear from the Paperclip server's watchdog once a minute. If it goes silent for ${span(SILENT_AFTER_MS)}, I'll tell you here.`,
    );
  }

  if (next.silence) {
    // Slack gives up on an event it could not deliver after about five minutes. The gateway then
    // reads the conversations' history when it reconnects (slack-catch-up.ts in the plugin).
    const lost = next.silence.unreachable
      ? " The agent reads back the Slack messages sent meanwhile: it answers those less than two hours old and lists the older ones for you."
      : "";
    messages.push(
      `:white_check_mark: The Paperclip server reports again, after ${span(now - next.silence.since)} of silence.${lost}`,
    );
    next.silence = null;
  }

  if (report.failed) {
    next.failing = {
      since: next.failing?.since ?? now,
      lastAt: now,
      count: (next.failing?.count ?? 0) + 1,
      reportedAt: next.failing?.reportedAt ?? null,
      detail: report.failed,
    };
    return { state: next, messages };
  }
  // The report before this one was no failed one either, so a check has finished between them.
  // Failures Leon was not told of are then not failures in a row, and are forgotten.
  if (next.failing?.reportedAt === null && state.lastBeatAt !== next.failing.lastAt)
    next.failing = null;

  if (report.paused) {
    next.paused ??= { since: now, reportedAt: null };
  } else {
    if (next.paused?.reportedAt != null)
      messages.push(":white_check_mark: The Paperclip watchdog is no longer paused.");
    next.paused = null;
  }

  if (report.unsent !== null && report.unsent > 0) {
    next.mute = {
      since: next.mute?.since ?? now,
      reportedAt: next.mute?.reportedAt ?? null,
      unsent: report.unsent,
    };
  } else if (report.unsent === 0) {
    if (next.mute?.reportedAt != null)
      messages.push(
        `:white_check_mark: The Paperclip server's watchdog can write to you in Slack again, after ${span(now - next.mute.since)}. It has sent what it held.`,
      );
    next.mute = null;
  }
  return { state: next, messages };
}

/** A check: `probe` is what Paperclip's public address answered, or null when it was not asked. */
export function tick(state: MonitorState, probe: Probe | null, now: number): Outcome {
  const next = copy(state);
  const messages: string[] = [];
  next.lastTickAt = now;

  if (probe?.ok) {
    if (next.probe.reportedAt !== null && next.probe.since !== null)
      messages.push(
        `:white_check_mark: Paperclip's web address answers again, after ${span(now - next.probe.since)}.`,
      );
    next.probe = { failures: 0, since: null, detail: "", reportedAt: null };
  } else if (probe) {
    next.probe.failures += 1;
    next.probe.since ??= now;
    next.probe.detail = probe.detail;
  } else {
    // No address to ask (PAPERCLIP_WATCHDOG_PROBE_URL is empty since NanoClaw): what an earlier one
    // answered is forgotten, or its reminder would come every day.
    next.probe = { failures: 0, since: null, detail: "", reportedAt: null };
  }

  // Until the host's watchdog has reported once, there is nothing to compare with.
  if (next.armedAt === null || next.lastBeatAt === null) return { state: next, messages };

  const addressDown = next.probe.failures > 0;
  const address = !probe
    ? ""
    : addressDown
      ? ` Paperclip's web address does not answer either (${next.probe.detail}).`
      : " Paperclip's web address still answers.";

  if (now - next.lastBeatAt >= SILENT_AFTER_MS) {
    if (!next.silence) {
      next.silence = { since: next.lastBeatAt, reportedAt: now, unreachable: addressDown };
      const quiet = `Its watchdog last reported ${at(next.lastBeatAt)}, ${span(now - next.lastBeatAt)} ago.`;
      messages.push(
        addressDown || !probe
          ? `:rotating_light: The Paperclip server has gone silent. ${quiet}${address} The server is probably down or offline, and the agent cannot answer in Slack until it is back. Look at the \`nanosilicon\` VM on exe.dev (\`ssh nanosilicon.exe.xyz\`).`
          : `:rotating_light: The Paperclip server's watchdog has gone silent. ${quiet}${address} So the server is up, but nothing checks or repairs it now. Its reports come from NanoClaw's host module: on the server (\`ssh nanosilicon.exe.xyz\`), run \`systemctl --user status nanoclaw-v2-37e6d0ec\` and \`curl -s 127.0.0.1:3000/webhook/leon-status\`.`,
      );
    } else {
      if (addressDown) next.silence.unreachable = true;
      if (now - next.silence.reportedAt >= REMIND_AFTER_MS) {
        next.silence.reportedAt = now;
        messages.push(
          `:rotating_light: The Paperclip server is still silent: no report since ${at(next.silence.since)} (${span(now - next.silence.since)}).${address}`,
        );
      }
    }
    // While the host is silent, its address and its pause are part of that message.
    return { state: next, messages };
  }

  // A dead address on a host that has just stopped reporting is the start of a silence, not this.
  const reporting = now - next.lastBeatAt < REPORTING_WITHIN_MS;
  if (reporting && next.probe.failures >= PROBE_FAILURES_TO_REPORT && next.probe.since !== null) {
    const lasted = span(now - next.probe.since);
    if (next.probe.reportedAt === null) {
      next.probe.reportedAt = now;
      messages.push(
        `:warning: Paperclip's web address has not answered from outside for ${lasted} (${next.probe.detail}), though the server still reports in. The dashboard will not open. Slack does not go through this address, so the agent may still answer there.`,
      );
    } else if (now - next.probe.reportedAt >= REMIND_AFTER_MS) {
      next.probe.reportedAt = now;
      messages.push(
        `:warning: Paperclip's web address still does not answer from outside (${next.probe.detail}), ${lasted} now.`,
      );
    }
  }

  if (next.paused) {
    const due =
      next.paused.reportedAt === null
        ? now - next.paused.since >= PAUSED_REPORT_AFTER_MS
        : now - next.paused.reportedAt >= REMIND_AFTER_MS;
    if (due) {
      next.paused.reportedAt = now;
      messages.push(
        `:warning: The Paperclip watchdog has been paused for ${span(now - next.paused.since)}. It repairs and reports nothing meanwhile. When the work on the server is done, remove \`~/leon/data/paused\` there.`,
      );
    }
  }

  // What follows is said of a host heard from just now. One that has missed a report is waited
  // for: it may be the start of a silence, and what it last said is then no news of this minute.
  const heard = now - next.lastBeatAt < HEARD_WITHIN_MS;
  if (heard && next.mute) {
    const due =
      next.mute.reportedAt === null
        ? now - next.mute.since >= MUTE_REPORT_AFTER_MS
        : now - next.mute.reportedAt >= REMIND_AFTER_MS;
    if (due) {
      next.mute.reportedAt = now;
      const held =
        next.mute.unsent === 1 ? "a message for you" : `${next.mute.unsent} messages for you`;
      // What it does meanwhile, as far as it has said.
      const works = next.failing
        ? "Its check fails as well, so it repairs nothing either."
        : next.paused
          ? "It is paused as well, so it repairs nothing either."
          : "It still checks and repairs, but what it finds does not reach you.";
      messages.push(
        `:warning: The Paperclip server's watchdog has held ${held} for ${span(now - next.mute.since)}, because Slack does not take them from it. ${works}${seen(next.lastBeat)} It writes as the Paperclip bot, and as Muse's bot when that fails, so look at their tokens first. On the server, \`journalctl --user -u nanoclaw-v2-37e6d0ec -n 40\` shows what it could not say.`,
      );
    }
  }

  if (heard && next.failing) {
    // Over when the checks have reported for this long since the last one that failed. Until
    // then it is told only while a check has failed that lately: this check may come late.
    const over = next.lastBeatAt - next.failing.lastAt >= FAILING_OVER_AFTER_MS;
    const due =
      now - next.failing.lastAt < FAILING_OVER_AFTER_MS &&
      (next.failing.reportedAt === null
        ? (next.failing.count ?? 0) >= FAILING_CHECKS_TO_REPORT
        : now - next.failing.reportedAt >= REMIND_AFTER_MS);
    if (over) {
      if (next.failing.reportedAt !== null)
        messages.push(
          `:white_check_mark: The Paperclip watchdog's check runs again, after failing for ${span(next.failing.lastAt - next.failing.since)}.`,
        );
      next.failing = null;
    } else if (due) {
      next.failing.reportedAt = now;
      messages.push(
        `:x: The Paperclip watchdog's check has kept failing for ${span(now - next.failing.since)} (\`${next.failing.detail}\`). It repairs nothing and reports nothing on the server until that is mended. On the server, \`journalctl --user -u nanoclaw-v2-37e6d0ec -n 40\` shows where it fails.`,
      );
    }
  }

  // The host is up and reporting, so a set of backup files should have come.
  next.backupsExpectedSince ??= now;
  const lastBackup = next.backup?.at ?? next.backupsExpectedSince;
  if (
    now - lastBackup >= BACKUP_LATE_AFTER_MS &&
    (next.backupLateReportedAt === null || now - next.backupLateReportedAt >= REMIND_AFTER_MS)
  ) {
    const last = next.backup ? `the last one came ${at(next.backup.at)}` : "none has ever come";
    messages.push(
      `:warning: No backup of Paperclip has reached the offsite store for ${span(now - lastBackup)} (${last}). If the server were lost now, everything since would be lost with it. On the server, \`curl -s 127.0.0.1:3000/webhook/leon-status\` shows how the last backup went, and \`curl -X POST 127.0.0.1:3000/webhook/leon-backup\` sends one now.`,
    );
    next.backupLateReportedAt = now;
  }
  return { state: next, messages };
}

/** A check of the services Paperclip relies on. A service no longer in the list is forgotten. */
export function services(state: MonitorState, probes: ServiceProbe[], now: number): Outcome {
  const next = copy(state);
  const messages: string[] = [];
  const known = next.services;
  next.services = {};
  next.servicesCheckedAt = now;

  for (const probe of probes) {
    const effect = probe.effect ? ` ${probe.effect}` : "";
    const entry: ServiceState = known[probe.name] ?? {
      failures: 0,
      since: null,
      detail: "",
      reportedAt: null,
      counts: {},
    };
    if (probe.ok) {
      if (entry.reportedAt !== null && entry.since !== null)
        messages.push(
          `:white_check_mark: ${probe.name} passes its health check again, after ${span(now - entry.since)}.`,
        );
      // A count the answer left out keeps its last value, so a rise is still seen when it is back.
      const counts: Record<string, number> = { ...entry.counts };
      for (const count of probe.counts) {
        const before = entry.counts[count.key];
        counts[count.key] = count.value;
        if (before !== undefined && count.value > before)
          messages.push(
            `:warning: ${probe.name} reports ${count.value - before} more ${count.label} (${count.value} in all).${effect}`,
          );
      }
      next.services[probe.name] = {
        failures: 0,
        since: null,
        detail: "",
        reportedAt: null,
        counts,
      };
      continue;
    }
    entry.failures += 1;
    entry.since ??= now;
    entry.detail = probe.detail;
    if (entry.failures >= SERVICE_FAILURES_TO_REPORT) {
      if (entry.reportedAt === null) {
        entry.reportedAt = now;
        messages.push(
          `:warning: ${probe.name} has not passed its health check for ${span(now - entry.since)} (${probe.detail}).${effect}`,
        );
      } else if (now - entry.reportedAt >= REMIND_AFTER_MS) {
        entry.reportedAt = now;
        messages.push(
          `:warning: ${probe.name} still does not pass its health check (${probe.detail}), ${span(now - entry.since)} now.${effect}`,
        );
      }
    }
    next.services[probe.name] = entry;
  }
  return { state: next, messages };
}

/** When a set of backup files was made, from its name. Null when the name is not one. */
export function backupSetTime(id: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})Z$/.exec(id);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const time = Date.UTC(year, month - 1, day, hour, minute);
  return Number.isNaN(time) ? null : time;
}

/** Which sets of backup files to remove from the offsite store, given all of them. */
export function backupsToRemove(sets: BackupSet[], now: number): string[] {
  const dated = sets
    .map((set) => ({ ...set, at: backupSetTime(set.id) }))
    .filter((set): set is BackupSet & { at: number } => set.at !== null)
    .sort((a, b) => b.at - a.at);
  const remove = new Set<string>();
  const finished = dated.filter((set) => set.complete);
  for (const set of dated) {
    if (!set.complete && now - set.at >= UNFINISHED_BACKUP_KEPT_MS) remove.add(set.id);
  }
  finished.forEach((set, index) => {
    if (index >= BACKUPS_ALWAYS_KEPT && now - set.at >= BACKUPS_KEPT_MS) remove.add(set.id);
  });
  const kept = dated.filter((set) => !remove.has(set.id));
  let bytes = kept.reduce((sum, set) => sum + set.bytes, 0);
  const keptFinished = kept.filter((set) => set.complete);
  for (let index = keptFinished.length - 1; index >= 2 && bytes > BACKUPS_MAX_BYTES; index--) {
    const set = keptFinished[index];
    if (!set) continue;
    remove.add(set.id);
    bytes -= set.bytes;
  }
  return [...remove].sort();
}

/** The host finished a set of backup files. */
export function backedUp(state: MonitorState, id: string, bytes: number, now: number): Outcome {
  const next = copy(state);
  const messages: string[] = [];
  if (next.backupLateReportedAt !== null)
    messages.push(":white_check_mark: Backups of Paperclip reach the offsite store again.");
  next.backupLateReportedAt = null;
  next.backup = { id, at: now, bytes };
  return { state: next, messages };
}
