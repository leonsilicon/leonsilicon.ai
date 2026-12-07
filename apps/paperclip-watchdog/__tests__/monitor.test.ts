import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ahead,
  backedUp,
  BACKUP_LATE_AFTER_MS,
  BACKUPS_MAX_BYTES,
  backupSetTime,
  backupsToRemove,
  beat,
  emptyState,
  every,
  judged,
  neverSays,
  parseReport,
  PAUSED_REPORT_AFTER_MS,
  recent,
  REMIND_AFTER_MS,
  says,
  services,
  span,
  tick,
  type MonitorState,
  type Probe,
  type ServiceProbe,
} from "#monitor";

const MINUTE = 60_000;
const START = 1_796_660_000_000;
const UP: Probe = { ok: true, detail: "" };
const DOWN: Probe = { ok: false, detail: "no answer in 15 s" };
const FINE = { problems: [], paused: false };

/** The host reports every minute while `reports(minute)` says so, and the Worker checks every two. */
function run(
  minutes: number,
  options: {
    reports?: (minute: number) => boolean;
    probe?: (minute: number) => Probe | null;
    paused?: (minute: number) => boolean;
    state?: MonitorState;
    start?: number;
  } = {},
) {
  let state = options.state ?? emptyState();
  const said: { minute: number; text: string }[] = [];
  const start = options.start ?? START;
  for (let minute = 0; minute < minutes; minute++) {
    const now = start + minute * MINUTE;
    const steps = [];
    if (options.reports?.(minute) ?? true)
      steps.push(beat(state, { ...FINE, paused: options.paused?.(minute) ?? false }, now));
    for (const step of steps) {
      state = step.state;
      said.push(...step.messages.map((text) => ({ minute, text })));
    }
    if (minute % 2 === 0) {
      const step = tick(state, options.probe ? options.probe(minute) : UP, now + 30_000);
      state = step.state;
      said.push(...step.messages.map((text) => ({ minute, text })));
    }
  }
  return { state, said };
}

test("the first report says the monitor is listening, and a reporting host needs nothing more", () => {
  const { said, state } = run(120);
  assert.equal(said.length, 1);
  assert.equal(said[0]?.minute, 0);
  assert.match(said[0]?.text ?? "", /I now hear from the Paperclip server's watchdog/);
  assert.match(said[0]?.text ?? "", /silent for 6 min/);
  assert.equal(state.silence, null);
});

test("nothing is said before the host has ever reported", () => {
  const { said, state } = run(60, { reports: () => false, probe: () => DOWN });
  assert.deepEqual(said, []);
  assert.equal(state.armedAt, null);
});

test("a host that stops reporting and whose address is dead is reported once, then daily", () => {
  const { said } = run(26 * 60, {
    reports: (minute) => minute < 10,
    probe: (m) => (m < 10 ? UP : DOWN),
  });
  const alerts = said.slice(1);
  // The last report came in minute 9. Six minutes of silence have passed at the check of minute 16.
  assert.deepEqual(
    alerts.map(({ minute }) => minute),
    [16, 16 + 24 * 60],
  );
  assert.match(alerts[0]?.text ?? "", /^:rotating_light: The Paperclip server has gone silent\./);
  assert.match(alerts[0]?.text ?? "", /web address does not answer either \(no answer in 15 s\)/);
  assert.match(alerts[0]?.text ?? "", /Look at the VPS in Hostinger/);
  assert.match(
    alerts[0]?.text ?? "",
    /<!date\^\d+\^\{date_short_pretty\} at \{time\}\|2026-\d\d-\d\d \d\d:\d\d UTC>, 8 min ago/,
  );
  assert.match(
    alerts[1]?.text ?? "",
    /still silent: no report since .* \(24 h\)\. Paperclip's web address does not answer either/,
  );
});

test("the return of a dead host says how long it was gone and what happens to the messages sent meanwhile", () => {
  const { said, state } = run(60, {
    reports: (minute) => minute < 10 || minute >= 40,
    probe: (minute) => (minute < 10 || minute >= 40 ? UP : DOWN),
  });
  assert.deepEqual(
    said.map(({ minute }) => minute),
    [0, 16, 40],
  );
  assert.match(
    said[2]?.text ?? "",
    /^:white_check_mark: The Paperclip server reports again, after 31 min of silence\./,
  );
  assert.match(
    said[2]?.text ?? "",
    /answers those less than two hours old and lists the older ones for you\.$/,
  );
  assert.equal(state.silence, null);
  assert.equal(state.probe.failures, 0);
});

test("a watchdog that stops on a living host is told apart from a dead host", () => {
  const { said } = run(40, { reports: (minute) => minute < 10 || minute >= 30 });
  assert.match(
    said[1]?.text ?? "",
    /^:rotating_light: The Paperclip server's watchdog has gone silent\./,
  );
  assert.match(said[1]?.text ?? "", /web address still answers\. So the server is up/);
  assert.match(said[1]?.text ?? "", /systemctl status paperclip-watchdog\.timer/);
  // Slack was never cut off, so nothing has to be sent again.
  assert.match(said[2]?.text ?? "", /reports again, after 21 min of silence\.$/);
});

test("a silence under six minutes, such as a reboot, is not reported", () => {
  const { said } = run(60, {
    reports: (minute) => minute < 10 || minute >= 15,
    probe: (m) => (m >= 10 && m < 15 ? DOWN : UP),
  });
  assert.equal(said.length, 1);
});

test("a dead web address on a reporting host is reported after three checks, and its return too", () => {
  const { said } = run(60, {
    probe: (minute) => (minute >= 10 && minute < 30 ? { ok: false, detail: "HTTP 502" } : UP),
  });
  assert.deepEqual(
    said.map(({ minute }) => minute),
    [0, 14, 30],
  );
  assert.match(
    said[1]?.text ?? "",
    /^:warning: Paperclip's web address has not answered from outside for 4 min \(HTTP 502\), though the server still reports in\./,
  );
  assert.match(
    said[2]?.text ?? "",
    /^:white_check_mark: Paperclip's web address answers again, after 20 min\./,
  );
});

test("one or two failed answers from the address are not reported", () => {
  const { said } = run(60, { probe: (minute) => (minute === 10 || minute === 12 ? DOWN : UP) });
  assert.equal(said.length, 1);
});

test("a check that could not ask the address still reports silence", () => {
  const { said } = run(30, { reports: (minute) => minute < 4, probe: () => null });
  assert.match(
    said[1]?.text ?? "",
    /^:rotating_light: The Paperclip server has gone silent\. Its watchdog last reported .* ago\. The server is probably down/,
  );
});

test("a watchdog left paused is reported after two hours, daily after that, and when it resumes", () => {
  const { said, state } = run(27 * 60, { paused: (minute) => minute >= 5 });
  const paused = said.slice(1);
  assert.deepEqual(
    paused.map(({ minute }) => minute),
    [126, 126 + 24 * 60],
  );
  assert.match(
    paused[0]?.text ?? "",
    /^:warning: The Paperclip watchdog has been paused for 2 h\./,
  );
  assert.match(paused[0]?.text ?? "", /remove `\/etc\/paperclip-watchdog\/paused`/);

  const resumed = beat(state, FINE, START + 28 * 60 * MINUTE);
  assert.deepEqual(resumed.messages, [
    ":white_check_mark: The Paperclip watchdog is no longer paused.",
  ]);
  assert.equal(resumed.state.paused, null);
});

test("a short pause is never mentioned", () => {
  const { said } = run(4 * 60, { paused: (minute) => minute >= 5 && minute < 60 });
  assert.equal(said.length, 1);
  assert.ok(PAUSED_REPORT_AFTER_MS > 60 * MINUTE);
});

test("the rules do not change the state they are given", () => {
  const state = run(4).state;
  const before = structuredClone(state);
  beat(state, { problems: ["disk"], paused: true }, START + 10 * MINUTE);
  tick(state, DOWN, START + REMIND_AFTER_MS);
  assert.deepEqual(state, before);
});

test("a report is read leniently and kept small", () => {
  assert.deepEqual(parseReport('{"problems":["disk","unit:beeperd",7],"paused":true,"extra":1}'), {
    problems: ["disk", "unit:beeperd"],
    paused: true,
  });
  assert.deepEqual(parseReport("not json"), { problems: [], paused: false });
  assert.deepEqual(parseReport("[]"), { problems: [], paused: false });
  assert.equal(
    parseReport(JSON.stringify({ problems: Array(100).fill("x".repeat(500)) })).problems.length,
    40,
  );
  assert.equal(
    parseReport(JSON.stringify({ problems: ["x".repeat(500)] })).problems[0]?.length,
    80,
  );
});

test("spans read as minutes, hours and days", () => {
  assert.equal(span(10_000), "1 min");
  assert.equal(span(89 * MINUTE), "89 min");
  assert.equal(span(90 * MINUTE), "2 h");
  assert.equal(span(47 * 60 * MINUTE), "47 h");
  assert.equal(span(72 * 60 * MINUTE), "3 days");
});

const service = (ok: boolean, counts: ServiceProbe["counts"] = []): ServiceProbe => ({
  name: "The Linear–Slack sync",
  effect: "It moves issue channels.",
  ok,
  detail: ok ? "" : "HTTP 503",
  counts,
});

/** One check of the services every four minutes. */
function check(probes: (round: number) => ServiceProbe[], rounds: number) {
  let state = emptyState();
  const said: { round: number; text: string }[] = [];
  for (let round = 0; round < rounds; round++) {
    const step = services(state, probes(round), START + round * 4 * MINUTE);
    state = step.state;
    said.push(...step.messages.map((text) => ({ round, text })));
  }
  return { state, said };
}

test("a service is reported after three failed health checks, daily while it lasts, and when it is back", () => {
  const { said, state } = check((round) => [service(round < 2 || round >= 400)], 402);
  assert.deepEqual(
    said.map(({ round }) => round),
    [4, 4 + 360, 400],
  );
  assert.equal(
    said[0]?.text,
    ":warning: The Linear–Slack sync has not passed its health check for 8 min (HTTP 503). It moves issue channels.",
  );
  assert.match(said[1]?.text ?? "", /still does not pass its health check \(HTTP 503\), 24 h now/);
  assert.match(
    said[2]?.text ?? "",
    /^:white_check_mark: The Linear–Slack sync passes its health check again, after 27 h\./,
  );
  assert.equal(state.services["The Linear–Slack sync"]?.failures, 0);
});

test("one or two failed health checks are not reported", () => {
  const { said } = check((round) => [service(round !== 3 && round !== 4)], 20);
  assert.deepEqual(said, []);
});

test("a count that rises is reported, and the count first seen is not", () => {
  const dead = (value: number) => [{ key: "dead", label: "jobs that failed for good", value }];
  const { said, state } = check(
    (round) => [service(true, dead(round < 3 ? 7 : round < 6 ? 9 : 2))],
    10,
  );
  assert.deepEqual(
    said.map(({ round }) => round),
    [3],
  );
  assert.equal(
    said[0]?.text,
    ":warning: The Linear–Slack sync reports 2 more jobs that failed for good (9 in all). It moves issue channels.",
  );
  assert.deepEqual(state.services["The Linear–Slack sync"]?.counts, { dead: 2 });
});

test("a count the answer left out keeps its last value, so a rise is seen when it is back", () => {
  const dead = (value: number) => [{ key: "dead", label: "jobs that failed for good", value }];
  const { said, state } = check(
    (round) => [service(true, round === 1 ? [] : dead(round === 0 ? 7 : 9))],
    3,
  );
  assert.deepEqual(
    said.map(({ round }) => round),
    [2],
  );
  assert.deepEqual(state.services["The Linear–Slack sync"]?.counts, { dead: 9 });
});

test("a field must say what it should, and one that is gone does not pass either", () => {
  const session = says("session", "ok", "its Slack session");
  assert.equal(session({ session: "ok" }, START), "");
  assert.equal(
    session({ session: "unknown" }, START),
    'its health check says its Slack session is "unknown"',
  );
  assert.equal(
    session({ up: true }, START),
    "its health check no longer reports its Slack session",
  );
  assert.equal(
    session({ session: null }, START),
    "its health check no longer reports its Slack session",
  );
  const long = session({ session: "x".repeat(500) }, START);
  assert.ok(long.length < 130, "a long value is cut");
});

test("a field an older deploy lacks passes until it says the one thing it must not", () => {
  const screener = neverSays("screener", "unavailable", "its screener cannot be reached");
  assert.equal(screener({}, START), "");
  assert.equal(screener({ screener: "ok" }, START), "");
  assert.equal(screener({ screener: "unavailable" }, START), "its screener cannot be reached");
});

test("a time of last work must be recent", () => {
  const read = recent("polled_at", 10 * MINUTE, "it last read Grok Bot");
  assert.equal(read({ polled_at: START - 9 * MINUTE }, START), "");
  assert.equal(read({ polled_at: START - 25 * MINUTE }, START), "it last read Grok Bot 25 min ago");
  assert.equal(
    read({ polled_at: null }, START),
    "its health check does not say when it last read Grok Bot",
  );
  assert.equal(read({}, START), "its health check does not say when it last read Grok Bot");
});

test("a time that must stay ahead is judged only for the answers it applies to", () => {
  const DAY = 24 * 60 * MINUTE;
  const watch = ahead("watchExpiresAt", 5 * DAY, "its Gmail watch", (body) => body.mode === "push");
  assert.equal(watch({ mode: "push", watchExpiresAt: START + 6 * DAY }, START), "");
  assert.equal(
    watch({ mode: "push", watchExpiresAt: START + 3 * DAY }, START),
    "its Gmail watch runs out in 3 days and is not being renewed",
  );
  assert.equal(
    watch({ mode: "push", watchExpiresAt: START - 2 * 60 * MINUTE }, START),
    "its Gmail watch ran out 2 h ago",
  );
  assert.equal(
    watch({ mode: "push", watchExpiresAt: null }, START),
    "its health check does not say when its Gmail watch runs out",
  );
  assert.equal(watch({ mode: "polling", watchExpiresAt: null }, START), "");
});

test("every rule must pass, and the first that does not is the reason", () => {
  const both = every(says("a", "ok", "a"), says("b", "ok", "b"));
  assert.equal(both({ a: "ok", b: "ok" }, START), "");
  assert.equal(both({ a: "ok", b: "no" }, START), 'its health check says b is "no"');
  assert.equal(both({ a: "no", b: "no" }, START), 'its health check says a is "no"');
});

test("an answer is judged by ok or up, then its own rule, then the counts it must report", () => {
  const rules = {
    judge: says("session", "ok", "its session"),
    counts: { dead: "jobs that failed for good" },
  };
  assert.deepEqual(judged({ ok: true, session: "ok", dead: 7 }, rules, START), {
    ok: true,
    detail: "",
    counts: [{ key: "dead", label: "jobs that failed for good", value: 7 }],
  });
  assert.equal(judged(null, rules, START).detail, "its health check does not say ok");
  assert.equal(judged({ ok: false, session: "ok", dead: 7 }, rules, START).ok, false);
  assert.equal(judged({ up: false }, {}, START).detail, "its health check does not say ok");
  assert.equal(
    judged({ ok: true, session: "unknown", dead: 7 }, rules, START).detail,
    'its health check says its session is "unknown"',
  );
  const blind = judged({ ok: true, session: "ok" }, rules, START);
  assert.equal(blind.ok, false);
  assert.equal(blind.detail, "its health check no longer reports its jobs that failed for good");
  assert.equal(judged({ ok: true, session: "ok", dead: "7" }, rules, START).ok, false);
  // A service with no rule of its own passes on ok alone.
  assert.deepEqual(judged({ ok: true }, {}, START), { ok: true, detail: "", counts: [] });
});

test("a service taken off the list is forgotten", () => {
  const { state } = check((round) => (round === 0 ? [service(false)] : []), 2);
  assert.deepEqual(state.services, {});
});

test("a backup set's name is the time it was made", () => {
  assert.equal(backupSetTime("2026-12-07T0920Z"), Date.UTC(2026, 11, 7, 9, 20));
  for (const name of ["", "2026-12-07", "2026-12-07T09:20Z", "../2026-12-07T0920Z", "latest"])
    assert.equal(backupSetTime(name), null);
});

test("backup sets are kept for two weeks, and the newest three whatever their age", () => {
  const now = Date.UTC(2026, 11, 31, 12);
  const set = (day: number, complete = true, bytes = 50_000_000) => ({
    id: `2026-12-${String(day).padStart(2, "0")}T0920Z`,
    bytes,
    complete,
  });
  const daily = Array.from({ length: 31 }, (_, index) => set(index + 1));
  assert.deepEqual(
    backupsToRemove(daily, now),
    daily.slice(0, 17).map(({ id }) => id),
  );
  // A host that stopped sending them keeps its last three.
  const old = [set(1), set(2), set(3), set(4)];
  assert.deepEqual(backupsToRemove(old, now), [set(1).id]);
  // A set never completed goes after two days, and a fresh one stays.
  assert.deepEqual(backupsToRemove([set(28, false), set(30, false), set(31)], now), [set(28).id]);
  assert.deepEqual(backupsToRemove([], now), []);
});

test("sets that together are too large lose the oldest, down to the newest two", () => {
  const now = Date.UTC(2026, 11, 31, 12);
  const big = Math.floor(BACKUPS_MAX_BYTES / 3);
  const sets = [27, 28, 29, 30, 31].map((day) => ({
    id: `2026-12-${day}T0920Z`,
    bytes: big,
    complete: true,
  }));
  assert.deepEqual(backupsToRemove(sets, now), ["2026-12-27T0920Z", "2026-12-28T0920Z"]);
  const huge = sets.map((set) => ({ ...set, bytes: BACKUPS_MAX_BYTES }));
  assert.deepEqual(backupsToRemove(huge, now), [
    "2026-12-27T0920Z",
    "2026-12-28T0920Z",
    "2026-12-29T0920Z",
  ]);
});

test("a reporting host whose backups stop coming is reported after a day and a half, then daily", () => {
  const first = run(61 * 60);
  // No set has ever come: 36 hours after the first check, then a day later.
  assert.deepEqual(
    first.said.slice(1).map(({ minute }) => minute),
    [36 * 60, 60 * 60],
  );
  assert.match(
    first.said[1]?.text ?? "",
    /^:warning: No backup of Paperclip has reached the offsite store for 36 h \(none has ever come\)\./,
  );
  assert.match(first.said[1]?.text ?? "", /journalctl -u paperclip-backup -n 30/);

  const arrived = backedUp(first.state, "2026-12-09T0920Z", 40_000_000, START + 61 * 60 * MINUTE);
  assert.deepEqual(arrived.messages, [
    ":white_check_mark: Backups of Paperclip reach the offsite store again.",
  ]);
  assert.equal(arrived.state.backup?.id, "2026-12-09T0920Z");

  // With a set every day, nothing is said.
  let state = emptyState();
  const said: string[] = [];
  for (let minute = 0; minute < 5 * 24 * 60; minute += 2) {
    const now = START + minute * MINUTE;
    for (const rule of [beat.bind(null, state, FINE), (at: number) => tick(state, UP, at)]) {
      const step = rule(now);
      state = step.state;
      said.push(...step.messages);
    }
    if (minute % (24 * 60) === 0) state = backedUp(state, "2026-12-07T0920Z", 1, now).state;
  }
  assert.deepEqual(
    said.filter((text) => text.includes("backup")),
    [],
  );
  assert.equal(BACKUP_LATE_AFTER_MS, 36 * 60 * MINUTE);
});

test("a silent host is not also told that its backups stopped", () => {
  const { said } = run(50 * 60, { reports: (minute) => minute < 10, probe: () => DOWN });
  assert.deepEqual(
    said.filter(({ text }) => text.includes("backup")),
    [],
  );
});
