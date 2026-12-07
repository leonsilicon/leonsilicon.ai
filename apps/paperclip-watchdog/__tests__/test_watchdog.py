"""The watchdog's rules: what it repairs, what it reports, and when it stays quiet."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from watchdog import (  # noqa: E402
    DEFAULT_CONFIG,
    MINUTE,
    RULES,
    Host,
    beeperd_trouble,
    evaluate,
    find_problems,
    muse_link_trouble,
    muse_unpaired,
    notices,
    orca_trouble,
    provider_limit,
    read_env_file,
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
        self.assertIn("usage_high", state["problems"])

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

    def test_a_paused_watchdog_remembers_the_change_and_says_nothing(self):
        _, seen = notices({"bootId": "boot-1"}, {})
        told, seen = notices({"bootId": "boot-2", "paused": True}, {"seen": seen})
        self.assertEqual(told, [])
        self.assertEqual(notices({"bootId": "boot-2"}, {"seen": seen})[0], [])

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

    def test_a_service_of_the_beeper_daemon_that_stopped_or_failed_is_named(self):
        status = beeperd_status()
        status["extensions"]["x2slack"] = {"running": True, "failed": True}
        status["extensions"]["slack22grokbot"] = {"running": False}
        self.assertEqual(
            beeperd_trouble(status, NOW, 10),
            "of its services, slack22grokbot has stopped, x2slack has failed",
        )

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
        self.assertEqual(
            beeperd_trouble(status, NOW, 10),
            "of its services, linear-issue-metadata last worked 16 min ago (snapshot: HTTP 503)",
        )
        # One failed cycle is not trouble yet.
        status["extensions"]["linear-issue-metadata"]["lastSuccess"] = "2026-12-07T21:04:40.467Z"
        self.assertIsNone(beeperd_trouble(status, NOW, 10))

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
        self.assertTrue(muse_unpaired(revoked))
        self.assertTrue(muse_unpaired([at(1, "The Gadget needs a saved Muse pairing")]))
        self.assertTrue(muse_unpaired([at(1, "not paired; run `musegadget pair` to set up")]))
        self.assertFalse(muse_unpaired(revoked + [at(1, "registered with the Muse")]))
        self.assertFalse(muse_unpaired(revoked[:2]))
        self.assertFalse(muse_unpaired(["-- No entries --"]))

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
                asked = host.daemons({**units, "kvm-pilot": "active"})
                paired = host.unpaired
                stopped = host.daemons({**units, "beeperd": "failed", "muse-gadget": "inactive"})
                journal[0] = f"{NOW - 60:.6f} host docker[1]: The Gadget needs a saved Muse pairing"
                host.daemons({**units, "muse-gadget": "activating"})
                unpaired = host.unpaired
                host.daemons({name: state for name, state in units.items() if name != "muse-gadget"})
                unread = host.unpaired
        self.assertIsNone(asked["beeperd"])
        self.assertIsNone(asked["muse-gadget"])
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
