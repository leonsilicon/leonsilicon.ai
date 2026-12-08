"""The backup provider's cost, before it reaches its monthly limit.

When the ChatGPT allowance runs out, the agent answers on an OpenAI API key that is paid for by use
and stops at a monthly limit (provider_failover.py). At the limit the switch goes back to the
subscription and says so, which is the moment the agent stops answering: on 2026-12-08 the key
cost $4.39 in its first five hours, a rate that reaches $50 a day and a half before the allowance
resets. The watchdog reads what the key has cost from the switch's record and tells Leon once at
80%, while there is time to raise the limit.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import provider_failover  # noqa: E402
from test_provider_failover import LIMIT, view  # noqa: E402
from test_watchdog import checks, healthy  # noqa: E402
from watchdog import DEFAULT_CONFIG, MINUTE, RULES, Host, backup_cost, find_problems, observed  # noqa: E402

NOW = 1_796_770_000.0


def record(spent=4.39, cap=50.0, at=NOW, **more) -> dict:
    return {"active": "backup", "since": NOW - 3600, "cost": {"spentUsd": spent, "capUsd": cap, "at": at}, **more}


def costs(spent: float, cap: float = 50.0, **more) -> dict:
    """A healthy host on the backup provider, which has cost this much."""
    return healthy(
        **{
            "providerFailover": "backup",
            "backupCost": {"spentUsd": spent, "capUsd": cap},
            "backupCostLimit": 80,
            **more,
        }
    )


class TheSwitchsRecord(unittest.TestCase):
    def test_a_fresh_record_gives_what_was_spent_and_the_limit(self):
        self.assertEqual(backup_cost(record(), NOW), {"spentUsd": 4.39, "capUsd": 50.0})
        self.assertEqual(backup_cost(record(spent=0, cap=5), NOW), {"spentUsd": 0.0, "capUsd": 5.0})

    def test_a_record_is_good_for_a_quarter_of_an_hour(self):
        self.assertIsNotNone(backup_cost(record(at=NOW - 15 * MINUTE), NOW))
        self.assertIsNone(backup_cost(record(at=NOW - 15 * MINUTE - 1), NOW))
        self.assertIsNone(backup_cost(record(at=NOW + 1), NOW), "a time ahead of the clock is no time")

    def test_a_record_that_does_not_say_gives_nothing(self):
        for written in (
            {},
            {"active": "backup"},
            {"cost": None},
            {"cost": []},
            {"cost": "4.39"},
            record(spent=None),
            record(cap=None),
            record(at=None),
            record(spent="4.39"),
            record(spent=True),
            record(spent=float("nan")),
            record(cap=float("inf")),
            record(spent=-1),
            record(cap=0),
            record(cap=-50),
            None,
            [],
            "backup",
        ):
            with self.subTest(written=written):
                self.assertIsNone(backup_cost(written, NOW))


class TheProblem(unittest.TestCase):
    def test_nothing_is_said_below_four_fifths_of_the_limit(self):
        self.assertEqual(find_problems(costs(4.39)), {})
        self.assertEqual(find_problems(costs(39.99)), {})

    def test_at_four_fifths_leon_is_told_what_it_cost_and_how_to_allow_more(self):
        said = find_problems(costs(40.0))
        self.assertEqual(set(said), {"backup_cost"})
        self.assertEqual(
            said["backup_cost"],
            "The backup OpenAI API key has cost $40.00 this month (Paperclip's estimate), 80% of its "
            "monthly limit of $50.00. At the limit it stops taking over: when the ChatGPT allowance is "
            "used up then, the agent answers nothing until the allowance resets. To allow more, raise "
            "`failoverMonthlyCapUsd` in `/etc/paperclip-watchdog/config.json` on the server.",
        )

    def test_it_holds_at_the_limit_and_past_it_whichever_provider_answers(self):
        # At the limit the switch goes back to the subscription and says so itself. The backup is
        # gone for the month all the same, so the problem is not over.
        for spent in (50.0, 61.5):
            for active in ("backup", "primary"):
                said = find_problems(costs(spent, providerFailover=active))
                self.assertIn("100% of its monthly limit of $50.00", said["backup_cost"])
        self.assertIn("$1,234.50 this month", find_problems(costs(1234.5, cap=1500))["backup_cost"])

    def test_the_share_that_is_told_at_is_a_setting(self):
        self.assertEqual(DEFAULT_CONFIG["backupCostWarnPercent"], 80)
        self.assertIn("backup_cost", find_problems(costs(25.0, backupCostLimit=50)))
        self.assertEqual(find_problems(costs(24.99, backupCostLimit=50)), {})
        # A setting that is not a number counts as the usual four fifths.
        for odd in (None, "50", True, float("nan")):
            self.assertEqual(find_problems(costs(39.0, backupCostLimit=odd)), {})
            self.assertIn("backup_cost", find_problems(costs(40.0, backupCostLimit=odd)))
        self.assertIn("backup_cost", find_problems(without_limit(costs(40.0))))

    def test_a_cost_that_is_not_two_numbers_says_nothing(self):
        for cost in (None, [], "40", {"spentUsd": 45}, {"capUsd": 50}, {"spentUsd": "45", "capUsd": 50},
                     {"spentUsd": 45, "capUsd": 0}, {"spentUsd": 45, "capUsd": True}):  # fmt: skip
            with self.subTest(cost=cost):
                self.assertEqual(find_problems(healthy(providerFailover="backup", backupCost=cost)), {})


def without_limit(obs: dict) -> dict:
    return {key: value for key, value in obs.items() if key != "backupCostLimit"}


class Telling(unittest.TestCase):
    def test_it_is_told_at_the_first_check_and_once(self):
        self.assertEqual(RULES["backup_cost"], {"alert": 1, "remind": 0})
        seen, state = checks([costs(39.0)] * 3 + [costs(41.0 + minute / 100) for minute in range(3 * 24 * 60)])
        told = [alert for _, alerts in seen for alert in alerts]
        self.assertEqual(len(told), 1)
        self.assertTrue(told[0].startswith(":warning: The backup OpenAI API key has cost $41.00"))
        self.assertEqual(seen[3][1], told)
        self.assertEqual([actions for actions, _ in seen if actions], [], "nothing is repaired for it")
        self.assertIn("backup_cost", state["problems"])

    def test_it_is_over_when_the_cost_is_seen_below_the_share_again(self):
        # A new month, or a higher limit.
        seen, state = checks([costs(45.0)] * 2 + [costs(0.4)])
        self.assertIn("Recovered", seen[2][1][0])
        self.assertNotIn("backup_cost", state["problems"])
        seen, state = checks([costs(45.0)] * 2 + [costs(45.0, cap=100.0)])
        self.assertIn("Recovered", seen[2][1][0])

    def test_a_record_that_went_stale_is_neither_over_nor_told_again(self):
        unseen = healthy(providerFailover="backup", backupCostLimit=80)
        self.assertTrue(observed("backup_cost", costs(1.0)))
        self.assertFalse(observed("backup_cost", unseen))
        seen, state = checks([costs(45.0)] * 2 + [unseen] * 30 + [costs(46.0)] * 2)
        self.assertEqual([alert for _, alerts in seen for alert in alerts][1:], [])
        self.assertIn("backup_cost", state["problems"])

    def test_going_back_to_the_subscription_at_the_limit_is_not_called_recovered(self):
        at_cap = costs(50.2, providerFailover="primary")
        seen, state = checks([costs(49.0)] * 2 + [at_cap] * 5)
        self.assertEqual(len([alert for _, alerts in seen for alert in alerts]), 1)
        self.assertIn("backup_cost", state["problems"])


class Observing(unittest.TestCase):
    """The real `Host.observe` reading the switch's record from its file."""

    def observe(self, written, **config) -> dict:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder, "provider-failover.json")
            file.write_text(written if isinstance(written, str) else json.dumps(written))
            host = Host(
                {**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent",
                 "providerFailoverFile": str(file), **config}  # fmt: skip
            )
            with (
                mock.patch("watchdog.run", lambda cmd, timeout=30, env=None: (1, "")),
                mock.patch.object(Host, "api", lambda self, method, path, timeout=20, token=None: (0, None)),
                mock.patch("watchdog.shutil.disk_usage", return_value=mock.Mock(used=1, total=2)),
                mock.patch("watchdog.time.time", return_value=NOW),
            ):
                return host.observe()

    def test_the_cost_and_the_share_are_read(self):
        obs = self.observe(record(spent=41.5))
        self.assertEqual(obs["backupCost"], {"spentUsd": 41.5, "capUsd": 50.0})
        self.assertEqual(obs["backupCostLimit"], 80)
        self.assertEqual(obs["providerFailover"], "backup")
        self.assertIn("backup_cost", find_problems({**healthy(), **{k: obs[k] for k in ("backupCost", "backupCostLimit", "providerFailover")}}))
        self.assertEqual(self.observe(record(), backupCostWarnPercent=50)["backupCostLimit"], 50)

    def test_an_old_or_damaged_record_gives_no_cost(self):
        for written in (record(at=NOW - 16 * MINUTE), {"active": "backup", "since": 1}, "not json", "[]", '{"cost": 3}'):
            with self.subTest(written=written):
                self.assertNotIn("backupCost", self.observe(written))


class TheSwitchWritesIt(unittest.TestCase):
    """provider_failover.py leaves what its check saw in its record, for the watchdog."""

    def run_check(self, state, seen):
        with tempfile.TemporaryDirectory() as folder:
            state_file = Path(folder, "failover.json")
            state_file.write_text(json.dumps(state))
            config = Path(folder, "config.json")
            config.write_text(
                json.dumps(
                    {"failoverStateFile": str(state_file), "pauseFile": str(Path(folder, "paused")), "tokenFile": str(Path(folder, "token"))}
                )
            )
            with (
                mock.patch.object(provider_failover.Failover, "view", lambda _self, now: seen),
                mock.patch.object(provider_failover.Failover, "make_default", lambda _self, grant: True),
                mock.patch.object(provider_failover.Failover, "wake_agents", lambda _self: []),
                mock.patch.object(provider_failover.Host, "notify", lambda _self, text: True),
                mock.patch.object(sys, "argv", ["provider_failover.py", "--config", str(config)]),
                mock.patch("provider_failover.time.time", return_value=NOW),
                mock.patch("builtins.print"),
            ):
                self.assertEqual(provider_failover.main(), 0)
            return json.loads(state_file.read_text())

    def test_each_check_records_what_the_backup_cost_and_may_cost(self):
        state = self.run_check({"active": "backup", "since": NOW - 60}, view(default="backup-grant", out=LIMIT, spent=4.39))
        self.assertEqual(state["cost"], {"spentUsd": 4.39, "capUsd": 50.0, "at": NOW})
        self.assertEqual(backup_cost(state, NOW + 2 * MINUTE), {"spentUsd": 4.39, "capUsd": 50.0})

    def test_a_cost_paperclip_did_not_give_is_recorded_as_unknown(self):
        state = self.run_check({"active": "backup", "since": NOW - 60}, view(default="backup-grant", out=LIMIT, spent=None))
        self.assertEqual(state["cost"], {"spentUsd": None, "capUsd": 50.0, "at": NOW})
        self.assertIsNone(backup_cost(state, NOW))

    def test_a_check_that_saw_nothing_leaves_the_last_record_to_go_stale(self):
        before = {"active": "backup", "since": NOW - 3600, "cost": {"spentUsd": 3.0, "capUsd": 50.0, "at": NOW - 120}}
        state = self.run_check(before, None)
        self.assertEqual(state["cost"], before["cost"])
        self.assertIsNotNone(backup_cost(state, NOW))
        self.assertIsNone(backup_cost(state, NOW + 14 * MINUTE))


if __name__ == "__main__":
    unittest.main()
