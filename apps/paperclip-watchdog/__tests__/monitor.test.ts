import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beat,
  emptyState,
  parseReport,
  PAUSED_REPORT_AFTER_MS,
  REMIND_AFTER_MS,
  span,
  tick,
  type MonitorState,
  type Probe,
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

test("the return of a dead host says how long it was gone and that messages may be lost", () => {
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
  assert.match(said[2]?.text ?? "", /may not have reached it; resend them\.$/);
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
