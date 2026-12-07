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
/** Checks are two minutes apart. This long without one, the monitor itself has stopped. */
export const CHECKS_STOPPED_AFTER_MS = 15 * 60_000;
/** A paused watchdog repairs and reports nothing. Left paused this long, it was forgotten. */
export const PAUSED_REPORT_AFTER_MS = 2 * 60 * 60_000;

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
  return { problems, paused: fields.paused === true };
}

/** A report arrived from the host's watchdog. */
export function beat(state: MonitorState, report: Report, now: number): Outcome {
  const next = copy(state);
  const messages: string[] = [];
  next.lastBeatAt = now;
  next.lastBeat = report;

  if (next.armedAt === null) {
    next.armedAt = now;
    messages.push(
      `:satellite_antenna: I now hear from the Paperclip server's watchdog once a minute. If it goes silent for ${span(SILENT_AFTER_MS)}, I'll tell you here.`,
    );
  }

  if (next.silence) {
    // Slack gives up on an event it could not deliver after about five minutes.
    const lost = next.silence.unreachable
      ? " Slack messages sent to the agent meanwhile may not have reached it; resend them."
      : "";
    messages.push(
      `:white_check_mark: The Paperclip server reports again, after ${span(now - next.silence.since)} of silence.${lost}`,
    );
    next.silence = null;
  }

  if (report.paused) {
    next.paused ??= { since: now, reportedAt: null };
  } else {
    if (next.paused?.reportedAt != null)
      messages.push(":white_check_mark: The Paperclip watchdog is no longer paused.");
    next.paused = null;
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
          ? `:rotating_light: The Paperclip server has gone silent. ${quiet}${address} The server is probably down or offline, and the agent cannot answer in Slack until it is back. Look at the VPS in Hostinger.`
          : `:rotating_light: The Paperclip server's watchdog has gone silent. ${quiet}${address} So the server is up, but nothing checks or repairs it now. On the server, run \`systemctl status paperclip-watchdog.timer\` and \`journalctl -u paperclip-watchdog -n 20\`.`,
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
        `:warning: The Paperclip watchdog has been paused for ${span(now - next.paused.since)}. It repairs and reports nothing meanwhile. When the work on the server is done, remove \`/etc/paperclip-watchdog/paused\` there.`,
      );
    }
  }
  return { state: next, messages };
}
