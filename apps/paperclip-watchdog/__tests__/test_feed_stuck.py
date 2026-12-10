"""A Beeper feed stuck inside one look.

A feed that hangs inside a look keeps `failed` false and posts nothing, and its last look looks
like a quiet hour's. But every journal change wakes every feed, so the feeds look together, and one
far behind the others is stuck. Until 2026-12-10 nothing told that apart.
"""

from __future__ import annotations

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_watchdog import healthy  # noqa: E402
from watchdog import FEED_STUCK_CURE, MINUTE, beeperd_parts, find_problems  # noqa: E402

NOW = 1_796_677_600.0
BOOTED = NOW - 6 * 60 * MINUTE


def iso(at: float) -> str:
    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


def status(**ticks: float | None) -> dict:
    """A healthy daemon whose feeds last looked at the given times (None: not since it started)."""
    return {
        "healthy": True,
        "booted_at": iso(BOOTED),
        "extensions": {
            name: {"running": True, "failed": False, "last_tick_at": None if at is None else iso(at)}
            for name, at in ticks.items()
        },
    }


def stuck(parts: dict[str, str]) -> list[str]:
    return sorted(name for name, why in parts.items() if "stuck inside one" in why)


class TheFeeds(unittest.TestCase):
    def test_feeds_that_look_together_are_fine(self):
        parts = beeperd_parts(status(x2slack=NOW - 60, whatsapp2slack=NOW - 60, reddit2slack=NOW - 61), NOW, 10, [])
        self.assertEqual(stuck(parts), [])

    def test_one_far_behind_the_others_is_stuck(self):
        parts = beeperd_parts(status(x2slack=NOW - 40 * MINUTE, whatsapp2slack=NOW - 60, reddit2slack=NOW - 60), NOW, 10, [])
        self.assertEqual(stuck(parts), ["service x2slack"])
        why = parts["service x2slack"]
        self.assertIn("has not finished a look since <!date^", why)
        self.assertTrue(why.endswith(FEED_STUCK_CURE), why)

    def test_less_than_half_an_hour_behind_is_not(self):
        parts = beeperd_parts(status(x2slack=NOW - 25 * MINUTE, whatsapp2slack=NOW - 60), NOW, 10, [])
        self.assertEqual(stuck(parts), [])

    def test_a_quiet_journal_makes_no_feed_look_stuck(self):
        # Nobody has looked for three hours: they all fell behind together.
        parts = beeperd_parts(status(x2slack=NOW - 3 * 60 * MINUTE, whatsapp2slack=NOW - 3 * 60 * MINUTE - 2), NOW, 10, [])
        self.assertEqual(stuck(parts), [])

    def test_a_stuck_feed_stays_told_while_the_journal_is_quiet(self):
        # The others last looked two hours ago and the stuck one an hour before that: the verdict
        # does not end because nothing has happened since, or Leon would be told it recovered.
        parts = beeperd_parts(status(x2slack=NOW - 3 * 60 * MINUTE, whatsapp2slack=NOW - 2 * 60 * MINUTE), NOW, 10, [])
        self.assertEqual(stuck(parts), ["service x2slack"])

    def test_one_that_has_not_finished_a_look_since_the_start_is_stuck_since_then(self):
        parts = beeperd_parts(status(x2slack=None, whatsapp2slack=NOW - 60), NOW, 10, [])
        self.assertEqual(stuck(parts), ["service x2slack"])

    def test_a_failed_or_stopped_feed_is_not_counted_and_not_called_stuck(self):
        given = status(x2slack=NOW - 40 * MINUTE, whatsapp2slack=NOW - 60)
        given["extensions"]["x2slack"]["failed"] = True
        parts = beeperd_parts(given, NOW, 10, [])
        self.assertEqual(stuck(parts), [])
        self.assertEqual(parts["service x2slack"], "it fails each time it looks")
        # A failed feed that looked last is no measure for the others.
        given = status(x2slack=NOW - 40 * MINUTE, whatsapp2slack=NOW - 60)
        given["extensions"]["whatsapp2slack"]["failed"] = True
        self.assertEqual(stuck(beeperd_parts(given, NOW, 10, [])), [])
        given = status(x2slack=NOW - 40 * MINUTE, whatsapp2slack=NOW - 60)
        given["extensions"]["x2slack"]["running"] = False
        self.assertEqual(stuck(beeperd_parts(given, NOW, 10, [])), [])

    def test_a_service_that_is_not_a_feed_is_no_measure(self):
        given = status(x2slack=NOW - 40 * MINUTE)
        given["extensions"]["linear-issue-metadata"] = {"running": True, "failure": None, "lastSuccess": iso(NOW - 5)}
        self.assertEqual(stuck(beeperd_parts(given, NOW, 10, [])), [])


class WhatLeonIsTold(unittest.TestCase):
    def test_a_stuck_feed_says_a_restart_ends_it_and_that_the_watchdog_does_not_restart(self):
        why = beeperd_parts(status(x2slack=NOW - 40 * MINUTE, whatsapp2slack=NOW - 60), NOW, 10, [])["service x2slack"]
        text = find_problems(healthy(daemonParts={"beeperd": {"service x2slack": why}}))["service:beeperd/service x2slack"]
        self.assertIn("systemctl restart beeperd", text)
        self.assertIn("I do not restart it myself", text)
        self.assertNotIn("A restart does not mend that", text)

    def test_other_broken_parts_keep_their_words(self):
        text = find_problems(healthy(daemonParts={"beeperd": {"service x2slack": "it fails each time it looks"}}))[
            "service:beeperd/service x2slack"
        ]
        self.assertTrue(text.endswith("A restart does not mend that, so I restart nothing for it."), text)


if __name__ == "__main__":
    unittest.main()
