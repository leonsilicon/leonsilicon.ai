"""An issue the Linear sync's 15-minute timer parked, with nobody told.

The sync (`Sync.onLeaseEnded`) moves an issue out of Executing when nothing has worked on it for
15 minutes, and leaves a comment that opens with a fixed sentence. For two days an older build
could not read the agent's "move" command in some replies, so each such issue ended up parked
there by the timer and nobody knew (2026-12-08 to 2026-12-10). The watchdog asks Linear for those
comments and tells Leon about each issue still parked and untouched.
"""

from __future__ import annotations

import json
import re
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_watchdog import a_host, checks, healthy  # noqa: E402
from watchdog import (  # noqa: E402
    DEFAULT_CONFIG,
    MINUTE,
    PARKED_OPENS,
    RULES,
    Host,
    evaluate,
    find_problems,
    main,
    observed,
    parked_answer,
)

REPO = Path(__file__).resolve().parents[3]
SYNC = REPO / "packages/ai/leonsilicon/services/slack22linear/sync.ts"
NOW = 1_796_766_000.0
WEEK = 7 * 24 * 60 * MINUTE
PARKED = "Awaiting Leon"


def iso(at: float) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


def comment(issue: str, wrote: float, status: str = PARKED, changed: float | None = None) -> dict:
    """One comment node as Linear returns it; the issue changed when it was written, by default."""
    return {
        "createdAt": iso(wrote),
        "issue": {"identifier": issue, "updatedAt": iso(wrote if changed is None else changed), "state": {"name": status}},
    }


def linear(*nodes: dict, more: object = False) -> dict:
    return {"data": {"comments": {"pageInfo": {"hasNextPage": more}, "nodes": list(nodes)}}}


def parks(issue: str = "LEON-1", since: float = NOW - 3600, **more) -> dict:
    """A healthy host, and one issue that Linear last said was parked."""
    return healthy(parked={issue: {"since": since, "status": PARKED}}, **more)


class TheWriterAndTheReaderAgree(unittest.TestCase):
    """The comment the sync writes is what the watchdog asks Linear for. A rewording of one that
    does not reach the other would leave this looking for comments nobody writes."""

    def test_the_sync_opens_its_comment_the_way_the_watchdog_asks_for_it(self):
        source = SYNC.read_text()
        start = source.find("async onLeaseEnded(")
        self.assertNotEqual(start, -1, f"{SYNC.name} has no `onLeaseEnded` any more: update the watchdog's parked rule")
        method = source[start : start + 4000]
        written = re.search(r"createComment\(\{.*?body: `([^`\\$]*)", method, re.S)
        self.assertIsNotNone(
            written,
            f"the comment `onLeaseEnded` writes was not found in {SYNC.name}: update `PARKED_OPENS` in watchdog.py to match it",
        )
        self.assertTrue(
            written.group(1).startswith(PARKED_OPENS),
            f"`onLeaseEnded` now opens its comment with {written.group(1)[:80]!r}, but the watchdog looks for"
            f" {PARKED_OPENS!r} (`PARKED_OPENS` in watchdog.py): change them together",
        )

    def test_the_status_is_the_one_the_sync_moves_to(self):
        config = (REPO / "packages/ai/leonsilicon/services/slack22linear/config.ts").read_text()
        self.assertIn(f'"{DEFAULT_CONFIG["parkedStatus"]}"', config)


class LinearsAnswer(unittest.TestCase):
    def test_issues_still_parked_and_untouched_are_read(self):
        body = linear(comment("LEON-1", NOW - 3600), comment("LEON-2", NOW - 600, changed=NOW - 600 + 2))
        answer = parked_answer(body, PARKED, NOW)
        self.assertEqual(answer, {"LEON-1": {"since": NOW - 3600, "status": PARKED}, "LEON-2": {"since": NOW - 600, "status": PARKED}})

    def test_an_empty_answer_is_an_answer(self):
        self.assertEqual(parked_answer(linear(), PARKED, NOW), {})

    def test_what_is_not_an_answer_is_none_and_not_an_empty_dict(self):
        good = linear(comment("LEON-1", NOW - 60))
        self.assertIsNotNone(parked_answer(good, PARKED, NOW))
        nameless = linear(comment("LEON-1", NOW - 60))
        nameless["data"]["comments"]["nodes"][0]["issue"]["identifier"] = 7
        timeless = linear(comment("LEON-1", NOW - 60))
        timeless["data"]["comments"]["nodes"][0]["createdAt"] = "yesterday"
        for body in (
            None,
            "<html>",
            [],
            {},
            {"errors": [{"message": "rate limited"}]},
            {**good, "errors": [{"message": "partly"}]},
            {"data": None},
            {"data": {"comments": None}},
            {"data": {"comments": {"pageInfo": {"hasNextPage": False}, "nodes": "many"}}},
            {"data": {"comments": {"pageInfo": {"hasNextPage": False}, "nodes": [None]}}},
            {"data": {"comments": {"pageInfo": {"hasNextPage": False}, "nodes": [{"createdAt": iso(NOW), "issue": None}]}}},
            {"data": {"issues": {"nodes": []}}},
            nameless,
            timeless,
        ):
            self.assertIsNone(parked_answer(body, PARKED, NOW), body)

    def test_a_part_of_the_answer_is_not_an_answer(self):
        # An issue whose comment is on a page that was not read would look as if it were no longer
        # parked, and a standing alert would end.
        node = comment("LEON-1", NOW - 3600)
        self.assertIsNone(parked_answer(linear(node, more=True), PARKED, NOW))
        self.assertIsNone(parked_answer(linear(node, more=None), PARKED, NOW))
        self.assertIsNone(parked_answer({"data": {"comments": {"nodes": [node]}}}, PARKED, NOW))
        self.assertEqual(list(parked_answer(linear(node), PARKED, NOW)), ["LEON-1"])

    def test_an_issue_that_changed_after_the_comment_is_left_out(self):
        wrote = NOW - 3600
        body = linear(
            comment("LEON-1", wrote, changed=wrote + 120),
            comment("LEON-2", wrote, changed=wrote + 121),
            comment("LEON-3", wrote, changed=wrote + 900),
        )
        self.assertEqual(sorted(parked_answer(body, PARKED, NOW)), ["LEON-1"])

    def test_an_issue_in_another_status_is_left_out(self):
        body = linear(comment("LEON-1", NOW - 3600), comment("LEON-2", NOW - 3600, status="Executing"))
        self.assertEqual(sorted(parked_answer(body, PARKED, NOW)), ["LEON-1"])
        self.assertEqual(sorted(parked_answer(body, "Executing", NOW)), ["LEON-2"])

    def test_of_two_comments_on_one_issue_the_newest_decides(self):
        old, new = NOW - 7200, NOW - 600
        # Parked again later and untouched since: the newest comment is the one that counts.
        body = linear(comment("LEON-1", old, changed=new + 1), comment("LEON-1", new, changed=new + 1))
        self.assertEqual(parked_answer(body, PARKED, NOW), {"LEON-1": {"since": new, "status": PARKED}})
        self.assertEqual(parked_answer(linear(*reversed(body["data"]["comments"]["nodes"])), PARKED, NOW), parked_answer(body, PARKED, NOW))
        # The old comment alone would pass, but the issue changed after the newest one.
        body = linear(comment("LEON-2", old), comment("LEON-2", new, changed=new + 600))
        self.assertEqual(parked_answer(body, PARKED, NOW), {})

    def test_a_time_ahead_of_the_clock_counts_from_now(self):
        self.assertEqual(parked_answer(linear(comment("LEON-1", NOW + 9e5)), PARKED, NOW)["LEON-1"]["since"], NOW)

    def test_a_long_identifier_is_cut_as_the_waiting_ones_are(self):
        answer = parked_answer(linear(comment("L" * 100, NOW - 60)), PARKED, NOW)
        self.assertEqual(list(answer), ["L" * 40])


class TheProblem(unittest.TestCase):
    def test_a_parked_issue_is_a_problem_with_its_own_key_and_says_what_to_do(self):
        problems = find_problems(parks())
        self.assertEqual(list(problems), ["parked:LEON-1"])
        text = problems["parked:LEON-1"]
        self.assertIn("LEON-1 was moved out of *Executing* by the sync's 15-minute timer (<!date^", text)
        self.assertIn("by the sync's 15-minute timer", text)
        self.assertIn("It is *Awaiting Leon* and nobody is working on it", text)
        self.assertIn("A message from you in its channel starts the agent on it again", text)
        self.assertIn("`/autolinear move <status>`", text)

    def test_with_no_answer_there_is_none(self):
        self.assertEqual(find_problems(healthy()), {})
        self.assertEqual(find_problems(healthy(parked={})), {})

    def test_each_issue_is_its_own_problem(self):
        obs = parks()
        obs["parked"]["LEON-2"] = {"since": NOW - 60, "status": PARKED}
        self.assertEqual(sorted(find_problems(obs)), ["parked:LEON-1", "parked:LEON-2"])

    def test_what_cannot_be_counted_with_is_left_out(self):
        for park in (None, "parked", {}, {"status": PARKED}, {"since": float("nan"), "status": PARKED}):
            self.assertEqual(find_problems(healthy(parked={"LEON-1": park})), {}, park)
        self.assertEqual(find_problems(healthy(parked=["LEON-1"])), {})


class Telling(unittest.TestCase):
    def test_leon_is_told_at_the_first_check_and_again_after_a_week(self):
        seen, state = checks([parks()] * 5, start=NOW)
        self.assertEqual([len(alerts) for _, alerts in seen], [1, 0, 0, 0, 0])
        self.assertTrue(seen[0][1][0].startswith(":warning: LEON-1 was moved out of *Executing*"), seen[0][1][0])
        _, quiet, state = evaluate(parks(), state, NOW + WEEK - 3600)
        self.assertEqual(quiet, [])
        _, again, _ = evaluate(parks(), state, NOW + WEEK + 60)
        self.assertEqual(len(again), 1)
        self.assertEqual(RULES["parked"], {"alert": 1, "remind": WEEK})

    def test_several_issues_are_told_one_message_each(self):
        obs = parks()
        obs["parked"]["LEON-2"] = {"since": NOW - 60, "status": PARKED}
        seen, _ = checks([obs], start=NOW)
        self.assertEqual(len(seen[0][1]), 2)

    def test_it_stays_while_linear_was_not_asked_and_ends_when_it_answers_without_the_issue(self):
        unknown = healthy()
        self.assertFalse(observed("parked:LEON-1", unknown))
        self.assertTrue(observed("parked:LEON-1", healthy(parked={})))
        gone = healthy(parked={})
        seen, state = checks([parks(), unknown, unknown, gone], start=NOW)
        self.assertEqual([len(alerts) for _, alerts in seen], [1, 0, 0, 1])
        self.assertTrue(seen[3][1][0].startswith(":white_check_mark: Recovered"), seen[3][1][0])
        self.assertEqual(state["problems"], {})
        seen, state = checks([parks(), unknown, unknown], start=NOW)
        self.assertIn("parked:LEON-1", state["problems"])


class TheWholeCheck(unittest.TestCase):
    def setUp(self):
        clock = mock.patch("watchdog.time.time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.now = NOW
        self.asked = 0

    def linear_says(self, answer):
        def ask(host):
            self.asked += 1
            if isinstance(answer, Exception):
                raise answer
            return answer() if callable(answer) else answer

        return ask

    def test_a_parked_issue_is_told_at_the_first_look_and_kept_between_runs(self):
        answer = {"LEON-1": {"since": NOW - 3600, "status": PARKED}}
        with a_host(parked_issues=self.linear_says(answer)) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(len(sent), 1)
        self.assertIn("LEON-1 was moved out of *Executing*", sent[0])
        self.assertEqual(state["parked"]["issues"], answer)
        self.assertEqual(state["parked"]["at"], NOW)

    def test_linear_is_asked_every_ten_minutes_and_not_at_every_check(self):
        with a_host(parked_issues=self.linear_says({})) as (_, sent):
            for _ in range(10):
                self.assertEqual(main(), 0)
                self.now += 60
            self.assertEqual(self.asked, 1)
            self.assertEqual(main(), 0)
            self.assertEqual(self.asked, 2)
        self.assertEqual(sent, [])

    def test_it_is_over_when_a_newer_answer_lacks_the_issue_and_not_while_linear_is_silent(self):
        answers = [{"LEON-1": {"since": NOW - 3600, "status": PARKED}}]
        with a_host(parked_issues=self.linear_says(lambda: answers[0])) as (kept, sent):
            self.assertEqual(main(), 0)
            answers[0] = None
            for _ in range(30):
                self.now += 60
                self.assertEqual(main(), 0)
            self.assertEqual(len(sent), 1)
            self.assertIn("parked:LEON-1", json.loads(kept.read_text())["problems"])
            answers[0] = {}
            self.now += 11 * 60
            self.assertEqual(main(), 0)
        self.assertEqual(len(sent), 2)
        self.assertTrue(sent[1].startswith(":white_check_mark: Recovered"), sent[1])

    def test_a_question_that_fails_ends_no_check(self):
        with a_host(parked_issues=self.linear_says(RuntimeError("no route to host"))) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(sent, [])
        self.assertEqual(state["parked"], {})

    def test_a_record_that_cannot_be_read_is_asked_for_again(self):
        answer = {"LEON-1": {"since": NOW - 3600, "status": PARKED}}
        for record in (
            {"at": "yesterday", "issues": {}},
            {"at": NOW - 60, "issues": ["LEON-1"]},
            {"at": NOW - 60, "issues": {"LEON-1": {"status": PARKED, "since": "long"}}},
            ["LEON-1"],
        ):
            self.asked = 0
            with a_host(state={"parked": record}, parked_issues=self.linear_says(answer)) as (_, sent):
                self.assertEqual(main(), 0, record)
            self.assertEqual(self.asked, 1, record)
            self.assertEqual(len(sent), 1, record)

    def test_status_prints_what_is_parked_and_sends_nothing(self):
        answer = {"LEON-1": {"since": NOW - 3600, "status": PARKED}}
        with a_host(parked_issues=self.linear_says(answer)) as (_, sent), mock.patch.object(
            sys, "argv", [*sys.argv, "--status"]
        ), mock.patch("builtins.print") as shown:
            self.assertEqual(main(), 0)
        printed = json.loads(shown.call_args.args[0])
        self.assertEqual(printed["observed"]["parked"], answer)
        self.assertIn("parked:LEON-1", printed["problems"])
        self.assertEqual(sent, [])


class AskingLinear(unittest.TestCase):
    def host(self, env: dict[str, str], **config) -> Host:
        host = Host({**DEFAULT_CONFIG, **config})
        host._plugin_env = env
        return host

    def test_it_asks_for_the_comments_with_the_plugins_key_and_changes_nothing(self):
        host = self.host({"LINEAR_API_KEY": "lin_api_test"})
        body = linear(comment("LEON-1", NOW - 3600))
        with mock.patch.object(Host, "form", return_value=(200, body)) as form, mock.patch(
            "watchdog.time.time", return_value=NOW
        ):
            answer = host.parked_issues()
        self.assertEqual(list(answer), ["LEON-1"])
        url, fields, headers = form.call_args.args
        self.assertEqual(url, "https://api.linear.app/graphql")
        self.assertEqual(
            fields["variables"], {"team": "LEON", "since": iso(NOW - 7 * 86400), "opens": PARKED_OPENS}
        )
        self.assertEqual(headers, {"Authorization": "lin_api_test", "Content-Type": "application/json"})
        self.assertNotIn("mutation", fields["query"])

    def test_the_days_are_the_ones_set(self):
        host = self.host({"LINEAR_API_KEY": "k"}, parkedDays=2)
        with mock.patch.object(Host, "form", return_value=(200, linear())) as form, mock.patch(
            "watchdog.time.time", return_value=NOW
        ):
            host.parked_issues()
        self.assertEqual(form.call_args.args[1]["variables"]["since"], iso(NOW - 2 * 86400))

    def test_without_the_key_or_an_answer_nothing_is_known(self):
        with mock.patch.object(Host, "form", return_value=(200, linear())) as form:
            self.assertIsNone(self.host({}).parked_issues())
            self.assertEqual(form.call_count, 0)
        for status, body in ((401, {"errors": []}), (500, None), (500, linear()), (0, None), (200, {"errors": [{}]})):
            with mock.patch.object(Host, "form", return_value=(status, body)):
                self.assertIsNone(self.host({"LINEAR_API_KEY": "k"}).parked_issues(), status)

    def test_with_no_team_nothing_is_parked_and_linear_is_not_asked(self):
        with mock.patch.object(Host, "form") as form:
            self.assertEqual(self.host({"LINEAR_API_KEY": "k"}, linearTeam="").parked_issues(), {})
        self.assertEqual(form.call_count, 0)


if __name__ == "__main__":
    unittest.main()
