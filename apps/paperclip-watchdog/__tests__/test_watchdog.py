"""The watchdog's rules: what it repairs, what it reports, and when it stays quiet."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from watchdog import DEFAULT_CONFIG, Host, evaluate, find_problems, provider_limit, read_env_file  # noqa: E402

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
        "outsideMonitor": True,
        "outsideMonitorError": "",
        "outsideMonitorSlack": "",
        "outsideMonitorChecking": True,
        "pluginFiles": True,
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

    def test_an_outside_monitor_that_refuses_reports_is_reported_after_ten_checks(self):
        refused = healthy(outsideMonitor=False, outsideMonitorError="HTTP 401")
        seen, _ = checks([refused] * 12 + [healthy()])
        self.assertTrue(all(not actions for actions, _ in seen))
        alerts = [(minute, alerts) for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual([minute for minute, _ in alerts], [9, 12])
        self.assertIn("does not take this server's reports (HTTP 401)", alerts[0][1][0])
        self.assertIn("nothing would tell you if the server went down", alerts[0][1][0])
        self.assertIn("Recovered", alerts[1][1][0])
        # A blip of a few checks is not worth a message.
        blip, _ = checks([refused] * 5 + [healthy()] * 3)
        self.assertEqual([alerts for _, alerts in blip], [[]] * 8)

    def test_an_outside_monitor_that_cannot_write_to_slack_is_reported(self):
        mute = healthy(outsideMonitorSlack="invalid_auth")
        self.assertIn(
            "cannot send Slack messages (invalid_auth)", find_problems(mute)["outside_monitor"]
        )
        stopped = healthy(outsideMonitorChecking=False)
        self.assertIn("has stopped checking them", find_problems(stopped)["outside_monitor"])
        # It is found whatever else is wrong, Docker included.
        self.assertEqual(
            sorted(find_problems({"docker": False, "outsideMonitor": False})),
            ["docker_down", "outside_monitor"],
        )
        # A host with no outside monitor set up has nothing to report about it.
        self.assertNotIn("outside_monitor", find_problems({"docker": True, "container": "running"}))

    def test_plugin_files_changed_by_hand_are_reported_but_not_during_an_install(self):
        changed = healthy(pluginFiles=False)
        # An install swaps the files up to two minutes before it records them.
        install, _ = checks([changed] * 3 + [healthy()] * 3)
        self.assertEqual([alerts for _, alerts in install], [[]] * 6)
        seen, _ = checks([changed] * 6)
        self.assertTrue(all(not actions for actions, _ in seen))
        alerts = [(minute, alerts) for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual([minute for minute, _ in alerts], [4])
        self.assertIn("are not the ones its installer put there", alerts[0][1][0])
        self.assertIn("--rollback", alerts[0][1][0])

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


class Heartbeat(unittest.TestCase):
    """The report to the outside monitor, against a monitor that answers here."""

    def setUp(self):
        import http.server
        import tempfile
        import threading

        test = self
        self.answer = (200, {"ok": True, "slack": "ok"})
        self.received = []

        class Monitor(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                test.received.append(
                    (self.path, self.headers.get("Authorization"), self.rfile.read(length).decode())
                )
                status, body = test.answer
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(__import__("json").dumps(body).encode())

            def log_message(self, *args):
                pass

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Monitor)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.dir = tempfile.TemporaryDirectory()
        self.env = Path(self.dir.name) / "env"
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/beat"
        self.env.write_text(
            f"PAPERCLIP_WATCHDOG_HEARTBEAT_URL='{self.url}'\nPAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN='secret'\n"
        )

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def host(self, env_file=None):
        return Host(
            {
                **DEFAULT_CONFIG,
                "tokenFile": "/nonexistent/token",
                "envFile": str(env_file or self.env),
            }
        )

    def test_a_report_carries_the_token_and_what_the_watchdog_sees(self):
        report = {"problems": ["disk"], "paused": False}
        self.assertEqual(
            self.host().heartbeat(report),
            {"ok": True, "error": "", "slack": "", "checking": True},
        )
        self.assertEqual(
            self.received, [("/beat", "Bearer secret", '{"problems": ["disk"], "paused": false}')]
        )

    def test_a_monitor_that_cannot_reach_slack_says_so(self):
        self.answer = (200, {"ok": True, "slack": "invalid_auth"})
        self.assertEqual(
            self.host().heartbeat({}),
            {"ok": True, "error": "", "slack": "invalid_auth", "checking": True},
        )
        self.answer = (200, {"ok": True, "slack": "ok", "checking": False})
        self.assertEqual(
            self.host().heartbeat({}), {"ok": True, "error": "", "slack": "", "checking": False}
        )

    def test_a_refused_or_unreachable_monitor_is_an_error_not_a_crash(self):
        self.answer = (401, {"error": "unauthorized"})
        self.assertEqual(
            self.host().heartbeat({}),
            {"ok": False, "error": "HTTP 401", "slack": "", "checking": True},
        )
        self.answer = (200, {"unexpected": True})
        self.assertEqual(self.host().heartbeat({})["error"], "unexpected answer")
        self.env.write_text(
            "PAPERCLIP_WATCHDOG_HEARTBEAT_URL='http://127.0.0.1:1/beat'\nPAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN='secret'\n"
        )
        gone = self.host().heartbeat({})
        self.assertFalse(gone["ok"])
        self.assertTrue(gone["error"].startswith("unreachable: "))

    def test_a_host_with_no_monitor_set_up_reports_to_no_one(self):
        self.assertIsNone(self.host("/nonexistent/env").heartbeat({}))
        self.env.write_text(f"PAPERCLIP_WATCHDOG_HEARTBEAT_URL='{self.url}'\n")
        self.assertIsNone(self.host().heartbeat({}))
        self.assertEqual(self.received, [])


class PluginFiles(unittest.TestCase):
    """The plugin's bundle against what its installer recorded, in a volume made here."""

    def setUp(self):
        import tempfile

        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        self.worker = self.root / "custom-plugins/paperclip-plugin-leon/dist/worker.js"
        self.record = self.root / "leon-plugin/plugin-installs/current.json"
        self.worker.parent.mkdir(parents=True)
        self.record.parent.mkdir(parents=True)
        self.host = Host(
            {**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": str(self.root)}
        )

    def tearDown(self):
        self.dir.cleanup()

    def install(self, code):
        import hashlib
        import json

        self.worker.write_text(code)
        self.record.write_text(
            json.dumps({"workerSha256": hashlib.sha256(code.encode()).hexdigest()})
        )

    def test_the_installed_bundle_matches_and_a_hand_copied_one_does_not(self):
        self.install("// installed")
        self.assertIs(self.host.plugin_files(), True)
        self.worker.write_text("// copied in by hand")
        self.assertIs(self.host.plugin_files(), False)

    def test_nothing_is_claimed_without_a_record_or_a_bundle(self):
        self.assertIsNone(self.host.plugin_files())
        self.worker.write_text("// never installed by the script")
        self.assertIsNone(self.host.plugin_files())
        self.record.write_text("not json")
        self.assertIsNone(self.host.plugin_files())
        self.record.write_text("{}")
        self.assertIsNone(self.host.plugin_files())
        self.install("// installed")
        self.worker.unlink()
        self.assertIsNone(self.host.plugin_files())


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
