"""An issue that waits for the agent, with nobody working on it.

The Linear sync mentions the agent when an issue enters a status it is picked up from, and moves
the issue to Executing at the agent's sign that it has it. Nothing looked at what stays behind:
six issues that came due under the usage limit (2026-12-07), one the agent parked there itself,
and any issue moved into a status that the sync's running build does not know by name
(2026-12-08). The watchdog asks Linear which issues are in those statuses and tells Leon about
one that has waited an hour.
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
    RULES,
    Host,
    evaluate,
    find_problems,
    main,
    observed,
    waiting_answer,
    waiting_since,
)

REPO = Path(__file__).resolve().parents[3]
STATUSES = ["Awaiting Start", "Awaiting Paperclip"]
NOW = 1_796_766_000.0
WEEK = 7 * 24 * 60 * MINUTE


def linear(issues: list[tuple[str, str, str | None]], names: list[str] | None = None) -> dict:
    """Linear's answer: the team's statuses and the issues found, as (identifier, status, changed)."""
    names = STATUSES + ["Executing", "Done"] if names is None else names
    return {
        "data": {
            "teams": {"nodes": [{"states": {"nodes": [{"name": name} for name in names]}}]},
            "issues": {
                "nodes": [
                    {"identifier": issue, "updatedAt": changed, "state": {"name": status}}
                    for issue, status, changed in issues
                ]
            },
        }
    }


def waits(minutes: float, status: str = "Awaiting Start", issue: str = "LEON-567", **more) -> dict:
    """A healthy host, and one issue that Linear last said had waited this long."""
    wait = {"status": status, "since": NOW - minutes * 60, "minutes": minutes}
    return healthy(waiting={issue: wait}, waitingLimit=60, waitingStatusesMissing=[], **more)


def found(issue: str, status: str, changed: float | None) -> dict:
    return {"issues": {issue: {"status": status, "changedAt": changed}}, "missing": []}


class LinearsAnswer(unittest.TestCase):
    def test_it_is_read_as_the_issues_and_the_statuses_linear_lacks(self):
        body = linear(
            [("LEON-567", "Awaiting Start", "2026-12-08T18:58:13.099Z"), ("LEON-370", "Awaiting Paperclip", None)],
            names=["Awaiting Start", "Executing"],
        )
        answer = waiting_answer(body, STATUSES)
        self.assertEqual(answer["missing"], ["Awaiting Paperclip"])
        self.assertEqual(sorted(answer["issues"]), ["LEON-370", "LEON-567"])
        self.assertEqual(answer["issues"]["LEON-567"]["status"], "Awaiting Start")
        self.assertAlmostEqual(answer["issues"]["LEON-567"]["changedAt"], 1_796_756_293.099, places=2)
        self.assertIsNone(answer["issues"]["LEON-370"]["changedAt"])

    def test_no_issue_waiting_is_an_answer_too(self):
        self.assertEqual(waiting_answer(linear([]), STATUSES), {"issues": {}, "missing": []})

    def test_what_is_not_an_answer_is_none_and_not_an_empty_list(self):
        good = linear([("LEON-1", "Awaiting Start", None)])
        self.assertIsNotNone(waiting_answer(good, STATUSES))
        no_team = linear([])
        no_team["data"]["teams"]["nodes"] = []
        elsewhere = linear([("LEON-1", "Executing", None)])
        nameless = linear([("LEON-1", "Awaiting Start", None)])
        nameless["data"]["issues"]["nodes"][0]["identifier"] = 7
        odd_names = linear([], names=["Awaiting Start"])
        odd_names["data"]["teams"]["nodes"][0]["states"]["nodes"][0]["name"] = None
        for body in (
            None,
            "<html>",
            [],
            {},
            {"errors": [{"message": "rate limited"}]},
            {**good, "errors": [{"message": "partly"}]},
            {"data": None},
            {"data": {"teams": {"nodes": []}}},
            {"data": {"teams": good["data"]["teams"], "issues": {"nodes": "many"}}},
            {"data": {"teams": good["data"]["teams"], "issues": {"nodes": [None]}}},
            no_team,
            elsewhere,
            nameless,
            odd_names,
        ):
            self.assertIsNone(waiting_answer(body, STATUSES), body)


class SinceWhen(unittest.TestCase):
    def test_an_issue_has_waited_since_its_last_change_from_the_first_look_on(self):
        since = waiting_since(None, found("LEON-567", "Awaiting Start", NOW - 3 * 3600)["issues"], NOW)
        self.assertEqual(since["LEON-567"]["since"], NOW - 3 * 3600)
        again = waiting_since(since, found("LEON-567", "Awaiting Start", NOW - 3 * 3600)["issues"], NOW + 600)
        self.assertEqual(again["LEON-567"]["since"], NOW - 3 * 3600)

    def test_one_that_changed_meanwhile_counts_from_that_change(self):
        # Taken up and put back between two looks, or edited: either way no longer than since then.
        before = waiting_since(None, found("LEON-567", "Awaiting Start", NOW - 3 * 3600)["issues"], NOW)
        after = waiting_since(before, found("LEON-567", "Awaiting Start", NOW + 300)["issues"], NOW + 600)
        self.assertEqual(after["LEON-567"]["since"], NOW + 300)
        moved = waiting_since(before, found("LEON-567", "Awaiting Paperclip", NOW - 3 * 3600)["issues"], NOW + 600)
        self.assertEqual(moved["LEON-567"]["status"], "Awaiting Paperclip")

    def test_without_a_time_of_change_it_counts_from_when_it_was_first_seen(self):
        first = waiting_since({}, found("LEON-9", "Awaiting Start", None)["issues"], NOW)
        self.assertEqual(first["LEON-9"]["since"], NOW)
        later = waiting_since(first, found("LEON-9", "Awaiting Start", None)["issues"], NOW + 1200)
        self.assertEqual(later["LEON-9"]["since"], NOW)

    def test_a_change_dated_ahead_of_the_clock_counts_from_now(self):
        since = waiting_since("not a record", found("LEON-9", "Awaiting Start", NOW + 9e6)["issues"], NOW)
        self.assertEqual(since["LEON-9"]["since"], NOW)

    def test_an_issue_that_is_gone_is_forgotten(self):
        before = waiting_since(None, found("LEON-567", "Awaiting Start", NOW - 3600)["issues"], NOW)
        self.assertEqual(waiting_since(before, {}, NOW + 600), {})


class TheProblem(unittest.TestCase):
    def test_an_issue_that_waited_an_hour_is_one_and_says_which_and_where(self):
        problems = find_problems(waits(61))
        self.assertEqual(list(problems), ["waiting:LEON-567"])
        text = problems["waiting:LEON-567"]
        self.assertIn("LEON-567 has been *Awaiting Start* since <!date^", text)
        self.assertIn("the agent has not taken it up", text)
        self.assertIn("A message from you in its channel starts it", text)

    def test_one_that_waited_less_is_none(self):
        self.assertEqual(find_problems(waits(59)), {})
        self.assertEqual(list(find_problems(waits(60))), ["waiting:LEON-567"])

    def test_the_limit_is_the_one_set(self):
        self.assertEqual(find_problems({**waits(61), "waitingLimit": 120}), {})
        self.assertEqual(list(find_problems({**waits(121), "waitingLimit": 120})), ["waiting:LEON-567"])
        # One that cannot be counted with is the hour.
        self.assertEqual(list(find_problems({**waits(61), "waitingLimit": "soon"})), ["waiting:LEON-567"])

    def test_each_issue_is_its_own_problem(self):
        obs = waits(61)
        obs["waiting"]["LEON-370"] = {"status": "Awaiting Paperclip", "since": NOW - 9e5, "minutes": 15000.0}
        obs["waiting"]["LEON-700"] = {"status": "Awaiting Start", "since": NOW - 60, "minutes": 1.0}
        problems = find_problems(obs)
        self.assertEqual(sorted(problems), ["waiting:LEON-370", "waiting:LEON-567"])
        self.assertIn("*Awaiting Paperclip*", problems["waiting:LEON-370"])

    def test_what_cannot_be_counted_with_is_left_out_and_ends_nothing(self):
        for wait in (
            None,
            "long",
            {},
            {"status": "Awaiting Start", "minutes": 90},
            {"status": "Awaiting Start", "since": None, "minutes": 90},
            {"status": "Awaiting Start", "since": NOW, "minutes": float("nan")},
            {"status": "Awaiting Start", "since": float("inf"), "minutes": 90},
            {"status": "Awaiting Start", "since": NOW, "minutes": "90"},
        ):
            self.assertEqual(find_problems(healthy(waiting={"LEON-1": wait}, waitingLimit=60)), {}, wait)
        self.assertEqual(find_problems(healthy(waiting=["LEON-1"])), {})

    def test_a_status_linear_does_not_have_is_said(self):
        problems = find_problems(healthy(waiting={}, waitingStatusesMissing=["Awaiting Paperclip"]))
        self.assertEqual(list(problems), ["waiting_status:Awaiting Paperclip"])
        self.assertIn("Linear has no status called “Awaiting Paperclip”", problems["waiting_status:Awaiting Paperclip"])
        self.assertIn("`pickUpStatuses`", problems["waiting_status:Awaiting Paperclip"])


class Telling(unittest.TestCase):
    def test_leon_is_told_once_and_again_after_a_week(self):
        seen, state = checks([waits(61)] * 30, start=NOW)
        told = [text for _, alerts in seen for text in alerts]
        self.assertEqual(len(told), 1)
        self.assertTrue(told[0].startswith(":warning: LEON-567 has been *Awaiting Start*"), told[0])
        self.assertEqual([actions for actions, _ in seen], [[]] * 30, "nothing is repaired for it")
        _, quiet, state = evaluate(waits(61), state, NOW + WEEK - 3600)
        self.assertEqual(quiet, [])
        _, again, _ = evaluate(waits(61), state, NOW + WEEK + 60)
        self.assertEqual(len(again), 1)
        self.assertIn("LEON-567", again[0])

    def test_it_is_over_when_linear_says_the_issue_is_no_longer_there(self):
        gone = healthy(waiting={}, waitingLimit=60, waitingStatusesMissing=[])
        seen, state = checks([waits(61), waits(61), gone], start=NOW)
        self.assertEqual(len(seen[0][1]), 1)
        self.assertEqual(len(seen[2][1]), 1)
        self.assertTrue(seen[2][1][0].startswith(":white_check_mark: Recovered"), seen[2][1][0])
        self.assertEqual(state["problems"], {})

    def test_it_is_not_over_at_a_check_that_has_no_answer_from_linear(self):
        unknown = healthy()
        self.assertFalse(observed("waiting:LEON-567", unknown))
        self.assertTrue(observed("waiting:LEON-567", waits(5)))
        self.assertFalse(observed("waiting_status:Awaiting Start", unknown))
        seen, state = checks([waits(61), unknown, unknown, waits(61)], start=NOW)
        self.assertEqual([len(alerts) for _, alerts in seen], [1, 0, 0, 0])
        self.assertIn("waiting:LEON-567", state["problems"])

    def test_nothing_is_said_during_a_pause(self):
        seen, state = checks([waits(61, paused=True)] * 3, start=NOW)
        self.assertEqual([alerts for _, alerts in seen], [[], [], []])
        seen, _ = checks([waits(61)], start=NOW + 180, state=state)
        self.assertEqual(len(seen[0][1]), 1)

    def test_a_missing_status_is_told_at_the_third_check(self):
        missing = healthy(waiting={}, waitingLimit=60, waitingStatusesMissing=["Awaiting Paperclip"])
        seen, _ = checks([missing] * 5, start=NOW)
        self.assertEqual([len(alerts) for _, alerts in seen], [0, 0, 1, 0, 0])

    def test_both_are_repeated_weekly_and_neither_daily(self):
        self.assertEqual(RULES["waiting"], {"alert": 1, "remind": WEEK})
        self.assertEqual(RULES["waiting_status"]["remind"], WEEK)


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

    def test_an_issue_that_has_waited_for_hours_is_told_at_the_first_look(self):
        answer = found("LEON-567", "Awaiting Start", NOW - 3 * 3600)
        with a_host(waiting_issues=self.linear_says(answer)) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(len(sent), 1)
        self.assertIn("LEON-567 has been *Awaiting Start*", sent[0])
        self.assertEqual(state["waiting"]["issues"]["LEON-567"]["since"], NOW - 3 * 3600)
        self.assertEqual(state["waiting"]["at"], NOW)

    def test_linear_is_asked_every_ten_minutes_and_not_at_every_check(self):
        with a_host(waiting_issues=self.linear_says(found("LEON-1", "Awaiting Start", NOW - 60))) as (_, sent):
            for _ in range(10):
                self.assertEqual(main(), 0)
                self.now += 60
            self.assertEqual(self.asked, 1)
            self.assertEqual(main(), 0)
            self.assertEqual(self.asked, 2)
        self.assertEqual(sent, [])

    def test_an_issue_is_told_once_an_answer_says_it_has_waited_the_hour(self):
        answer = found("LEON-700", "Awaiting Start", NOW - 5 * 60)
        with a_host(waiting_issues=self.linear_says(answer)) as (_, sent):
            for _ in range(54):
                self.assertEqual(main(), 0)
                self.now += 60
            self.assertEqual(sent, [], "55 minutes at the last answer")
            for _ in range(12):
                self.assertEqual(main(), 0)
                self.now += 60
        self.assertEqual(len(sent), 1)
        self.assertIn("LEON-700", sent[0])

    def test_an_old_answer_does_not_grow_into_an_hour(self):
        # Seen once after five minutes of waiting, and then Linear stops answering: the agent
        # may have taken the issue up a minute later.
        answers = [found("LEON-700", "Awaiting Start", NOW - 5 * 60)]
        with a_host(waiting_issues=self.linear_says(lambda: answers.pop() if answers else None)) as (kept, sent):
            for _ in range(180):
                self.assertEqual(main(), 0)
                self.now += 60
            state = json.loads(kept.read_text())
        self.assertEqual(sent, [])
        self.assertGreater(self.asked, 10, "it keeps asking")
        self.assertEqual(state["waiting"]["at"], NOW, "and keeps the last answer it got")

    def test_one_told_is_not_called_over_while_linear_does_not_answer(self):
        answers = [found("LEON-567", "Awaiting Start", NOW - 3 * 3600)]
        with a_host(waiting_issues=self.linear_says(lambda: answers.pop() if answers else None)) as (kept, sent):
            for _ in range(40):
                self.assertEqual(main(), 0)
                self.now += 60
            state = json.loads(kept.read_text())
        self.assertEqual(len(sent), 1)
        self.assertIn("waiting:LEON-567", state["problems"])

    def test_it_is_over_when_the_issue_was_taken_up(self):
        answers = [found("LEON-567", "Awaiting Start", NOW - 3 * 3600)]
        with a_host(waiting_issues=self.linear_says(lambda: answers[0])) as (kept, sent):
            self.assertEqual(main(), 0)
            answers[0] = {"issues": {}, "missing": []}
            self.now += 11 * 60
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(len(sent), 2)
        self.assertTrue(sent[1].startswith(":white_check_mark: Recovered"), sent[1])
        self.assertEqual(state["problems"], {})

    def test_a_question_that_fails_ends_no_check(self):
        with a_host(waiting_issues=self.linear_says(RuntimeError("no route to host"))) as (kept, sent):
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(sent, [])
        self.assertEqual(state["waiting"], {})

    def test_a_record_that_cannot_be_read_is_asked_for_again(self):
        answer = found("LEON-567", "Awaiting Start", NOW - 3 * 3600)
        for record in (
            {"at": "yesterday", "issues": {}},
            {"at": NOW - 60, "issues": ["LEON-567"]},
            {"at": NOW - 60, "issues": {"LEON-567": {"status": "Awaiting Start", "since": "long"}}},
            {"at": NOW - 60, "issues": {"LEON-567": "waiting"}},
            {"at": NOW - 60, "issues": {}, "missing": "none"},
            ["LEON-567"],
        ):
            self.asked = 0
            with a_host(state={"waiting": record}, waiting_issues=self.linear_says(answer)) as (_, sent):
                self.assertEqual(main(), 0, record)
            self.assertEqual(self.asked, 1, record)
            self.assertEqual(len(sent), 1, record)

    def test_an_answer_kept_from_a_clock_that_was_ahead_is_asked_about_again(self):
        ahead = {"at": NOW + 9e5, "issues": {}, "missing": []}
        with a_host(state={"waiting": ahead}, waiting_issues=self.linear_says({"issues": {}, "missing": []})) as (kept, _):
            self.assertEqual(main(), 0)
            self.now += 11 * 60
            self.assertEqual(main(), 0)
            state = json.loads(kept.read_text())
        self.assertEqual(self.asked, 1)
        self.assertEqual(state["waiting"]["at"], NOW + 11 * 60)


class AskingLinear(unittest.TestCase):
    def host(self, env: dict[str, str], **config) -> Host:
        host = Host({**DEFAULT_CONFIG, **config})
        host._plugin_env = env
        return host

    def test_it_asks_for_the_team_and_the_statuses_with_the_plugins_key(self):
        host = self.host({"LINEAR_API_KEY": "lin_api_test"})
        body = linear([("LEON-567", "Awaiting Start", "2026-12-08T18:58:13.099Z")])
        with mock.patch.object(Host, "form", return_value=(200, body)) as form:
            answer = host.waiting_issues()
        self.assertEqual(list(answer["issues"]), ["LEON-567"])
        url, fields, headers = form.call_args.args
        self.assertEqual(url, "https://api.linear.app/graphql")
        self.assertEqual(fields["variables"], {"team": "LEON", "statuses": STATUSES})
        self.assertEqual(headers, {"Authorization": "lin_api_test", "Content-Type": "application/json"})
        self.assertNotIn("mutation", fields["query"])

    def test_without_the_key_or_an_answer_nothing_is_known(self):
        with mock.patch.object(Host, "form", return_value=(200, linear([]))) as form:
            self.assertIsNone(self.host({}).waiting_issues())
            self.assertEqual(form.call_count, 0)
        for status, body in ((401, {"errors": []}), (500, None), (500, linear([])), (0, None), (200, {"errors": [{}]})):
            with mock.patch.object(Host, "form", return_value=(status, body)):
                self.assertIsNone(self.host({"LINEAR_API_KEY": "k"}).waiting_issues(), status)

    def test_with_no_status_to_look_in_nothing_waits_and_linear_is_not_asked(self):
        with mock.patch.object(Host, "form") as form:
            for off in ({"pickUpStatuses": []}, {"linearTeam": ""}):
                self.assertEqual(self.host({"LINEAR_API_KEY": "k"}, **off).waiting_issues(), {"issues": {}, "missing": []})
        self.assertEqual(form.call_count, 0)

    def test_the_request_is_sent_as_json_that_linear_can_read(self):
        sent = {}

        class Answer:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self, *_):
                return json.dumps(linear([])).encode()

        def open_(request, timeout):
            sent["body"] = json.loads(request.data)
            sent["type"] = request.get_header("Content-type")
            return Answer()

        with mock.patch("watchdog.urllib.request.urlopen", open_):
            answer = self.host({"LINEAR_API_KEY": "k"}).waiting_issues()
        self.assertEqual(answer, {"issues": {}, "missing": []})
        self.assertEqual(sent["type"], "application/json")
        self.assertEqual(sent["body"]["variables"]["statuses"], STATUSES)


class TheSameNamesAsTheSync(unittest.TestCase):
    """The statuses looked in are the ones the sync mentions the agent for. A rename that reaches
    one and not the other would leave this watching a status nothing is put in."""

    def test_the_statuses_are_the_ones_the_sync_mentions_the_agent_for(self):
        config = (REPO / "packages/ai/leonsilicon/services/slack22linear/config.ts").read_text()
        default = re.search(r"pingPaperclipStates: list\(env\.PING_PAPERCLIP_STATES, \[([^\]]*)\]\)", config)
        self.assertIsNotNone(default)
        in_code = sorted(re.findall(r'"([^"]+)"', default.group(1)))
        schema = (REPO / ".env.schema").read_text()
        given = re.search(r'^PING_PAPERCLIP_STATES="([^"]*)"$', schema, re.M)
        self.assertIsNotNone(given)
        self.assertEqual(sorted(DEFAULT_CONFIG["pickUpStatuses"]), in_code)
        self.assertEqual(sorted(DEFAULT_CONFIG["pickUpStatuses"]), sorted(given.group(1).split(",")))

    def test_the_team_and_the_status_an_issue_goes_to_are_the_syncs(self):
        config = (REPO / "packages/ai/leonsilicon/services/slack22linear/config.ts").read_text()
        self.assertIn(f'env.LINEAR_TEAM_KEY ?? "{DEFAULT_CONFIG["linearTeam"]}"', config)
        self.assertIn('paperclipAckState: env.PAPERCLIP_ACK_STATE ?? "Executing"', config)
        self.assertIn("the issue goes to Executing", find_problems(waits(61))["waiting:LEON-567"])


if __name__ == "__main__":
    unittest.main()
