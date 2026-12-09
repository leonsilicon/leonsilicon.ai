"""What is behind a tool's server on the host, asked through the server.

Two of the agent's tools have their server on the Paperclip host and their far end somewhere else:
kvm-pilot (the Comet KVM, on the tailnet) and Cronometer (its app's API). The server's own health
check answers while the far end refuses its password, has changed its API or does not answer, and
that showed only as a tool that failed when the agent next used it. The watchdog makes one small
read through each server every six hours, the way a call of the agent's would, and tells Leon when
it fails twice in a row.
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
    FAR_END_RETRY,
    FAR_ENDS,
    MINUTE,
    RULES,
    Host,
    far_end_after,
    far_end_answer,
    far_end_due,
    find_problems,
    main,
    observed,
    rule_for,
)

NOW = 1_796_780_000.0
SIX_HOURS = 6 * 60 * MINUTE
WEEK = 7 * 24 * 60 * MINUTE
REFUSED = "Error executing tool info: Authentication failed (HTTP 401): Unauthorized"


def said(text, error=False):
    """A tool's answer as its server gives it."""
    return {"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": text}], "isError": error}}


class TheServersAnswer(unittest.TestCase):
    def test_a_tool_that_worked(self):
        self.assertEqual(far_end_answer(200, said('{"host": "kvm", "info": {}}')), "")
        self.assertEqual(far_end_answer(200, said('{"status": "success", "streak": 4}')), "")
        self.assertEqual(far_end_answer(200, said("plain words")), "")
        self.assertEqual(far_end_answer(200, {"result": {}}), "")

    def test_a_tool_that_failed_says_why(self):
        self.assertEqual(far_end_answer(200, said(REFUSED, error=True)), REFUSED)
        # Cronometer's tools say it in the text, and the answer itself is no error.
        login = '{"status": "error", "message": "CronometerError: Login failed: {}"}'
        self.assertEqual(far_end_answer(200, said(login)), "CronometerError: Login failed: {}")
        self.assertEqual(far_end_answer(200, said("", error=True)), "it failed and did not say why")
        self.assertEqual(far_end_answer(200, said('{"status": "error"}')), "it failed and did not say why")
        self.assertEqual(far_end_answer(200, said("  \n ", error=True)), "it failed and did not say why")

    def test_what_it_says_is_one_short_line(self):
        long = far_end_answer(200, said("no\n  route\tto host " + "x" * 500, error=True))
        self.assertTrue(long.startswith("no route to host x"))
        self.assertEqual(len(long), 200)

    def test_only_true_is_an_error_and_only_error_is_a_failure(self):
        for flag in ("true", 1, None, "yes"):
            self.assertEqual(far_end_answer(200, {"result": {"content": [{"text": "x"}], "isError": flag}}), "")
        self.assertEqual(far_end_answer(200, said('{"status": "ok", "message": "error"}')), "")
        self.assertEqual(far_end_answer(200, said('["status", "error"]')), "")

    def test_a_server_that_gave_no_answer_says_nothing_of_the_far_end(self):
        for status, body in (
            (0, None),
            (401, {"error": "unauthorized"}),
            (502, said("x")),
            (200, None),
            (200, "text"),
            (200, []),
            (200, {"jsonrpc": "2.0", "id": 1, "error": {"code": -32601, "message": "Method not found"}}),
            (200, {"result": "x"}),
        ):
            self.assertIsNone(far_end_answer(status, body), (status, body))

    def test_parts_of_another_shape_are_read_past(self):
        body = {"result": {"content": ["x", 3, None, {"type": "image", "data": "…"}, {"text": 7}], "isError": True}}
        self.assertEqual(far_end_answer(200, body), "7")
        self.assertEqual(far_end_answer(200, {"result": {"content": "words", "isError": True}}), "it failed and did not say why")


class ItsRecord(unittest.TestCase):
    def test_a_far_end_that_works_is_asked_again_in_six_hours(self):
        self.assertEqual(far_end_after(None, "", NOW, SIX_HOURS), {"why": "", "fails": 0, "next": NOW + SIX_HOURS})
        failing = {"why": "x", "fails": 3, "next": NOW}
        self.assertEqual(far_end_after(failing, "", NOW, SIX_HOURS), {"why": "", "fails": 0, "next": NOW + SIX_HOURS})

    def test_a_first_failure_is_asked_about_again_in_ten_minutes(self):
        first = far_end_after({"why": "", "fails": 0, "next": NOW}, "refused", NOW, SIX_HOURS)
        self.assertEqual(first, {"why": "refused", "fails": 1, "next": NOW + FAR_END_RETRY})
        self.assertEqual(FAR_END_RETRY, 10 * MINUTE)

    def test_a_failure_that_stands_is_asked_about_at_the_usual_pace(self):
        # A sign-in that is refused is not tried every ten minutes for days.
        second = far_end_after({"why": "refused", "fails": 1, "next": NOW}, "refused again", NOW, SIX_HOURS)
        self.assertEqual(second, {"why": "refused again", "fails": 2, "next": NOW + SIX_HOURS})
        third = far_end_after(second, "refused", NOW, SIX_HOURS)
        self.assertEqual((third["fails"], third["next"]), (3, NOW + SIX_HOURS))

    def test_no_answer_changes_only_the_time_of_the_next_question(self):
        self.assertEqual(far_end_after(None, None, NOW, SIX_HOURS), {"next": NOW + FAR_END_RETRY})
        for entry in ({"why": "refused", "fails": 2, "next": NOW}, {"why": "", "fails": 0, "next": NOW}):
            self.assertEqual(far_end_after(entry, None, NOW, SIX_HOURS), {**entry, "next": NOW + FAR_END_RETRY})

    def test_a_record_that_cannot_be_counted_with_starts_again(self):
        for entry in ("x", [], {"why": 3, "fails": 5}, {"why": "", "fails": 5}, {"why": "x", "fails": "many"},
                      {"why": "x", "fails": float("nan")}, {"why": "x", "fails": -4}, {"why": "x", "fails": True}):
            after = far_end_after(entry, "refused", NOW, SIX_HOURS)
            self.assertEqual(after, {"why": "refused", "fails": 1, "next": NOW + FAR_END_RETRY}, entry)
        self.assertEqual(far_end_after({"why": 3, "fails": 5}, None, NOW, SIX_HOURS), {"next": NOW + FAR_END_RETRY})
        self.assertEqual(far_end_after({"why": "x", "fails": 10**9}, "y", NOW, SIX_HOURS)["fails"], 1000)

    def test_when_it_is_due(self):
        self.assertTrue(far_end_due(None, NOW, SIX_HOURS))
        self.assertTrue(far_end_due({}, NOW, SIX_HOURS))
        self.assertTrue(far_end_due({"next": NOW}, NOW, SIX_HOURS))
        self.assertTrue(far_end_due({"next": NOW - 1}, NOW, SIX_HOURS))
        self.assertFalse(far_end_due({"next": NOW + 1}, NOW, SIX_HOURS))
        self.assertFalse(far_end_due({"next": NOW + SIX_HOURS}, NOW, SIX_HOURS))
        for odd in ("soon", None, float("inf"), float("nan"), True, [NOW]):
            self.assertTrue(far_end_due({"next": odd}, NOW, SIX_HOURS), odd)

    def test_a_time_from_a_clock_that_was_ahead_does_not_hold_the_question_back(self):
        self.assertTrue(far_end_due({"next": NOW + SIX_HOURS + 1}, NOW, SIX_HOURS))
        # A pace shorter than the wait after a first failure does not make that wait look wrong.
        self.assertFalse(far_end_due({"next": NOW + FAR_END_RETRY}, NOW, 60.0))


class TheRule(unittest.TestCase):
    def test_a_far_end_that_failed_twice_is_told_with_what_stops_and_where_to_look(self):
        obs = healthy(farEnds={"kvm-pilot": {"why": REFUSED, "fails": 2, "next": NOW}})
        text = find_problems(obs)["far_end:kvm-pilot"]
        self.assertIn("`kvm-pilot` tool does not work, though its server on the Paperclip host answers", text)
        self.assertIn(f"the Comet KVM behind it does not ({REFUSED})", text)
        self.assertIn("the agent can neither see nor control the Mac mini through the KVM", text)
        self.assertIn("apps/kvm-pilot/README.md", text)
        diary = find_problems(healthy(farEnds={"cronometer": {"why": "Login failed", "fails": 7}}))["far_end:cronometer"]
        self.assertIn("Cronometer behind it does not (Login failed), so the agent's food diary tools fail", diary)
        self.assertIn("apps/cronometer/README.md", diary)

    def test_one_failure_is_not_told(self):
        self.assertEqual(find_problems(healthy(farEnds={"kvm-pilot": {"why": REFUSED, "fails": 1}})), {})

    def test_one_that_works_or_a_record_of_another_shape_is_nothing(self):
        for record in (
            {},
            {"kvm-pilot": {"why": "", "fails": 0}},
            {"kvm-pilot": {"why": "", "fails": 9}},
            {"kvm-pilot": {"why": 3, "fails": 9}},
            {"kvm-pilot": {"why": "x", "fails": "9"}},
            {"kvm-pilot": {"why": "x", "fails": float("nan")}},
            {"kvm-pilot": {"why": "x", "fails": True}},
            {"kvm-pilot": "refused"},
            {"some-other-tool": {"why": "x", "fails": 9}},
            "refused",
            None,
        ):
            self.assertEqual(find_problems(healthy(farEnds=record)), {}, record)
            checks([healthy(farEnds=record)] * 2)

    def test_it_is_told_once_then_weekly_and_is_over_when_the_far_end_answers(self):
        self.assertEqual(rule_for("far_end:kvm-pilot"), RULES["far_end"])
        self.assertEqual(RULES["far_end"], {"alert": 1, "remind": WEEK})
        failing = healthy(farEnds={"kvm-pilot": {"why": REFUSED, "fails": 2}})
        seen, state = checks([failing] * (WEEK // MINUTE + 2))
        told = [minute for minute, (_, alerts) in enumerate(seen) if alerts]
        self.assertEqual(told, [0, WEEK // MINUTE])
        seen, state = checks([healthy(farEnds={"kvm-pilot": {"why": "", "fails": 0}})], start=2_000_000.0, state=state)
        self.assertNotIn("far_end:kvm-pilot", state["problems"])
        self.assertEqual(len(seen[0][1]), 1)
        self.assertIn("kvm-pilot", seen[0][1][0])

    def test_a_check_that_did_not_look_calls_nothing_over(self):
        failing = healthy(farEnds={"kvm-pilot": {"why": REFUSED, "fails": 2}})
        self.assertTrue(observed("far_end:kvm-pilot", failing))
        blind = {key: value for key, value in healthy().items() if key != "farEnds"}
        self.assertFalse(observed("far_end:kvm-pilot", blind))
        self.assertFalse(observed("far_end:kvm-pilot", healthy(farEnds="x")))
        _, state = checks([failing] * 2)
        seen, state = checks([blind] * 3, start=2_000_000.0, state=state)
        self.assertIn("far_end:kvm-pilot", state["problems"])
        self.assertEqual([alerts for _, alerts in seen], [[], [], []])

    def test_every_far_end_has_what_the_message_needs(self):
        for name, (port, env_file, token, tool, what, effect, hint) in FAR_ENDS.items():
            self.assertIsInstance(port, int, name)
            self.assertTrue(all(isinstance(part, str) and part for part in (env_file, token, tool, what, effect, hint)), name)
            self.assertFalse(env_file.startswith("/"), "under the volume, wherever that is on the host")
        self.assertEqual(sorted(DEFAULT_CONFIG["farEnds"]), sorted(FAR_ENDS))


class TheWholeCheck(unittest.TestCase):
    def setUp(self):
        clock = mock.patch("watchdog.time.time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.now = NOW
        self.asked: list[str] = []
        self.says: dict[str, object] = {"kvm-pilot": "", "cronometer": ""}

    def far_end(self):
        def ask(host, name):
            self.asked.append(name)
            answer = self.says[name]
            if isinstance(answer, Exception):
                raise answer
            return answer

        return ask

    def later(self, minutes):
        """One check, this many minutes after the last."""
        self.now += minutes * MINUTE
        self.assertEqual(main(), 0)

    def test_each_is_asked_at_the_first_check_and_then_every_six_hours(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.assertEqual(main(), 0)
            self.assertEqual(sorted(self.asked), ["cronometer", "kvm-pilot"])
            for _ in range(5):
                self.later(1)
            self.later(354)
            self.assertEqual(len(self.asked), 2, "not asked again within six hours")
            self.later(1)
            self.assertEqual(len(self.asked), 4)
            record = json.loads(kept.read_text())["farEnds"]
            self.assertEqual(record["kvm-pilot"], {"why": "", "fails": 0, "next": self.now + SIX_HOURS})
        self.assertEqual(sent, [])

    def test_a_far_end_that_fails_is_asked_again_in_ten_minutes_and_told_at_the_second_failure(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.assertEqual(main(), 0)
            self.says["kvm-pilot"] = REFUSED
            self.later(360)
            self.assertEqual(self.asked.count("kvm-pilot"), 2)
            self.assertEqual(sent, [], "one failure is not told")
            self.later(9)
            self.assertEqual(self.asked.count("kvm-pilot"), 2)
            self.later(1)
            self.assertEqual(self.asked.count("kvm-pilot"), 3)
            self.assertEqual(len(sent), 1)
            self.assertIn("the Comet KVM behind it does not", sent[0])
            self.assertIn(REFUSED, sent[0])
            # From then on at the usual pace, and nothing more is said until it works.
            self.later(359)
            self.assertEqual(self.asked.count("kvm-pilot"), 3)
            self.later(1)
            self.assertEqual(self.asked.count("kvm-pilot"), 4)
            self.assertEqual(len(sent), 1)
            self.says["kvm-pilot"] = ""
            self.later(360)
            self.assertEqual(len(sent), 2)
            self.assertIn("kvm-pilot", sent[1])
            self.assertEqual(json.loads(kept.read_text())["farEnds"]["kvm-pilot"]["fails"], 0)
        self.assertEqual(self.asked.count("cronometer"), 4, "the other one keeps its own pace")

    def test_a_failure_that_does_not_come_twice_is_never_told(self):
        with a_host(far_end=self.far_end()) as (_, sent):
            self.says["cronometer"] = "Request timed out. Cronometer may be slow -- try again."
            self.assertEqual(main(), 0)
            self.says["cronometer"] = ""
            self.later(10)
            self.assertEqual(self.asked.count("cronometer"), 2)
            self.later(1)
            self.later(700)
        self.assertEqual(sent, [])

    def test_a_server_that_gives_no_answer_is_asked_again_in_ten_minutes_and_nothing_is_told(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.says = {"kvm-pilot": None, "cronometer": RuntimeError("docker is gone")}
            self.assertEqual(main(), 0)
            self.assertEqual(json.loads(kept.read_text())["farEnds"]["kvm-pilot"], {"next": NOW + FAR_END_RETRY})
            self.later(9)
            self.assertEqual(len(self.asked), 2)
            self.later(1)
            self.assertEqual(len(self.asked), 4)
            for _ in range(6):
                self.later(100)
        self.assertEqual(sent, [])

    def test_a_failing_far_end_whose_server_then_gives_no_answer_is_neither_over_nor_told_again(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.says["kvm-pilot"] = REFUSED
            self.assertEqual(main(), 0)
            self.later(10)
            self.assertEqual(len(sent), 1)
            self.says["kvm-pilot"] = None
            self.later(360)
            self.later(10)
            self.later(350)
            self.assertEqual(len(sent), 1)
            self.assertIn("far_end:kvm-pilot", json.loads(kept.read_text())["problems"])
            self.assertEqual(json.loads(kept.read_text())["farEnds"]["kvm-pilot"]["fails"], 2)

    def test_an_answer_that_is_no_text_is_no_answer(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.says = {"kvm-pilot": {"why": "x"}, "cronometer": 7}
            self.assertEqual(main(), 0)
            self.later(10)
            self.assertEqual(json.loads(kept.read_text())["farEnds"]["cronometer"], {"next": self.now + FAR_END_RETRY})
        self.assertEqual(sent, [])

    def test_one_that_is_taken_off_the_list_is_forgotten_and_what_was_told_of_it_is_over(self):
        with a_host(far_end=self.far_end()) as (kept, sent):
            self.says["kvm-pilot"] = REFUSED
            self.assertEqual(main(), 0)
            self.later(10)
            self.assertEqual(len(sent), 1)
            with mock.patch.dict(watchdog.DEFAULT_CONFIG, {"farEnds": ["cronometer"]}):
                asked = len(self.asked)
                self.later(1)
                self.later(700)
                self.assertNotIn("kvm-pilot", self.asked[asked:])
                self.assertNotIn("kvm-pilot", json.loads(kept.read_text())["farEnds"])
                self.assertNotIn("far_end:kvm-pilot", json.loads(kept.read_text())["problems"])
            self.assertEqual(len(sent), 2)

    def test_an_empty_list_asks_nothing(self):
        for off in ([], None, "kvm-pilot", ["some-other-tool", 3]):
            self.asked.clear()
            with mock.patch.dict(watchdog.DEFAULT_CONFIG, {"farEnds": off}), a_host(far_end=self.far_end()) as (kept, sent):
                self.assertEqual(main(), 0)
                self.assertEqual(json.loads(kept.read_text())["farEnds"], {})
            self.assertEqual((self.asked, sent), ([], []), off)

    def test_a_far_end_whose_machine_is_off_the_tailnet_is_not_asked(self):
        names = {"watchPeers": ["comet"], "farEndPeers": {"kvm-pilot": "comet"}}
        online = {"comet": True}
        with mock.patch.dict(watchdog.DEFAULT_CONFIG, names), a_host(
            far_end=self.far_end(), peers_online=lambda host, names: dict(online)
        ) as (_, sent):
            self.assertEqual(main(), 0)
            self.assertEqual(self.asked.count("kvm-pilot"), 1)
            online["comet"] = False
            self.says["kvm-pilot"] = "Cannot connect to the KVM"
            self.later(1)
            self.later(360)
            self.later(10)
            self.later(360)
            self.assertEqual(self.asked.count("kvm-pilot"), 1, "the machine being off is told by itself")
            self.assertEqual(self.asked.count("cronometer"), 3)
            self.assertEqual(len(sent), 1)
            self.assertIn("has not been on the tailnet", sent[0])
            online["comet"] = True
            self.says["kvm-pilot"] = ""
            self.later(1)
            self.assertEqual(self.asked.count("kvm-pilot"), 2, "asked as soon as its machine is back")

    def test_the_pace_set_on_the_server_is_the_one_that_counts(self):
        with mock.patch.dict(watchdog.DEFAULT_CONFIG, {"farEndHours": 1}), a_host(far_end=self.far_end()) as (_, _sent):
            self.assertEqual(main(), 0)
            self.later(59)
            self.assertEqual(len(self.asked), 2)
            self.later(1)
            self.assertEqual(len(self.asked), 4)
        for odd in (0, -3, "often", None, float("nan"), True):
            self.asked.clear()
            self.now = NOW
            with mock.patch.dict(watchdog.DEFAULT_CONFIG, {"farEndHours": odd}), a_host(far_end=self.far_end()) as (_, _sent):
                self.assertEqual(main(), 0)
                self.later(359)
                self.assertEqual(len(self.asked), 2, odd)
                self.later(1)
                self.assertEqual(len(self.asked), 4, odd)

    def test_a_record_from_a_clock_that_was_ahead_or_of_another_shape_is_asked_again(self):
        for record in (
            {"kvm-pilot": {"why": "", "fails": 0, "next": NOW + 10 * SIX_HOURS}},
            {"kvm-pilot": {"why": "", "fails": 0, "next": "later"}},
            {"kvm-pilot": "fine"},
            {"kvm-pilot": {}},
            ["kvm-pilot"],
        ):
            self.asked.clear()
            with a_host(state={"farEnds": record}, far_end=self.far_end()) as (kept, sent):
                self.assertEqual(main(), 0)
                self.assertIn("kvm-pilot", self.asked, record)
                self.assertEqual(json.loads(kept.read_text())["farEnds"]["kvm-pilot"]["why"], "")
            self.assertEqual(sent, [])

    def test_a_record_that_is_not_yet_due_is_left_alone(self):
        record = {"kvm-pilot": {"why": "", "fails": 0, "next": NOW + 60}, "cronometer": {"why": "", "fails": 0, "next": NOW + 60}}
        with a_host(state={"farEnds": record}, far_end=self.far_end()) as (kept, _):
            self.assertEqual(main(), 0)
            self.assertEqual(self.asked, [])
            self.assertEqual(json.loads(kept.read_text())["farEnds"], record)


class TheHost(unittest.TestCase):
    def host(self, token="secret"):
        host = Host(dict(DEFAULT_CONFIG))
        host.volume = lambda: "/volume"  # type: ignore[method-assign]
        self.env = mock.patch("watchdog.read_env_file", return_value={"KVM_PILOT_HTTP_TOKEN": token} if token else {})
        self.read = self.env.start()
        self.addCleanup(self.env.stop)
        return host

    def test_it_calls_the_tool_through_the_server_inside_the_container_with_the_servers_token(self):
        host = self.host()
        with mock.patch("watchdog.run", return_value=(0, json.dumps(said("{}")) + "\n200")) as run:
            self.assertEqual(host.far_end("kvm-pilot"), "")
        self.read.assert_called_once_with("/volume/kvm-pilot/env")
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["docker", "exec"])
        self.assertIn(host.container, command)
        self.assertNotIn("secret", " ".join(command), "the token is not on a command line")
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["T"], "secret")
        self.assertEqual(env["U"], "http://127.0.0.1:7902/mcp")
        call = json.loads(env["B"])
        self.assertEqual((call["method"], call["params"]), ("tools/call", {"name": "info", "arguments": {}}))
        self.assertLess(int(env["W"]), run.call_args.kwargs["timeout"])

    def test_a_tool_that_fails_is_why(self):
        with mock.patch("watchdog.run", return_value=(0, json.dumps(said(REFUSED, error=True)) + "\n200")):
            self.assertEqual(self.host().far_end("kvm-pilot"), REFUSED)

    def test_a_server_that_took_the_request_and_did_not_answer_in_time_is_an_answer(self):
        with mock.patch("watchdog.run", return_value=(28, "")):
            self.assertEqual(self.host().far_end("kvm-pilot"), "no answer within 20 seconds")

    def test_a_server_that_is_not_there_or_says_something_else_is_no_answer(self):
        answered = json.dumps(said(REFUSED, error=True)) + "\n200"
        for code, out in ((7, ""), (125, ""), (255, "timed out"), (1, answered), (0, ""), (0, "not json\n200"), (0, json.dumps(said("x")) + "\n502"), (0, "{}\nabc")):
            with mock.patch("watchdog.run", return_value=(code, out)):
                self.assertIsNone(self.host().far_end("kvm-pilot"), (code, out))

    def test_without_its_token_or_the_volume_nothing_is_asked(self):
        with mock.patch("watchdog.run") as run:
            self.assertIsNone(self.host(token="").far_end("kvm-pilot"))
            host = self.host()
            host.volume = lambda: ""  # type: ignore[method-assign]
            self.assertIsNone(host.far_end("kvm-pilot"))
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
