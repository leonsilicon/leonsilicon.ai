"""The watchdog's rules: what it repairs, what it reports, and when it stays quiet."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from watchdog import evaluate, find_problems, provider_limit, read_env_file  # noqa: E402

QUOTA = (
    "ACP agent reported a terminal limit failure.\n"
    "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more "
    "credits or try again at Dec 12th, 2026 9:08 AM."
)


def healthy(**overrides):
    obs = {
        "docker": True,
        "container": "running",
        "containerHealth": "healthy",
        "api": True,
        "plugin": "ready",
        "gateway": {
            "healthy": True,
            "problems": [],
            "hostState": "ok",
            "socketModeEnabled": True,
            "socketConnected": True,
            "consecutiveFailures": 0,
        },
        "units": {"beeperd": "active", "muse-gadget": "active"},
        "diskPercent": 51.0,
        "memoryAvailableMb": 2200.0,
        "clockSynced": True,
        "slackAuth": True,
        "runs": [{"status": "succeeded", "errorCode": None, "error": None}],
    }
    obs.update(overrides)
    return obs


def checks(observations, start=1_000_000.0, state=None):
    """Runs one check a minute. Returns every check's (actions, alerts) and the final state."""
    state = state or {}
    seen = []
    for minute, obs in enumerate(observations):
        actions, alerts, state = evaluate(obs, state, start + 60 * minute)
        seen.append((actions, alerts))
    return seen, state


class WatchdogRules(unittest.TestCase):
    def test_a_healthy_host_needs_nothing(self):
        seen, state = checks([healthy()] * 5)
        self.assertEqual(seen, [([], [])] * 5)
        self.assertEqual(state["problems"], {})

    def test_a_disposed_gateway_is_reloaded_on_the_second_check_and_quietly(self):
        broken = healthy(
            gateway={
                "healthy": False,
                "problems": ["Paperclip no longer accepts messages from this worker; reload the plugin"],
                "hostState": "disposed",
                "socketModeEnabled": True,
                "socketConnected": True,
            }
        )
        seen, _ = checks([broken, broken, healthy()])
        self.assertEqual(seen[0], ([], []))
        self.assertEqual(seen[1][0], [{"kind": "reload_plugin", "problem": "gateway_unhealthy"}])
        # It recovered before anyone needed to hear about it.
        self.assertEqual([alerts for _, alerts in seen], [[], [], []])

    def test_a_repair_that_does_not_help_is_reported_once_and_not_repeated_at_once(self):
        broken = healthy(gateway=None)
        seen, _ = checks([broken] * 9 + [healthy()])
        reloads = [minute for minute, (actions, _) in enumerate(seen) if actions]
        self.assertEqual(reloads, [1], "one reload within the ten minute cooldown")
        alerts = [(minute, alerts) for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual([minute for minute, _ in alerts], [4, 9])
        self.assertIn("status route is not answering", alerts[0][1][0])
        self.assertIn("I reloaded the plugin, and it did not help", alerts[0][1][0])
        self.assertIn("Recovered after I reloaded the plugin", alerts[1][1][0])

    def test_a_long_outage_says_that_messages_may_be_lost(self):
        down = healthy(plugin="error", gateway=None)
        seen, _ = checks([down] * 8 + [healthy()])
        self.assertIn("may not have reached it; resend them", seen[8][1][0])
        short, _ = checks([down] * 4 + [healthy()])
        self.assertNotIn("resend them", short[4][1][0])

    def test_a_stopped_plugin_is_enabled(self):
        seen, _ = checks([healthy(plugin="error", gateway=None)] * 2)
        self.assertEqual(seen[1][0], [{"kind": "enable_plugin", "problem": "plugin_not_ready"}])

    def test_a_dead_daemon_is_restarted(self):
        down = healthy(units={"beeperd": "active", "muse-gadget": "failed"})
        seen, _ = checks([down, down])
        self.assertEqual(
            seen[1][0],
            [{"kind": "restart_unit", "unit": "muse-gadget", "problem": "unit:muse-gadget"}],
        )

    def test_a_stopped_container_is_reported_and_left_alone(self):
        stopped = {"docker": True, "container": "exited", "units": {}}
        seen, _ = checks([stopped] * 20)
        self.assertTrue(all(not actions for actions, _ in seen))
        self.assertIn("The Paperclip container is exited", seen[1][1][0])
        self.assertEqual(sum(len(alerts) for _, alerts in seen), 1)

    def test_a_dead_api_restarts_the_container_only_after_ten_minutes_and_not_while_starting(self):
        dead = healthy(api=False, containerHealth="unhealthy")
        seen, _ = checks([dead] * 12)
        self.assertEqual(
            [minute for minute, (actions, _) in enumerate(seen) if actions],
            [9],
        )
        self.assertEqual(seen[9][0][0]["kind"], "restart_container")

        starting = healthy(api=False, containerHealth="starting")
        seen, _ = checks([starting] * 14)
        self.assertTrue(all(not actions for actions, _ in seen))

    def test_a_usage_limit_is_reported_once_with_the_providers_words(self):
        limited = healthy(
            runs=[
                {"status": "scheduled_retry", "errorCode": None, "error": None},
                {"status": "cancelled", "errorCode": "provider_limit_wait", "error": "waits"},
                {"status": "failed", "errorCode": "provider_quota", "error": QUOTA},
                {"status": "succeeded", "errorCode": None, "error": None},
            ]
        )
        seen, state = checks([limited] * 3)
        self.assertEqual(len(seen[0][1]), 1)
        self.assertIn("usage limit was reached", seen[0][1][0])
        self.assertIn("try again at Dec 12th, 2026 9:08 AM", seen[0][1][0])
        self.assertNotIn("ACP agent reported", seen[0][1][0])
        self.assertEqual(seen[1:], [([], []), ([], [])])

        # Days later it is still not repeated, and the recovery is announced.
        days_later, state = checks([limited, healthy()], start=1_000_000.0 + 4 * 86_400, state=state)
        self.assertEqual(days_later[0], ([], []))
        self.assertIn("Recovered", days_later[1][1][0])

    def test_provider_limit_reads_the_newest_runs_only(self):
        self.assertIsNone(provider_limit([{"status": "succeeded"}, {"errorCode": "provider_quota"}]))
        self.assertIsNone(
            provider_limit(
                [
                    {"status": "failed", "errorCode": "adapter_failed"},
                    {"status": "failed", "errorCode": "provider_quota", "error": QUOTA},
                ]
            )
        )
        self.assertEqual(
            provider_limit([{"status": "cancelled", "errorCode": "provider_limit_wait"}]), ""
        )
        self.assertIsNone(provider_limit(None))

    def test_a_lasting_problem_is_repeated_after_a_day(self):
        full = healthy(diskPercent=95.0)
        seen, _ = checks([full] * (24 * 60 + 2))
        alerts = [minute for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual(alerts, [0, 24 * 60])
        self.assertIn("(for 1440 min)", seen[24 * 60][1][0])

    def test_a_paused_watchdog_does_nothing(self):
        broken = healthy(plugin="disabled", gateway=None, paused=True)
        seen, state = checks([broken] * 6)
        self.assertEqual(seen, [([], [])] * 6)
        self.assertEqual(state["problems"], {})

    def test_other_findings(self):
        self.assertIn("docker_down", find_problems({"docker": False}))
        self.assertIn("api_key", find_problems(healthy(apiKey=False)))
        self.assertIn("slack_auth", find_problems(healthy(slackAuth=False, slackAuthError="invalid_auth")))
        self.assertIn("clock", find_problems(healthy(clockSynced=False)))
        self.assertIn("memory", find_problems(healthy(memoryAvailableMb=90.0)))
        failing = healthy()
        failing["gateway"] = {**failing["gateway"], "consecutiveFailures": 4, "lastTurn": {"kind": "run_failed"}}
        self.assertIn("turn_failures", find_problems(failing))
        socket_down = healthy()
        socket_down["gateway"] = {**socket_down["gateway"], "socketConnected": False}
        self.assertIn("Socket Mode", find_problems(socket_down)["gateway_unhealthy"])


class EnvFile(unittest.TestCase):
    def test_reads_plain_and_quoted_values(self):
        import tempfile

        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as handle:
            handle.write("# note\nA=one\nB='two words'\nexport C=\"three\"\n\n")
        try:
            self.assertEqual(read_env_file(handle.name), {"A": "one", "B": "two words", "C": "three"})
        finally:
            Path(handle.name).unlink()
        self.assertEqual(read_env_file("/nonexistent/env"), {})


if __name__ == "__main__":
    unittest.main()
