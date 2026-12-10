"""The idle Grok box rule: every few hours the watchdog leaves the keeper the repair request the
plugin leaves, so a box that went silent while nobody used it is found (2026-12-10: five hours)."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_watchdog import a_host, healthy  # noqa: E402
from watchdog import BOX_CHECK_DETAIL, DEFAULT_CONFIG, MINUTE, Host, main  # noqa: E402

NOW = 1_796_766_000.0
HOUR = 60 * MINUTE
OK = {"configured": True, "failures": 0, "result": "ok"}


class TheWholeCheck(unittest.TestCase):
    def setUp(self):
        clock = mock.patch("watchdog.time.time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.now = NOW
        self.writes: list[int] = []
        self.works = True
        self.box: object = OK
        self.config: dict = {}

    def ask(self, at_ms):
        self.writes.append(at_ms)
        return self.works

    def run_check(self, *extra, state=None):
        """One check against the current box status; gives the state file's contents."""
        seen = {key: value for key, value in healthy().items() if key != "slackAuth"}
        if self.box is not None:
            seen["grokBox"] = self.box
        with a_host(state=state, observe=lambda host: dict(seen), ask_box_check=lambda host, at_ms: self.ask(at_ms)) as (kept, _):
            self.assertEqual(main(), 0)
            return json.loads(kept.read_text()) if kept.exists() else {}

    def go(self, state):
        """Runs `main` against `state` kept in a file that persists across calls."""
        return self.run_check(state=state)

    def test_it_is_due_at_the_first_run_and_not_again_within_three_hours(self):
        state = self.run_check()
        self.assertEqual(self.writes, [int(NOW * 1000)])
        self.assertEqual(state["boxAsked"], NOW)
        self.now += 3 * HOUR - 60
        self.run_check(state=state)
        self.assertEqual(len(self.writes), 1)

    def test_it_is_due_again_after_three_hours(self):
        state = {"boxAsked": NOW - 3 * HOUR}
        new = self.run_check(state=state)
        self.assertEqual(self.writes, [int(NOW * 1000)])
        self.assertEqual(new["boxAsked"], NOW)

    def test_an_unreadable_time_counts_as_never_asked(self):
        for bad in ("yesterday", None, float("nan"), -5):
            self.writes.clear()
            self.run_check(state={"boxAsked": bad})
            self.assertEqual(len(self.writes), 1, bad)

    def test_a_time_ahead_of_the_clock_counts_as_now(self):
        state = self.run_check(state={"boxAsked": NOW + 10 * HOUR})
        self.assertEqual(self.writes, [])
        self.assertEqual(state["boxAsked"], NOW)
        self.now += 3 * HOUR
        self.run_check(state=state)
        self.assertEqual(len(self.writes), 1)

    def test_a_repair_that_failed_after_the_last_request_is_asked_again_after_65_minutes(self):
        self.box = {**OK, "result": "failed", "failures": 1, "repairAt": (NOW - 30 * MINUTE) * 1000}
        state = {"boxAsked": NOW - 66 * MINUTE}
        self.run_check(state=state)
        self.assertEqual(len(self.writes), 1)
        self.writes.clear()
        self.run_check(state={"boxAsked": NOW - 64 * MINUTE})
        self.assertEqual(self.writes, [])

    def test_after_two_failed_repairs_it_asks_once_a_day(self):
        # Leon has been told (box_repairs_failing); another repair would be one more message to
        # Grok Bot in his chat. But the keeper keeps that verdict until a repair of its own works,
        # also when the box was mended by hand, so the rule does not stop for good.
        self.box = {**OK, "result": "failed", "failures": 2, "repairAt": (NOW - 30 * MINUTE) * 1000}
        self.run_check(state={"boxAsked": NOW - 4 * HOUR})
        self.assertEqual(self.writes, [])
        self.run_check(state={"boxAsked": NOW - 23 * HOUR})
        self.assertEqual(self.writes, [])
        self.run_check(state={"boxAsked": NOW - 25 * HOUR})
        self.assertEqual(len(self.writes), 1)
        self.writes.clear()
        self.box = {**OK, "result": "ok", "failures": 0, "repairAt": (NOW - 30 * MINUTE) * 1000}
        self.run_check(state={"boxAsked": NOW - 4 * HOUR})
        self.assertEqual(len(self.writes), 1)

    def test_a_repair_that_failed_before_the_last_request_waits_the_full_time(self):
        self.box = {**OK, "result": "failed", "failures": 1, "repairAt": (NOW - 2 * HOUR) * 1000}
        self.run_check(state={"boxAsked": NOW - 90 * MINUTE})
        self.assertEqual(self.writes, [])

    def test_nothing_is_written_when_the_box_status_is_missing_or_not_configured(self):
        for box in (None, {**OK, "configured": False}, {"result": "ok"}, "up"):
            self.box = box
            state = self.run_check()
            self.assertEqual(self.writes, [], box)
            self.assertNotIn("boxAsked", state)

    def test_zero_or_a_bad_number_of_hours_turns_it_off(self):
        for hours in (0, -3, "three", float("nan"), float("inf"), None):
            with mock.patch.dict(DEFAULT_CONFIG, {"boxCheckHours": hours}):
                self.run_check()
            self.assertEqual(self.writes, [], hours)

    def test_a_failed_write_does_not_move_the_time_and_is_tried_again_after_ten_minutes(self):
        self.works = False
        state = self.run_check()
        self.assertEqual(len(self.writes), 1)
        self.assertNotIn("boxAsked", state)
        self.assertEqual(state["boxAskFailedAt"], NOW)
        self.now += 9 * MINUTE
        state = self.run_check(state=state)
        self.assertEqual(len(self.writes), 1)
        self.now += 2 * MINUTE
        self.works = True
        state = self.run_check(state=state)
        self.assertEqual(len(self.writes), 2)
        self.assertEqual(state["boxAsked"], self.now)
        self.assertNotIn("boxAskFailedAt", state)

    def test_a_failing_write_ends_no_check(self):
        def broken(host, at_ms):
            raise RuntimeError("docker is gone")

        seen = {key: value for key, value in healthy().items() if key != "slackAuth"}
        with a_host(observe=lambda host: {**seen, "grokBox": OK}, ask_box_check=broken) as (kept, _):
            self.assertEqual(main(), 0)
            self.assertTrue(kept.exists())

    def test_status_writes_nothing_and_shows_when_it_is_next_due(self):
        seen = {key: value for key, value in healthy().items() if key != "slackAuth"}
        asked = NOW - HOUR
        with a_host(
            state={"boxAsked": asked}, observe=lambda host: {**seen, "grokBox": OK}, ask_box_check=lambda host, at_ms: self.ask(at_ms)
        ) as (kept, sent), mock.patch.object(sys, "argv", [*sys.argv, "--status"]), mock.patch(
            "builtins.print"
        ) as shown:
            before = kept.read_text()
            self.assertEqual(main(), 0)
            self.assertEqual(kept.read_text(), before)
        self.assertEqual(self.writes, [])
        self.assertEqual(sent, [])
        box = json.loads(shown.call_args.args[0])["observed"]["boxCheck"]
        self.assertTrue(box["asked"].startswith("2026-12-"), box)
        self.assertNotEqual(box["next"], None)

    def test_status_also_writes_nothing_when_it_is_overdue(self):
        with a_host(ask_box_check=lambda host, at_ms: self.ask(at_ms)) as (kept, _), mock.patch.object(
            sys, "argv", [*sys.argv, "--status"]
        ), mock.patch("builtins.print"):
            self.assertEqual(main(), 0)
            self.assertFalse(kept.exists())
        self.assertEqual(self.writes, [])


class WritingTheRequest(unittest.TestCase):
    def test_it_writes_as_the_plugins_user_inside_the_container_with_the_request_on_stdin(self):
        host = Host({**DEFAULT_CONFIG, "container": "box-test-1"})
        done = mock.Mock(returncode=0, stdout="")
        with mock.patch("watchdog.subprocess.run", return_value=done) as ran:
            self.assertTrue(host.ask_box_check(1_796_766_000_123))
        cmd = ran.call_args.args[0]
        self.assertEqual(cmd[:6], ["docker", "exec", "-i", "-u", "node", "box-test-1"])
        self.assertEqual(cmd[6:8], ["sh", "-c"])
        self.assertIn("umask 077", cmd[8])
        self.assertIn("/paperclip/leon-plugin/grok-box-browser", cmd[8])
        self.assertIn("mv -f", cmd[8])
        self.assertIn("repair-request.json", cmd[8])
        self.assertEqual(
            json.loads(ran.call_args.kwargs["input"]), {"at": 1_796_766_000_123, "detail": BOX_CHECK_DETAIL}
        )
        self.assertEqual(BOX_CHECK_DETAIL, "the host watchdog's check of an idle box")
        self.assertTrue(ran.call_args.kwargs["timeout"] > 0)

    def test_a_failed_command_or_a_timeout_is_not_a_write(self):
        host = Host({**DEFAULT_CONFIG})
        with mock.patch("watchdog.subprocess.run", return_value=mock.Mock(returncode=1, stdout="")):
            self.assertFalse(host.ask_box_check(1))
        import subprocess

        with mock.patch("watchdog.subprocess.run", side_effect=subprocess.TimeoutExpired("docker", 30)):
            self.assertFalse(host.ask_box_check(1))

    def test_the_status_of_the_box_is_taken_from_the_daemons_answer(self):
        host = Host({**DEFAULT_CONFIG, "beeperdHome": "/x", "beeperdServices": []})
        status = {"healthy": True, "extensions": {"slack22grokbot": {"grokBox": OK}}}
        with mock.patch("watchdog.run", return_value=(0, json.dumps(status))):
            host.daemons({"beeperd": "active"})
        self.assertEqual(host.grok_box, OK)
        with mock.patch("watchdog.run", return_value=(1, "")):
            host.daemons({"beeperd": "active"})
        self.assertIsNone(host.grok_box)


if __name__ == "__main__":
    unittest.main()
