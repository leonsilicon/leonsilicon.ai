"""What a check cannot see, sees too rarely, or reads from a host that is not as expected.

The fourth review (2026-12-08) broke the watchdog in twelve ways that its own tests had not tried.
Each is here as the sequence of checks that showed it: a daemon that crashes all day and is
"active" at every look, a count that outlives the process it counted, a question that gets no
answer and is read as one, a clock that was ahead, bytes and shapes nobody expected.
"""

from __future__ import annotations

import contextlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_watchdog import QUOTA, a_host, checks, healthy, without  # noqa: E402
from watchdog import (  # noqa: E402
    DEFAULT_CONFIG,
    MINUTE,
    REMIND_AFTER,
    RULES,
    Host,
    beeperd_parts,
    evaluate,
    find_problems,
    load_json,
    main,
    provider_limit,
    read_env_file,
    slack_time,
    tell_own_failure,
    timed_job,
    with_record,
)

STARTED = "2026-12-07T20:17:47.512Z"
UNITS = {"beeperd": "active", "muse-gadget": "active"}


def running(restarts: int = 0, process: str | None = None, **overrides):
    """A healthy host whose Beeper daemon systemd has started again `restarts` times by itself."""
    seen = {
        "containerStartedAt": STARTED,
        "unitRestarts": {"beeperd": restarts, "muse-gadget": 0},
        "unitStarts": {"beeperd": process or str(4_000_000 + restarts), "muse-gadget": "4998146272"},
    }
    return healthy(**{**seen, **overrides})


def with_beeperd(state: str) -> dict:
    return {**UNITS, "beeperd": state}


def messages(seen) -> list[str]:
    return [text for _, alerts in seen for text in alerts]


class Crashing(unittest.TestCase):
    def test_a_daemon_that_systemd_keeps_starting_again_is_told_and_not_restarted(self):
        # It runs at most checks and is between two runs at the others: twice, then three in a row.
        states = ["active", "activating", "active", "active", "activating", "activating", "activating", "active"]
        looks = [running(2 * check, units=with_beeperd(state)) for check, state in enumerate(states)]
        seen, state = checks(looks + [running(16)] * 10)
        self.assertEqual([actions for actions, _ in seen], [[]] * 18)
        told = messages(seen)
        self.assertEqual(len(told), 1)
        self.assertEqual(seen[2][1], told)
        self.assertIn("`beeperd` keeps crashing: systemd has started it again 4 times in the last 15 min", told[0])
        self.assertIn("I restart nothing for it", told[0])
        # Nothing else is said of it while that lasts.
        self.assertNotIn("unit:beeperd", {key for key, entry in state["problems"].items() if entry.get("alertedAt")})

    def test_one_restart_or_two_is_no_daemon_that_keeps_crashing(self):
        seen, state = checks([running(0), running(1), running(2)] + [running(2)] * 20)
        self.assertEqual(messages(seen), [])
        self.assertEqual(state["problems"], {})

    def test_it_is_over_after_twelve_minutes_without_one(self):
        seen, state = checks([running(0), running(3), running(6)] + [running(6)] * 14)
        self.assertIn("keeps crashing", seen[1][1][0])
        self.assertEqual(messages(seen[2:16]), [])
        self.assertIn("Recovered, 15 min after it started", seen[16][1][0])
        self.assertNotIn("crashing:beeperd", state["problems"])
        # Once known, one restart is enough to keep it: "active" between two crashes is no recovery.
        slow = [running(0), running(3)] + [running(3 + check // 10) for check in range(1, 40)]
        seen, state = checks(slow)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("crashing:beeperd", state["problems"])
        self.assertIn("started it again once in", state["problems"]["crashing:beeperd"]["text"])

    def test_a_restart_of_the_container_starts_the_counting_again_and_is_no_recovery(self):
        again = "2026-12-08T09:00:00.000Z"
        # While it was down systemd tried a hundred times, which is no crash of the daemon's.
        after = running(100, containerStartedAt=again)
        down = without(running(3), "api", "plugin", "gateway", "runs") | {"container": "exited"}
        seen, state = checks([running(0), running(3), down] + [after] * 12)
        self.assertEqual(len(messages(seen[:2])), 1)
        self.assertFalse([text for text in messages(seen) if "crashing" in text and "Recovered" in text])
        self.assertIn("crashing:beeperd", state["problems"])
        # Twelve minutes of watching it in the new container, and no restart: over.
        seen, state = checks([after], start=1_000_000.0 + 60 * 15, state=state)
        self.assertIn("Recovered", seen[0][1][0])
        self.assertIn("keeps crashing", seen[0][1][0])

    def test_a_restart_someone_ordered_is_no_crash_and_what_follows_it_counts(self):
        now = 1_000_000.0

        def lately(before: list[list[float]], count: int) -> dict:
            kept = {"restarts": {"container": STARTED, "units": {"beeperd": before}}}
            return with_record(running(count), kept, now)["crashing"]

        # `systemctl restart` starts systemd's count at nothing.
        self.assertEqual(lately([[now - 120, 5.0], [now - 60, 0.0]], 0), {})
        self.assertEqual(lately([[now - 120, 5.0], [now - 60, 0.0]], 2), {})
        self.assertEqual(lately([[now - 120, 5.0], [now - 60, 0.0]], 3), {"beeperd": 3})
        # A count that fell and stands at four: restarted by hand, and crashed four times since.
        self.assertEqual(lately([[now - 60, 9.0]], 4), {"beeperd": 4})
        # What is older than a quarter of an hour is not counted.
        self.assertEqual(lately([[now - 16 * MINUTE, 0.0], [now - 60, 9.0]], 9), {})
        # The same count on another process: it was restarted by hand and has crashed that often
        # since, which only looks like nothing having happened.
        same = running(6, process="200")
        kept = {"restarts": {"container": STARTED, "units": {"beeperd": [[now - 300, 6.0, "100"]]}}}
        self.assertEqual(with_record(same, kept, now)["crashing"], {"beeperd": 6})
        kept["restarts"]["units"]["beeperd"] = [[now - 300, 6.0, "200"]]
        self.assertEqual(with_record(same, kept, now)["crashing"], {})
        # A restart by hand of a daemon that never crashed is no crash.
        kept["restarts"]["units"]["beeperd"] = [[now - 300, 0.0, "100"]]
        self.assertEqual(with_record(running(0, process="200"), kept, now)["crashing"], {})

    def test_the_count_a_stopped_unit_still_shows_is_not_what_its_next_process_did(self):
        now = 1_000_000.0
        # A unit that is stopped shows the count of its last run until it is started again. More
        # restarts than systemd can make in a minute were not made in it.
        kept = {"restarts": {"container": STARTED, "units": {"beeperd": [[now - 60, 1255.0, "100"]]}}}
        self.assertEqual(with_record(running(1255, process="200"), kept, now)["crashing"], {})
        self.assertEqual(with_record(running(13, process="200"), {"restarts": {"container": STARTED, "units": {"beeperd": [[now - 60, 13.0, "100"]]}}}, now)["crashing"], {"beeperd": 13})
        self.assertEqual(with_record(running(14, process="200"), {"restarts": {"container": STARTED, "units": {"beeperd": [[now - 60, 14.0, "100"]]}}}, now)["crashing"], {})
        # The same for a count that fell to a number it cannot have reached since.
        kept = {"restarts": {"container": STARTED, "units": {"beeperd": [[now - 60, 2000.0, "100"]]}}}
        self.assertEqual(with_record(running(1255, process="200"), kept, now)["crashing"], {})

    def test_a_daemon_that_ends_during_a_pause_has_not_stopped_crashing(self):
        # Known to crash, then paused for five minutes in which it ends twice more, and at the
        # check after the pause someone has restarted it by hand: systemd counts from nothing.
        loop = [running(0), running(3), running(6)] + [running(6)] * 9
        paused = [{**running(6 + crashes), "paused": True} for crashes in (0, 1, 1, 2, 2)]
        seen, state = checks(loop + paused + [running(0, process="9000000")] * 3)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("crashing:beeperd", state["problems"])
        self.assertEqual(len(state["restarts"]["units"]["beeperd"]), 15)

    def test_after_a_restart_by_hand_a_crash_loop_is_watched_anew_before_it_is_over(self):
        # What the daemon did just before someone restarted it went with systemd's count, so the
        # twelve minutes without a restart start at the first look after it.
        loop = [running(0), running(3), running(6)] + [running(6)] * 3
        by_hand = running(0, process="9000000")
        seen, state = checks(loop + [by_hand] * 12)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("crashing:beeperd", state["problems"])
        seen, state = checks([by_hand], start=1_000_000.0 + 60 * 18, state=state)
        self.assertIn("Recovered", seen[0][1][0])

    def test_a_pairing_that_is_only_on_record_does_not_hide_a_crash_loop(self):
        lost = running(unpaired=["muse-gadget"], unpairedLately=["muse-gadget"])
        crash = lambda count, **more: running(
            unitRestarts={"beeperd": 0, "muse-gadget": count},
            unitStarts={"beeperd": "4000000", "muse-gadget": str(5_000_000 + count)},
            **more,
        )
        # The daemon says at each start that it has no pairing: it ends for that, and that is told.
        says = [crash(3 * check, unpaired=["muse-gadget"], unpairedLately=["muse-gadget"]) for check in range(1, 6)]
        seen, state = checks([lost] + says)
        self.assertEqual(len(messages(seen)), 1)
        self.assertEqual(set(state["problems"]), {"pairing:muse-gadget"})
        # Its log cannot be read: it may still say so, and nothing new is told.
        unread = [crash(3 * check) for check in range(1, 6)]
        seen, state = checks([lost] + unread)
        self.assertEqual(len(messages(seen)), 1)
        self.assertEqual(set(state["problems"]), {"pairing:muse-gadget"})
        # Its log is read and has said nothing of the pairing for a quarter of an hour, with or
        # without an older word in it: it ends for another reason, and that is told as well.
        for word in ({"unpairedLately": []}, {"unpaired": ["muse-gadget"], "unpairedLately": []}):
            silent = [crash(3 * check, **word) for check in range(1, 6)]
            seen, state = checks([lost] + silent)
            told = messages(seen)
            self.assertEqual(len(told), 2, word)
            self.assertIn("`muse-gadget` keeps crashing", told[1])
            self.assertEqual(set(state["problems"]), {"pairing:muse-gadget", "crashing:muse-gadget"})
            self.assertEqual([actions for actions, _ in seen], [[]] * 6)

    def test_a_daemon_systemd_gave_up_on_is_down_and_is_restarted_as_that(self):
        failed = running(3, units=with_beeperd("failed"))
        seen, state = checks([running(0), running(3), failed, failed])
        self.assertEqual([action["kind"] for action in seen[3][0]], ["restart_unit"])
        self.assertEqual(messages(seen[2:]), [])
        self.assertIn("crashing:beeperd", state["problems"])

    def test_a_crashing_daemon_someone_disabled_is_dropped_without_a_word(self):
        seen, state = checks([running(0), running(3), running(3, units=with_beeperd("disabled"))])
        self.assertEqual(seen[2], ([], []))
        self.assertEqual(state["problems"], {})

    def test_nothing_is_said_of_a_daemon_systemd_says_nothing_about(self):
        # It was disabled after crashing, and systemd then gives no answer about it.
        silent = running(3, units={"muse-gadget": "active"}, unitsUnknown=["beeperd"])
        seen, state = checks([running(0)] + [running(3, units=with_beeperd("disabled"))] * 2 + [silent])
        self.assertEqual(messages(seen), [])


class OneProcess(unittest.TestCase):
    STALE = {"beeperd": "its sync is 12 min old", "muse-gadget": None}

    def test_a_new_process_is_not_restarted_for_what_the_one_before_it_did(self):
        old = running(process="100", daemons=self.STALE)
        new = running(process="200", daemons=self.STALE)
        seen, state = checks([old] * 4 + [new] * 6)
        self.assertEqual([len(actions) for actions, _ in seen], [0, 0, 0, 0, 0, 0, 0, 0, 1, 0])
        # What Leon is told counts on: the daemon has not worked for ten checks, whichever it was.
        self.assertEqual(messages(seen[:9]), [])
        self.assertIn("`beeperd` runs but does not work", seen[9][1][0])

    def test_the_same_process_is_restarted_at_its_fifth_check(self):
        seen, _ = checks([running(process="100", daemons=self.STALE)] * 5)
        self.assertEqual([len(actions) for actions, _ in seen], [0, 0, 0, 0, 1])
        # A host that does not say which process it is counts as it did before.
        seen, _ = checks([healthy(daemons=self.STALE)] * 5)
        self.assertEqual([len(actions) for actions, _ in seen], [0, 0, 0, 0, 1])

    def test_a_pause_and_a_check_that_could_not_look_start_that_count_again(self):
        stale = running(process="100", daemons=self.STALE)
        seen, state = checks([stale] * 4 + [{**stale, "paused": True}] + [stale] * 5)
        self.assertEqual([len(actions) for actions, _ in seen], [0] * 9 + [1])
        blind = without(stale, "daemons")
        seen, state = checks([stale] * 4 + [blind] + [stale] * 5)
        self.assertEqual([len(actions) for actions, _ in seen], [0] * 9 + [1])


class WhatWasNotAnswered(unittest.TestCase):
    def test_a_lost_pairing_on_record_is_still_lost_when_the_log_cannot_be_read(self):
        lost = running(units={**UNITS, "muse-gadget": "activating"}, unpaired=["muse-gadget"])
        unread = without(lost, "unpaired")
        seen, state = checks([lost] + [unread] * 6 + [lost])
        self.assertEqual([actions for actions, _ in seen], [[]] * 8)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("has lost its pairing with the Muse", seen[0][1][0])
        self.assertEqual(set(state["problems"]), {"pairing:muse-gadget"})
        # Kept as it was at the checks that could not look: they count nothing.
        self.assertEqual(state["problems"]["pairing:muse-gadget"]["count"], 2)
        # It registers again: over.
        seen, state = checks([running(unpaired=[])], state=state)
        self.assertIn("Recovered", seen[0][1][0])

    def test_a_pairing_only_on_record_does_not_hide_a_daemon_whose_log_says_nothing_of_it(self):
        # The daemon says every 30 seconds that it has no pairing. Its log was read and holds no
        # word of it in four hours: the pairing is lost on record only, and whether it works is
        # judged again. The record is kept as it is until the daemon says which it is.
        lost = running(unpaired=["muse-gadget"], unpairedLately=["muse-gadget"])
        why = "its link to the Muse has logged nothing for four hours"
        said_nothing = {"pairingUnsaid": ["muse-gadget"], "unpairedLately": []}
        stuck = running(daemons={"muse-gadget": why}, **said_nothing)
        seen, state = checks([lost] + [stuck] * 10)
        self.assertEqual([[action["kind"] for action in actions] for actions, _ in seen[1:6]], [[]] * 4 + [["restart_unit"]])
        self.assertEqual(seen[5][0][0]["unit"], "muse-gadget")
        self.assertEqual(set(state["problems"]), {"pairing:muse-gadget", "daemon:muse-gadget"})
        self.assertEqual(state["problems"]["pairing:muse-gadget"]["count"], 1)
        told = messages(seen)
        self.assertEqual(len(told), 2, told)
        self.assertIn("`muse-gadget` runs but does not work", told[1])
        # So is a daemon that is down.
        down = running(units={**UNITS, "muse-gadget": "failed"}, **said_nothing)
        seen, state = checks([lost] + [down] * 2)
        self.assertEqual([action["kind"] for action in seen[2][0]], ["restart_unit"])
        # After its restart it says that it has no pairing: counted on, and what else was wrong
        # with it is left as it was, neither repaired again nor over.
        seen, state = checks([lost] * 6, state=state)
        self.assertEqual(state["problems"]["pairing:muse-gadget"]["count"], 7)
        self.assertEqual(state["problems"]["unit:muse-gadget"]["count"], 0)
        self.assertEqual(seen, [([], [])] * 6)
        # A log that could not be read says nothing either way: nothing is judged, as before.
        unread = running(daemons={"muse-gadget": why})
        seen, state = checks([lost] + [unread] * 10)
        self.assertEqual([actions for actions, _ in seen], [[]] * 11)
        self.assertEqual(set(state["problems"]), {"pairing:muse-gadget"})
        self.assertEqual(len(messages(seen)), 1)

    def test_a_gateway_that_cannot_tell_is_not_over_because_its_route_was_silent(self):
        gateway = healthy()["gateway"]
        unknown = healthy(gateway={**gateway, "hostState": "unknown"})
        silent = healthy(gateway=None)
        deaf = healthy(gateway={**gateway, "hostState": "unknown", "socketConnected": False})
        seen, state = checks([unknown] * 10 + [silent] + [unknown] * 10 + [deaf] + [unknown] * 3)
        told = messages(seen)
        self.assertEqual(len(told), 1, told)
        self.assertIn("cannot tell whether Paperclip accepts its messages", seen[9][1][0])
        seen, state = checks([healthy()], state=state)
        self.assertIn("Recovered", seen[0][1][0])

    def test_a_refused_key_is_not_over_because_its_route_gave_no_answer(self):
        refused = without(healthy(apiKey=False), "plugin", "gateway", "runs")
        unanswered = without(healthy(plugin=None), "gateway", "runs")
        seen, state = checks([refused] * 3 + [unanswered] * 3 + [refused] * 3)
        self.assertEqual([actions for actions, _ in seen], [[]] * 9)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("refuses the watchdog's API key", seen[2][1][0])
        self.assertEqual(set(state["problems"]), {"api_key"})
        seen, state = checks([healthy()], state=state)
        self.assertIn("Recovered", seen[0][1][0])
        # With no refusal on record, a plugin that is not answered about is enabled as before.
        seen, _ = checks([unanswered] * 2)
        self.assertEqual([action["kind"] for action in seen[1][0]], ["enable_plugin"])

    def test_a_refusal_on_record_is_not_told_at_a_check_that_could_not_ask(self):
        # Refused twice, and then the route is silent: the third check has not seen a refusal, so
        # it is not the one that tells Leon of it. The key may be taken again by then.
        refused = without(healthy(apiKey=False), "plugin", "gateway", "runs")
        unanswered = without(healthy(plugin=None), "gateway", "runs")
        seen, state = checks([refused] * 2 + [unanswered] * 5)
        self.assertEqual(messages(seen), [])
        self.assertEqual(state["problems"]["api_key"]["count"], 2)
        seen, state = checks([healthy()], state=state)
        self.assertEqual(messages(seen), [])
        self.assertEqual(state["problems"], {})
        # The third refusal that is seen tells it.
        seen, _ = checks([refused] * 2 + [unanswered] * 5 + [refused])
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("refuses the watchdog's API key", seen[7][1][0])

    def test_systemd_that_stays_silent_is_told_and_no_daemon_is_judged_meanwhile(self):
        silent = healthy(units={}, unitsUnknown=["muse-gadget", "beeperd"])
        seen, state = checks([healthy(units=with_beeperd("failed"))] + [silent] * 12 + [healthy(unitsUnknown=[])])
        self.assertEqual([action["kind"] for actions, _ in seen for action in actions], [])
        self.assertEqual(messages(seen[:10]), [])
        self.assertIn("systemd gives no answer about `beeperd`, `muse-gadget` (", seen[10][1][0])
        self.assertIn("I cannot tell whether they run, and restart nothing for them.", seen[10][1][0])
        self.assertEqual(messages(seen[11:13]), [])
        self.assertEqual(len(seen[13][1]), 1)
        self.assertIn("Recovered", seen[13][1][0])
        # A check or two without an answer is said to nobody.
        seen, state = checks([silent] * 9 + [healthy(unitsUnknown=[])])
        self.assertEqual((messages(seen), state["problems"]), ([], {}))


def shown(units: dict[str, tuple[int, int]]) -> str:
    """What `systemctl show` prints of these units: name -> (NRestarts, start of the process)."""
    return "\n\n".join(
        f"NRestarts={restarts}\nExecMainStartTimestampMonotonic={start}\nId={name}.service"
        for name, (restarts, start) in units.items()
    )


class Probes(unittest.TestCase):
    """The real `Host.observe`, against commands that answer, fail, or do not end."""

    LATE = (255, "Command timed out after 10 seconds")

    def observe(self, answer, **config):
        def run(cmd, timeout=30, env=None):
            said = answer(cmd)
            return said if said is not None else (1, "")

        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent", **config})
        with (
            mock.patch("watchdog.run", run),
            mock.patch.object(Host, "api", lambda self, method, path, timeout=20, token=None: (0, None)),
            mock.patch("watchdog.shutil.disk_usage", return_value=mock.Mock(used=1, total=2)),
        ):
            return host.observe()

    def systemd(self, states: dict[str, str], enabled=None, show=None):
        def answer(cmd):
            if cmd[:2] == ["systemctl", "is-active"]:
                state = states.get(cmd[2], "active")
                return (0 if state == "active" else 3), state
            if cmd[:2] == ["systemctl", "is-enabled"]:
                return enabled(cmd[2]) if enabled else (0, "enabled")
            if cmd[:2] == ["systemctl", "show"]:
                return show if show is not None else (0, shown({name: (0, 4425410) for name in cmd[8:]}))
            return None

        return answer

    def test_whether_a_stopped_daemon_was_disabled_is_part_of_its_state(self):
        late = lambda unit: self.LATE if unit == "cronometer" else (1, "disabled")
        obs = self.observe(self.systemd({"cronometer": "inactive", "kvm-pilot": "inactive"}, enabled=late))
        # Without the answer it is not "inactive", which the watchdog would start again.
        self.assertNotIn("cronometer", obs["units"])
        self.assertEqual(obs["unitsUnknown"], ["cronometer"])
        self.assertEqual(obs["units"]["kvm-pilot"], "disabled")
        self.assertEqual(obs["units"]["beeperd"], "active")
        for answer in ("masked", "masked-runtime"):
            obs = self.observe(self.systemd({"cronometer": "inactive"}, enabled=lambda unit: (1, answer)))
            self.assertEqual(obs["units"]["cronometer"], "disabled")
        obs = self.observe(self.systemd({"cronometer": "failed"}, enabled=lambda unit: (0, "enabled")))
        self.assertEqual((obs["units"]["cronometer"], obs["unitsUnknown"]), ("failed", []))

    def test_which_process_a_running_daemon_is_is_part_of_its_state(self):
        obs = self.observe(self.systemd({"cronometer": "failed"}, show=self.LATE))
        self.assertEqual(obs["units"], {"cronometer": "failed"})
        self.assertEqual(sorted(obs["unitsUnknown"]), sorted(set(DEFAULT_CONFIG["units"]) - {"cronometer"}))
        self.assertEqual((obs["unitRestarts"], obs["unitStarts"]), ({}, {}))

    def test_systemds_count_of_restarts_and_each_process_are_read(self):
        said = shown({"beeperd": (7, 4425410), "muse-gadget": (0, 4998146272)}) + "\n\nNRestarts=\nId=odd.service"
        obs = self.observe(self.systemd({}, show=(0, said)), units=["beeperd", "muse-gadget", "cronometer"])
        self.assertEqual(obs["unitRestarts"], {"beeperd": 7, "muse-gadget": 0})
        self.assertEqual(obs["unitStarts"], {"beeperd": "4425410", "muse-gadget": "4998146272"})
        self.assertEqual(obs["unitsUnknown"], ["cronometer"])

    def docker(self, inspect, version=(0, "27.0")):
        systemd = self.systemd({})

        def answer(cmd):
            if cmd[:2] == ["docker", "inspect"]:
                return inspect
            if cmd[:2] == ["docker", "version"]:
                return version
            return systemd(cmd)

        return self.observe(answer)

    def test_a_question_about_the_container_that_does_not_end_is_not_a_missing_container(self):
        obs = self.docker((255, "Command timed out after 30 seconds"))
        self.assertEqual((obs["docker"], obs["container"]), (False, None))
        self.assertEqual(set(find_problems(obs)), {"docker_down"})
        obs = self.docker((1, "Error: No such object: paperclip"))
        self.assertEqual((obs["docker"], obs["container"]), (True, "missing"))
        obs = self.docker((1, ""), version=(1, "Cannot connect to the Docker daemon"))
        self.assertEqual((obs["docker"], obs["container"]), (False, None))

    def test_when_the_container_started_is_read_with_its_state(self):
        obs = self.docker((0, f"running healthy sha256:{'a' * 64} {STARTED}"))
        self.assertEqual(obs["containerStartedAt"], STARTED)
        self.assertEqual((obs["container"], obs["containerHealth"], obs["imageId"]), ("running", "healthy", "sha256:" + "a" * 64))
        obs = self.docker((0, "exited none sha256:" + "a" * 64))
        self.assertNotIn("containerStartedAt", obs)

    def test_which_provider_answers_is_read_from_the_failovers_record(self):
        with tempfile.TemporaryDirectory() as folder:
            record = Path(folder, "provider-failover.json")
            for written, read in (
                ('{"active": "backup", "since": 1796752520.55, "stuck": false}', "backup"),
                ('{"active": "primary", "since": 1}', "primary"),
                ('{"active": "other"}', None),
                ("not json", None),
            ):
                record.write_text(written)
                obs = self.observe(self.systemd({}), providerFailoverFile=str(record))
                self.assertEqual(obs.get("providerFailover"), read)
        self.assertNotIn("providerFailover", self.observe(self.systemd({}), providerFailoverFile="/nonexistent/x"))


class Allowances(unittest.TestCase):
    WEEK = {"account": "Subscription", "label": "Weekly limit", "usedPercent": 85.0, "resetsAt": 1_000_000.0 + 4 * 86400}
    MONTH = {"account": "Backup", "label": "Monthly", "usedPercent": 40.0, "resetsAt": 1_000_000.0 + 20 * 86400}

    def look(self, *windows, minute=0, **more):
        now = 1_000_000.0 + 60 * minute
        usage = [{**window, "hoursToReset": (window["resetsAt"] - now) / 3600} for window in windows]
        return healthy(usage=usage, usageLimit=80, usageMinHours=12, **more)

    def test_each_allowance_has_its_own_warning(self):
        both = lambda minute: self.look(self.WEEK, {**self.MONTH, "usedPercent": 95.0}, minute=minute)
        seen, state = checks([self.look(self.WEEK, self.MONTH), both(1), both(2), both(3)])
        self.assertIn("has used 85% of its allowance with its model provider (Subscription)", seen[0][1][0])
        self.assertEqual(len(seen[1][1]), 1)
        self.assertIn("has used 95% of its allowance with its model provider (Backup)", seen[1][1][0])
        self.assertEqual(messages(seen[2:]), [])
        self.assertEqual(set(state["problems"]), {"usage_high:Subscription/Weekly limit", "usage_high:Backup/Monthly"})
        # One of them is used less again: that one is over, the other stays.
        key = "usage_high:Subscription/Weekly limit"
        later = self.look({**self.WEEK, "usedPercent": 2.0}, {**self.MONTH, "usedPercent": 95.0}, minute=4, usageStillHigh=["usage_high:Backup/Monthly"])
        seen, state = checks([later], start=1_000_000.0 + 240, state=state)
        self.assertEqual(len(seen[0][1]), 1)
        self.assertIn("Recovered", seen[0][1][0])
        self.assertIn("(Subscription)", seen[0][1][0])
        self.assertNotIn(key, state["problems"])

    def test_the_warning_of_the_watchdog_that_ran_until_december_8_is_not_told_a_second_time(self):
        # Its record, as read from the server before the new one was installed: one key, and
        # nothing that says which allowance. The first version of this rule looked for a field
        # that record never had, and would have told the same warning again.
        told = {"since": 999_000.0, "count": 93, "alertedAt": 999_000.0, "text": "The agent has used 85% …"}
        old = {"problems": {"usage_high": dict(told)}, "usage": {"at": 999_900.0, "windows": [dict(self.WEEK)]}}
        key = "usage_high:Subscription/Weekly limit"
        seen, state = checks([self.look(self.WEEK, usageStillHigh=[key])] * 2, state=old)
        self.assertEqual(messages(seen), [])
        self.assertEqual(set(state["problems"]), {key})
        self.assertEqual((state["problems"][key]["since"], state["problems"][key]["count"]), (999_000.0, 95))
        # A check that could not read the allowance keeps it under its old name, and says nothing.
        unread = healthy()
        seen, state = checks([unread, {**unread, "paused": True}, unread], state=old)
        self.assertEqual(messages(seen), [])
        self.assertEqual(set(state["problems"]), {"usage_high"})
        seen, state = checks([self.look(self.WEEK, usageStillHigh=[key])], state=state)
        self.assertEqual(messages(seen), [])
        self.assertEqual(set(state["problems"]), {key})
        # Two are high when the new watchdog first looks: the old warning is the first one's, and
        # the other is told once as its own.
        other = "usage_high:Backup/Monthly"
        both = self.look(self.WEEK, {**self.MONTH, "usedPercent": 95.0}, usageStillHigh=[key, other])
        seen, state = checks([both, both], state=old)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("(Backup)", seen[0][1][0])
        self.assertEqual(state["problems"][key]["since"], 999_000.0)
        self.assertEqual(state["problems"][other]["since"], 1_000_000.0)
        # Less is used by the time the new watchdog first looks: over, and told once as that.
        low = self.look({**self.WEEK, "usedPercent": 3.0}, usageStillHigh=[])
        seen, state = checks([low, low], state=old)
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("Recovered", seen[0][1][0])
        self.assertEqual(state["problems"], {})

    def test_the_whole_check_carries_that_warning_over(self):
        now = 1_796_757_500.0
        window = {"account": "My OpenAI subscription", "label": "5h limit", "usedPercent": 100.0, "resetsAt": now + 90 * 3600}
        told = {"since": now - 5000, "count": 93, "alertedAt": now - 5000, "text": "The agent has used 100% …"}
        for usage, answer in (({"at": now - 48, "windows": [window]}, None), ({"at": now - 3600, "windows": [window]}, [window])):
            state = {"problems": {"usage_high": dict(told)}, "usage": usage}
            with a_host(state=state, usage=lambda self: answer) as (kept, sent):
                with mock.patch("watchdog.time.time", return_value=now):
                    self.assertEqual((main(), main()), (0, 0))
                    after = json.loads(kept.read_text())
            self.assertEqual(sent, [], usage)
            key = "usage_high:My OpenAI subscription/5h limit"
            self.assertEqual(set(after["problems"]), {key})
            self.assertEqual(after["problems"][key]["since"], now - 5000)

    def test_what_happens_at_the_limit_depends_on_whether_a_second_provider_is_set_up(self):
        text = lambda **more: find_problems(self.look(self.WEEK, **more))["usage_high:Subscription/Weekly limit"]
        self.assertIn("At 100% the provider refuses new work and the agent answers nothing until then", text())
        self.assertIn("At 100% the backup provider takes over, paid for by use.", text(providerFailover="primary"))
        self.assertIn("The backup provider answers meanwhile, paid for by use.", text(providerFailover="backup"))
        self.assertNotIn("answers nothing", text(providerFailover="backup"))

    def test_a_whole_check_warns_of_each_and_keeps_them_apart(self):
        windows = [
            {"account": "Subscription", "label": "Weekly limit", "usedPercent": 85.0, "resetsAt": 4e9},
            {"account": "Backup", "label": "Monthly", "usedPercent": 40.0, "resetsAt": 4e9},
        ]
        with a_host(usage=lambda self: [dict(window) for window in windows]) as (kept, sent):
            self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 1)
            windows[1]["usedPercent"] = 96.0
            state = json.loads(kept.read_text())
            # The provider is asked again every half hour.
            state["usage"]["at"] -= 31 * MINUTE
            kept.write_text(json.dumps(state))
            self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 2)
            self.assertIn("(Backup)", sent[1])
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(len(sent), 2)
        self.assertEqual(sorted(state["usage"]["warned"]), ["usage_high:Backup/Monthly", "usage_high:Subscription/Weekly limit"])


class TheClock(unittest.TestCase):
    def test_a_repair_made_while_the_clock_was_ahead_does_not_hold_the_next_one_back(self):
        down = healthy(units=with_beeperd("failed"))
        ahead = 1_000_000.0 + 30 * 86400
        seen, state = checks([down, down], start=ahead)
        self.assertEqual([action["kind"] for action in seen[1][0]], ["restart_unit"])
        self.assertGreater(state["repairs"]["unit:beeperd"]["at"], 1_000_000.0 + 86400)
        # The clock is put right, the daemon came back, and goes down again a quarter of an hour on.
        seen, state = checks([healthy()], start=1_000_000.0, state=state)
        seen, state = checks([down, down], start=1_000_000.0 + 15 * MINUTE, state=state)
        self.assertEqual([action["kind"] for action in seen[1][0]], ["restart_unit"])
        for entry in list(state["repairs"].values()) + list(state["problems"].values()):
            for field in ("since", "at", "alertedAt", "toldAt"):
                self.assertLessEqual(entry.get(field, 0), 1_000_000.0 + 16 * MINUTE)

    def test_a_message_never_counts_its_minutes_backwards(self):
        down = healthy(units=with_beeperd("failed"))
        _, state = checks([down] * 4, start=1_000_000.0 + 86400)
        seen, state = checks([healthy()], start=1_000_000.0, state=state)
        self.assertRegex(seen[0][1][0], "Recovered.*, 1 min after it started")

    def test_an_answer_kept_from_a_clock_that_was_ahead_is_asked_about_again(self):
        asked = []

        def slack_auth(self):
            asked.append(1)
            return True, ""

        future = {"slackAuth": {"at": 4e9, "ok": True, "error": ""}, "tailscale": {"at": 4e9, "answered": True, "expiresAt": None}}
        with a_host(state=future, slack_auth=slack_auth):
            with mock.patch("watchdog.time.time", return_value=1_797_000_000.0):
                self.assertEqual(main(), 0)
                self.assertEqual(asked, [])
            # The answer was taken as given at that check, and is old a quarter of an hour later.
            with mock.patch("watchdog.time.time", return_value=1_797_000_000.0 + 16 * MINUTE):
                self.assertEqual(main(), 0)
        self.assertEqual(asked, [1])


class OwnFailure(unittest.TestCase):
    def host(self, sent):
        host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token"})
        host.notify = lambda text: sent.append(text) or True
        return host

    def test_a_state_folder_that_cannot_be_written_does_not_make_it_a_message_a_minute(self):
        with tempfile.TemporaryDirectory() as folder:
            locked = Path(folder, "state")
            locked.mkdir()
            os.chmod(locked, 0o500)
            fallback = Path(folder, "run", "own-failure")
            sent: list[str] = []
            config = {"stateFile": str(locked / "state.json")}
            try:
                with mock.patch("watchdog.OWN_FAILURE_FALLBACK", str(fallback)):
                    for _ in range(3):
                        tell_own_failure(config, self.host(sent), OSError(30, "Read-only file system"))
                    self.assertTrue(fallback.exists())
                    # A day later it is said again.
                    old = fallback.stat().st_mtime - REMIND_AFTER - 60
                    os.utime(fallback, (old, old))
                    tell_own_failure(config, self.host(sent), OSError(30, "Read-only file system"))
            finally:
                os.chmod(locked, 0o700)
        self.assertEqual(len(sent), 2)
        self.assertIn("Read-only file system", sent[0])

    def test_a_mark_from_a_clock_that_was_ahead_does_not_silence_it(self):
        with tempfile.TemporaryDirectory() as folder:
            mark = Path(folder, "own-failure")
            mark.write_text("x")
            ahead = mark.stat().st_mtime + 30 * 86400
            os.utime(mark, (ahead, ahead))
            sent: list[str] = []
            config = {"stateFile": str(Path(folder, "state.json"))}
            with mock.patch("watchdog.OWN_FAILURE_FALLBACK", str(Path(folder, "none", "own-failure"))):
                tell_own_failure(config, self.host(sent), RuntimeError("boom"))
                tell_own_failure(config, self.host(sent), RuntimeError("boom"))
        self.assertEqual(len(sent), 1)

    def test_a_failing_status_run_tells_nobody(self):
        reported, sent = [], []

        def broken(self):
            raise RuntimeError("a state nobody foresaw")

        with a_host(observe=broken, heartbeat=lambda self, report: reported.append(report)) as (kept, told):
            with mock.patch.object(sys, "argv", [*sys.argv, "--status"]), contextlib.redirect_stderr(None):
                self.assertEqual(main(), 1)
            sent = list(told)
            self.assertFalse(kept.with_name("own-failure").exists())
        self.assertEqual((reported, sent), ([], []))


class OddData(unittest.TestCase):
    def test_bytes_that_are_no_text_do_not_end_the_check(self):
        with tempfile.TemporaryDirectory() as folder:
            env = Path(folder, "env")
            env.write_bytes(b"GOOD=1\nNAME=caf\xe9\nALSO=2\n")
            self.assertEqual({key: read_env_file(str(env))[key] for key in ("GOOD", "ALSO")}, {"GOOD": "1", "ALSO": "2"})
            kept = Path(folder, "state.json")
            kept.write_bytes(b'{"problems": {}, "note": "caf\xe9"}')
            self.assertEqual(load_json(str(kept))["problems"], {})
            kept.write_bytes(b"\xff\xfe\x00not json")
            self.assertEqual(load_json(str(kept)), {})

    def test_a_command_that_prints_bytes_that_are_no_text_is_still_read(self):
        from watchdog import run

        code, out = run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'active \\xff\\n')"])
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("active"))

    def test_a_gateway_that_answers_in_another_shape_is_read_for_what_it_says(self):
        gateway = healthy()["gateway"]
        for odd in (
            {"problems": "Slack is down"},
            {"problems": None},
            {"problems": {"a": 1}},
            {"consecutiveFailures": "4"},
            {"consecutiveFailures": None},
            {"consecutiveFailures": True},
            {"consecutiveFailures": 5, "lastTurn": "failed"},
            {"consecutiveFailures": 5, "lastTurn": ["x"]},
            {"lastTurn": 3},
        ):
            obs = healthy(gateway={**gateway, **odd})
            find_problems(obs)
            seen, state = checks([obs] * 3)
            checks([healthy()], state=state)
        failing = healthy(gateway={**gateway, "consecutiveFailures": 5, "lastTurn": "failed"})
        self.assertIn("The last 5 tries to answer in Slack failed (unknown reason)", find_problems(failing)["turn_failures"])

    def test_runs_in_another_shape_are_no_limit(self):
        for runs in (
            [{"status": "failed", "errorCode": ["provider_quota"], "error": QUOTA}],
            [{"status": "failed", "errorCode": {"a": 1}, "error": 3}],
            [{"status": None, "errorCode": None, "error": None}],
            ["x", 3, None],
            "runs",
        ):
            self.assertIsNone(provider_limit(runs))
            checks([healthy(runs=runs)] * 2)

    def test_a_feed_whose_status_could_not_be_read_is_not_working(self):
        status = {
            "healthy": True,
            "booted_at": "2026-12-07T20:00:00Z",
            "extensions": {"x2slack": {"error": "runtime error: invalid memory address"}},
        }
        parts = beeperd_parts(status, 1_796_677_600.0, 10.0, ["x2slack"])
        self.assertIn("the daemon cannot read its state (runtime error: invalid memory address)", parts["service x2slack"])

    def test_a_state_file_in_another_shape_does_not_end_every_check(self):
        for state in (
            {"problems": [1, 2], "repairs": "x", "pendingAlerts": {"a": 1}, "seen": [], "usage": [], "slackAuth": 3},
            {"problems": {"unit:beeperd": "down", "disk": {"since": "yesterday", "count": 2}}},
            {"repairs": {"unit:beeperd": {"at": "noon"}, "api_down": None}, "restarts": []},
            {"restarts": {"container": 3, "units": {"beeperd": [[1], "x", [None, None]], "odd": "x"}}},
            {"credentials": [], "connections": "x", "tailscale": 1, "outsideMonitor": "x"},
            {"usage": {"warned": "all", "windows": "none", "at": "then"}},
        ):
            with a_host(state=state) as (kept, sent):
                self.assertEqual(main(), 0, state)
                self.assertEqual(main(), 0, state)
                self.assertIsInstance(json.loads(kept.read_text())["problems"], dict)
            self.assertEqual(sent, [], state)

    def test_numbers_in_the_state_file_that_cannot_be_counted_with_do_not_end_every_check(self):
        # JSON as Python writes and reads it holds NaN and Infinity, and a file cut short or
        # edited holds a problem without its start: each of these ended every check from then on.
        nan, huge = float("nan"), float("inf")
        down = healthy(units=with_beeperd("failed"))
        seen = {key: value for key, value in down.items() if key != "slackAuth"}
        for state in (
            {"problems": {"unit:beeperd": {"count": 4, "text": "t"}}},
            {"problems": {"unit:beeperd": {"since": nan, "count": 4}, "disk": {"since": 1.0, "count": -huge}}},
            {"problems": {"unit:beeperd": {"since": 1.0, "count": 4, "alertedAt": huge, "actedAt": nan, "row": huge}}},
            {"repairs": {"unit:beeperd": {"at": nan, "toldAt": huge}, "gateway_unhealthy": {"at": -huge}}},
            {"restarts": {"units": {"beeperd": [[nan, 2.0, "7"], [1.0, huge], [huge, 1.0]]}}},
            {"slackAuth": {"at": nan, "ok": True}, "tailscale": {"at": 1.0, "expiresAt": huge, "answered": True}},
            {"connections": {"at": 1.0, "broken": ["Dropbox"], "checkedAt": nan}},
            {"credentials": {"at": 1.0, "answers": ["x"], "again": "all"}},
            {"usage": {"at": 1.0, "windows": [{"account": "A", "label": "Weekly limit", "usedPercent": 95.0, "resetsAt": 1e308}]}},
            {"usage": {"at": 1.0, "windows": [3, {"resetsAt": nan}], "warned": [1]}},
        ):
            with a_host(state=state, observe=lambda self: dict(seen), act=lambda self, action: "restarted") as (kept, sent):
                self.assertEqual(main(), 0, state)
                self.assertEqual(main(), 0, state)
                after = json.loads(kept.read_text())
            self.assertEqual(sent, [], state)
            # What could not be counted with was forgotten, and the daemon that is down found again.
            self.assertEqual(after["problems"]["unit:beeperd"]["count"], 2, state)

    def test_an_answer_kept_in_another_shape_is_not_used_between_two_askings(self):
        # Between two askings the kept answer is what a check goes by. One that cannot be read
        # is no answer: nothing is known until the question is asked again.
        now = 1_796_700_000.0
        lately = now - MINUTE
        for state, never in (
            ({"tailscale": {"at": lately, "answered": True, "expiresAt": "soon"}}, "tailscale_key"),
            ({"tailscale": {"at": lately, "answered": True, "expiresAt": float("-inf")}}, "tailscale_key"),
            ({"connections": {"at": lately, "broken": {}, "checkedAt": float("-inf")}}, "connections_stale"),
            ({"connections": {"at": lately, "broken": ["Dropbox"], "checkedAt": lately}}, "connections_stale"),
        ):
            with a_host(state=state) as (kept, sent), mock.patch("watchdog.time.time", return_value=now):
                self.assertEqual(main(), 0, state)
                self.assertEqual(main(), 0, state)
                after = json.loads(kept.read_text())
            self.assertEqual(sent, [], state)
            self.assertNotIn(never, after["problems"], state)
            self.assertEqual(after["problems"], {}, state)

    def test_an_answer_kept_without_a_time_that_can_be_read_is_asked_for_again(self):
        # NaN is neither before nor after any time: an answer stamped with it was never due again.
        now = 1_796_700_000.0
        state = {"slackAuth": {"at": float("nan"), "ok": True, "error": ""}}
        with a_host(state=state, slack_auth=lambda self: (False, "invalid_auth")) as (kept, sent):
            with mock.patch("watchdog.time.time", return_value=now):
                self.assertEqual(main(), 0)
                after = json.loads(kept.read_text())
        self.assertEqual(after["slackAuth"], {"at": now, "ok": False, "error": "invalid_auth"})
        self.assertIn("slack_auth", after["problems"])

    def test_a_count_of_restarts_that_cannot_be_counted_with_is_no_crash(self):
        now = 1_796_700_000.0
        seen = {
            **{key: value for key, value in healthy().items() if key != "slackAuth"},
            "containerStartedAt": STARTED,
            "unitRestarts": {"beeperd": 5.0, "muse-gadget": 0.0},
            "unitStarts": {"beeperd": "8", "muse-gadget": "1"},
        }
        state = {
            "restarts": {
                "container": STARTED,
                "units": {
                    "beeperd": [
                        [now - 3 * MINUTE],
                        [now - 2 * MINUTE, float("-inf"), "6"],
                        [now - MINUTE, float("nan"), "7"],
                        [now - MINUTE / 2, 1.0, "7", "and more"],
                    ]
                },
            }
        }
        with a_host(state=state, observe=lambda self: dict(seen)) as (kept, sent):
            with mock.patch("watchdog.time.time", return_value=now):
                self.assertEqual(main(), 0)
                after = json.loads(kept.read_text())
        self.assertEqual(sent, [])
        self.assertEqual(after["problems"], {})
        self.assertEqual(after["restarts"]["units"]["beeperd"], [[now, 5.0, "8"]])

    def test_a_time_no_calendar_holds_is_worded_and_does_not_end_the_check(self):
        self.assertIn("UTC", slack_time(1_796_700_000.0))
        for at in (1e308, -1e308, float("inf"), float("nan")):
            self.assertEqual(slack_time(at), "at a time that cannot be read", at)

    def test_what_was_sound_in_the_state_file_is_kept(self):
        down = healthy(units=with_beeperd("failed"))
        _, state = checks([down] * 4)
        seen = {key: value for key, value in down.items() if key != "slackAuth"}
        with a_host(state={**state, "seen": "odd"}, observe=lambda self: dict(seen), act=lambda self, action: "restarted") as (kept, sent):
            with mock.patch("watchdog.time.time", return_value=1_000_000.0 + 5 * MINUTE):
                self.assertEqual(main(), 0)
            after = json.loads(kept.read_text())
        self.assertEqual(sent, [])
        self.assertEqual(after["problems"]["unit:beeperd"]["count"], 5)

    def test_a_restart_or_an_update_made_in_a_pause_is_told_when_it_ends(self):
        first = {**healthy(), "bootId": "boot-1"}
        with a_host(observe=lambda self: {key: value for key, value in first.items() if key != "slackAuth"}) as (kept, sent):
            self.assertEqual(main(), 0)
            later = {**first, "bootId": "boot-2", "uptimeMinutes": 4.0, "paused": True}
            with mock.patch.object(Host, "observe", lambda self: dict(later)):
                self.assertEqual(main(), 0)
                self.assertEqual(sent, [])
                later["paused"] = False
                self.assertEqual(main(), 0)
                self.assertEqual(main(), 0)
        self.assertEqual(len(sent), 1)
        self.assertIn("The Paperclip server restarted 4 min ago", sent[0])


if __name__ == "__main__":
    unittest.main()


class TheProviderSwitch(unittest.TestCase):
    """The job that moves the agent between its two model providers (provider_failover.py, on a
    timer of its own). A run of it that fails leaves the provider as it was and says nothing: on
    the paid key for good and past its monthly limit, or with nothing to take over at the limit."""

    LOADED = "Result=success\nLoadState=loaded"
    LATE = "Command '['systemctl', 'show']' timed out after 10 seconds"
    RUNS = {"timer": "active", "result": "success"}
    FAILS = {"timer": "active", "result": "exit-code"}

    def test_what_systemd_says_of_the_job_is_read_as_what_it_is(self):
        self.assertEqual(timed_job(self.LOADED, "active", ""), self.RUNS)
        self.assertEqual(timed_job("Result=exit-code\nLoadState=loaded", "active\n", ""), self.FAILS)
        # A timer that is stopped and was not turned off, or that systemd failed to start.
        self.assertEqual(timed_job(self.LOADED, "inactive", "enabled"), {"timer": "inactive", "result": "success"})
        self.assertEqual(timed_job(self.LOADED, "failed", "enabled")["timer"], "failed")
        # A job without its timer is a job nothing runs.
        self.assertEqual(timed_job(self.LOADED, "inactive", "not-found")["timer"], "inactive")
        # Turned off: `systemctl disable --now`, a mask, or the job's own setting.
        for turned in ("disabled", "masked", "masked-runtime"):
            self.assertEqual(timed_job(self.LOADED, "inactive", turned)["timer"], "disabled", turned)
        self.assertEqual(timed_job(self.LOADED, "active", "", off=True)["timer"], "disabled")
        # A host that has no such job.
        absent = timed_job("Result=success\nLoadState=not-found", "inactive", "not-found")
        self.assertEqual(absent, {"timer": "absent", "result": ""})

    def test_a_systemd_that_did_not_say_is_no_state(self):
        unsaid = (
            (self.LATE, "active", ""),
            ("", "active", ""),
            ("LoadState=loaded", "active", ""),
            ("Result=success\nLoadState=masked", "active", ""),
            (self.LOADED, self.LATE, ""),
            # The question about the timer got no answer, and the next one did.
            (self.LOADED, self.LATE, "enabled"),
            (self.LOADED, "", "enabled"),
            (self.LOADED, "", ""),
            (self.LOADED, "inactive", self.LATE),
            (self.LOADED, "inactive", ""),
        )
        for shown, timer, enabled in unsaid:
            self.assertIsNone(timed_job(shown, timer, enabled), (shown, timer, enabled))

    def test_runs_that_fail_and_a_timer_that_stopped_are_told_with_what_follows(self):
        self.assertEqual(find_problems(healthy(providerFailoverUnit=self.RUNS)), {})
        on_backup = find_problems(healthy(providerFailoverUnit=self.FAILS, providerFailover="backup"))
        self.assertEqual(list(on_backup), ["failover_failing"])
        said = on_backup["failover_failing"]
        self.assertIn("has stopped working (its last runs failed)", said)
        self.assertIn("stays on the backup key, which is paid for by use", said)
        self.assertIn("the key's monthly limit is not applied", said)
        self.assertIn("journalctl -u paperclip-provider-failover", said)
        for timer in ("inactive", "failed"):
            stopped = {"timer": timer, "result": "success"}
            for record in ({"providerFailover": "primary"}, {}):
                said = find_problems(healthy(providerFailoverUnit=stopped, **record))["failover_failing"]
                self.assertIn("has stopped working (its timer is not running)", said)
                self.assertIn("Nothing takes over when the allowance runs out", said)
                self.assertNotIn("paid for by use", said)
        # Any way a run can end but well is a run that failed.
        for result in ("timeout", "signal", "oom-kill", "start-limit-hit"):
            self.assertIn("failover_failing", find_problems(healthy(providerFailoverUnit={**self.RUNS, "result": result})))

    def test_a_job_that_was_turned_off_or_is_not_there_is_no_problem(self):
        for unit in ({"timer": "disabled", "result": "exit-code"}, {"timer": "absent", "result": ""}):
            self.assertEqual(find_problems(healthy(providerFailoverUnit=unit, providerFailover="backup")), {})
        self.assertEqual(find_problems(healthy()), {})
        self.assertEqual(find_problems(healthy(providerFailoverUnit="active")), {})

    def test_it_is_told_after_three_runs_that_failed_and_not_for_one(self):
        self.assertEqual(RULES["failover_failing"], {"alert": 5})
        bad, good = healthy(providerFailoverUnit=self.FAILS), healthy(providerFailoverUnit=self.RUNS)
        # The job runs every two minutes, so one run that failed is seen at two checks.
        seen, state = checks([bad, bad, good, bad, bad, bad, bad, good])
        self.assertEqual(messages(seen), [])
        self.assertEqual(state["problems"], {})
        seen, state = checks([bad] * 7 + [good])
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 0, 0, 0, 1, 0, 0, 1])
        self.assertIn(":warning:", seen[4][1][0])
        self.assertIn("has stopped working", seen[4][1][0])
        self.assertIn("Recovered", seen[7][1][0])
        self.assertEqual(state["problems"], {})

    def test_a_check_at_which_systemd_did_not_say_ends_nothing(self):
        bad, good = healthy(providerFailoverUnit=self.FAILS), healthy(providerFailoverUnit=self.RUNS)
        seen, state = checks([bad] * 5 + [healthy(), healthy()])
        self.assertEqual(len(messages(seen)), 1)
        self.assertIn("failover_failing", state["problems"])
        seen, state = checks([bad, good], start=1_000_000.0 + 7 * 60, state=state)
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 1])
        self.assertIn("Recovered", seen[1][1][0])
        # Turned off after it was told, or taken off the host: it is over.
        for gone in ({"timer": "disabled", "result": "exit-code"}, {"timer": "absent", "result": ""}):
            seen, state = checks([bad] * 5 + [healthy(providerFailoverUnit=gone)])
            self.assertEqual(state["problems"], {}, gone)

    def test_the_whole_look_asks_systemd_about_the_job_and_its_timer(self):
        def look(shown, timer="active", enabled="enabled", **config):
            asked = []

            def run(cmd, timeout=30, env=None):
                asked.append(cmd)
                if cmd[:2] == ["systemctl", "show"] and "LoadState" in cmd:
                    return shown
                if cmd[:2] == ["systemctl", "is-active"] and cmd[2].endswith(".timer"):
                    return (0 if timer == "active" else 3), timer
                if cmd[:2] == ["systemctl", "is-enabled"] and cmd[2].endswith(".timer"):
                    return (0 if enabled == "enabled" else 1), enabled
                if cmd[:2] == ["systemctl", "is-active"]:
                    return 0, "active"
                return 1, ""

            host = Host({**DEFAULT_CONFIG, "tokenFile": "/nonexistent/token", "volume": "/nonexistent", **config})
            with (
                mock.patch("watchdog.run", run),
                mock.patch.object(Host, "api", lambda self, method, path, timeout=20, token=None: (0, None)),
                mock.patch("watchdog.shutil.disk_usage", return_value=mock.Mock(used=1, total=2)),
            ):
                return host.observe().get("providerFailoverUnit"), asked

        unit, asked = look((0, "Result=exit-code\nLoadState=loaded"))
        self.assertEqual(unit, self.FAILS)
        job = DEFAULT_CONFIG["providerFailoverUnit"]
        self.assertEqual(job, "paperclip-provider-failover")
        self.assertIn(["systemctl", "show", "-p", "LoadState", "-p", "Result", f"{job}.service"], asked)
        self.assertIn(["systemctl", "is-active", f"{job}.timer"], asked)
        # Whether it was turned off is asked only of a timer that does not run.
        self.assertNotIn(["systemctl", "is-enabled", f"{job}.timer"], asked)
        unit, asked = look((0, self.LOADED), timer="inactive", enabled="disabled")
        self.assertEqual(unit, {"timer": "disabled", "result": "success"})
        self.assertIn(["systemctl", "is-enabled", f"{job}.timer"], asked)
        self.assertEqual(look((0, self.LOADED), timer="inactive")[0]["timer"], "inactive")
        # The job's own setting turns it off while its timer goes on running.
        self.assertEqual(look((0, "Result=exit-code\nLoadState=loaded"), failover="off")[0]["timer"], "disabled")
        # A systemd that does not answer, and a host told to watch no such job.
        self.assertIsNone(look((255, self.LATE))[0])
        self.assertIsNone(look((1, self.LOADED))[0])
        unit, asked = look((0, self.LOADED), providerFailoverUnit="")
        self.assertIsNone(unit)
        self.assertFalse([cmd for cmd in asked if "LoadState" in cmd])

    def test_an_allowance_warning_promises_no_backup_from_a_switch_that_was_turned_off(self):
        week = {"account": "Subscription", "label": "Weekly limit", "usedPercent": 85.0, "resetsAt": 1_000_000.0 + 4 * 86400}
        nearly = lambda **more: next(
            iter(find_problems(healthy(usage=[{**week, "hoursToReset": 96.0}], usageLimit=80, usageMinHours=12, **more)).values())
        )
        off = {"timer": "disabled", "result": "success"}
        self.assertIn("the backup provider takes over", nearly(providerFailover="primary", providerFailoverUnit=self.RUNS))
        self.assertIn("answers nothing until then", nearly(providerFailover="primary", providerFailoverUnit=off))
        # On the backup key it goes on answering, whoever turned the switch off.
        self.assertIn("The backup provider answers meanwhile", nearly(providerFailover="backup", providerFailoverUnit=off))

