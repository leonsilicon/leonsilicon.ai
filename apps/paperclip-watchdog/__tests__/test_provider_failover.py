"""The backup provider's switch: when the agent moves to the API key, when it comes back, what Leon hears."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import provider_failover  # noqa: E402
from provider_failover import CONFIRMATIONS, decide, pick_connections, provider_out  # noqa: E402

NOW = 1796751000.0  # 2026-12-08 17:30 UTC
RESET = "2026-12-12T14:08:26.000Z"

# Paperclip's probe of the ChatGPT subscription on 2026-12-08, allowance used up.
USED_UP = {
    "status": "ok",
    "source": "codex_wham",
    "limits": [
        {
            "id": "codex.primary_window",
            "resetsAt": RESET,
            "allowed": False,
            "usedPercent": 100,
            "limitReached": True,
        },
        {"id": "spend_control", "resetsAt": None, "limitReached": False, "usedPercent": None},
    ],
    "overage": {"available": False, "balance": 0, "unit": "credits"},
}
BACK = {
    "status": "ok",
    "limits": [
        {"id": "codex.primary_window", "resetsAt": RESET, "allowed": True, "usedPercent": 3, "limitReached": False}
    ],
    "overage": {"available": False},
}

PRIMARY = {
    "id": "18361946-5196-478a-8493-5ae0fa5e2a97",
    "grantId": "primary-grant",
    "provider": "openai",
    "method": "subscription",
    "status": "connected",
}
BACKUP = {
    "id": "52a23f27-f987-496b-8e3b-ce403fd2b9e9",
    "grantId": "backup-grant",
    "provider": "openai",
    "method": "api_key",
    "status": "connected",
}


def view(default="primary-grant", out=None, spent=1.25, cap=50.0, backup=None, primary=None):
    return {
        "primary": primary or PRIMARY,
        "backup": backup or BACKUP,
        "default": default,
        "out": out,
        "spentUsd": spent,
        "capUsd": cap,
    }


LIMIT = provider_out(USED_UP, NOW)
FINE = provider_out(BACK, NOW)


def checks(views, state=None):
    """Runs `decide` over views as consecutive checks, applying each switch it makes."""
    state = dict(state or {})
    results = []
    for index, v in enumerate(views):
        grant, messages, state = decide(v, state, NOW + 120 * index)
        results.append((grant, messages))
        if grant and index + 1 < len(views):
            views[index + 1] = {**views[index + 1], "default": grant}
    return results, state


class ProviderOut(unittest.TestCase):
    def test_used_up_allowance_with_its_reset(self):
        out = provider_out(USED_UP, NOW)
        self.assertEqual(out["why"], "limit")
        self.assertEqual(out["resetsAt"], provider_failover.iso_time(RESET))

    def test_allowance_left(self):
        self.assertEqual(provider_out(BACK, NOW), {"why": "fine"})

    def test_credits_keep_it_going(self):
        self.assertEqual(provider_out({**USED_UP, "overage": {"available": True}}, NOW), {"why": "fine"})

    def test_a_reading_that_says_it_has_reset_already_is_no_answer(self):
        self.assertIsNone(provider_out(USED_UP, provider_failover.iso_time(RESET) + 60))

    def test_a_used_up_allowance_without_a_reset_time(self):
        usage = {"status": "ok", "limits": [{"limitReached": True, "resetsAt": None}]}
        self.assertEqual(provider_out(usage, NOW), {"why": "limit", "resetsAt": None})

    def test_signed_out(self):
        out = provider_out({"status": "unavailable", "message": "Reconnect or enable this AI connection"}, NOW)
        self.assertEqual(out["why"], "signed_out")

    def test_no_answer(self):
        for usage in (None, [], {"status": "error"}, {"status": "unsupported", "limits": []}):
            self.assertIsNone(provider_out(usage, NOW), usage)


class PickConnections(unittest.TestCase):
    def test_finds_the_subscription_the_key_and_the_default(self):
        connections = [{**PRIMARY, "isDefault": False}, {**BACKUP, "isDefault": True}, {"provider": "anthropic", "isDefault": True}]
        primary, backup, current = pick_connections(connections)
        self.assertEqual((primary["grantId"], backup["grantId"], current["grantId"]), ("primary-grant", "backup-grant", "backup-grant"))

    def test_two_keys_and_no_setting_is_no_backup(self):
        connections = [PRIMARY, BACKUP, {**BACKUP, "grantId": "other"}]
        self.assertIsNone(pick_connections(connections)[1])
        self.assertEqual(pick_connections(connections, backup_grant="other")[1]["grantId"], "other")


class Decide(unittest.TestCase):
    def test_moves_to_the_backup_on_the_second_check_and_says_so(self):
        results, state = checks([view(out=LIMIT), view(out=LIMIT), view(out=LIMIT)])
        self.assertEqual(results[0], (None, []))
        grant, messages = results[1]
        self.assertEqual(grant, "backup-grant")
        self.assertEqual(len(messages), 1)
        self.assertIn("used up until it resets <!date^", messages[0])
        self.assertIn("$1.25 so far this month", messages[0])
        self.assertEqual(results[2], (None, []))
        self.assertEqual(state["active"], "backup")

    def test_one_odd_answer_changes_nothing(self):
        results, state = checks([view(out=LIMIT), view(out=None), view(out=LIMIT), view(out=FINE)])
        self.assertTrue(all(grant is None for grant, _ in results))
        self.assertNotIn("want", state)

    def test_comes_back_once_the_allowance_is_back(self):
        results, state = checks([view(default="backup-grant", out=FINE)] * 2, {"active": "backup", "since": NOW - 3600})
        grant, messages = results[1]
        self.assertEqual(grant, "primary-grant")
        self.assertIn("can run the agent again", messages[0])
        self.assertIn("$1.25", messages[0])

    def test_stays_on_the_backup_while_paperclip_does_not_answer_about_usage(self):
        results, _ = checks([view(default="backup-grant", out=None)] * 3)
        self.assertEqual([grant for grant, _ in results], [None, None, None])

    def test_cap_sends_it_back_and_says_so_once(self):
        over = view(default="backup-grant", out=LIMIT, spent=50.4)
        results, state = checks([over, over, over, over])
        self.assertEqual(results[0], (None, []))
        grant, messages = results[1]
        self.assertEqual(grant, "primary-grant")
        self.assertEqual(len(messages), 1)
        self.assertIn("$50.40 so far this month", messages[0])
        self.assertIn("failoverMonthlyCapUsd", messages[0])
        self.assertEqual(results[2:], [(None, []), (None, [])])
        self.assertEqual(state["stuck"], "over_cap")

    def test_a_broken_backup_is_reported_once_and_not_used(self):
        broken = view(out=LIMIT, backup={**BACKUP, "status": "needs_reauth"})
        results, _ = checks([broken, broken, broken])
        self.assertEqual(results[0][0], None)
        self.assertEqual(len(results[0][1]), 1)
        self.assertIn("needs_reauth", results[0][1][0])
        self.assertEqual(results[1:], [(None, []), (None, [])])

    def test_signed_out_subscription_moves_to_the_backup(self):
        out = {"why": "signed_out", "detail": "expired"}
        results, _ = checks([view(out=out), view(out=out)])
        self.assertEqual(results[1][0], "backup-grant")
        self.assertIn("signed out", results[1][1][0])

    def test_leaves_a_third_default_alone(self):
        results, _ = checks([view(default="someone-else", out=LIMIT)] * 3)
        self.assertEqual(results, [(None, [])] * 3)

    def test_without_a_backup_does_nothing(self):
        v = view(out=LIMIT)
        v["backup"] = None
        self.assertEqual(decide(v, {}, NOW)[:2], (None, []))

    def test_a_new_episode_is_reported_again(self):
        broken = view(out=LIMIT, backup={**BACKUP, "status": "needs_reauth"})
        _, state = checks([broken, broken])
        _, state = checks([view(out=FINE)], state)
        results, _ = checks([broken], state)
        self.assertEqual(len(results[0][1]), 1)

    def test_notices_a_switch_made_by_hand(self):
        _, state = checks([view(out=FINE)], {"active": "backup", "since": NOW - 60})
        self.assertEqual(state["active"], "primary")
        self.assertEqual(state["since"], NOW)


class Main(unittest.TestCase):
    """The check as the timer runs it, with Paperclip and Slack replaced."""

    def run_check(self, state, default, made=True, paused=False):
        directory = tempfile.mkdtemp()
        state_file = Path(directory, "failover.json")
        state_file.write_text(json.dumps(state))
        pause = Path(directory, "paused")
        if paused:
            pause.write_text("")
        config = Path(directory, "config.json")
        config.write_text(json.dumps({"failoverStateFile": str(state_file), "pauseFile": str(pause), "tokenFile": str(Path(directory, "token"))}))
        calls = {"default": [], "woke": 0, "told": []}

        def make_default(_self, grant):
            calls["default"].append(grant)
            return made

        def wake(_self):
            calls["woke"] += 1
            return []

        def notify(_self, text):
            calls["told"].append(text)
            return True

        with mock.patch.object(provider_failover.Failover, "view", lambda _self, now: view(default=default, out=LIMIT)), \
                mock.patch.object(provider_failover.Failover, "make_default", make_default), \
                mock.patch.object(provider_failover.Failover, "wake_agents", wake), \
                mock.patch.object(provider_failover.Host, "notify", notify), \
                mock.patch.object(sys, "argv", ["provider_failover.py", "--config", str(config)]):
            self.assertEqual(provider_failover.main(), 0)
        return calls, json.loads(state_file.read_text())

    def test_switch_wakes_the_agent_and_records_it_for_the_watchdog(self):
        calls, state = self.run_check({"want": "backup", "wantCount": CONFIRMATIONS - 1}, "primary-grant")
        self.assertEqual(calls["default"], ["backup-grant"])
        self.assertEqual(calls["woke"], 1)
        self.assertEqual(len(calls["told"]), 1)
        self.assertEqual(state["active"], "backup")
        self.assertIsInstance(state["since"], float)

    def test_a_refused_switch_is_tried_again_and_not_announced(self):
        calls, state = self.run_check({"want": "backup", "wantCount": CONFIRMATIONS - 1}, "primary-grant", made=False)
        self.assertEqual(calls["told"], [])
        self.assertEqual(calls["woke"], 0)
        self.assertEqual((state["want"], state["wantCount"]), ("backup", CONFIRMATIONS - 1))
        self.assertEqual(state["active"], "primary")

    def test_paused_does_nothing(self):
        calls, state = self.run_check({"want": "backup", "wantCount": CONFIRMATIONS - 1}, "primary-grant", paused=True)
        self.assertEqual(calls, {"default": [], "woke": 0, "told": []})
        self.assertEqual(state, {"want": "backup", "wantCount": CONFIRMATIONS - 1})


if __name__ == "__main__":
    unittest.main()
