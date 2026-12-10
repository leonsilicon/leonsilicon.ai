"""The watchdog's rules: what it repairs, what it reports, and when it stays quiet."""

import contextlib
import http.client
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from watchdog import (  # noqa: E402
    CREDENTIALS,
    DEFAULT_CONFIG,
    MINUTE,
    RULES,
    Host,
    beeperd_parts,
    beeperd_trouble,
    credential_answers,
    evaluate,
    find_problems,
    main,
    muse_link,
    muse_link_trouble,
    muse_unpaired,
    notices,
    orca_trouble,
    provider_limit,
    read_env_file,
    state_before,
    usage_still_high,
    usage_windows,
)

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


@contextlib.contextmanager
def a_host(state=None, **answers):
    """A whole check (`main`) against a host that answers what `answers` say, and otherwise sees a
    healthy host whose providers say nothing. Gives (the state file, the messages sent to Leon)."""
    with tempfile.TemporaryDirectory() as folder, contextlib.ExitStack() as stack:
        config = Path(folder, "config.json")
        kept = Path(folder, "state.json")
        config.write_text(
            json.dumps({"stateFile": str(kept), "pauseFile": str(Path(folder, "paused")), "tokenFile": "/nonexistent"})
        )
        if state is not None:
            kept.write_text(json.dumps(state))
        sent = []
        # What `main` asks about itself is left out of what the host sees.
        seen = {key: value for key, value in healthy().items() if key != "slackAuth"}
        host = {
            "observe": lambda self: dict(seen),
            "plugin_env": lambda self: {},
            "slack_auth": lambda self: (None, ""),
            "tailscale_key_days": lambda self: (False, None),
            "connections": lambda self: None,
            "usage": lambda self: None,
            "waiting_issues": lambda self: None,
            "parked_issues": lambda self: None,
            "ask_box_check": lambda self, at_ms: True,
            "credentials": lambda self, only=None: {},
            "far_end": lambda self, name: None,
            "heartbeat": lambda self, report: None,
            "notify": lambda self, text: sent.append(text) or True,
            **answers,
        }
        stack.enter_context(mock.patch.object(sys, "argv", ["watchdog.py", "--config", str(config)]))
        stack.enter_context(mock.patch("builtins.print"))
        for name, answer in host.items():
            stack.enter_context(mock.patch.object(Host, name, answer))
        yield kept, sent


def without(obs, *keys):
    return {key: value for key, value in obs.items() if key not in keys}


def wrong(parts):
    """Of a daemon's parts that were looked at, the ones that do not work."""
    return {part: why for part, why in parts.items() if why}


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

    def test_a_long_outage_says_what_happens_to_the_messages_sent_meanwhile(self):
        down = healthy(plugin="error", gateway=None)
        seen, _ = checks([down] * 8 + [healthy()])
        self.assertIn("The agent reads back the Slack messages sent meanwhile", seen[8][1][0])
        short, _ = checks([down] * 4 + [healthy()])
        self.assertNotIn("reads back", short[4][1][0])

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

    def test_an_allowance_nearly_used_up_is_reported_once_before_the_limit(self):
        used = lambda percent, hours=100.0: healthy(
            usage=[
                {
                    "account": "My OpenAI subscription",
                    "label": "Weekly limit",
                    "usedPercent": percent,
                    "resetsAt": 1_797_084_506.0,
                    "hoursToReset": hours,
                },
                {"account": "My OpenAI subscription", "label": "5h limit", "usedPercent": 96.0,
                 "resetsAt": 1_796_700_000.0, "hoursToReset": 3.0},
            ],
            usageLimit=80,
            usageMinHours=12,
        )
        seen, state = checks([used(79.0), used(83.0), used(84.0)])
        self.assertEqual(seen[0], ([], []))
        self.assertEqual(len(seen[1][1]), 1)
        self.assertIn("has used 83% of its allowance", seen[1][1][0])
        self.assertIn("(My OpenAI subscription)", seen[1][1][0])
        self.assertIn("<!date^1797084506^{date_short_pretty} at {time}|Dec 12 at 14:08 UTC>", seen[1][1][0])
        self.assertEqual(seen[2], ([], []))

        # It is not repeated the next day, and the reset is announced.
        later, state = checks([used(93.0), used(2.0)], start=1_000_000.0 + 86_400, state=state)
        self.assertEqual(later[0], ([], []))
        self.assertEqual(len(later[1][1]), 1)
        self.assertIn("Recovered", later[1][1][0])

    def test_an_allowance_that_resets_within_hours_is_not_reported(self):
        short = healthy(
            usage=[{"account": "A", "label": "5h limit", "usedPercent": 100.0,
                    "resetsAt": 1_796_700_000.0, "hoursToReset": 4.5}],
            usageLimit=80,
            usageMinHours=12,
        )
        self.assertEqual(checks([short] * 3)[0], [([], [])] * 3)
        # Nor is one whose reset has passed and whose numbers are therefore old.
        old = healthy(usage=[{**short["usage"][0], "hoursToReset": -2.0}], usageLimit=80, usageMinHours=12)
        self.assertEqual(find_problems(old), {})

    def test_under_the_limit_itself_the_warning_says_nothing_more(self):
        window = {"account": "A", "label": "Weekly limit", "usedPercent": 91.0,
                  "resetsAt": 1_797_084_506.0, "hoursToReset": 100.0}
        warned = healthy(usage=[window], usageLimit=80, usageMinHours=12)
        limited = healthy(
            usage=[{**window, "usedPercent": 100.0}],
            usageLimit=80,
            usageMinHours=12,
            runs=[{"status": "failed", "errorCode": "provider_quota", "error": QUOTA}],
        )
        seen, state = checks([warned, limited, limited])
        self.assertIn("has used 91%", seen[0][1][0])
        # The limit is reported, and the warning is neither repeated nor called over.
        self.assertEqual(len(seen[1][1]), 1)
        self.assertIn("usage limit was reached", seen[1][1][0])
        self.assertEqual(seen[2], ([], []))
        self.assertIn("usage_high:A/Weekly limit", state["problems"])

        # A host that starts under the limit is not also warned that it is coming.
        fresh, _ = checks([limited])
        self.assertEqual(len(fresh[0][1]), 1)
        self.assertNotIn("has used", fresh[0][1][0])

    def test_a_problem_the_check_cannot_look_for_is_neither_over_nor_new(self):
        limited = healthy(
            runs=[
                {"status": "failed", "errorCode": "provider_quota", "error": QUOTA},
                {"status": "succeeded", "errorCode": None, "error": None},
            ]
        )
        # Paperclip restarts: the container runs, its API does not answer yet, no runs are read.
        restarting = healthy(api=False, containerHealth="starting")
        for key in ("plugin", "gateway", "runs"):
            del restarting[key]
        seen, state = checks([limited, restarting, limited, limited])
        self.assertEqual([len(alerts) for _, alerts in seen], [1, 0, 0, 0])
        self.assertEqual(state["problems"]["provider_limit"]["count"], 3)
        self.assertEqual(state["problems"]["provider_limit"]["since"], 1_000_000.0)
        # Once the runs can be read again and show a success, it is over, and said once.
        after, state = checks([healthy(), healthy()], start=1_000_600.0, state=state)
        self.assertEqual([len(alerts) for _, alerts in after], [1, 0])
        self.assertIn("Recovered", after[0][1][0])
        self.assertEqual(state["problems"], {})

    def test_a_broken_gateway_is_not_called_recovered_while_the_plugin_is_down(self):
        broken = healthy(gateway=None)
        stopped = healthy(plugin="disabled")
        del stopped["gateway"]
        seen, state = checks([broken] * 5 + [stopped, broken, healthy()])
        said = [text for _, alerts in seen for text in alerts]
        self.assertEqual(sum("Recovered" in text for text in said), 1, said)
        self.assertIn("Recovered", seen[7][1][0])
        self.assertEqual(state["problems"], {})

    def test_what_else_a_check_could_not_see_is_kept_too(self):
        cases = {
            "tailscale_key": (healthy(tailscaleKeyDays=3.0), healthy()),
            "slack_auth": (healthy(slackAuth=False), {k: v for k, v in healthy().items() if k != "slackAuth"}),
            "backup_failed": (healthy(backup={"ok": False, "error": "x"}), healthy()),
            "connection:One": (healthy(connections={"One": "Your credential is missing"}), healthy()),
            "container_down": (healthy(container="exited"), {**healthy(), "docker": False, "container": None}),
            # A check of a stopped container never asks its API.
            "api_down": (
                healthy(api=False),
                {k: v for k, v in healthy(container="exited").items() if k not in ("api", "plugin", "gateway", "runs")},
            ),
        }
        for key, (wrong, blind) in cases.items():
            _, state = checks([wrong] * 31)
            self.assertIn(key, state["problems"], key)
            seen, state = checks([blind], start=2_000_000.0, state=state)
            self.assertIn(key, state["problems"], key)
            self.assertFalse(any("Recovered" in text for text in seen[0][1]), (key, seen[0][1]))
        # A unit, the disk and Docker itself are looked at by every check.
        for key, wrong in {
            "unit:beeperd": healthy(units={"beeperd": "failed", "muse-gadget": "active"}),
            "disk": healthy(diskPercent=95.0),
        }.items():
            _, state = checks([wrong] * 12)
            seen, state = checks([healthy()], start=2_000_000.0, state=state)
            self.assertNotIn(key, state["problems"], key)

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

    def test_a_stopped_run_says_nothing_of_the_limit(self):
        stopped = {"status": "cancelled", "errorCode": None, "error": "Cancelled by a board operator"}
        refused = {"status": "failed", "errorCode": "provider_quota", "error": QUOTA}
        # The gateway stops a run for a newer message of Leon's: the limit before it still holds.
        self.assertEqual(provider_limit([stopped, refused]), provider_limit([refused]))
        self.assertIsNotNone(provider_limit([stopped, stopped, refused]))
        # And it does not make a limit of runs that had none.
        self.assertIsNone(provider_limit([stopped]))
        self.assertIsNone(provider_limit([stopped, {"status": "succeeded"}, refused]))
        self.assertIsNone(provider_limit([stopped, {"status": "failed", "errorCode": "adapter_failed"}, refused]))
        self.assertIsNone(provider_limit([stopped, {"status": "timed_out"}, refused]))

    def test_a_run_stopped_during_the_limit_does_not_end_it_for_leon(self):
        refused = {"status": "failed", "errorCode": "provider_quota", "error": QUOTA}
        stopped = {"status": "cancelled", "errorCode": None}
        seen, state = checks([healthy(runs=[refused])] * 2)
        self.assertIn("provider_limit", state["problems"])
        seen, state = checks([healthy(runs=[stopped, refused])] * 2, start=2_000_000.0, state=state)
        self.assertIn("provider_limit", state["problems"])
        self.assertEqual([alerts for _, alerts in seen], [[], []])
        # The next run that works ends it, as before.
        seen, state = checks(
            [healthy(runs=[{"status": "succeeded"}, stopped, refused])], start=2_001_000.0, state=state
        )
        self.assertNotIn("provider_limit", state["problems"])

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


    def test_a_failed_offsite_backup_is_reported_with_its_reason_and_when_one_works_again(self):
        failed = healthy(backup={"ok": False, "error": "The offsite store refused PUT /x: HTTP 507"})
        seen, _ = checks([healthy(backup={"ok": True})] + [failed] * 3 + [healthy(backup={"ok": True})])
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 1, 0, 0, 1])
        self.assertIn("The last offsite backup of Paperclip failed: The offsite store refused", seen[1][1][0])
        self.assertIn("journalctl -u paperclip-backup", seen[1][1][0])
        self.assertIn("Recovered", seen[4][1][0])
        self.assertEqual(find_problems(healthy()), {})

    def test_a_backup_that_copied_a_database_in_use_is_reported_and_repeated_weekly(self):
        raw = healthy(backup={"ok": True, "raw": ["beeperd/state/inbox.db", "leon-plugin/slack-gateway.db"]})
        self.assertEqual(find_problems(healthy(backup={"ok": True, "raw": []})), {})
        problem = find_problems(raw)["backup_raw"]
        self.assertIn("`beeperd/state/inbox.db`, `leon-plugin/slack-gateway.db`", problem)
        self.assertIn("they were copied while in use", problem)
        one = find_problems(healthy(backup={"ok": True, "raw": ["a.db"]}))["backup_raw"]
        self.assertIn("it was copied while in use", one)
        # A backup that failed says so alone: what it copied went nowhere.
        failed = healthy(backup={"ok": False, "error": "no store", "raw": ["a.db"]})
        self.assertEqual(list(find_problems(failed)), ["backup_failed"])
        self.assertEqual(RULES["backup_raw"], {"alert": 1, "remind": 7 * 24 * 60 * MINUTE})

    def test_dumps_that_stop_or_fill_the_disk_are_reported(self):
        self.assertEqual(find_problems(healthy(dumpAgeHours=2.0, dumpsMb=2200.0)), {})
        stale = find_problems(healthy(dumpAgeHours=14.2))
        self.assertIn("has not written a database backup for 14 hours", stale["dump_stale"])
        large = find_problems(healthy(dumpsMb=9216.0))
        self.assertIn("take 9.0 GB of the server's disk", large["dumps_large"])
        self.assertIn("Backup retention", large["dumps_large"])

    def test_a_broken_connection_is_reported_after_half_an_hour_and_then_weekly(self):
        broken = healthy(connections={"Dropbox": "Your credential is missing. Reconnect this connection"})
        seen, state = checks([broken] * (8 * 24 * 60))
        told = [minute for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual(told, [29, 29 + 7 * 24 * 60])
        self.assertIn("Paperclip's connection “Dropbox” is broken (Your credential is missing", seen[29][1][0])
        self.assertIn("or disable it there", seen[29][1][0])
        mended, _ = checks([healthy(connections={})], state=state, start=1_000_000.0 + 60 * 8 * 24 * 60)
        self.assertIn("Recovered", mended[0][1][0])
        # One that mends itself within the half hour is never mentioned.
        brief, _ = checks([broken] * 20 + [healthy(connections={})])
        self.assertEqual([alerts for _, alerts in brief if alerts], [])

    def test_a_tailscale_key_about_to_expire_is_reported(self):
        self.assertEqual(find_problems(healthy(tailscaleKeyDays=174.0)), {})
        soon = find_problems(healthy(tailscaleKeyDays=20.4))
        self.assertIn("Tailscale key expires in 20 days", soon["tailscale_key"])
        gone = find_problems(healthy(tailscaleKeyDays=-0.5))
        self.assertIn("Tailscale key has expired", gone["tailscale_key"])
        seen, _ = checks([healthy(tailscaleKeyDays=20.0)] * (8 * 24 * 60))
        self.assertEqual([minute for minute, (_, alerts) in enumerate(seen) if alerts], [0, 7 * 24 * 60])


class Repairs(unittest.TestCase):
    DOWN = dict(units={"beeperd": "failed", "muse-gadget": "active"})

    def test_a_problem_that_comes_back_after_its_repair_is_told_and_not_repaired_again_at_once(self):
        down, up = healthy(**self.DOWN), healthy()
        seen, state = checks([down, down, up, down, down, down, up, down, down])
        self.assertEqual([action["kind"] for action in seen[1][0]], ["restart_unit"])
        self.assertEqual(seen[1][1], [], "a repair that works is made quietly")
        self.assertEqual(seen[2], ([], []))
        # Back: where it would restart again, it says so and waits out the least time between two.
        self.assertEqual(seen[3], ([], []))
        self.assertEqual(seen[4][0], [])
        self.assertEqual(len(seen[4][1]), 1)
        self.assertIn("It is back 3 min after I restarted it", seen[4][1][0])
        self.assertEqual(seen[5], ([], []))
        self.assertIn("Recovered", seen[6][1][0])
        # Flapping is told once a day, not at every turn.
        self.assertEqual(seen[7], ([], []))
        self.assertEqual(seen[8], ([], []))
        self.assertEqual(sorted(state["repairs"]), ["unit:beeperd"])

    def test_the_least_time_between_two_repairs_holds_when_the_problem_went_away_between(self):
        broken = healthy(daemons={"beeperd": "its sync with Beeper last worked 12 min ago"})
        # Restarted at the fifth check; gone for one check; back for an hour.
        seen, state = checks([broken] * 5 + [healthy(daemons={"beeperd": None})] + [broken] * 60)
        restarts = [index for index, (actions, _) in enumerate(seen) if actions]
        self.assertEqual(restarts, [4])
        # Six hours after the first, it is restarted once more.
        later, _ = checks([broken] * 2, start=1_000_000.0 + 6 * 3600 + 5 * 60, state=state)
        self.assertEqual([action["kind"] for action in later[0][0]], ["restart_unit"])

    def test_a_repair_kept_with_its_problem_by_an_older_watchdog_still_counts(self):
        state = {"problems": {"unit:beeperd": {"since": 999_000.0, "count": 5, "actedAt": 999_900.0, "acted": "restart_unit"}}}
        seen, state = checks([healthy(**self.DOWN)], state=state)
        self.assertEqual(seen[0][0], [])
        self.assertEqual(state["repairs"]["unit:beeperd"]["at"], 999_900.0)

    def test_a_repair_is_forgotten_after_a_day(self):
        state = {"repairs": {"unit:beeperd": {"at": 1_000_000.0 - 25 * 3600, "kind": "restart_unit"}}}
        _, state = checks([healthy()], state=state)
        self.assertEqual(state["repairs"], {})

    def test_after_a_pause_every_count_starts_again(self):
        down = healthy(**self.DOWN)
        paused = healthy(**self.DOWN, paused=True)
        # Seen once, then paused while someone worked on it: the first look afterwards repairs nothing.
        seen, _ = checks([down, paused, paused, down, down])
        self.assertEqual([actions for actions, _ in seen[:4]], [[], [], [], []])
        self.assertEqual([action["kind"] for action in seen[4][0]], ["restart_unit"])

    def test_a_daemon_someone_disabled_is_left_alone_and_not_reported(self):
        off = healthy(units={"beeperd": "disabled", "muse-gadget": "active"}, daemons={"beeperd": "x"})
        self.assertEqual(find_problems(off), {})
        seen, _ = checks([off] * 20)
        self.assertEqual(seen, [([], [])] * 20)

    def test_a_part_of_a_daemon_no_restart_mends_is_told_and_nothing_is_restarted(self):
        broken = healthy(daemonParts={"beeperd": {"service x2slack": "it fails each time it looks"}})
        seen, state = checks([broken] * 12 + [healthy(daemonParts={"beeperd": {"service x2slack": ""}})])
        self.assertTrue(all(actions == [] for actions, _ in seen))
        self.assertEqual([len(alerts) for _, alerts in seen[:10]], [0] * 9 + [1])
        self.assertIn(
            "The host daemon `beeperd` runs, but its service x2slack does not work: it fails each time it looks.",
            seen[9][1][0],
        )
        self.assertIn("A restart does not mend that", seen[9][1][0])
        self.assertIn("Recovered", seen[12][1][0])
        # A daemon that could not be asked says nothing about its parts, and neither does one that
        # was asked and could not judge this part: after a start its record is empty.
        for unseen in (healthy(), healthy(daemonParts={"beeperd": {"service wechat2slack": ""}})):
            seen, state = checks([broken] * 10 + [unseen])
            self.assertEqual(seen[10], ([], []))
            self.assertIn("service:beeperd/service x2slack", state["problems"])
        # A daemon that is down is the unit's problem.
        down = healthy(daemonParts=broken["daemonParts"], units={"beeperd": "failed", "muse-gadget": "active"})
        self.assertEqual(sorted(find_problems(down)), ["unit:beeperd"])

    LINK_DOWN = dict(daemons={"muse-gadget": "its link to the Muse has been down for 12 min"})
    # A link the Muse refuses says nothing of the daemon as a whole: no restart mends it.
    LINK_REFUSED = dict(
        daemons={},
        daemonParts={"muse-gadget": {"link to the Muse": "the Muse answers 401; pair it again from a Mac"}},
    )
    LINK_FINE = dict(daemons={"muse-gadget": None}, daemonParts={"muse-gadget": {"link to the Muse": ""}})

    def test_trouble_that_moves_from_a_daemon_to_one_of_its_parts_is_not_over(self):
        down, refused, fine = healthy(**self.LINK_DOWN), healthy(**self.LINK_REFUSED), healthy(**self.LINK_FINE)
        # Restarted at the fifth check and told at the tenth. Then the Muse answers 401: the same
        # link, still down, now for a reason no restart mends.
        seen, state = checks([down] * 10 + [refused] * 3 + [down] * 3 + [refused] * 7 + [fine])
        self.assertEqual([index for index, (actions, _) in enumerate(seen) if actions], [4])
        self.assertIn("I restarted it, and it did not help.", seen[9][1][0])
        self.assertEqual(seen[10:22], [([], [])] * 12, "neither recovered nor back while it moves")
        self.assertIn("`muse-gadget` runs, but its link to the Muse does not work", seen[22][1][0])
        self.assertEqual(len(seen[23][1]), 2)
        self.assertTrue(all("Recovered" in text for text in seen[23][1]))
        self.assertEqual(state["problems"], {})

    def test_a_daemon_whose_trouble_was_for_a_while_one_of_its_parts_is_not_said_to_be_back(self):
        down, refused = healthy(**self.LINK_DOWN), healthy(**self.LINK_REFUSED)
        seen, _ = checks([down] * 5 + [refused] + [down] * 10)
        self.assertEqual([index for index, (actions, _) in enumerate(seen) if actions], [4])
        said = [text for _, alerts in seen for text in alerts]
        self.assertEqual(len(said), 1)
        self.assertNotIn("It is back", said[0])
        self.assertIn("I restarted it, and it did not help.", said[0])

    def test_a_part_that_stays_broken_does_not_keep_its_daemons_other_trouble_alive(self):
        # The third review: the Beeper daemon has nine services. One that is broken for good must
        # not keep an outage of the sync on record once the sync works again.
        feed = {"beeperd": {"service wechat2slack": "it fails each time it looks"}}
        sync = healthy(daemons={"beeperd": "its sync with Beeper last worked 12 min ago"})
        fine = healthy(daemons={"beeperd": None}, daemonParts=feed)
        seen, state = checks([fine] * 10 + [sync] * 10 + [fine])
        self.assertIn("service wechat2slack", seen[9][1][0])
        self.assertEqual([index for index, (actions, _) in enumerate(seen) if actions], [14])
        self.assertIn("its sync with Beeper", seen[19][1][0])
        self.assertIn("Recovered after I restarted it", seen[20][1][0])
        self.assertEqual(sorted(state["problems"]), ["service:beeperd/service wechat2slack"])
        # Seven hours on, one status that does not answer is the first check of a new problem.
        blip = healthy(daemons={"beeperd": "its status command does not answer"}, daemonParts={})
        later, state = checks([blip, fine], start=1_000_000.0 + 7 * 3600, state=state)
        self.assertEqual(later, [([], []), ([], [])])
        # And a new outage of the sync is told as new, with no repair claimed that was not made.
        again, _ = checks([sync] * 4, start=1_000_000.0 + 9 * 3600, state=state)
        self.assertTrue(all("did not help" not in text for _, alerts in again for text in alerts))

    def test_a_restart_of_the_daemon_is_not_a_recovery_of_its_parts(self):
        broken = {"service x2slack": "it fails each time it looks", "service linear-issue-metadata": "it last worked 16 min ago"}
        before = healthy(daemons={"beeperd": None}, daemonParts={"beeperd": broken})
        # Just started: its services' records are empty, so nothing is said of them.
        started = healthy(daemons={"beeperd": None}, daemonParts={"beeperd": {}})
        mended = healthy(daemons={"beeperd": None}, daemonParts={"beeperd": {"service x2slack": "", **{"service linear-issue-metadata": broken["service linear-issue-metadata"]}}})
        seen, state = checks([before] * 10 + [started] * 10 + [mended])
        self.assertEqual(len(seen[9][1]), 2)
        self.assertEqual(seen[10:20], [([], [])] * 10)
        self.assertEqual(len(seen[20][1]), 1)
        self.assertIn("Recovered", seen[20][1][0])
        self.assertIn("x2slack", seen[20][1][0])
        self.assertEqual(sorted(state["problems"]), ["service:beeperd/service linear-issue-metadata"])

    def test_a_daemon_whose_pairing_is_then_found_lost_is_not_called_recovered(self):
        # 2026-12-07: the unit failed, and then its log said the pairing was revoked.
        failed = healthy(units={"beeperd": "active", "muse-gadget": "failed"}, unpaired=[])
        lost = healthy(units={"beeperd": "active", "muse-gadget": "failed"}, unpaired=["muse-gadget"])
        seen, state = checks([failed] * 4 + [lost] * 3)
        self.assertIn("`muse-gadget` is failed", seen[3][1][0])
        self.assertEqual(len(seen[4][1]), 1)
        self.assertIn("lost its pairing", seen[4][1][0])
        self.assertEqual(seen[5:], [([], []), ([], [])])
        self.assertIn("unit:muse-gadget", state["problems"])
        # The same when it ran without working before.
        down = healthy(daemons={"muse-gadget": "its link to the Muse has been down for 29 min"}, unpaired=[])
        hidden = healthy(daemons={"muse-gadget": None}, unpaired=["muse-gadget"])
        seen, state = checks([down] * 10 + [hidden] * 2)
        self.assertTrue(all("Recovered" not in text for _, alerts in seen for text in alerts))
        # Paired again and working: both are over.
        over, state = checks([healthy(daemons={"muse-gadget": None}, unpaired=[])], state=state)
        self.assertEqual(sorted("Recovered" in text for text in over[0][1]), [True, True])
        self.assertEqual(state["problems"], {})

    DISK = dict(diskPercent=93.0, memoryAvailableMb=90.0, tailscaleKeyDays=3.0, credentials={"LINEAR_API_KEY": "HTTP 401"})

    def test_a_docker_that_does_not_answer_hides_nothing_of_the_host_and_ends_nothing(self):
        full = healthy(**self.DISK)
        # `Host.observe` stops at a Docker that does not answer: no container, API, plugin or runs.
        mute = {**without(full, "container", "containerHealth", "api", "plugin", "gateway", "runs"), "docker": False, "container": None}
        self.assertEqual(
            sorted(find_problems(mute)),
            ["credential:LINEAR_API_KEY", "disk", "docker_down", "memory", "tailscale_key"],
        )
        seen, state = checks([full] * 5 + [mute] + [full] * 5)
        self.assertEqual(sum(len(alerts) for _, alerts in seen[:5]), 4)
        self.assertEqual(seen[5:], [([], [])] * 6)

    def test_a_unit_that_stays_down_through_a_docker_blip_is_not_said_to_be_back(self):
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        mute = {**without(down, "container", "containerHealth", "api", "plugin", "gateway", "runs"), "docker": False, "container": None}
        self.assertEqual(sorted(find_problems(mute)), ["docker_down"])
        seen, state = checks([down, down, mute, down, down, down])
        self.assertEqual([index for index, (actions, _) in enumerate(seen) if actions], [1])
        said = [text for _, alerts in seen for text in alerts]
        self.assertTrue(all("It is back" not in text and "Recovered" not in text for text in said), said)

    def test_the_daemons_of_a_container_that_is_stopped_are_not_restarted_or_told(self):
        stopped = healthy(container="exited", units={"beeperd": "failed", "muse-gadget": "activating"})
        self.assertEqual(sorted(find_problems(stopped)), ["container_down"])
        seen, _ = checks([stopped] * 6)
        self.assertTrue(all(actions == [] for actions, _ in seen))
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 1, 0, 0, 0, 0])

    def test_a_check_that_could_not_look_breaks_the_row_of_checks_that_earns_a_repair(self):
        why = "its sync with Beeper last worked 12 min ago"
        broken = healthy(daemons={"beeperd": why})
        # Seen four times, then the unit dies and is restarted. The new process gets its five checks.
        dead = healthy(units={"beeperd": "failed", "muse-gadget": "active"}, daemons={})
        seen, state = checks([broken] * 4 + [dead, dead] + [broken] * 5)
        restarts = [(index, action["problem"]) for index, (actions, _) in enumerate(seen) for action in actions]
        self.assertEqual(restarts, [(5, "unit:beeperd"), (10, "daemon:beeperd")])
        # A problem without a repair keeps its count: only what it takes to be told.
        part = healthy(daemonParts={"beeperd": {"service x2slack": "y"}})
        seen, _ = checks([part] * 9 + [healthy()] + [part])
        self.assertEqual(len(seen[10][1]), 1)

    def test_a_restart_of_the_container_starts_its_daemons_counts_again(self):
        dead = healthy(api=False, containerHealth="unhealthy", daemons={"beeperd": "x"}, units={"beeperd": "active", "muse-gadget": "failed"})
        state = {"problems": {"api_down": {"since": 1.0, "count": 9}, "daemon:beeperd": {"since": 1.0, "count": 3}}}
        seen, state = checks([dead], state=state)
        self.assertEqual([action["kind"] for action in seen[0][0]], ["restart_container"])
        self.assertEqual(state["problems"]["daemon:beeperd"]["count"], 0)
        self.assertEqual(state["problems"]["unit:muse-gadget"]["count"], 0)
        self.assertEqual(state["problems"]["api_down"]["count"], 10)

    def test_a_repair_made_before_this_problem_began_is_not_one_that_did_not_help(self):
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        # The restart on record is two minutes old, and this failure began one minute ago.
        state = {
            "problems": {"unit:beeperd": {"since": 1_000_000.0 - 60, "count": 3, "acted": "restart_unit"}},
            "repairs": {"unit:beeperd": {"at": 1_000_000.0 - 120, "kind": "restart_unit"}},
        }
        seen, _ = checks([down], state=state)
        self.assertEqual(seen[0], ([], [":warning: The host daemon `beeperd` is failed."]))
        # Made while it lasted, it is.
        state["repairs"]["unit:beeperd"]["at"] = 1_000_000.0 - 30
        seen, _ = checks([down], state=state)
        self.assertEqual(seen[0][1], [":warning: The host daemon `beeperd` is failed. I restarted it, and it did not help."])

    def test_a_daemon_disabled_while_it_was_down_is_not_called_recovered(self):
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        off = healthy(units={"beeperd": "disabled", "muse-gadget": "active"})
        seen, state = checks([down] * 4 + [off, off])
        self.assertEqual(len(seen[3][1]), 1)
        self.assertEqual(seen[4:], [([], []), ([], [])])
        self.assertEqual(state["problems"], {})
        # What it did not do while it ran, and a part of it, are dropped the same way.
        broken = healthy(daemons={"beeperd": "x"}, daemonParts={"beeperd": {"service x2slack": "y"}})
        seen, state = checks([broken] * 10 + [off])
        self.assertEqual(len(seen[9][1]), 2)
        self.assertEqual(seen[10], ([], []))
        self.assertEqual(state["problems"], {})

    def test_a_disabled_daemon_has_no_pairing_to_report(self):
        paired = healthy(unpaired=["muse-gadget"])
        off = healthy(units={"beeperd": "active", "muse-gadget": "disabled"}, unpaired=["muse-gadget"])
        self.assertEqual(sorted(find_problems(paired)), ["pairing:muse-gadget"])
        self.assertEqual(find_problems(off), {})
        seen, state = checks([paired, off])
        self.assertEqual(len(seen[0][1]), 1)
        self.assertEqual(seen[1], ([], []))
        self.assertEqual(state["problems"], {})

    def test_a_repair_ordered_at_this_check_is_not_said_to_have_failed(self):
        # In the least time between two repairs, the count passes where the message is due, and
        # the repair and the message then fall on one check.
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        state = {"problems": {"unit:beeperd": {"since": 999_000.0, "count": 3}}}
        seen, _ = checks([down], state=state)
        self.assertEqual([action["kind"] for action in seen[0][0]], ["restart_unit"])
        self.assertEqual(seen[0][1], [":warning: The host daemon `beeperd` is failed."])

    def test_failed_turns_are_over_only_when_a_turn_has_worked(self):
        gateway = healthy()["gateway"]
        failing = healthy(gateway={**gateway, "consecutiveFailures": 4, "lastTurn": {"ok": False, "kind": "run_failed"}})
        # A reload of the plugin, which the watchdog makes itself, starts the gateway's count again.
        reloaded = healthy(gateway={**gateway, "consecutiveFailures": 0, "lastTurn": None})
        worked = healthy(gateway={**gateway, "consecutiveFailures": 0, "lastTurn": {"ok": True}})
        seen, state = checks([failing, reloaded, reloaded])
        self.assertIn("The last 4 tries to answer in Slack failed (run_failed)", seen[0][1][0])
        self.assertEqual(seen[1:], [([], []), ([], [])])
        self.assertIn("turn_failures", state["problems"])
        seen, state = checks([worked], state=state)
        self.assertIn("Recovered", seen[0][1][0])

    def test_replies_slack_does_not_take_are_reported_and_nothing_is_reloaded(self):
        gateway = healthy()["gateway"]
        waiting = "2 replies are waiting for Slack to take them (Slack did not take the reply (internal_error))"
        refused = healthy(gateway={**gateway, "repliesNotPosted": waiting})
        self.assertEqual(list(find_problems(refused)), ["replies_unposted"])
        # One check is within the gateway's own first tries, and no repair on the host helps.
        seen, state = checks([refused] * 4)
        self.assertTrue(all(not actions for actions, _ in seen))
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 1, 0, 0])
        self.assertIn("Slack is not taking the agent's replies: 2 replies are waiting", seen[1][1][0])
        # A gateway that does not answer says nothing of its replies, so the problem is kept.
        silent = healthy(gateway=None)
        _, state = checks([silent], state=state)
        self.assertIn("replies_unposted", state["problems"])
        seen, state = checks([healthy(gateway={**gateway, "repliesNotPosted": None})], state=state)
        self.assertIn("Recovered", "".join(seen[0][1]))
        self.assertNotIn("replies_unposted", state["problems"])
        # An older gateway has no such field, and other shapes of it are no finding.
        for odd in ({}, {"repliesNotPosted": ""}, {"repliesNotPosted": 3}, {"repliesNotPosted": ["x"]}):
            self.assertNotIn("replies_unposted", find_problems(healthy(gateway={**gateway, **odd})))

    def test_work_the_gateway_does_not_get_to_is_reported_and_nothing_is_reloaded(self):
        gateway = healthy()["gateway"]
        outlived = "1 turn has outlived the gateway's own time limits for more than an hour"
        stuck = healthy(gateway={**gateway, "stuck": outlived})
        self.assertEqual(list(find_problems(stuck)), ["gateway_stuck"])
        # The plugin was loaded again for it while it was among the gateway's problems.
        seen, state = checks([stuck] * 5)
        self.assertTrue(all(not actions for actions, _ in seen))
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 0, 1, 0, 0])
        self.assertIn("has work it does not get to: 1 turn has outlived", seen[2][1][0])
        # A gateway that does not answer says nothing of it, so the problem is kept.
        _, state = checks([healthy(gateway=None)], state=state)
        self.assertIn("gateway_stuck", state["problems"])
        seen, state = checks([healthy(gateway={**gateway, "stuck": None})], state=state)
        self.assertIn("Recovered", "".join(seen[0][1]))
        self.assertNotIn("gateway_stuck", state["problems"])
        # An older gateway has no such field, and other shapes of it are no finding.
        for odd in ({}, {"stuck": ""}, {"stuck": 3}, {"stuck": ["x"]}):
            self.assertNotIn("gateway_stuck", find_problems(healthy(gateway={**gateway, **odd})))

    def test_a_warning_about_usage_is_not_over_because_the_reset_came_near(self):
        window = {"account": "A", "label": "Weekly limit", "usedPercent": 93.0, "resetsAt": 2.0e9}
        key = "usage_high:A/Weekly limit"
        far = healthy(usage=[{**window, "hoursToReset": 100.0}], usageLimit=80, usageMinHours=12, usageStillHigh=[key])
        near = healthy(usage=[{**window, "hoursToReset": 10.0}], usageLimit=80, usageMinHours=12, usageStillHigh=[key])
        reset = healthy(usage=[{**window, "usedPercent": 1.0, "hoursToReset": 160.0}], usageLimit=80, usageMinHours=12, usageStillHigh=[])
        seen, state = checks([far, near, near, reset])
        self.assertEqual(len(seen[0][1]), 1)
        self.assertEqual(seen[1:3], [([], []), ([], [])])
        self.assertIn("Recovered", seen[3][1][0])
        self.assertTrue(usage_still_high([window], key, 80))
        self.assertFalse(usage_still_high([window], "usage_high:A/5h limit", 80))
        self.assertFalse(usage_still_high([{**window, "usedPercent": 10.0}], key, 80))
        self.assertFalse(usage_still_high(None, key, 80))

    def test_a_tailscale_key_whose_expiry_was_turned_off_is_over(self):
        seen, state = checks([healthy(tailscaleKeyDays=3.0), healthy(tailscaleKeyDays=None)])
        self.assertIn("Recovered", seen[1][1][0])
        self.assertNotIn("tailscale_key", state["problems"])


class Acting(unittest.TestCase):
    def host(self):
        return Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent"})

    def test_before_the_container_is_restarted_the_daemons_that_must_finish_are_stopped(self):
        calls = []

        def run(cmd, timeout=30, env=None):
            calls.append(cmd)
            if cmd[:2] == ["systemctl", "is-active"]:
                return (0, "active") if cmd[2] == "muse-gadget" else (3, "inactive")
            return 0, ""

        with mock.patch("watchdog.run", run):
            said = self.host().act({"kind": "restart_container"})
        order = [cmd[:3] if cmd[0] == "systemctl" else cmd[:2] for cmd in calls if cmd[1] != "is-active"]
        self.assertEqual(
            order,
            [["systemctl", "stop", "muse-gadget"], ["docker", "restart"], ["systemctl", "start", "--no-block"]],
        )
        self.assertIn("stopped before, started after: muse-gadget", said)

    def test_only_a_refusal_by_slack_counts_against_the_bots_token(self):
        host = self.host()
        host._plugin_env = {"SLACK_BOT_TOKEN": "xoxb-test"}
        answers = {
            "ok": {"ok": True},
            "refused": {"ok": False, "error": "invalid_auth"},
            "busy": {"ok": False, "error": "internal_error"},
            "limited": {"ok": False, "error": "ratelimited"},
            "away": {"ok": False, "error": "unreachable: timed out", "unreachable": True},
        }
        seen = {}
        for name, body in answers.items():
            with mock.patch.object(Host, "slack", lambda self, token, method, payload, body=body: body):
                seen[name] = host.slack_auth()
        self.assertEqual(seen["ok"], (True, ""))
        self.assertEqual(seen["refused"], (False, "invalid_auth"))
        self.assertEqual(seen["busy"], (None, ""))
        self.assertEqual(seen["limited"], (None, ""))
        self.assertEqual(seen["away"], (None, ""))

    def test_what_a_check_decided_is_saved_before_it_repairs_so_a_check_cut_off_forgets_nothing(self):
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder, "config.json")
            state = Path(folder, "state.json")
            config.write_text(
                json.dumps({"stateFile": str(state), "pauseFile": str(Path(folder, "paused")), "tokenFile": "/nonexistent"})
            )
            state.write_text(json.dumps({"problems": {"unit:beeperd": {"since": 1.0, "count": 3}}}))

            def cut_off(self, action):
                raise KeyboardInterrupt("systemd ended the check")

            patches = [
                mock.patch.object(sys, "argv", ["watchdog.py", "--config", str(config)]),
                mock.patch.object(Host, "observe", lambda self: dict(down)),
                mock.patch.object(Host, "slack_auth", lambda self: (None, "")),
                mock.patch.object(Host, "tailscale_key_days", lambda self: (False, None)),
                mock.patch.object(Host, "heartbeat", lambda self, report: None),
                mock.patch.object(Host, "notify", lambda self, text: True),
                mock.patch.object(Host, "act", cut_off),
            ]
            for patch in patches:
                patch.start()
            try:
                with self.assertRaises(KeyboardInterrupt), mock.patch("builtins.print"):
                    main()
            finally:
                for patch in patches:
                    patch.stop()
            kept = json.loads(state.read_text())
        self.assertEqual(kept["repairs"]["unit:beeperd"]["kind"], "restart_unit")
        # The message the check wrote waits for the next one.
        self.assertEqual(len(kept["pendingAlerts"]), 1)
        self.assertIn("The host daemon `beeperd` is failed", kept["pendingAlerts"][0])

    BOTH_DOWN = dict(units={"beeperd": "failed", "muse-gadget": "failed"})
    BOTH_SEEN = {"problems": {"unit:beeperd": {"since": 1.0, "count": 3}, "unit:muse-gadget": {"since": 1.0, "count": 3}}}

    def test_a_repair_goes_on_record_just_before_it_is_made_and_not_with_the_ones_before_it(self):
        was = {**self.BOTH_SEEN, "repairs": {"unit:muse-gadget": {"at": 1_000_000.0 - 3600, "kind": "restart_unit"}}}
        actions, _, decided = evaluate(healthy(**self.BOTH_DOWN), was, 1_000_000.0)
        self.assertEqual([action["problem"] for action in actions], ["unit:beeperd", "unit:muse-gadget"])
        # Before the first: neither is on record, and the one made an hour ago is as it was.
        first = state_before(decided, was, actions)
        self.assertEqual(first["repairs"], was["repairs"])
        self.assertNotIn("acted", first["problems"]["unit:beeperd"])
        self.assertNotIn("acted", first["problems"]["unit:muse-gadget"])
        self.assertEqual(first["problems"]["unit:beeperd"]["count"], 4)
        # Before the second: the first is.
        second = state_before(decided, was, actions[1:])
        self.assertEqual(second["repairs"]["unit:beeperd"]["at"], 1_000_000.0)
        self.assertEqual(second["problems"]["unit:beeperd"]["acted"], "restart_unit")
        self.assertEqual(second["repairs"]["unit:muse-gadget"], was["repairs"]["unit:muse-gadget"])
        self.assertEqual(state_before(decided, was, []), decided)

    def test_a_check_cut_off_at_its_first_repair_leaves_the_second_to_the_next_check(self):
        down = without(healthy(**self.BOTH_DOWN), "slackAuth")
        made = []

        def act(self, action):
            if not made:
                made.append("cut off")
                raise KeyboardInterrupt("systemd ended the check")
            made.append(action["unit"])
            return "done"

        with a_host(state=self.BOTH_SEEN, observe=lambda self: dict(down), act=act) as (kept, _):
            with self.assertRaises(KeyboardInterrupt):
                main()
            cut = json.loads(kept.read_text())
            self.assertEqual(main(), 0)
        # The one that was running counts as made. The one never begun does not.
        self.assertEqual(sorted(cut["repairs"]), ["unit:beeperd"])
        self.assertNotIn("acted", cut["problems"]["unit:muse-gadget"])
        self.assertEqual(made, ["cut off", "muse-gadget"])

    def test_a_pause_that_comes_while_it_repairs_stops_the_repairs_that_are_left(self):
        down = without(healthy(**self.BOTH_DOWN), "slackAuth")
        made = []
        with a_host(state=self.BOTH_SEEN, observe=lambda self: dict(down)) as (kept, _):
            paused = kept.with_name("paused")

            def act(self, action):
                made.append(action["unit"])
                paused.write_text("someone is working here")
                return "done"

            with mock.patch.object(Host, "act", act):
                self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(made, ["beeperd"])
        self.assertEqual(sorted(state["repairs"]), ["unit:beeperd"])
        self.assertNotIn("acted", state["problems"]["unit:muse-gadget"])

    def test_a_check_cut_off_while_it_sends_sends_no_message_twice(self):
        sent = []

        def notify(self, text):
            if len(sent) == 1:
                raise KeyboardInterrupt("systemd ended the check")
            sent.append(text)
            return True

        with a_host(state={"pendingAlerts": ["first", "second", "third"]}, notify=notify) as (kept, _):
            with self.assertRaises(KeyboardInterrupt):
                main()
            waiting = json.loads(kept.read_text())["pendingAlerts"]
        self.assertEqual(sent, ["first"])
        self.assertEqual(waiting, ["second", "third"])

    def test_a_check_that_fails_itself_says_so_once_a_day_and_ends_as_failed(self):
        def broken(self):
            raise RuntimeError("a state nobody foresaw")

        with a_host(observe=broken) as (kept, sent):
            self.assertEqual(main(), 1)
            self.assertEqual(main(), 1)
            mark = kept.with_name("own-failure")
            self.assertTrue(mark.exists())
        self.assertEqual(len(sent), 1)
        self.assertIn("The watchdog's own check failed", sent[0])
        self.assertIn("RuntimeError: a state nobody foresaw", sent[0])
        # The outside monitor is told at every failed check, whether or not Slack took the message.
        reported = []
        heartbeat = lambda self, report: reported.append(report)
        with a_host(observe=broken, heartbeat=heartbeat, notify=lambda self, text: False):
            self.assertEqual(main(), 1)
            self.assertEqual(main(), 1)
        self.assertEqual(reported, [{"failed": "RuntimeError: a state nobody foresaw"}] * 2)
        # A monitor that cannot be told does not keep the message from Leon.
        with a_host(observe=broken, heartbeat=broken) as (kept, sent):
            self.assertEqual(main(), 1)
        self.assertEqual(len(sent), 1)
        # A failure after the report to the outside monitor is told the same way.
        with a_host(notify=lambda self, text: True), mock.patch("watchdog.evaluate", side_effect=KeyError("since")):
            self.assertEqual(main(), 1)

    def test_the_outside_monitor_hears_how_many_messages_the_last_check_could_not_send(self):
        reported = []
        heartbeat = lambda self, report: reported.append(report)
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active", "kvm-pilot": "active"})
        seen = {key: value for key, value in down.items() if key != "slackAuth"}
        answers = dict(observe=lambda self: dict(seen), heartbeat=heartbeat, act=lambda self, action: "restarted")
        with a_host(notify=lambda self, text: False, **answers) as (kept, _):
            for _ in range(6):
                self.assertEqual(main(), 0)
            waiting = json.loads(kept.read_text())["pendingAlerts"]
            # Slack takes them again: the next check sends them and the one after reports none held.
            with mock.patch.object(Host, "notify", lambda self, text: True):
                self.assertEqual(main(), 0)
                self.assertEqual(main(), 0)
            self.assertEqual(json.loads(kept.read_text())["pendingAlerts"], [])
        self.assertGreaterEqual(len(waiting), 1)
        held = [report["unsent"] for report in reported]
        self.assertEqual(held[0], 0)
        self.assertEqual(held[-2:], [len(waiting), 0])
        self.assertEqual(held[:-1], sorted(held[:-1]), "it only grows while Slack takes nothing")
        self.assertTrue(all("unit:beeperd" in report["problems"] for report in reported))

    def test_a_report_to_the_outside_monitor_that_cannot_be_made_does_not_end_the_check(self):
        def broken(self, report):
            raise RuntimeError("nobody foresaw this")

        with a_host(heartbeat=broken) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(state["outsideMonitor"]["error"], "the report could not be made")
        self.assertIn("outside_monitor", state["problems"])

    def test_systemd_that_does_not_answer_in_time_says_nothing_about_a_daemon(self):
        def run(cmd, timeout=30, env=None):
            if cmd[:2] == ["systemctl", "is-active"]:
                if cmd[2] == "beeperd":
                    return 255, "Command '['systemctl', 'is-active', 'beeperd']' timed out after 10 seconds"
                return (0, "active") if cmd[2] == "kvm-pilot" else (3, "failed")
            if cmd[:2] == ["systemctl", "is-enabled"]:
                return 0, "enabled"
            if cmd[:2] == ["systemctl", "show"]:
                return 0, "NRestarts=0\nExecMainStartTimestampMonotonic=8049284\nId=kvm-pilot.service"
            return 1, ""

        with mock.patch("watchdog.run", run), mock.patch("watchdog.shutil.disk_usage") as disk:
            disk.return_value = mock.Mock(used=1, total=2)
            units = self.host().observe()["units"]
        self.assertNotIn("beeperd", units)
        self.assertEqual(units["kvm-pilot"], "active")
        self.assertEqual(units["cronometer"], "failed")
        # A daemon whose state is not known is neither restarted nor called recovered.
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        unknown = healthy(units={"muse-gadget": "active"})
        seen, state = checks([unknown] * 3)
        self.assertEqual(seen, [([], [])] * 3)
        seen, state = checks([down] * 4 + [unknown])
        self.assertEqual(seen[4], ([], []))
        self.assertIn("unit:beeperd", state["problems"])

    def test_the_volumes_place_is_kept_for_when_docker_does_not_answer(self):
        with tempfile.TemporaryDirectory() as folder:
            volume = Path(folder, "volume", "leon-plugin")
            volume.mkdir(parents=True)
            (volume / "env").write_text("SLACK_BOT_TOKEN=xoxb-test\n")
            config = {**DEFAULT_CONFIG, "tokenFile": "/nonexistent", "volumeCache": str(Path(folder, "kept"))}
            answers = [(0, str(volume.parent)), (1, "")]
            with mock.patch("watchdog.run", lambda cmd, timeout=30, env=None: answers.pop(0)):
                self.assertEqual(Host(config).plugin_env(), {"SLACK_BOT_TOKEN": "xoxb-test"})
                # Docker no longer says where the volume is. The token that tells Leon is still read.
                silent = Host(config)
                self.assertEqual(silent.plugin_env(), {"SLACK_BOT_TOKEN": "xoxb-test"})
                self.assertTrue(silent.plugin_env_read)
            # With no place on record, the file is unread, which is not the same as empty.
            with mock.patch("watchdog.run", lambda cmd, timeout=30, env=None: (1, "")):
                unread = Host({**config, "volumeCache": str(Path(folder, "none"))})
                self.assertEqual(unread.plugin_env(), {})
                self.assertFalse(unread.plugin_env_read)

    def test_a_refusal_slack_could_not_be_asked_about_again_is_neither_counted_nor_over(self):
        refused = {
            "slackAuth": {"at": time.time() - 60, "ok": False, "error": "invalid_auth"},
            "problems": {"slack_auth": {"since": time.time() - 60, "count": 1, "text": "x"}},
        }
        answers = [(None, ""), (None, ""), (False, "invalid_auth"), (True, "")]
        with a_host(state=refused, slack_auth=lambda self: answers.pop(0)) as (kept, sent):
            counts = []
            for _ in range(4):
                main()
                counts.append(json.loads(kept.read_text())["problems"].get("slack_auth", {}).get("count"))
        # Two checks that Slack did not answer: one refusal still. The second refusal is the one told.
        self.assertEqual(counts, [1, 1, 2, None])
        self.assertEqual(len(sent), 2)
        self.assertIn("Slack refuses the Paperclip bot's token (invalid_auth)", sent[0])
        self.assertIn("Recovered", sent[1])

    def test_how_long_ago_paperclip_checked_its_connections_is_not_said_from_an_old_reading(self):
        now = time.time()
        old = {
            "connections": {"at": now - 3 * 3600, "broken": {}, "checkedAt": now - 3 * 3600 - 60},
            "problems": {"connections_stale": {"since": now - 9 * 3600, "count": 40, "alertedAt": now - 8 * 3600, "text": "x"}},
        }
        down = without(healthy(api=False), "slackAuth")
        # Three hours without Paperclip's API: nothing new is known about its connections.
        with a_host(state=dict(old), observe=lambda self: dict(down)) as (kept, sent):
            main()
            state = json.loads(kept.read_text())
        self.assertEqual(state["problems"]["connections_stale"]["count"], 40)
        self.assertEqual(sent, [])

        def connections(self):
            self.connections_checked = time.time() - 60
            return {}

        fresh = {**old, "connections": {"at": now - 3 * 3600, "broken": {}, "checkedAt": now - 9 * 3600}}
        with a_host(state=fresh, connections=connections) as (kept, sent):
            main()
            state = json.loads(kept.read_text())
        self.assertNotIn("connections_stale", state["problems"])
        self.assertIn("Recovered", sent[0])

    def test_a_request_that_cannot_be_made_or_read_is_no_answer_and_not_a_crash(self):
        host = self.host()
        # An address without its scheme, as a hand-written env file may hold.
        self.assertEqual(host.form("autolinear.example/routine-channels", None, {}), (0, None))
        with tempfile.TemporaryDirectory() as folder:
            env = Path(folder, "env")
            env.write_text("PAPERCLIP_WATCHDOG_HEARTBEAT_URL=paperclip-watchdog.example/beat\nPAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN=t\n")
            reporting = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent", "volume": "/nonexistent", "envFile": str(env)})
            answer = reporting.heartbeat({"problems": [], "paused": False})
        self.assertFalse(answer["ok"])
        self.assertIn("unreachable", answer["error"])
        for failure in (
            http.client.RemoteDisconnected("Remote end closed connection without response"),
            http.client.IncompleteRead(b""),
            http.client.BadStatusLine("x"),
            TimeoutError("timed out"),
        ):
            with mock.patch("watchdog.urllib.request.urlopen", side_effect=failure):
                self.assertEqual(host.form("https://example.invalid/x", {"a": "b"}, {}), (0, None))
                self.assertTrue(host.slack("xoxb-test", "auth.test", {})["unreachable"])

    def test_a_question_that_fails_in_a_way_nobody_foresaw_is_left_out_and_the_check_goes_on(self):
        def broken(self, *args, **kwargs):
            raise RuntimeError("an answer nobody foresaw")

        reported = []
        questions = dict(slack_auth=broken, connections=broken, tailscale_key_days=broken, usage=broken, credentials=broken)
        heartbeat = lambda self, report: reported.append(report)
        with a_host(heartbeat=heartbeat, **questions) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(len(reported), 1, "the outside monitor still hears from the check")
        self.assertEqual(reported[0], {"problems": [], "paused": False, "unsent": 0})
        self.assertEqual(state["problems"], {})
        self.assertEqual(sent, [])

    def test_a_watchdog_paused_while_it_looked_repairs_nothing(self):
        down = healthy(units={"beeperd": "failed", "muse-gadget": "active"})
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder, "config.json")
            state = Path(folder, "state.json")
            paused = Path(folder, "paused")
            config.write_text(json.dumps({"stateFile": str(state), "pauseFile": str(paused), "tokenFile": "/nonexistent"}))
            state.write_text(json.dumps({"problems": {"unit:beeperd": {"since": 1.0, "count": 3}}}))

            def observe(self):
                paused.write_text("someone is working here")
                return dict(down)

            acted = []
            patches = [
                mock.patch.object(sys, "argv", ["watchdog.py", "--config", str(config)]),
                mock.patch.object(Host, "observe", observe),
                mock.patch.object(Host, "slack_auth", lambda self: (None, "")),
                mock.patch.object(Host, "tailscale_key_days", lambda self: (False, None)),
                mock.patch.object(Host, "heartbeat", lambda self, report: None),
                mock.patch.object(Host, "notify", lambda self, text: True),
                mock.patch.object(Host, "act", lambda self, action: acted.append(action) or "done"),
            ]
            for patch in patches:
                patch.start()
            try:
                with mock.patch("builtins.print"):
                    self.assertEqual(main(), 0)
            finally:
                for patch in patches:
                    patch.stop()
            kept = json.loads(state.read_text())
        self.assertEqual(acted, [])
        self.assertEqual(kept["problems"]["unit:beeperd"]["count"], 0)

    def test_a_daemon_that_is_not_active_and_was_disabled_is_seen_as_disabled(self):
        def run(cmd, timeout=30, env=None):
            if cmd[:2] == ["systemctl", "is-active"]:
                return (0, "active") if cmd[2] == "beeperd" else (3, "inactive")
            if cmd[:2] == ["systemctl", "is-enabled"]:
                return (1, "disabled") if cmd[2] == "kvm-pilot" else (0, "enabled")
            if cmd[:2] == ["systemctl", "show"]:
                return 0, "NRestarts=0\nExecMainStartTimestampMonotonic=4425410\nId=beeperd.service"
            return 1, ""

        with mock.patch("watchdog.run", run), mock.patch("watchdog.shutil.disk_usage") as disk:
            disk.return_value = mock.Mock(used=1, total=2)
            units = self.host().observe()["units"]
        self.assertEqual(units["beeperd"], "active")
        self.assertEqual(units["kvm-pilot"], "disabled")
        self.assertEqual(units["cronometer"], "inactive")


class Credentials(unittest.TestCase):
    ENV = {
        "SLACK22MUSE_BOT_TOKEN": "xoxb-muse",
        "SLACK_AUTO_JOIN_USER_TOKEN": "xoxp-leon",
        "LINEAR_API_KEY": "lin_api_x",
        "DROPBOX_TASK_MEMORY_REFRESH_TOKEN": "dropbox-refresh",
        "DROPBOX_TASK_MEMORY_APP_KEY": "dropbox-app",
        "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": "google-refresh",
        "GMAIL_FEED_GOOGLE_CLIENT_ID": "google-client",
        "GMAIL_FEED_GOOGLE_CLIENT_SECRET": "google-secret",
        "OP_SERVICE_ACCOUNT_TOKEN": "ops_x",
        "AUTOLINEAR_TOKEN": "autolinear-token",
        "LEON_PAPERCLIP_API_KEY": "pcp-plugin",
        "LEON_PAPERCLIP_COMPANY_ID": "company 1",
    }

    def host(self, env=None):
        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent"})
        host._plugin_env = dict(self.ENV if env is None else env)
        return host

    def ask(self, slack, http, op, env=None, only=None):
        """Asks with each provider's answer given: Slack's body, (status, body) by host name, and
        the 1Password CLI's (exit code, output)."""
        asked = []

        def form(self, url, fields, headers):
            asked.append((url, fields, headers))
            for name, answer in http.items():
                if name in url:
                    return answer
            return 0, None

        def run(cmd, timeout=30, env=None):
            asked.append((cmd, env))
            return op

        def api(self, method, path, timeout=20, token=None):
            asked.append(("paperclip", method, path, token))
            return http.get("paperclip", (0, None))

        with (
            mock.patch.object(Host, "slack", lambda self, token, method, payload: dict(slack)),
            mock.patch.object(Host, "form", form),
            mock.patch.object(Host, "api", api),
            mock.patch("watchdog.run", run),
        ):
            return self.host(env).credentials(only), asked

    GOOD = {
        "paperclip": (200, []),
        "linear": (200, {"data": {"viewer": {"id": "u1"}}}),
        "dropbox": (200, {"access_token": "a"}),
        "google": (200, {"access_token": "a"}),
        "autolinear": (200, {"channels": {}}),
    }

    def test_every_saved_credential_its_provider_takes_is_fine(self):
        answers, asked = self.ask({"ok": True}, self.GOOD, (0, '{"user_type": "SERVICE_ACCOUNT"}'))
        self.assertEqual(answers, {name: "" for name in CREDENTIALS})
        urls = [url for url, *_ in asked if isinstance(url, str)]
        self.assertIn("https://autolinear.leonsilicon.ai/routine-channels", urls)
        # The token goes to the CLI through the environment, never on the command line.
        cmd, env = next(entry for entry in asked if isinstance(entry[0], list))
        self.assertNotIn("ops_x", " ".join(cmd))
        self.assertEqual(env, {"OP_SERVICE_ACCOUNT_TOKEN": "ops_x"})

    def test_only_a_plain_refusal_counts(self):
        refused, _ = self.ask(
            {"ok": False, "error": "token_revoked"},
            {
                "linear": (401, {"errors": [{"message": "Authentication required"}]}),
                "dropbox": (400, {"error": "invalid_grant", "error_description": "refresh token is invalid or revoked"}),
                "google": (400, {"error": "invalid_grant", "error_description": "Token has been expired or revoked."}),
                "autolinear": (401, {"error": "unauthorized"}),
                "paperclip": (401, {"error": "Agent token did not verify"}),
            },
            (1, "[ERROR] 2026/12/07 (401) Unauthorized: token expired"),
        )
        self.assertEqual(
            refused,
            {
                "SLACK22MUSE_BOT_TOKEN": "token_revoked",
                "SLACK_AUTO_JOIN_USER_TOKEN": "token_revoked",
                "LINEAR_API_KEY": "HTTP 401",
                "DROPBOX_TASK_MEMORY_REFRESH_TOKEN": "invalid_grant",
                "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": "invalid_grant",
                "OP_SERVICE_ACCOUNT_TOKEN": "its sign-in is refused",
                "AUTOLINEAR_TOKEN": "HTTP 401",
                "LEON_PAPERCLIP_API_KEY": "HTTP 401",
            },
        )
        # A provider that is down, busy or limiting says nothing about the credential.
        unclear, _ = self.ask(
            {"ok": False, "error": "ratelimited"},
            {
                "linear": (503, None),
                "dropbox": (500, {"error": "internal"}),
                "google": (400, {"error": "invalid_request"}),
                "autolinear": (502, None),
                "paperclip": (503, None),
            },
            (255, "Command timed out after 30 seconds"),
        )
        self.assertEqual(unclear, {})
        unreachable, _ = self.ask({"ok": False, "error": "unreachable: x", "unreachable": True}, {}, (125, "docker: unauthorized"))
        self.assertEqual(unreachable, {})

    def test_the_plugins_own_paperclip_key_is_asked_of_paperclip_with_that_key(self):
        key = {name: self.ENV[name] for name in ("LEON_PAPERCLIP_API_KEY", "LEON_PAPERCLIP_COMPANY_ID")}
        answers, asked = self.ask({"ok": True}, self.GOOD, (0, ""), env=key)
        self.assertEqual(answers, {"LEON_PAPERCLIP_API_KEY": ""})
        # With the plugin's key and not the watchdog's own, and with a question that changes nothing.
        self.assertEqual(asked, [("paperclip", "GET", "/api/companies/company%201/heartbeat-runs?limit=1", "pcp-plugin")])
        # A key Paperclip knows and gives nothing to stops the gateway as a revoked one does.
        answers, _ = self.ask({"ok": True}, {"paperclip": (403, {"error": "forbidden"})}, (0, ""), env=key)
        self.assertEqual(answers, {"LEON_PAPERCLIP_API_KEY": "HTTP 403"})
        # A Paperclip that is down or busy says nothing about the key.
        for status in (0, 404, 429, 500, 502):
            answers, _ = self.ask({"ok": True}, {"paperclip": (status, None)}, (0, ""), env=key)
            self.assertEqual(answers, {}, status)

    def test_the_paperclip_key_is_asked_what_the_gateway_asks_for_its_own_agent(self):
        # The gateway follows the runs of one agent. A key that may read only those is good, so the
        # question names the agent whenever the plugin's env file or the configuration does.
        key = {name: self.ENV[name] for name in ("LEON_PAPERCLIP_API_KEY", "LEON_PAPERCLIP_COMPANY_ID")}
        _, asked = self.ask({"ok": True}, self.GOOD, (0, ""), env={**key, "LEON_PAPERCLIP_AGENT_ID": "agent 1"})
        self.assertEqual(
            asked, [("paperclip", "GET", "/api/companies/company%201/heartbeat-runs?agentId=agent+1&limit=1", "pcp-plugin")]
        )
        # Without the company there is nothing of the plugin's to ask for.
        answers, asked = self.ask({"ok": True}, self.GOOD, (0, ""), env={"LEON_PAPERCLIP_API_KEY": "pcp-plugin"})
        self.assertEqual((answers, asked), ({}, []))

    def test_the_watchdogs_own_calls_still_go_out_with_its_own_token(self):
        sent = []

        def run(cmd, timeout=30, env=None):
            sent.append(env["T"])
            return 0, "[]\n200"

        host = self.host()
        host.token = "pcp-watchdog"
        with mock.patch("watchdog.run", run):
            self.assertEqual(host.api("GET", "/api/x"), (200, []))
            self.assertEqual(host.api("GET", "/api/x", token="pcp-plugin"), (200, []))
            # An empty key is asked about as it is, and does not become the watchdog's own.
            self.assertEqual(host.api("GET", "/api/x", token=""), (200, []))
        self.assertEqual(sent, ["pcp-watchdog", "pcp-plugin", ""])

    def test_a_credential_that_is_not_set_is_not_asked_about(self):
        answers, asked = self.ask({"ok": True}, self.GOOD, (0, "SERVICE_ACCOUNT"), env={"LINEAR_API_KEY": "lin_api_x"})
        self.assertEqual(answers, {"LINEAR_API_KEY": ""})
        self.assertEqual(len(asked), 1)
        # A sign-in without its app key cannot be asked about at all.
        answers, _ = self.ask({"ok": True}, self.GOOD, (0, ""), env={"DROPBOX_TASK_MEMORY_REFRESH_TOKEN": "r"})
        self.assertEqual(answers, {})
        only, asked = self.ask({"ok": True}, self.GOOD, (0, ""), only=["LINEAR_API_KEY"])
        self.assertEqual((only, len(asked)), ({"LINEAR_API_KEY": ""}, 1))

    def test_a_first_refusal_does_not_stand_until_a_second_answer_confirms_it(self):
        known = {"LINEAR_API_KEY": "HTTP 401", "AUTOLINEAR_TOKEN": "", "GONE": "x", "SLACK22MUSE_BOT_TOKEN": "invalid_auth"}
        env = {"LINEAR_API_KEY": "k", "AUTOLINEAR_TOKEN": "t", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": "g"}
        # Refused for the first time: the answer it had stays, and it is asked about again. What
        # was taken out of the env file is dropped.
        first = credential_answers(known, [], {"AUTOLINEAR_TOKEN": "HTTP 401", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": "invalid_grant"}, env)
        self.assertEqual(first, ({"LINEAR_API_KEY": "HTTP 401", "AUTOLINEAR_TOKEN": ""}, ["AUTOLINEAR_TOKEN", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN"]))
        answers, waiting = first
        # No answer the second time: still waiting, and still not refused.
        self.assertEqual(credential_answers(answers, waiting, {}, env), first)
        # One refused again, the other accepted after all.
        second = credential_answers(answers, waiting, {"AUTOLINEAR_TOKEN": "HTTP 401", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": ""}, env)
        self.assertEqual(
            second,
            ({"LINEAR_API_KEY": "HTTP 401", "AUTOLINEAR_TOKEN": "HTTP 401", "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": ""}, []),
        )
        # A refusal that stands needs no second answer to go on standing, and ends when it is taken.
        self.assertEqual(credential_answers(second[0], [], {"LINEAR_API_KEY": "HTTP 401"}, env), second)
        self.assertEqual(credential_answers(second[0], [], {"LINEAR_API_KEY": ""}, env)[0]["LINEAR_API_KEY"], "")

    def test_a_refused_credential_is_told_with_what_stops_and_then_weekly(self):
        refused = healthy(credentials={"SLACK_AUTO_JOIN_USER_TOKEN": "token_revoked", "LINEAR_API_KEY": ""})
        seen, state = checks([refused] * 4)
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 1, 0, 0])
        self.assertTrue(all(actions == [] for actions, _ in seen))
        said = seen[1][1][0]
        self.assertIn("Slack refuses `SLACK_AUTO_JOIN_USER_TOKEN`", said)
        self.assertIn("(token_revoked)", said)
        self.assertIn("no longer invited into new private channels", said)
        self.assertEqual(RULES["credential"]["remind"], 7 * 24 * 60 * MINUTE)
        # Over when it is taken again, and kept while the providers were not asked.
        kept, state = checks([without(healthy(), "credentials")], state=state)
        self.assertEqual(kept[0], ([], []))
        self.assertIn("credential:SLACK_AUTO_JOIN_USER_TOKEN", state["problems"])
        over, state = checks([healthy(credentials={"SLACK_AUTO_JOIN_USER_TOKEN": ""})], state=state)
        self.assertIn("Recovered", over[0][1][0])

    ENV_TWO = {"LINEAR_API_KEY": "k", "AUTOLINEAR_TOKEN": "t"}

    def whole_checks(self, answers):
        """Runs a whole check for each answer the providers give. Returns what was asked at each,
        the state kept after each, and the messages sent."""
        calls, states = [], []

        def credentials(self, only=None):
            calls.append(only)
            return answers[len(calls) - 1]

        with a_host(credentials=credentials, plugin_env=lambda self: dict(Credentials.ENV_TWO)) as (kept, sent):
            for _ in answers:
                before = len(calls)
                main()
                states.append(json.loads(kept.read_text()))
                if len(calls) == before:
                    calls.append("not asked")
        return calls, states, sent

    def test_one_odd_refusal_is_asked_about_again_at_the_next_check_and_never_told(self):
        calls, states, sent = self.whole_checks(
            [{"LINEAR_API_KEY": "HTTP 401", "AUTOLINEAR_TOKEN": ""}, {"LINEAR_API_KEY": ""}, {}]
        )
        # Every credential the first time, the refused one alone the second, none the third.
        self.assertEqual(calls, [None, ["LINEAR_API_KEY"], "not asked"])
        self.assertEqual(states[0]["credentials"]["answers"], {"AUTOLINEAR_TOKEN": ""})
        self.assertEqual(states[0]["credentials"]["again"], ["LINEAR_API_KEY"])
        self.assertEqual(states[1]["credentials"]["answers"], {"LINEAR_API_KEY": "", "AUTOLINEAR_TOKEN": ""})
        self.assertEqual(states[1]["credentials"]["again"], [])
        self.assertTrue(all(state["problems"] == {} for state in states))
        self.assertEqual(sent, [])

    def test_an_env_file_that_could_not_be_read_ends_no_refusal(self):
        told = {
            "credentials": {"at": time.time() - 2 * 3600, "answers": {"LINEAR_API_KEY": "HTTP 401"}, "again": []},
            "problems": {"credential:LINEAR_API_KEY": {"since": time.time() - 7200, "count": 5, "alertedAt": time.time() - 7000, "text": "x"}},
        }
        asked = []

        def unread(self):
            # Docker did not say where the volume is.
            self.plugin_env_read = False
            return {}

        answers = dict(plugin_env=unread, credentials=lambda self, only=None: asked.append(only) or {})
        with a_host(state=told, **answers) as (kept, sent):
            main()
            state = json.loads(kept.read_text())
        self.assertEqual(asked, [])
        self.assertEqual(sent, [])
        self.assertEqual(state["credentials"]["answers"], {"LINEAR_API_KEY": "HTTP 401"})
        self.assertIn("credential:LINEAR_API_KEY", state["problems"])

    def test_a_certificate_that_expired_is_not_a_sign_in_that_did(self):
        env = {"OP_SERVICE_ACCOUNT_TOKEN": "ops_x"}
        network, _ = self.ask({"ok": True}, {}, (1, "[ERROR] x509: certificate has expired or is not yet valid"), env=env)
        self.assertEqual(network, {})
        refused, _ = self.ask({"ok": True}, {}, (1, "[ERROR] (401) Unauthorized: service account token expired"), env=env)
        self.assertEqual(refused, {"OP_SERVICE_ACCOUNT_TOKEN": "its sign-in is refused"})

    def test_a_refusal_whose_second_answer_did_not_come_is_one_refusal_still(self):
        refused = {"LINEAR_API_KEY": "HTTP 401"}
        calls, states, sent = self.whole_checks([{**refused, "AUTOLINEAR_TOKEN": ""}, {}, {}, refused, {}, {}])
        # Asked again at each check until Linear answers plainly, and told only after that.
        self.assertEqual(calls, [None, ["LINEAR_API_KEY"], ["LINEAR_API_KEY"], ["LINEAR_API_KEY"], "not asked", "not asked"])
        counts = [state["problems"].get("credential:LINEAR_API_KEY", {}).get("count") for state in states]
        self.assertEqual(counts, [None, None, None, 1, 2, 3])
        self.assertEqual(len(sent), 1)
        self.assertIn("Linear refuses `LINEAR_API_KEY`", sent[0])


class Notices(unittest.TestCase):
    def test_a_restart_and_a_new_image_are_each_told_once(self):
        first = {"bootId": "boot-1", "imageId": "sha256:" + "a" * 64, "uptimeMinutes": 9000.0}
        told, seen = notices(first, {})
        self.assertEqual(told, [])
        self.assertEqual(notices(first, {"seen": seen}), ([], seen))

        rebooted = {**first, "bootId": "boot-2", "uptimeMinutes": 3.4}
        told, seen = notices(rebooted, {"seen": seen})
        self.assertEqual(len(told), 1)
        self.assertIn("The Paperclip server restarted 3 min ago", told[0])
        self.assertEqual(notices(rebooted, {"seen": seen})[0], [])

        updated = {**rebooted, "imageId": "sha256:" + "b" * 64}
        told, seen = notices(updated, {"seen": seen})
        self.assertEqual(len(told), 1)
        self.assertIn("`aaaaaaaaaaaa` before, `bbbbbbbbbbbb` now", told[0])
        self.assertEqual(notices(updated, {"seen": seen})[0], [])

    def test_a_paused_watchdog_says_nothing_and_tells_the_change_after_the_pause(self):
        first = {"bootId": "boot-1", "imageId": "sha256:" + "a" * 64}
        _, seen = notices(first, {})
        changed = {"bootId": "boot-2", "imageId": "sha256:" + "b" * 64, "uptimeMinutes": 2.0}
        for _ in range(3):
            told, seen = notices({**changed, "paused": True}, {"seen": seen})
            self.assertEqual(told, [])
        # A restart or an update made in the pause is still news when it ends: told once, then.
        told, seen = notices({**changed, "uptimeMinutes": 9.0}, {"seen": seen})
        self.assertEqual(len(told), 2)
        self.assertIn("The Paperclip server restarted 9 min ago", told[0])
        self.assertIn("`aaaaaaaaaaaa` before, `bbbbbbbbbbbb` now", told[1])
        self.assertEqual(notices(changed, {"seen": seen})[0], [])

    def test_a_watchdog_first_started_in_a_pause_has_no_change_to_tell_after_it(self):
        told, seen = notices({"bootId": "boot-1", "paused": True}, {})
        self.assertEqual((told, seen), ([], {"bootId": "boot-1"}))
        self.assertEqual(notices({"bootId": "boot-1"}, {"seen": seen})[0], [])

    def test_what_is_not_known_changes_nothing(self):
        _, seen = notices({"bootId": "boot-1", "imageId": "sha256:" + "a" * 64}, {})
        # The container is down, so its image is not known on this check.
        told, after = notices({"bootId": "boot-1"}, {"seen": seen})
        self.assertEqual((told, after), ([], seen))


class Connections(unittest.TestCase):
    def host(self, answer):
        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "companyId": "company"})
        host.api = lambda method, path, timeout=20: answer
        return host

    def test_only_connections_in_use_and_broken_count(self):
        connection = lambda **fields: {"status": "active", "enabled": True, "healthStatus": "ok", **fields}
        body = {
            "connections": [
                connection(name="Linear"),
                connection(name="My OpenAI subscription", healthMessage=None),
                connection(name="New", healthStatus="unchecked"),
                connection(
                    name="Dropbox",
                    healthStatus="missing_secret",
                    healthMessage="Your credential is missing. Reconnect this connection.",
                ),
                connection(name="One", healthStatus="auth_failed", healthMessage=None),
                connection(name="Remote.it", status="archived", enabled=False, healthStatus="missing_secret"),
                connection(name="Slack", status="draft", enabled=False, healthStatus="unchecked"),
            ]
        }
        self.assertEqual(
            self.host((200, body)).connections(),
            {
                "Dropbox": "Your credential is missing. Reconnect this connection",
                "One": "auth_failed",
            },
        )

    def test_connections_paperclip_has_stopped_checking_are_old_news(self):
        self.assertEqual(find_problems(healthy(connectionsCheckedHours=0.3)), {})
        stale = healthy(connectionsCheckedHours=7.2)
        self.assertIn("last checked its connections 7 hours ago", find_problems(stale)["connections_stale"])
        seen, state = checks([stale] * 30)
        self.assertEqual([len(alerts) for _, alerts in seen], [0] * 29 + [1])
        # Not over while the connections could not be read, over once Paperclip checks again.
        kept, state = checks([healthy()], state=state)
        self.assertEqual(kept[0], ([], []))
        over, _ = checks([healthy(connectionsCheckedHours=0.1)], state=state)
        self.assertIn("Recovered", over[0][1][0])

    def test_the_newest_check_of_a_connection_in_use_is_remembered(self):
        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent", "companyId": "c1"})
        listed = [
            {"name": "A", "status": "active", "enabled": True, "healthStatus": "ok", "healthCheckedAt": "2026-12-07T21:00:00Z"},
            {"name": "B", "status": "active", "enabled": True, "healthStatus": "ok", "healthCheckedAt": "2026-12-07T21:05:00Z"},
            {"name": "Sub", "status": "active", "enabled": True, "healthStatus": "ok", "healthCheckedAt": None},
            {"name": "Old", "status": "archived", "enabled": False, "healthStatus": "ok", "healthCheckedAt": "2026-12-07T21:06:00Z"},
        ]
        with mock.patch.object(Host, "api", lambda self, method, path, timeout=20: (200, listed)):
            self.assertEqual(host.connections(), {})
        self.assertEqual(host.connections_checked, NOW - 100)

    def test_an_api_that_does_not_answer_says_nothing(self):
        self.assertIsNone(self.host((0, None)).connections())
        self.assertIsNone(self.host((500, {"error": "boom"})).connections())
        self.assertEqual(self.host((200, {"connections": []})).connections(), {})


NOW = 1_796_677_600.0  # 2026-12-07T21:06:40Z


def beeperd_status(**overrides):
    status = {
        "service": "beeper-inbox",
        "state": "ready",
        "healthy": True,
        # Up for 49 minutes at NOW.
        "booted_at": "2026-12-07T20:17:49.999Z",
        "sync": {
            "consecutive_failures": 0,
            "last_error": None,
            "last_ok_at": "2026-12-07T21:05:29.326Z",
            "last_state": "syncing",
        },
        "extensions": {
            "whatsapp2slack": {"running": True, "failed": False, "last_tick_at": "2026-12-07T21:04:29.076Z"},
            "linear-issue-metadata": {"running": True, "failure": None, "lastSuccess": "2026-12-07T21:05:40.467Z"},
            "slack22grokbot": {"running": True, "errors": {}},
            "reddit2slack": {"running": False, "reason": "no settings file"},
        },
    }
    status.update(overrides)
    return status


class Daemons(unittest.TestCase):
    def test_a_beeper_daemon_that_syncs_and_whose_services_run_is_fine(self):
        self.assertIsNone(beeperd_trouble(beeperd_status(), NOW, 10))

    def test_a_beeper_daemon_that_no_longer_syncs_says_since_when_and_why(self):
        stuck = beeperd_status(
            healthy=False,
            sync={"last_ok_at": "2026-12-07T20:54:40Z", "last_error": "M_UNKNOWN_TOKEN: Invalid access token"},
        )
        why = beeperd_trouble(stuck, NOW, 10)
        self.assertIn("last worked 12 min ago", why)
        self.assertIn("Invalid access token", why)
        self.assertIn("has not worked since it started", beeperd_trouble({"healthy": False, "state": "starting"}, NOW, 10))
        self.assertEqual(beeperd_trouble(None, NOW, 10), "its status command does not answer")

    def test_a_service_of_the_beeper_daemon_that_stopped_is_a_reason_to_restart_and_one_that_fails_is_not(self):
        status = beeperd_status()
        status["extensions"]["x2slack"] = {"running": True, "failed": True}
        status["extensions"]["slack22grokbot"] = {"running": False}
        self.assertEqual(beeperd_trouble(status, NOW, 10), "of its services, slack22grokbot has stopped")
        # What the other end refuses comes back by itself or not at all: no restart mends it.
        parts = beeperd_parts(status, NOW, 10, [])
        self.assertEqual(wrong(parts), {"service x2slack": "it fails each time it looks"})
        # The others were looked at and work. The one that stopped is the daemon's matter until it
        # runs again: nothing is said of it here, so it is neither broken nor mended.
        self.assertEqual(parts["service whatsapp2slack"], "")
        self.assertEqual(parts["service linear-issue-metadata"], "")
        self.assertNotIn("service slack22grokbot", parts)

    def test_after_a_start_a_service_counts_as_working_only_once_it_has_worked(self):
        # Its record of failures lives in the daemon's process and is empty after a start.
        fresh = beeperd_status(booted_at="2026-12-07T21:03:00Z")
        fresh["extensions"]["x2slack"] = {"running": True, "failed": False, "last_tick_at": "2026-12-07T20:59:00Z"}
        fresh["extensions"]["linear-issue-metadata"] = {"running": True, "failure": None, "lastSuccess": None}
        parts = beeperd_parts(fresh, NOW, 10, ["discord2slack"])
        # whatsapp2slack has looked since the start and did not fail; the others have proven nothing.
        self.assertEqual(parts, {"service whatsapp2slack": ""})
        fresh["extensions"]["x2slack"]["failed"] = True
        self.assertEqual(wrong(beeperd_parts(fresh, NOW, 10, [])), {"service x2slack": "it fails each time it looks"})
        fresh["extensions"]["linear-issue-metadata"]["lastSuccess"] = "2026-12-07T21:06:30Z"
        self.assertEqual(beeperd_parts(fresh, NOW, 10, [])["service linear-issue-metadata"], "")
        # Ten minutes on, with no failure, each of them counts as working.
        settled = beeperd_parts(beeperd_status(), NOW, 10, ["whatsapp2slack"])
        self.assertEqual(set(settled.values()), {""})
        self.assertEqual(len(settled), 4)

    def test_a_service_that_is_not_set_up_is_neither_stopped_nor_broken(self):
        # The Grok relay says `problem` where the feeds say `reason`.
        status = beeperd_status()
        status["extensions"]["slack22grokbot"] = {"running": False, "problem": "no settings file"}
        self.assertIsNone(beeperd_trouble(status, NOW, 10))
        self.assertEqual(wrong(beeperd_parts(status, NOW, 10, [])), {})
        self.assertEqual(beeperd_parts(status, NOW, 10, [])["service slack22grokbot"], "", "off on purpose")
        # One that is set up wrong is told, and the daemon is not restarted for it.
        status["extensions"]["slack22grokbot"] = {"running": False, "problem": "SLACK_APP_TOKEN is missing"}
        self.assertIsNone(beeperd_trouble(status, NOW, 10))
        self.assertEqual(
            wrong(beeperd_parts(status, NOW, 10, [])),
            {"service slack22grokbot": "it is not set up right (SLACK_APP_TOKEN is missing)"},
        )

    def test_what_the_grok_relay_says_is_wrong_with_its_own_parts_is_told(self):
        relay = {
            "running": True,
            "active": ["a", "b"],
            "errors": {},
            "kept": {},
            "grokBox": {"configured": True, "failures": 0, "result": "ok"},
            "approvals": {"waiting": 0, "socket": "connected"},
        }
        status = beeperd_status()
        status["extensions"]["slack22grokbot"] = relay
        self.assertEqual(wrong(beeperd_parts(status, NOW, 10, [])), {})
        # One bot it could not serve is that bot's matter.
        status["extensions"]["slack22grokbot"] = {**relay, "errors": {"a": "chat not found"}}
        self.assertEqual(wrong(beeperd_parts(status, NOW, 10, [])), {})
        status["extensions"]["slack22grokbot"] = {
            **relay,
            "errors": {"a": "HTTP 502", "b": "HTTP 502"},
            "grokBox": {"configured": True, "failures": 3, "result": "failed", "repairAt": (NOW - 600) * 1000},
            "approvals": {"waiting": 1, "socket": "dial tcp: i/o timeout", "problem": "missing_scope"},
        }
        why = beeperd_parts(status, NOW, 10, [])["service slack22grokbot"]
        self.assertIn("its connection to Slack for approvals is not up (dial tcp: i/o timeout)", why)
        self.assertIn("its approvals are not set up right (missing_scope)", why)
        self.assertIn("its last 3 repairs of the Grok box did not bring the box back", why)
        self.assertIn("it fails for every bot (HTTP 502)", why)
        # Approvals that are off, and a box that is not set up, are off on purpose.
        status["extensions"]["slack22grokbot"] = {
            **relay,
            "approvals": {"off": "no tokens"},
            "grokBox": {"configured": False, "result": "failed", "failures": 3, "repairAt": (NOW - 600) * 1000},
        }
        self.assertEqual(wrong(beeperd_parts(status, NOW, 10, [])), {})

    def test_one_failed_repair_of_the_grok_box_or_an_old_verdict_is_not_told(self):
        # 2026-12-08: the keeper judged its repair failed after five minutes, the box answered
        # again after ten, and the status said "failed" until the next repair, days later.
        relay = {"running": True, "active": ["a"], "errors": {}, "approvals": {"socket": "connected"}}
        status = beeperd_status()

        def part(**box):
            status["extensions"]["slack22grokbot"] = {**relay, "grokBox": {"configured": True, **box}}
            return beeperd_parts(status, NOW, 10, []).get("service slack22grokbot")

        lately, long_ago = (NOW - 20 * 60) * 1000, (NOW - 76 * 60) * 1000
        self.assertEqual(part(failures=1, result="failed", repairAt=lately), "")
        self.assertEqual(part(failures=0, result="ok", repairAt=lately), "")
        told = "its last 2 repairs of the Grok box did not bring the box back, so the agent's browser there does not work"
        self.assertEqual(part(failures=2, result="failed", repairAt=lately), told)
        # A third repair is on its way, or could not be sent: the two before it still failed.
        self.assertEqual(part(failures=2, result="sent", repairAt=lately), told)
        self.assertEqual(part(failures=2, result="skipped", repairAt=lately), told)
        self.assertEqual(part(failures=2, result="sent", repairAt=(NOW - 74 * 60) * 1000), told)
        # A verdict older than the next one could be says nothing of the box now: the service is
        # left out, so what is on record is neither told again nor over.
        for old in (
            {"repairAt": long_ago},
            {},
            {"repairAt": "then"},
            {"repairAt": float("nan")},
            {"repairAt": (NOW + 3600) * 1000},
        ):
            self.assertIsNone(part(failures=2, result="failed", **old), old)
        # It mended the box: over.
        self.assertEqual(part(failures=0, result="ok", repairAt=long_ago), "")
        # A count that is no number is no count.
        self.assertEqual(part(failures="many", result="failed", repairAt=lately), "")

    def test_a_service_that_failed_to_start_is_missing_from_the_status_and_is_named(self):
        expected = ["whatsapp2slack", "x2slack", "reddit2slack"]
        self.assertEqual(
            wrong(beeperd_parts(beeperd_status(), NOW, 10, expected)),
            {"service x2slack": "it did not start (the daemon's log says why)"},
        )
        # In its first minutes the daemon may not have started them all yet.
        starting = beeperd_status(booted_at="2026-12-07T21:03:00Z")
        self.assertNotIn("service x2slack", beeperd_parts(starting, NOW, 10, expected))
        # A daemon whose home is fenced runs none of them, on purpose.
        fenced = beeperd_status(extensions={}, writer_fence={"state": "held"})
        self.assertEqual(wrong(beeperd_parts(fenced, NOW, 10, expected)), {})
        # A daemon that does not sync is that problem alone.
        self.assertEqual(beeperd_parts(beeperd_status(healthy=False, extensions={}), NOW, 10, expected), {})

    def test_a_feed_that_has_not_looked_for_hours_is_fine_because_it_looks_only_when_a_message_comes(self):
        # 2026-12-07: a rule that called a feed stuck after 30 quiet minutes would have restarted the
        # daemon in every quiet half hour.
        status = beeperd_status()
        status["extensions"]["whatsapp2slack"]["last_tick_at"] = "2026-12-07T14:00:00Z"
        self.assertIsNone(beeperd_trouble(status, NOW, 10))

    def test_the_issue_publisher_asks_every_ten_seconds_so_one_that_has_not_worked_for_long_is_named(self):
        status = beeperd_status()
        status["extensions"]["linear-issue-metadata"] = {
            "running": True,
            "failure": "snapshot: HTTP 503",
            "lastSuccess": "2026-12-07T20:50:40.467Z",
        }
        self.assertIsNone(beeperd_trouble(status, NOW, 10))
        self.assertEqual(
            wrong(beeperd_parts(status, NOW, 10, [])),
            {"service linear-issue-metadata": "it last worked 16 min ago (snapshot: HTTP 503)"},
        )
        # One failed cycle is not trouble yet.
        status["extensions"]["linear-issue-metadata"]["lastSuccess"] = "2026-12-07T21:04:40.467Z"
        self.assertEqual(wrong(beeperd_parts(status, NOW, 10, [])), {})

    def test_an_issue_publisher_that_never_worked_since_the_daemon_started_is_named(self):
        # After a restart `lastSuccess` is empty until the first success, so its age says nothing.
        status = beeperd_status(booted_at="2026-12-07T20:40:00Z")
        status["extensions"]["linear-issue-metadata"] = {
            "running": True,
            "failure": "snapshot: HTTP 401",
            "lastSuccess": None,
        }
        self.assertEqual(
            wrong(beeperd_parts(status, NOW, 10, [])),
            {"service linear-issue-metadata": "it has not worked since the daemon started (snapshot: HTTP 401)"},
        )
        # A daemon that has just started has not had the time: nothing is said of it either way.
        status["booted_at"] = "2026-12-07T21:03:00Z"
        self.assertNotIn("service linear-issue-metadata", beeperd_parts(status, NOW, 10, []))

    def test_the_orca_link_counts_when_it_hangs_or_its_tailscale_is_not_running(self):
        link = {"updatedAt": "2026-12-07T21:06:10.344Z", "tailscale": {"backendState": "Running", "error": None}}
        self.assertIsNone(orca_trouble(link, NOW, 10))
        self.assertIn("last wrote its status 26 min ago", orca_trouble({**link, "updatedAt": "2026-12-07T20:40:40Z"}, NOW, 10))
        needs_login = {**link, "tailscale": {"backendState": "NeedsLogin", "error": "key expired"}}
        self.assertIn("its Tailscale is NeedsLogin (key expired)", orca_trouble(needs_login, NOW, 10))
        self.assertIsNone(orca_trouble(None, NOW, 10))

    def test_the_muse_link_counts_only_when_it_stays_down(self):
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[1673]: {text}"
        routine = [
            at(130, "registered with the Muse"),
            at(12, "control stream reset: response body error"),
            at(12, "session ended: closed after 257s"),
            at(12, "session failed: InvalidStatus: server rejected WebSocket connection: HTTP 400"),
            at(11.9, "registered with the Muse"),
        ]
        self.assertIsNone(muse_link_trouble(routine, NOW, 10))
        down = routine[:4] + [at(5, "session failed: InvalidStatus"), at(1, "session ended: closed after 0s")]
        self.assertEqual(
            muse_link_trouble(down, NOW, 10),
            "its link to the Muse has been down for 12 min (last try: InvalidStatus)",
        )
        self.assertIsNone(muse_link_trouble(routine[:4], NOW - 60 * 9, 10))
        self.assertIsNone(muse_link_trouble(["-- No entries --", ""], NOW, 10))

    def test_a_muse_link_the_muse_answers_401_says_to_pair_again(self):
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[1673]: {text}"
        refused = [
            at(40, "registered with the Muse"),
            at(20, "session ended: closed after 1173s"),
            at(20, "session failed: InvalidStatus: server rejected WebSocket connection: HTTP 401"),
            at(1, "session failed: InvalidStatus: server rejected WebSocket connection: HTTP 401"),
        ]
        why = muse_link_trouble(refused, NOW, 10)
        self.assertIn("has been down for 20 min (last try: InvalidStatus: server rejected WebSocket connection: HTTP 401)", why)
        self.assertIn("pair it again from a Mac", why)
        # A failed try from before the last registration is not quoted.
        later = refused[:3] + [at(19, "registered with the Muse"), at(15, "session ended: closed after 200s")]
        self.assertEqual(muse_link_trouble(later, NOW, 10), "its link to the Muse has been down for 15 min")

    def test_the_muse_link_is_up_down_too_early_to_say_or_silent(self):
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[1673]: {text}"
        self.assertEqual(muse_link([at(50, "registered with the Muse")], NOW, 10), ("up", ""))
        ended = [at(50, "registered with the Muse"), at(3, "session ended: closed after 2800s")]
        # Down for three minutes is not yet down, and it is not up either.
        self.assertEqual(muse_link(ended, NOW, 10), ("early", ""))
        self.assertEqual(muse_link(ended, NOW + 600, 10)[0], "down")
        # It registers about every hour, so four hours without a word of it are not a quiet link.
        state, why = muse_link([at(30, "INFO:     127.0.0.1:1 - GET /health HTTP/1.1 200 OK")], NOW, 10)
        self.assertEqual(state, "silent")
        self.assertIn("logged nothing for four hours", why)
        self.assertEqual(muse_link([], NOW, 10)[0], "silent")

    def test_a_muse_daemon_that_started_and_never_registered_is_down(self):
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[1673]: {text}"
        started = [at(140, "registered with the Muse"), at(15, "INFO:     Started server process [10413]")]
        self.assertEqual(muse_link_trouble(started, NOW, 10), "its link to the Muse has been down for 15 min")
        self.assertIsNone(muse_link_trouble(started + [at(14.9, "registered with the Muse")], NOW, 10))
        self.assertIsNone(muse_link_trouble(started, NOW - 60 * 8, 10), "a start takes a moment")

    def test_a_muse_daemon_whose_pairing_was_revoked_is_unpaired_until_it_registers_again(self):
        # 2026-12-07: a restart loop lost the daemon's rotated token, and the Muse refused the old one.
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[25528]: {text}"
        revoked = [
            at(130, "registered with the Muse"),
            at(3, "INFO:     Started server process [10413]"),
            at(3, "token refresh rejected: device must be paired again"),
            at(3, "pairing revoked; run `musegadget pair` to set up again"),
        ]
        self.assertIs(muse_unpaired(revoked), True)
        self.assertIs(muse_unpaired([at(1, "The Gadget needs a saved Muse pairing")]), True)
        self.assertIs(muse_unpaired([at(1, "not paired; run `musegadget pair` to set up")]), True)
        # A pairing that is saved without its tokens is no pairing, and the daemon repeats this one.
        lacks = "Saved pairing lacks device tokens. Run `musegadget pair --force` to pair again."
        self.assertIs(muse_unpaired([at(1, lacks)]), True)
        self.assertIs(muse_unpaired([at(2, lacks), at(1, "registered with the Muse")]), False)
        # Paired with another SDK token is a warning about the token, and the link still runs.
        other = "paired with SDK token abc, not this one; run `musegadget pair --force` to use this one"
        self.assertIsNone(muse_unpaired([at(1, other)]))
        self.assertIs(muse_unpaired(revoked + [at(1, "registered with the Muse")]), False)
        self.assertIs(muse_unpaired(revoked[:2]), False)
        # A log that holds neither says neither: the pairing is then not known to be lost or kept.
        self.assertIsNone(muse_unpaired(["-- No entries --"]))
        self.assertIsNone(muse_unpaired([at(2, "session failed: timed out")]))

    def test_a_lost_pairing_is_told_at_once_and_nothing_is_restarted_for_it(self):
        obs = healthy()
        obs["units"] = {**obs["units"], "muse-gadget": "activating"}
        obs["daemons"] = {"muse-gadget": None}
        obs["unpaired"] = ["muse-gadget"]
        problems = find_problems(obs)
        self.assertEqual(sorted(problems), ["pairing:muse-gadget"])
        self.assertIn("Pair it again from a Mac", problems["pairing:muse-gadget"])
        actions, alerts, state = evaluate(obs, {}, NOW)
        self.assertEqual(actions, [])
        self.assertEqual(len(alerts), 1)
        self.assertIn("lost its pairing with the Muse", alerts[0])
        # Told once, then weekly. And it is over when the daemon registers again.
        actions, alerts, state = evaluate(obs, state, NOW + 3600)
        self.assertEqual((actions, alerts), ([], []))
        obs["units"]["muse-gadget"] = "active"
        obs["unpaired"] = []
        actions, alerts, state = evaluate(obs, state, NOW + 7200)
        self.assertEqual(actions, [])
        self.assertEqual(len(alerts), 1)
        self.assertNotIn("pairing:muse-gadget", state["problems"])

    def test_a_daemon_that_runs_without_working_is_restarted_once_then_reported(self):
        why = "its sync with Beeper last worked 12 min ago (state: ready)"
        broken = healthy(daemons={"beeperd": why, "muse-gadget": None})
        seen, state = checks([broken] * 12)
        self.assertEqual([actions for actions, _ in seen[:4]], [[]] * 4)
        self.assertEqual(seen[4][0], [{"kind": "restart_unit", "unit": "beeperd", "problem": "daemon:beeperd"}])
        self.assertEqual([actions for actions, _ in seen[5:]], [[]] * 7)
        self.assertEqual([alerts for _, alerts in seen[:9]], [[]] * 9)
        self.assertEqual(
            seen[9][1],
            [f":warning: The host daemon `beeperd` runs but does not work: {why}. I restarted it, and it did not help."],
        )
        # It is not restarted again for hours, and working again is announced.
        later, state = checks([broken] * 3, start=1_000_000.0 + 3600, state=state)
        self.assertEqual(later, [([], [])] * 3)
        again, _ = checks([broken, healthy(daemons={"beeperd": None})], start=1_000_000.0 + 7 * 3600, state=state)
        self.assertEqual(again[0][0], [{"kind": "restart_unit", "unit": "beeperd", "problem": "daemon:beeperd"}])
        self.assertIn("Recovered after I restarted it", again[1][1][0])

    def test_a_daemon_that_could_not_be_asked_is_neither_over_nor_new(self):
        broken = healthy(daemons={"beeperd": "its status command does not answer"})
        seen, state = checks([broken] * 10 + [healthy(daemons={}), healthy()])
        self.assertEqual(len(seen[9][1]), 1)
        self.assertEqual(seen[10:], [([], []), ([], [])])
        self.assertIn("daemon:beeperd", state["problems"])
        # A daemon that is down is the unit's problem, not this one.
        down = healthy(daemons={"beeperd": "x"}, units={"beeperd": "failed", "muse-gadget": "active"})
        self.assertEqual(sorted(find_problems(down)), ["unit:beeperd"])

    def test_each_running_daemon_is_asked_in_its_own_way(self):
        with tempfile.TemporaryDirectory() as volume:
            link = Path(volume, "orca-device", "state")
            link.mkdir(parents=True)
            (link / "link-status.json").write_text(
                json.dumps({"updatedAt": "2020-01-01T00:00:00Z", "tailscale": {"backendState": "Running"}})
            )
            host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": volume})
            calls = []

            def run(cmd, timeout=30, env=None):
                calls.append(cmd)
                if cmd[-1] == "status":
                    return 0, json.dumps(beeperd_status(sync={"last_ok_at": "2099-01-01T00:00:00Z"}))
                if cmd[0] == "journalctl":
                    return 0, journal[0]
                return 0, "200\n503\n000"

            journal = ["1.0 host docker[1]: registered with the Muse"]
            units = {name: "active" for name in DEFAULT_CONFIG["units"]}
            # The fixtures' times are told from NOW, so the clock stands there.
            with mock.patch("watchdog.run", run), mock.patch("watchdog.time.time", lambda: NOW):
                asked, parts = host.daemons({**units, "kvm-pilot": "active"})
                paired = host.unpaired
                stopped, stopped_parts = host.daemons({**units, "beeperd": "failed", "muse-gadget": "inactive"})
                journal[0] = "\n".join(
                    f"{NOW - 60 * ago:.6f} host docker[1]: {said}"
                    for ago, said in [(40, "registered with the Muse"), (20, "session failed: HTTP 401")]
                )
                refused, refused_parts = host.daemons(units)
                journal[0] = f"{NOW - 60:.6f} host docker[1]: The Gadget needs a saved Muse pairing"
                host.daemons({**units, "muse-gadget": "activating"})
                unpaired = host.unpaired
                host.daemons({name: state for name, state in units.items() if name != "muse-gadget"})
                unread = host.unpaired
        self.assertIsNone(asked["beeperd"])
        self.assertIsNone(asked["muse-gadget"])
        # Every service the Beeper daemon is expected to run and that its status leaves out.
        self.assertIn("did not start", parts["beeperd"]["service x2slack"])
        self.assertEqual(parts["muse-gadget"], {"link to the Muse": ""})
        self.assertEqual(stopped_parts, {})
        # A Muse that answers 401 is a part no restart mends, not a reason to restart the daemon:
        # nothing is said of the daemon as a whole, so its other trouble is neither new nor over.
        self.assertNotIn("muse-gadget", refused)
        self.assertIn("pair it again from a Mac", refused_parts["muse-gadget"]["link to the Muse"])
        self.assertEqual(paired, [])
        # The Muse daemon's log is read even when it does not run: without its pairing it cannot start.
        self.assertEqual(unpaired, ["muse-gadget"])
        self.assertIsNone(unread)
        self.assertIn("so it hangs", asked["orca-device"])
        self.assertEqual(asked["cronometer"], "its health address answers HTTP 503")
        self.assertEqual(asked["kvm-pilot"], "its health address does not answer")
        self.assertNotIn("paperclip-tunnel", asked)
        self.assertIn("/paperclip/beeperd/bin/beeperd", calls[0])
        self.assertNotIn("beeperd", stopped)
        self.assertNotIn("muse-gadget", stopped)


class MuseDaemon(unittest.TestCase):
    """The Muse daemon is asked twice, and one answer is never taken for the other's."""

    UP = "registered with the Muse"

    def ask(self, health, journal, units=None):
        """What `Host.daemons` says of the Muse daemon, given what its health address answers
        (None: the question failed) and what its log holds (None: it could not be read)."""
        at = lambda minutes_ago, text: f"{NOW - 60 * minutes_ago:.6f} host docker[1]: {text}"

        def run(cmd, timeout=30, env=None):
            if cmd[0] == "journalctl":
                return (1, "") if journal is None else (0, "\n".join(at(ago, said) for ago, said in journal))
            if cmd[-1] == "status":
                return 1, ""
            return (1, "") if health is None else (0, f"{health}\n200\n200")

        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent", "beeperdHome": ""})
        states = units or {"muse-gadget": "active", "cronometer": "active", "kvm-pilot": "active"}
        with mock.patch("watchdog.run", run), mock.patch("watchdog.time.time", lambda: NOW):
            asked, parts = host.daemons(states)
        self.lately = host.unpaired_lately
        self.unsaid = host.pairing_unsaid
        return asked, parts.get("muse-gadget"), host.unpaired

    DOWN = [(50, UP), (20, "session ended: closed after 1700s"), (20, "session failed: timed out")]
    REFUSED = [(50, UP), (20, "session failed: HTTP 401")]

    def test_both_answers_are_needed_to_call_it_working(self):
        asked, part, _ = self.ask("200", [(50, self.UP)])
        self.assertEqual((asked["muse-gadget"], part), (None, {"link to the Muse": ""}))
        # The log could not be read: the health address alone does not say the daemon works.
        asked, part, unpaired = self.ask("200", None)
        self.assertNotIn("muse-gadget", asked)
        self.assertEqual((part, unpaired), (None, None))
        # The health addresses could not be asked: the log alone does not either.
        asked, part, _ = self.ask(None, [(50, self.UP)])
        self.assertNotIn("muse-gadget", asked)
        self.assertEqual(part, {"link to the Muse": ""})
        self.assertNotIn("cronometer", asked)

    def test_either_answer_is_enough_to_call_it_broken(self):
        asked, _, _ = self.ask("000", [(50, self.UP)])
        self.assertEqual(asked["muse-gadget"], "its health address does not answer")
        asked, part, _ = self.ask(None, self.DOWN)
        self.assertIn("has been down for 20 min", asked["muse-gadget"])
        self.assertIsNone(part)
        asked, _, _ = self.ask("200", [(30, "INFO: GET /health 200")])
        self.assertIn("logged nothing for four hours", asked["muse-gadget"])

    def test_a_link_down_for_a_moment_or_refused_says_nothing_of_the_daemon_as_a_whole(self):
        asked, part, _ = self.ask("200", [(50, self.UP), (2, "session ended: closed after 2880s")])
        self.assertNotIn("muse-gadget", asked)
        self.assertIsNone(part)
        asked, part, _ = self.ask("200", self.REFUSED)
        self.assertNotIn("muse-gadget", asked)
        self.assertIn("pair it again from a Mac", part["link to the Muse"])
        # A server that does not answer is restarted for, whatever the link says.
        asked, part, _ = self.ask("503", self.REFUSED)
        self.assertEqual(asked["muse-gadget"], "its health address answers HTTP 503")
        self.assertIn("pair it again from a Mac", part["link to the Muse"])

    def test_whether_the_daemon_said_lately_that_its_pairing_is_lost_is_read_from_its_log(self):
        revoked = "pairing revoked; run `musegadget pair` to set up again"
        # Within the quarter of an hour that restarts are counted over: it ends for that reason.
        _, _, unpaired = self.ask("200", [(50, self.UP), (14, revoked)])
        self.assertEqual((unpaired, self.lately), (["muse-gadget"], ["muse-gadget"]))
        # An older word still means the pairing is lost, and no longer says why the daemon ends.
        _, _, unpaired = self.ask("200", [(50, self.UP), (16, revoked), (1, "session failed: timed out")])
        self.assertEqual((unpaired, self.lately), (["muse-gadget"], []))
        # Registered since, or nothing said of it: read, and not lost lately.
        _, _, unpaired = self.ask("200", [(5, revoked), (1, self.UP)])
        self.assertEqual((unpaired, self.lately), ([], []))
        self.assertEqual(self.unsaid, [])
        _, _, unpaired = self.ask("200", [(2, "session failed: timed out")])
        self.assertEqual((unpaired, self.lately, self.unsaid), (None, [], ["muse-gadget"]))
        # A log that could not be read says neither, and is not one that was read and is silent.
        _, _, unpaired = self.ask("200", None)
        self.assertEqual((unpaired, self.lately, self.unsaid), (None, None, None))

    def obs(self, health, journal):
        """What a check sees of a host that is healthy but for what the Muse daemon answers."""
        asked, part, unpaired = self.ask(health, journal)
        parts = {"muse-gadget": part} if part is not None else {}
        return healthy(daemons=asked, daemonParts=parts, **({} if unpaired is None else {"unpaired": unpaired}))

    def test_a_lost_pairing_is_over_only_when_the_daemon_registers_again(self):
        # The walks (`test_walks.py`): the daemon's word that its pairing was lost grew older than
        # the four hours of log that are read, and the watchdog called the pairing recovered.
        lost = self.obs("200", [(50, self.UP), (3, "pairing revoked; run `musegadget pair` to set up again")])
        quiet = self.obs("200", [(2, "INFO:     127.0.0.1:1 - GET /health HTTP/1.1 200 OK")])
        again = self.obs("200", [(1, self.UP)])
        self.assertNotIn("unpaired", quiet)
        seen, state = checks([lost] * 2 + [quiet] * 3)
        said = [text for _, alerts in seen for text in alerts]
        self.assertEqual(len(said), 1, said)
        self.assertIn("lost its pairing", said[0])
        self.assertIn("pairing:muse-gadget", state["problems"])
        seen, state = checks([again], start=1_000_000.0 + 5 * 60, state=state)
        self.assertIn("Recovered", seen[0][1][0])
        self.assertNotIn("pairing:muse-gadget", state["problems"])

    def test_one_log_that_could_not_be_read_does_not_end_a_link_that_is_down(self):
        # The third review: the link was down and told, one `journalctl` timed out, the health
        # address answered 200, and the watchdog said "Recovered" and then "It is back".
        down, unread = self.obs("200", self.DOWN), self.obs("200", None)
        seen, state = checks([down] * 10 + [unread] + [down] * 6)
        said = [text for _, alerts in seen for text in alerts]
        self.assertEqual(len(said), 1, said)
        self.assertIn("I restarted it, and it did not help", said[0])
        self.assertIn("daemon:muse-gadget", state["problems"])


class Usage(unittest.TestCase):
    BODY = [
        {
            "provider": "openai",
            "accountLabel": "My OpenAI subscription",
            "source": "managed-connection",
            "ok": True,
            "windows": [
                {"label": "5h limit", "usedPercent": 100, "resetsAt": "2026-12-12T14:08:26.000Z"},
                {"label": "Credits", "usedPercent": None, "resetsAt": None, "valueLabel": "$0.00 remaining"},
                {"label": "Odd", "usedPercent": 40, "resetsAt": "soon"},
            ],
        },
        {"provider": "anthropic", "ok": False, "error": "unavailable", "windows": []},
    ]

    def host(self, answer):
        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "companyId": "company"})
        host.api = lambda method, path, timeout=20: answer
        return host

    def test_only_allowances_with_a_share_used_and_a_reset_time_count(self):
        self.assertEqual(
            self.host((200, self.BODY)).usage(),
            [
                {
                    "account": "My OpenAI subscription",
                    "label": "5h limit",
                    "usedPercent": 100.0,
                    "resetsAt": 1_797_084_506.0,
                }
            ],
        )

    def test_an_api_that_does_not_answer_says_nothing(self):
        self.assertIsNone(self.host((0, None)).usage())
        self.assertIsNone(self.host((500, {"error": "boom"})).usage())
        self.assertIsNone(usage_windows({"error": "not a list"}))
        self.assertEqual(self.host((200, [])).usage(), [])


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
