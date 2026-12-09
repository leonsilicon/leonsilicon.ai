"""A machine that is meant to be on at all times, and is not on the tailnet.

The agent reaches other machines through the server's Tailscale: Orca on a Mac, and the Mac that
the KVM shows. A machine that is off, asleep or without a network showed only as a tool that
failed when it was next used. The server's own Tailscale knows which machines are connected, so
the watchdog asks it at every check about the ones named in `watchPeers` and tells Leon when one
has been gone for half an hour. The repository names none; the names are set on the server.
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import watchdog  # noqa: E402
from test_watchdog import a_host, checks, healthy  # noqa: E402
from watchdog import (  # noqa: E402
    DEFAULT_CONFIG,
    MINUTE,
    RULES,
    Host,
    connected_peers,
    evaluate,
    find_problems,
    main,
    observed,
    peers_since,
    rule_for,
)

NOW = 1_796_775_000.0
WEEK = 7 * 24 * 60 * MINUTE


def tailscale(*peers: tuple[str, bool], dns: str = "") -> dict:
    """Tailscale's answer about the other machines, as (host name, connected)."""
    return {
        "Self": {"HostName": "server"},
        "Peer": {
            f"nodekey:{index}": {"HostName": name, "DNSName": dns or f"{name.lower()}.tail.example.", "Online": on}
            for index, (name, on) in enumerate(peers)
        },
    }


def gone(minutes: float, name: str = "mini", **more) -> dict:
    """A healthy host, and one watched machine that has not been connected for this long."""
    peer = {"since": NOW - minutes * 60, "minutes": minutes}
    return healthy(**{"peers": {name: peer}, "peerOfflineLimit": 30, **more})


class TailscalesAnswer(unittest.TestCase):
    def test_it_says_which_of_the_named_machines_are_connected(self):
        answer = tailscale(("mini", True), ("laptop", False), ("phone", True))
        self.assertEqual(connected_peers(answer, ["mini", "laptop"]), {"mini": True, "laptop": False})

    def test_a_name_is_the_host_name_or_the_first_label_of_the_dns_name_in_any_case(self):
        answer = tailscale(("Leons-Mac-mini", True), dns="leons-mini.tail.example.")
        for name in ("leons-mac-mini", "LEONS-MAC-MINI", "leons-mini", " Leons-Mini "):
            self.assertEqual(connected_peers(answer, [name]), {name: True}, name)
        self.assertEqual(connected_peers(answer, ["mini"]), {"mini": False}, "a part of a name is not the name")

    def test_an_old_entry_of_the_same_name_does_not_hide_the_machine(self):
        # Tailscale keeps a machine that was set up again as two entries, the old one never connected.
        self.assertEqual(connected_peers(tailscale(("mini", False), ("mini", True)), ["mini"]), {"mini": True})
        self.assertEqual(connected_peers(tailscale(("mini", True), ("mini", False)), ["mini"]), {"mini": True})
        self.assertEqual(connected_peers(tailscale(("mini", False), ("mini", False)), ["mini"]), {"mini": False})

    def test_a_name_no_machine_has_is_not_connected(self):
        self.assertEqual(connected_peers(tailscale(("laptop", True)), ["mini"]), {"mini": False})
        self.assertEqual(connected_peers({"Peer": {}}, ["mini"]), {"mini": False})

    def test_only_a_plain_yes_is_connected(self):
        for said in (None, "true", 1, "yes"):
            answer = {"Peer": {"a": {"HostName": "mini", "Online": said}}}
            self.assertEqual(connected_peers(answer, ["mini"]), {"mini": False}, repr(said))

    def test_what_is_not_an_answer_is_none_and_not_everything_gone(self):
        for said in (None, [], "", {}, {"Peer": None}, {"Peer": []}, {"Self": {}}):
            self.assertIsNone(connected_peers(said, ["mini"]), repr(said))

    def test_entries_that_cannot_be_read_are_passed_over(self):
        answer = {"Peer": {"a": None, "b": "x", "c": {"HostName": None, "Online": True}, "d": {"HostName": "mini", "Online": True}}}
        self.assertEqual(connected_peers(answer, ["mini"]), {"mini": True})


class SinceWhen(unittest.TestCase):
    def test_a_machine_is_gone_since_the_first_check_that_did_not_find_it(self):
        first = peers_since({}, {"mini": False}, NOW)
        self.assertEqual(first, {"mini": {"since": NOW}})
        self.assertEqual(peers_since(first, {"mini": False}, NOW + 600), {"mini": {"since": NOW}})

    def test_one_that_is_back_is_forgotten_and_counts_anew_the_next_time(self):
        was = {"mini": {"since": NOW - 3600}}
        self.assertEqual(peers_since(was, {"mini": True}, NOW), {})
        self.assertEqual(peers_since({}, {"mini": False}, NOW + 60), {"mini": {"since": NOW + 60}})

    def test_one_no_longer_watched_is_forgotten(self):
        was = {"mini": {"since": NOW - 3600}, "laptop": {"since": NOW - 60}}
        self.assertEqual(peers_since(was, {"mini": False}, NOW), {"mini": {"since": NOW - 3600}})

    def test_a_time_that_cannot_be_counted_with_counts_from_now(self):
        for kept in (None, "x", [], {"mini": None}, {"mini": {}}, {"mini": {"since": "x"}}, {"mini": {"since": float("nan")}},
                     {"mini": {"since": True}}, {"mini": {"since": NOW + 1}}):  # fmt: skip
            self.assertEqual(peers_since(kept, {"mini": False}, NOW), {"mini": {"since": NOW}}, repr(kept))


class TheRule(unittest.TestCase):
    def test_a_machine_gone_for_half_an_hour_is_a_problem_that_names_it_and_the_way_out(self):
        problems = find_problems(gone(30))
        self.assertEqual(list(problems), ["peer_offline:mini"])
        text = problems["peer_offline:mini"]
        self.assertIn("`mini` has not been on the tailnet since", text)
        self.assertIn("`watchPeers`", text)
        self.assertIn(str(int(NOW - 30 * 60)), text)

    def test_one_gone_for_less_is_none(self):
        self.assertEqual(find_problems(gone(29.9)), {})
        self.assertEqual(find_problems(healthy(peers={}, peerOfflineLimit=30)), {})

    def test_the_limit_is_the_one_set_and_half_an_hour_when_it_is_no_number(self):
        self.assertEqual(find_problems(gone(10, peerOfflineLimit=5)).keys(), {"peer_offline:mini"})
        self.assertEqual(find_problems(gone(40, peerOfflineLimit=60)), {})
        for limit in (None, "x", float("nan"), True):
            self.assertEqual(find_problems(gone(29, peerOfflineLimit=limit)), {}, repr(limit))
            self.assertEqual(len(find_problems(gone(31, peerOfflineLimit=limit))), 1, repr(limit))

    def test_each_machine_is_its_own_problem(self):
        obs = healthy(
            peers={"mini": {"since": NOW - 3600, "minutes": 60}, "laptop": {"since": NOW - 60, "minutes": 1}},
            peerOfflineLimit=30,
        )
        self.assertEqual(list(find_problems(obs)), ["peer_offline:mini"])

    def test_what_cannot_be_counted_with_is_left_out_and_ends_nothing(self):
        for peers in (None, "x", [], {"mini": None}, {"mini": {}}, {"mini": {"since": NOW}},
                      {"mini": {"minutes": 90}}, {"mini": {"since": "x", "minutes": 90}},
                      {"mini": {"since": NOW, "minutes": float("inf")}}):  # fmt: skip
            self.assertEqual(find_problems(healthy(peers=peers, peerOfflineLimit=30)), {}, repr(peers))

    def test_leon_is_told_once_and_again_after_a_week(self):
        self.assertEqual(rule_for("peer_offline:mini"), RULES["peer_offline"])
        self.assertEqual(RULES["peer_offline"], {"alert": 1, "remind": WEEK})
        seen, state = checks([gone(31)] * 20, start=NOW)
        told = [text for _, alerts in seen for text in alerts]
        self.assertEqual(len(told), 1)
        self.assertTrue(told[0].startswith(":warning: `mini` has not been on the tailnet"), told[0])
        self.assertEqual([actions for actions, _ in seen], [[]] * 20, "nothing is repaired for it")
        _, quiet, state = evaluate(gone(31), state, NOW + WEEK - 3600)
        self.assertEqual(quiet, [])
        _, again, _ = evaluate(gone(31), state, NOW + WEEK + 60)
        self.assertEqual(len(again), 1)

    def test_it_is_over_when_tailscale_says_the_machine_is_connected(self):
        back = healthy(peers={}, peerOfflineLimit=30)
        seen, state = checks([gone(31), gone(33), back], start=NOW)
        self.assertEqual(len(seen[0][1]), 1)
        self.assertTrue(seen[2][1][0].startswith(":white_check_mark: Recovered"), seen[2][1][0])
        self.assertEqual(state["problems"], {})

    def test_it_is_not_over_at_a_check_tailscale_did_not_answer(self):
        unknown = healthy()
        self.assertFalse(observed("peer_offline:mini", unknown))
        self.assertTrue(observed("peer_offline:mini", healthy(peers={})))
        seen, state = checks([gone(31), unknown, unknown, gone(37)], start=NOW)
        self.assertEqual([len(alerts) for _, alerts in seen], [1, 0, 0, 0])
        self.assertIn("peer_offline:mini", state["problems"])


class TheWholeCheck(unittest.TestCase):
    def setUp(self):
        clock = mock.patch("watchdog.time.time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.now = NOW
        self.asked: list[list[str]] = []
        self.says: object = {"mini": True}

    def watching(self, *names: str):
        return mock.patch.dict(watchdog.DEFAULT_CONFIG, {"watchPeers": list(names)})

    def tailscale_says(self):
        def ask(host, names):
            self.asked.append(list(names))
            if isinstance(self.says, Exception):
                raise self.says
            return self.says

        return ask

    def test_the_repository_names_no_machine_and_then_tailscale_is_not_asked(self):
        self.assertEqual(DEFAULT_CONFIG["watchPeers"], [])
        self.assertEqual(DEFAULT_CONFIG["peerOfflineMinutes"], 30)
        with a_host(peers_online=self.tailscale_says()) as (kept, sent):
            self.assertEqual(main(), 0)
            self.assertEqual(json.loads(kept.read_text())["peers"], {})
        self.assertEqual(self.asked, [])
        self.assertEqual(sent, [])

    def test_a_machine_is_told_once_it_has_been_gone_for_half_an_hour_and_when_it_is_back(self):
        with self.watching("mini"), a_host(peers_online=self.tailscale_says()) as (kept, sent):
            self.assertEqual(main(), 0)
            self.assertEqual(self.asked, [["mini"]], "asked at every check")
            self.says = {"mini": False}
            for _ in range(15):
                self.now += 2 * MINUTE
                self.assertEqual(main(), 0)
            self.assertEqual(sent, [], "28 minutes are not half an hour")
            self.assertEqual(json.loads(kept.read_text())["peers"], {"mini": {"since": NOW + 2 * MINUTE}})
            self.now += 2 * MINUTE
            self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 1)
            self.assertIn("`mini` has not been on the tailnet", sent[0])
            for _ in range(5):
                self.now += 2 * MINUTE
                self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 1)
            self.says = {"mini": True}
            self.now += 2 * MINUTE
            self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 2)
            self.assertTrue(sent[1].startswith(":white_check_mark: Recovered"), sent[1])
            self.assertEqual(json.loads(kept.read_text())["peers"], {})

    def test_the_time_set_on_the_server_is_the_one_that_counts(self):
        short = mock.patch.dict(watchdog.DEFAULT_CONFIG, {"watchPeers": ["mini"], "peerOfflineMinutes": 4})
        with short, a_host(peers_online=self.tailscale_says()) as (_, sent):
            self.says = {"mini": False}
            self.assertEqual(main(), 0)
            self.now += 2 * MINUTE
            self.assertEqual(main(), 0)
            self.assertEqual(sent, [])
            self.now += 2 * MINUTE
            self.assertEqual(main(), 0)
        self.assertEqual(len(sent), 1)

    def test_a_machine_that_comes_back_in_between_counts_anew(self):
        with self.watching("mini"), a_host(peers_online=self.tailscale_says()) as (_, sent):
            for step in range(40):
                # Gone for 20 minutes, back for 2, again and again: never half an hour at a time.
                self.says = {"mini": step % 11 == 10}
                self.assertEqual(main(), 0)
                self.now += 2 * MINUTE
        self.assertEqual(sent, [])

    def test_a_check_tailscale_does_not_answer_says_nothing_and_keeps_the_count(self):
        with self.watching("mini"), a_host(peers_online=self.tailscale_says()) as (kept, sent):
            self.says = {"mini": False}
            self.assertEqual(main(), 0)
            for said in (None, RuntimeError("tailscaled is restarting"), "x"):
                self.says = said
                self.now += 10 * MINUTE
                self.assertEqual(main(), 0)
                self.assertEqual(json.loads(kept.read_text())["peers"], {"mini": {"since": NOW}})
            self.assertEqual(sent, [])
            self.says = {"mini": False}
            self.now += 2 * MINUTE
            self.assertEqual(main(), 0)
        self.assertEqual(len(sent), 1, "32 minutes after it was first found gone")

    def test_taking_a_machine_off_the_list_ends_its_problem(self):
        state = {}
        with self.watching("mini"), a_host(peers_online=self.tailscale_says()) as (kept, sent):
            self.says = {"mini": False}
            self.assertEqual(main(), 0)
            self.now += 31 * MINUTE
            self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 1)
            state = json.loads(kept.read_text())
        self.now += 2 * MINUTE
        with a_host(state=state, peers_online=self.tailscale_says()) as (kept, sent):
            self.assertEqual(main(), 0)
            after = json.loads(kept.read_text())
        self.assertEqual(after["peers"], {})
        self.assertNotIn("peer_offline:mini", after["problems"])

    def test_a_record_that_cannot_be_read_counts_from_now(self):
        for kept_before in ({"peers": "x"}, {"peers": []}, {"peers": {"mini": 5}}, {"peers": {"mini": {"since": "then"}}}):
            with self.watching("mini"), a_host(state=kept_before, peers_online=self.tailscale_says()) as (kept, sent):
                self.says = {"mini": False}
                self.assertEqual(main(), 0, repr(kept_before))
                self.assertEqual(json.loads(kept.read_text())["peers"], {"mini": {"since": NOW}})
            self.assertEqual(sent, [])


class TheHost(unittest.TestCase):
    def test_it_asks_the_servers_own_tailscale(self):
        answer = json.dumps(tailscale(("mini", True), ("laptop", False)))
        with mock.patch("watchdog.run", return_value=(0, answer)) as run:
            self.assertEqual(Host(dict(DEFAULT_CONFIG)).peers_online(["mini", "laptop"]), {"mini": True, "laptop": False})
        self.assertEqual(run.call_args.args[0], ["tailscale", "status", "--json"])

    def test_a_tailscale_that_fails_or_says_nonsense_is_no_answer(self):
        for code, out in ((1, ""), (0, "not json"), (0, "[]"), (0, "{}")):
            with mock.patch("watchdog.run", return_value=(code, out)):
                self.assertIsNone(Host(dict(DEFAULT_CONFIG)).peers_online(["mini"]), (code, out))


if __name__ == "__main__":
    unittest.main()
