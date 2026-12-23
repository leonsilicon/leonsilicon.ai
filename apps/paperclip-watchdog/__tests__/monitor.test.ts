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
  belowLimit,
  emptyState,
  every,
  FAILING_CHECKS_TO_REPORT,
  judged,
  MUTE_REPORT_AFTER_MS,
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
  type Report,
  type ServiceProbe,
} from "#monitor";

const MINUTE = 60_000;
const START = 1_796_660_000_000;
const UP: Probe = { ok: true, detail: "" };
const DOWN: Probe = { ok: false, detail: "no answer in 15 s" };
const FINE: Report = { problems: [], paused: false, unsent: 0, failed: "" };

/** The host reports every minute while `reports(minute)` says so, and the Worker checks every two. */
function run(
  minutes: number,
  options: {
    reports?: (minute: number) => boolean;
    probe?: (minute: number) => Probe | null;
    paused?: (minute: number) => boolean;
    /** How many messages the host holds, or null for a host that does not say. */
    unsent?: (minute: number) => number | null;
    /** Why the host's check failed this minute, and whether it had reported before it failed. */
    failed?: (minute: number) => { why: string; reported: boolean } | null;
    state?: MonitorState;
    start?: number;
  } = {},
) {
  let state = options.state ?? emptyState();
  const said: { minute: number; text: string }[] = [];
  const start = options.start ?? START;
  for (let minute = 0; minute < minutes; minute++) {
    const now = start + minute * MINUTE;
    const failed = options.failed?.(minute) ?? null;
    const report = {
      ...FINE,
      paused: options.paused?.(minute) ?? false,
      unsent: options.unsent ? options.unsent(minute) : 0,
    };
    for (const sent of [
      (options.reports?.(minute) ?? true) && (!failed || failed.reported) ? report : null,
      failed ? { ...FINE, unsent: null, failed: failed.why } : null,
    ]) {
      if (!sent) continue;
      const step = beat(state, sent, now + (sent.failed ? 5000 : 0));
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
  assert.match(alerts[0]?.text ?? "", /Look at the `nanosilicon` VM on exe\.dev/);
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
  assert.match(said[1]?.text ?? "", /systemctl --user status nanoclaw-v2-37e6d0ec/);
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

test("once there is no address to ask, a dead one is forgotten and not reminded of", () => {
  const { said, state } = run(26 * 60, {
    probe: (minute) => (minute < 10 ? UP : minute < 20 ? { ok: false, detail: "HTTP 502" } : null),
  });
  assert.deepEqual(
    said.map(({ minute }) => minute),
    [0, 14],
  );
  assert.equal(state.probe.failures, 0);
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
  assert.match(paused[0]?.text ?? "", /remove `~\/leon\/data\/paused`/);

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

test("a host that cannot send its own messages is reported after ten minutes, daily, and when it can again", () => {
  const { said, state } = run(27 * 60, { unsent: (minute) => (minute >= 5 ? 3 : 0) });
  const mute = said.slice(1);
  assert.deepEqual(
    mute.map(({ minute }) => minute),
    [16, 16 + 24 * 60],
  );
  assert.ok(MUTE_REPORT_AFTER_MS === 10 * MINUTE);
  assert.match(
    mute[0]?.text ?? "",
    /^:warning: The Paperclip server's watchdog has held 3 messages for you for 12 min, because Slack does not take them from it\./,
  );
  assert.match(mute[0]?.text ?? "", /It reports no problem on the server at the moment\./);
  assert.match(mute[0]?.text ?? "", /journalctl --user -u nanoclaw-v2-37e6d0ec/);

  const back = beat(state, FINE, START + 28 * 60 * MINUTE);
  assert.equal(back.messages.length, 1);
  assert.match(
    back.messages[0] ?? "",
    /^:white_check_mark: The Paperclip server's watchdog can write to you in Slack again, after 2[78] h\. It has sent what it held\.$/,
  );
  assert.equal(back.state.mute, null);
});

test("what the host sees is passed on with the news that it cannot say it", () => {
  let state = beat(emptyState(), FINE, START).state;
  const sees = { ...FINE, unsent: 1, problems: ["slack_auth", "unit:orca`serve", "disk"] };
  for (let minute = 1; minute <= 11; minute++)
    state = beat(state, sees, START + minute * MINUTE).state;
  const { messages } = tick(state, UP, START + 11 * MINUTE + 1000);
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? "", /has held a message for you for 10 min/);
  assert.match(
    messages[0] ?? "",
    /What it sees on the server now: `slack_auth`, `unit:orcaserve`, `disk`\./,
  );

  const many = { ...FINE, unsent: 1, problems: Array.from({ length: 20 }, (_, i) => `p${i}`) };
  const long = tick(beat(state, many, START + 12 * MINUTE).state, UP, START + 12 * MINUTE);
  assert.match(long.messages[0] ?? "", /`p11` and more\./);
  assert.doesNotMatch(long.messages[0] ?? "", /`p12`/);
});

test("a few checks that could not reach Slack are never mentioned", () => {
  const { said, state } = run(4 * 60, { unsent: (minute) => (minute >= 5 && minute < 14 ? 2 : 0) });
  assert.equal(said.length, 1);
  assert.equal(state.mute, null);
});

test("a host that holds messages and then stops reporting is told as silent, not as holding them", () => {
  const { said } = run(40, {
    unsent: () => 2,
    reports: (minute) => minute < 12,
  });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 70)}`);
  // Twelve minutes of holding them would be due at minute 16, where nothing has come for five.
  assert.equal(texts.length, 2, texts.join("\n"));
  assert.match(texts[0] ?? "", /^10 :warning: The Paperclip server's watchdog has held 2 messages/);
  assert.match(texts[1] ?? "", /^18 :rotating_light: The Paperclip server/);

  const short = run(40, { unsent: () => 2, reports: (minute) => minute >= 5 && minute < 12 });
  assert.deepEqual(
    short.said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 30)}`),
    ["18 :rotating_light: The Paperclip"],
  );
});

test("after a silence, the time a host has held its messages starts again", () => {
  // It held three for three minutes, was gone for half an hour, and is back holding them: at its
  // return it is only then trying again, and has not failed to for forty minutes.
  const reports = (minute: number) => minute < 8 || minute >= 41;
  const { said, state } = run(60, { unsent: (minute) => (minute >= 5 ? 3 : 0), reports });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 80)}`);
  assert.equal(texts.length, 3, texts.join("\n"));
  assert.match(texts[0] ?? "", /^14 :rotating_light:/);
  assert.match(texts[1] ?? "", /^41 :white_check_mark: The Paperclip server reports again/);
  assert.match(
    texts[2] ?? "",
    /^52 :warning: The Paperclip server's watchdog has held 3 messages for you for 12 min/,
  );
  assert.equal(state.mute?.since, START + 41 * MINUTE);

  // One that sends them at its return says nothing more.
  const sent = run(60, { unsent: (minute) => (minute >= 5 && minute < 41 ? 3 : 0), reports });
  assert.equal(sent.said.length, 3);
  assert.equal(sent.state.mute, null);

  // What Leon was already told of is not forgotten by a silence: its end is still told.
  const told = run(90, {
    unsent: (minute) => (minute >= 5 && minute < 70 ? 3 : 0),
    reports: (minute) => minute < 30 || minute >= 60,
  });
  const last = told.said.at(-1);
  assert.equal(last?.minute, 70);
  assert.match(last?.text ?? "", /can write to you in Slack again, after 65 min/);
});

test("what a host that holds its messages still does is said as far as it is known", () => {
  const holding = (extra: Partial<Report>, failed = false) => {
    let state = beat(emptyState(), FINE, START).state;
    for (let minute = 1; minute <= 11; minute++) {
      state = beat(state, { ...FINE, unsent: 2, ...extra }, START + minute * MINUTE).state;
      if (failed)
        state = beat(
          state,
          { ...FINE, unsent: null, failed: "OSError: x" },
          START + minute * MINUTE + 5000,
        ).state;
    }
    return tick(state, UP, START + 11 * MINUTE + 30_000).messages.join("\n");
  };
  assert.match(holding({}), /It still checks and repairs, but what it finds does not reach you\./);
  assert.match(holding({ paused: true }), /It is paused as well, so it repairs nothing either\./);
  assert.doesNotMatch(holding({ paused: true }), /still checks and repairs/);
  assert.match(holding({}, true), /Its check fails as well, so it repairs nothing either\./);
  assert.doesNotMatch(holding({}, true), /still checks and repairs/);
});

test("a host that does not say what it holds changes nothing", () => {
  // An older watchdog says nothing of it, and is not thought to hold or to have sent anything.
  const older = run(4 * 60, { unsent: () => null });
  assert.equal(older.said.length, 1);
  assert.equal(older.state.mute, null);

  const { said, state } = run(60, {
    unsent: (minute) => (minute < 5 ? 0 : minute < 20 ? 4 : null),
  });
  assert.deepEqual(
    said.slice(1).map(({ minute }) => minute),
    [16],
  );
  assert.equal(state.mute?.unsent, 4);
});

test("a check that fails five times in a row is reported, daily after that, and when it runs again", () => {
  for (const reported of [false, true]) {
    const { said, state } = run(26 * 60, {
      failed: (minute) =>
        minute >= 5 && minute < 25 * 60 + 30 ? { why: "KeyError: 'units'", reported } : null,
    });
    const failing = said.slice(1);
    // It runs again once the host has reported for three minutes since the last failed check.
    assert.deepEqual(
      failing.map(({ minute }) => minute),
      [10, 10 + 24 * 60, 25 * 60 + 34],
      String(reported),
    );
    assert.ok(FAILING_CHECKS_TO_REPORT === 5);
    assert.match(
      failing[0]?.text ?? "",
      /^:x: The Paperclip watchdog's check has kept failing for 5 min \(`KeyError: 'units'`\)\. It repairs nothing and reports nothing/,
    );
    assert.match(failing[1]?.text ?? "", /has kept failing for 24 h/);
    assert.equal(
      failing[2]?.text,
      ":white_check_mark: The Paperclip watchdog's check runs again, after failing for 25 h.",
    );
    assert.equal(state.failing, null);
    // It reported all along, so it was never silent.
    assert.equal(state.silence, null);
  }
});

test("a check that fails once or twice is never mentioned", () => {
  for (const reported of [false, true]) {
    const { said, state } = run(4 * 60, {
      failed: (minute) =>
        minute === 5 || minute === 6 ? { why: "OSError: disk", reported } : null,
    });
    assert.equal(said.length, 1, String(reported));
    assert.equal(state.failing, null);
  }
});

test("failed checks with good ones between them are not a check that keeps failing", () => {
  for (const reported of [false, true]) {
    // Four in a row, again and again, for four hours: never five.
    const often = run(4 * 60, {
      failed: (minute) =>
        minute % 6 < 4 && minute > 0 ? { why: "OSError: disk", reported } : null,
    });
    assert.equal(often.said.length, 1, String(reported));
    // Two a few minutes apart, and two half an hour apart.
    for (const second of [14, 40]) {
      const { said, state } = run(60, {
        failed: (minute) =>
          minute === 10 || minute === second ? { why: "OSError: disk", reported } : null,
      });
      assert.equal(said.length, 1, `${reported} ${second}`);
      assert.equal(state.failing, null);
    }
  }
});

test("a failed check before a silence is not in a row with one after it", () => {
  // The server restarts: one check fails as it goes down, and one as it comes up.
  const { said, state } = run(60, {
    failed: (minute) =>
      minute === 10 || minute === 30 ? { why: "OSError: x", reported: false } : null,
    reports: (minute) => minute < 10 || minute > 30,
  });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 60)}`);
  assert.equal(texts.length, 2, texts.join("\n"));
  assert.match(texts[0] ?? "", /^16 :rotating_light:/);
  assert.match(texts[1] ?? "", /^30 :white_check_mark: The Paperclip server reports again/);
  assert.equal(state.failing, null);

  // One failed check, and then the host is gone: that is a silence and nothing else.
  const gone = run(40, {
    failed: (minute) => (minute === 11 ? { why: "OSError: x", reported: false } : null),
    reports: (minute) => minute < 11,
  });
  assert.deepEqual(
    gone.said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 16)}`),
    ["18 :rotating_light:"],
  );
});

test("one report after a failing check is not that check running again", () => {
  // It fails for ten minutes, reports once without failing, and is gone.
  const { said, state } = run(40, {
    failed: (minute) =>
      minute >= 5 && minute < 15 ? { why: "OSError: x", reported: false } : null,
    reports: (minute) => minute === 15,
  });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 70)}`);
  assert.equal(texts.length, 2, texts.join("\n"));
  assert.match(texts[0] ?? "", /^10 :x: The Paperclip watchdog's check has kept failing/);
  assert.match(texts[1] ?? "", /^22 :rotating_light: The Paperclip server/);
  assert.notEqual(state.failing, null);
});

test("failed checks on the two sides of a silence do not add up to a check that keeps failing", () => {
  // Three as the server goes down and three as it comes up: six in all, and never five in a row.
  const { said, state } = run(60, {
    failed: (minute) =>
      (minute >= 8 && minute <= 10) || (minute >= 30 && minute <= 32)
        ? { why: "OSError: x", reported: false }
        : null,
    reports: (minute) => minute < 8 || minute > 32,
  });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 60)}`);
  assert.equal(texts.length, 2, texts.join("\n"));
  assert.match(texts[0] ?? "", /^16 :rotating_light:/);
  assert.match(texts[1] ?? "", /^30 :white_check_mark: The Paperclip server reports again/);
  assert.equal(state.failing, null);
});

/** A host whose check failed at each of `minutes`, five seconds after the minute. */
function failedAt(minutes: number[]) {
  let state = beat(emptyState(), FINE, START).state;
  for (const minute of minutes)
    state = beat(
      state,
      { ...FINE, unsent: null, failed: "OSError: x" },
      START + minute * MINUTE + 5000,
    ).state;
  return state;
}

test("a failing check is told only of a host heard from just now, while a check still fails", () => {
  const failing = failedAt([5, 6, 7, 8, 9]);
  // The fifth failed report was the last word, and this check comes two minutes after it: that
  // may be the start of a silence, which is told as one when it is one.
  const late = tick(failing, UP, START + 11 * MINUTE + 20_000);
  assert.deepEqual(late.messages, []);
  assert.equal(late.state.failing?.reportedAt, null);
  const silent = tick(late.state, UP, START + 16 * MINUTE);
  assert.equal(silent.messages.length, 1);
  assert.match(
    silent.messages[0] ?? "",
    /^:rotating_light: The Paperclip server's watchdog has gone silent/,
  );

  // The host reports again without failing, late, and this check follows it: no check has failed
  // for three minutes, so "keeps failing" would be old news.
  const reported = beat(failing, FINE, START + 11 * MINUTE + 30_000);
  assert.deepEqual(reported.messages, []);
  const after = tick(reported.state, UP, START + 12 * MINUTE + 30_000);
  assert.deepEqual(after.messages, []);

  // Heard from a minute ago, with the fifth failed check a minute old: that is told.
  const told = tick(failing, UP, START + 10 * MINUTE);
  assert.equal(told.messages.length, 1);
  assert.match(told.messages[0] ?? "", /^:x: The Paperclip watchdog's check has kept failing/);
});

test("a check that failed and was never reported is not said to run again", () => {
  // One failed check, no report for four minutes (which is no silence yet), then a good one.
  const good = beat(failedAt([5]), FINE, START + 9 * MINUTE);
  assert.deepEqual(good.messages, []);
  assert.notEqual(good.state.failing, null);
  const over = tick(good.state, UP, START + 9 * MINUTE + 30_000);
  assert.deepEqual(over.messages, []);
  assert.equal(over.state.failing, null);
});

test("a failed check's report leaves the pause, the held messages and the problems as they were", () => {
  let state = beat(emptyState(), FINE, START).state;
  const before = { ...FINE, paused: true, unsent: 2, problems: ["disk"] };
  state = beat(state, before, START + MINUTE).state;
  const { state: after, messages } = beat(
    state,
    { ...FINE, unsent: null, failed: "ValueError: x" },
    START + 2 * MINUTE,
  );
  assert.deepEqual(messages, []);
  assert.deepEqual(after.lastBeat, before);
  assert.deepEqual(after.paused, state.paused);
  assert.deepEqual(after.mute, state.mute);
  assert.equal(after.lastBeatAt, START + 2 * MINUTE);
  assert.equal(after.failing?.detail, "ValueError: x");
});

test("a failing check that then goes silent is reported as silent, and not as running again", () => {
  const { said, state } = run(60, {
    failed: (minute) =>
      minute >= 5 && minute < 20 ? { why: "OSError: x", reported: false } : null,
    reports: (minute) => minute < 5,
  });
  const texts = said.slice(1).map(({ minute, text }) => `${minute} ${text.slice(0, 80)}`);
  assert.equal(texts.length, 2, texts.join("\n"));
  assert.match(texts[0] ?? "", /^10 :x: The Paperclip watchdog's check has kept failing/);
  assert.match(
    texts[1] ?? "",
    /^26 :rotating_light: The Paperclip server's watchdog has gone silent/,
  );
  assert.notEqual(state.failing, null);

  // Its first report after the silence ends that, and the next check ends the failing.
  const back = beat(state, FINE, START + 61 * MINUTE);
  assert.match(back.messages[0] ?? "", /reports again/);
  const over = tick(back.state, UP, START + 62 * MINUTE);
  assert.deepEqual(over.messages, [
    ":white_check_mark: The Paperclip watchdog's check runs again, after failing for 14 min.",
  ]);

  // A state saved before the failed checks were counted reads as none counted.
  const older = structuredClone(state);
  delete (older.failing as { count?: number }).count;
  assert.deepEqual(
    tick(beat(older, FINE, START + 61 * MINUTE).state, UP, START + 62 * MINUTE),
    over,
  );
});

test("the rules do not change the state they are given", () => {
  const state = run(4).state;
  const before = structuredClone(state);
  beat(state, { ...FINE, problems: ["disk"], paused: true, unsent: 2 }, START + 10 * MINUTE);
  beat(state, { ...FINE, unsent: null, failed: "OSError: x" }, START + 10 * MINUTE);
  tick(state, DOWN, START + REMIND_AFTER_MS);
  assert.deepEqual(state, before);
});

test("a report is read leniently and kept small", () => {
  assert.deepEqual(parseReport('{"problems":["disk","unit:beeperd",7],"paused":true,"extra":1}'), {
    problems: ["disk", "unit:beeperd"],
    paused: true,
    unsent: null,
    failed: "",
  });
  const nothing = { problems: [], paused: false, unsent: null, failed: "" };
  assert.deepEqual(parseReport("not json"), nothing);
  assert.deepEqual(parseReport("[]"), nothing);
  assert.equal(parseReport('{"unsent":3}').unsent, 3);
  assert.equal(parseReport('{"unsent":0}').unsent, 0);
  assert.equal(parseReport('{"unsent":2.9}').unsent, 2);
  assert.equal(parseReport('{"unsent":1e9}').unsent, 99);
  for (const odd of ['"3"', "-1", "null", "true", "[2]"])
    assert.equal(parseReport(`{"unsent":${odd}}`).unsent, null, odd);
  assert.equal(
    parseReport(JSON.stringify({ failed: "KeyError: `x`\n  at line 3" })).failed,
    "KeyError: x at line 3",
  );
  assert.equal(parseReport(JSON.stringify({ failed: "x".repeat(900) })).failed.length, 200);
  assert.equal(parseReport('{"failed":7}').failed, "");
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

test("a count that can go no higher is said to be full, for the answers that count that way", () => {
  const full = belowLimit("dead", 20, "jobs that failed for good", (body) => body.old === true);
  const text =
    "it counts 20 jobs that failed for good, and the build that runs cannot count past 20: the next one will not be reported";
  assert.equal(full({ old: true, dead: 19 }, START), "");
  assert.equal(full({ old: true, dead: 20 }, START), text);
  assert.equal(full({ old: true, dead: 21 }, START), text.replace("counts 20", "counts 21"));
  assert.equal(full({ old: false, dead: 20 }, START), "", "another build counts every one");
  assert.equal(full({ old: true }, START), "", "a count that is gone is another rule's to report");
  assert.equal(full({ old: true, dead: "20" }, START), "");
  assert.equal(
    belowLimit("dead", 20, "jobs")({ dead: 20 }, START).slice(0, 18),
    "it counts 20 jobs,",
  );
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
    partial: false,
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
  assert.deepEqual(judged({ ok: true }, {}, START), {
    ok: true,
    detail: "",
    counts: [],
    partial: false,
  });
});

test("a service that works only in part fails its check, and says itself what suffers", () => {
  const rules = {
    judge: says("session", "ok", "its session"),
    partial: neverSays("push", "missed", "its pushes no longer arrive, so email comes late"),
  };
  assert.deepEqual(judged({ ok: true, session: "ok", push: "missed" }, rules, START), {
    ok: false,
    detail: "its pushes no longer arrive, so email comes late",
    counts: [],
    partial: true,
  });
  assert.equal(judged({ ok: true, session: "ok", push: "ok" }, rules, START).ok, true);
  assert.equal(judged({ ok: true, session: "ok" }, rules, START).partial, false);
  // What is wrong with the whole service comes first, and is not a failure in part.
  const whole = judged({ ok: true, session: "expired", push: "missed" }, rules, START);
  assert.equal(whole.partial, false);
  assert.match(whole.detail, /session/);
  assert.equal(judged({ ok: false, push: "missed" }, rules, START).partial, false);

  // Without an effect the message ends with what the check itself says.
  const probe: ServiceProbe = {
    name: "Gmail2Slack",
    effect: "",
    ok: false,
    detail: "its pushes no longer arrive, so email comes late",
    counts: [],
  };
  let state = emptyState();
  let messages: string[] = [];
  for (let round = 0; round < 3; round++)
    ({ state, messages } = services(state, [probe], START + round * 4 * MINUTE));
  assert.deepEqual(messages, [
    ":warning: Gmail2Slack has not passed its health check for 8 min (its pushes no longer arrive, so email comes late).",
  ]);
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
  assert.match(first.said[1]?.text ?? "", /webhook\/leon-backup/);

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
