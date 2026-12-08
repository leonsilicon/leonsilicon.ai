#!/usr/bin/env python3
"""Keeps the Paperclip agent answering when its ChatGPT allowance runs out, on a backup provider.

The agent runs Codex on "the responsible user's default" OpenAI connection, which is Leon's. Leon
has two OpenAI connections in Paperclip: the ChatGPT subscription (the primary) and an OpenAI API
key (the backup, billed per token). A systemd timer runs one check every two minutes. While
Paperclip reports the subscription's allowance used up, or the subscription signed out, the check
makes the API key Leon's default; once the allowance is back, it makes the subscription the
default again. A run takes the default when it starts, so nothing is restarted.

After a switch to the backup the check also starts one heartbeat of the agent. Paperclip holds the
agent's new work for up to a day after a run hit the limit, until a run succeeds; that heartbeat is
the run that succeeds.

The backup costs money. Paperclip estimates what each API run costs; once this month's estimate
reaches the cap (`failoverMonthlyCapUsd`), the check goes back to the subscription, and the agent
waits for its reset as it did before there was a backup.

A switch needs two checks in a row that call for it, so one odd answer changes nothing. Leon hears
of every switch. The check writes what is in use to `failoverStateFile`, whose "active" and "since"
watchdog.py reads to word its own message about the allowance. It does nothing while the watchdog
is paused, when `failover` is "off" in the watchdog's config, or when Leon's default is a third
connection.

Standard library only, beside watchdog.py, whose helpers it uses.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from watchdog import DEFAULT_CONFIG, Host, load_json, run, save_json, slack_time  # noqa: E402

FAILOVER_CONFIG: dict[str, Any] = {
    # "off" leaves Leon's default alone.
    "failover": "on",
    # Paperclip's estimate of what the backup may cost in a calendar month (UTC), in dollars.
    "failoverMonthlyCapUsd": 50,
    # The two connections' grants. Found when empty: Leon's one OpenAI subscription and his one
    # OpenAI API key.
    "failoverPrimaryGrant": "",
    "failoverBackupGrant": "",
    # What is in use, for watchdog.py: "active" ("primary" or "backup") and "since" (unix seconds),
    # beside this check's own state.
    "failoverStateFile": "/var/lib/paperclip-watchdog/provider-failover.json",
}

# Checks in a row that must call for a switch before it is made.
CONFIRMATIONS = 2


def iso_time(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def provider_out(usage: Any, now: float) -> dict[str, Any] | None:
    """Whether the subscription can run the agent, from Paperclip's probe of its usage.

    {"why": "fine"}; {"why": "limit", "resetsAt": unix seconds or None} when an allowance is used up
    and there are no credits to go on with; {"why": "signed_out", "detail": ...} when Paperclip
    cannot use the sign-in; None when the probe said nothing either way.
    """
    if not isinstance(usage, dict):
        return None
    status = usage.get("status")
    if status == "unavailable":
        return {"why": "signed_out", "detail": str(usage.get("message") or "unavailable")[:160]}
    if status != "ok":
        return None
    overage = usage.get("overage")
    if isinstance(overage, dict) and overage.get("available") is True:
        return {"why": "fine"}
    reached: list[float | None] = []
    for limit in usage.get("limits") or []:
        if not isinstance(limit, dict):
            continue
        used = limit.get("usedPercent")
        full = isinstance(used, (int, float)) and not isinstance(used, bool) and used >= 100
        if limit.get("limitReached") is True or limit.get("allowed") is False or full:
            reached.append(iso_time(limit.get("resetsAt")))
    if not reached:
        return {"why": "fine"}
    holding = [at for at in reached if at is None or at > now]
    if not holding:
        # Each used-up allowance says it has reset already: the provider has not caught up.
        return None
    known = [at for at in holding if at is not None]
    return {"why": "limit", "resetsAt": max(known) if known else None}


def pick_connections(
    connections: Any, primary_grant: str = "", backup_grant: str = ""
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """(primary, backup, Leon's current OpenAI default) among his AI connections."""
    openai = [c for c in connections or [] if isinstance(c, dict) and c.get("provider") == "openai"]

    def one(grant: str, method: str) -> dict[str, Any] | None:
        found = [
            c for c in openai if (c.get("grantId") == grant if grant else c.get("method") == method)
        ]
        return found[0] if len(found) == 1 else None

    defaults = [c for c in openai if c.get("isDefault") is True]
    return (
        one(primary_grant, "subscription"),
        one(backup_grant, "api_key"),
        defaults[0] if len(defaults) == 1 else None,
    )


def money(dollars: float) -> str:
    return f"${dollars:,.2f}"


def until_reset(out: dict[str, Any] | None) -> str:
    at = (out or {}).get("resetsAt")
    if isinstance(at, (int, float)):
        return f"until it resets {slack_time(float(at))}"
    return "until it resets"


def cause(out: dict[str, Any] | None) -> str:
    """Why the subscription cannot run the agent, as a sentence for Leon."""
    if out and out.get("why") == "signed_out":
        return (
            f"The ChatGPT subscription is signed out in Paperclip ({out.get('detail')}). Sign it "
            "in again in Paperclip → Connections."
        )
    return f"The ChatGPT allowance is used up {until_reset(out)}."


def decide(
    view: dict[str, Any], state: dict[str, Any], now: float
) -> tuple[str | None, list[str], dict[str, Any]]:
    """What one check does. Returns (the grant to make Leon's default or None, messages, new state).

    `view` is what the check read: "primary" and "backup" (connections), "default" (the grant that
    is Leon's OpenAI default), "out" (provider_out), "spentUsd" (Paperclip's estimate of the
    backup's cost this month, None when unknown) and "capUsd". No side effects.
    """
    primary, backup, current = view.get("primary"), view.get("backup"), view.get("default")
    new = {k: v for k, v in state.items() if k not in ("want", "wantCount")}
    if not primary or not backup or current not in (primary.get("grantId"), backup.get("grantId")):
        # Nothing to choose between, or Leon chose a third connection himself.
        return None, [], new

    active = "backup" if current == backup.get("grantId") else "primary"
    if new.get("active") != active:
        new["active"], new["since"] = active, now
    out = view.get("out")
    spent = view.get("spentUsd")
    cap = float(view.get("capUsd") or 0)
    over_cap = isinstance(spent, (int, float)) and spent >= cap
    spent_text = (
        f"{money(float(spent))} so far this month" if isinstance(spent, (int, float)) else "an unknown amount"
    )

    # Why the agent must wait for the subscription although it cannot run: None when it need not.
    stuck: str | None = None
    if out is None:
        want = active
    elif out["why"] == "fine":
        want = "primary"
    elif backup.get("status") == "connected" and not over_cap:
        want = "backup"
    else:
        want = "primary"
        stuck = "over_cap" if over_cap else f"backup_{backup.get('status')}"
    if out is not None and stuck is None:
        new.pop("stuck", None)

    def stuck_message() -> str:
        if stuck == "over_cap":
            return (
                f":warning: The backup OpenAI API key has cost {spent_text} (Paperclip's estimate); "
                f"the cap is {money(cap)} a month. The agent is on the ChatGPT subscription again "
                f"and waits {until_reset(out)}. To allow more, raise `failoverMonthlyCapUsd` in "
                "`/etc/paperclip-watchdog/config.json` on the Paperclip host."
            )
        return (
            f":warning: {cause(out)} The agent cannot use its backup: the OpenAI API key "
            f"connection is {backup.get('status') or 'missing'} in Paperclip. Connect the key again "
            "in Paperclip → Connections; until then the agent waits."
        )

    messages: list[str] = []
    if want == active:
        if stuck and new.get("stuck") != stuck:
            new["stuck"] = stuck
            messages.append(stuck_message())
        return None, messages, new

    count = int(state.get("wantCount") or 0) + 1 if state.get("want") == want else 1
    if count < CONFIRMATIONS:
        new["want"], new["wantCount"] = want, count
        return None, messages, new

    if want == "backup":
        messages.append(
            f":arrows_counterclockwise: {cause(out)} The agent now runs on its backup, the OpenAI API "
            f"key, billed per token: {spent_text} (Paperclip's estimate), cap {money(cap)} a month. "
            "It goes back to the subscription by itself."
        )
        return backup["grantId"], messages, new
    if stuck:
        new["stuck"] = stuck
        messages.append(stuck_message())
    else:
        messages.append(
            ":white_check_mark: The ChatGPT subscription can run the agent again, and does. The "
            f"backup API key cost {spent_text} (Paperclip's estimate)."
        )
    return primary["grantId"], messages, new


class Failover:
    """What the check reads from and does to Paperclip, through the watchdog's Host."""

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.host = Host(config)

    def api(self, method: str, path: str, body: Any = None, timeout: int = 20) -> tuple[int, Any]:
        """Calls Paperclip's API from inside its container, with a JSON body when given."""
        script = (
            'curl -sS -m "$W" -o /dev/stdout -w "\\n%{http_code}" -X "$M" '
            '-H "Authorization: Bearer $T" -H "Content-Type: application/json" '
            '${B:+-d "$B"} "$U"'
        )
        code, out = run(
            ["docker", "exec", "-e", "T", "-e", "M", "-e", "U", "-e", "B", "-e", "W"]
            + [self.host.container, "sh", "-c", script],
            timeout=timeout + 10,
            env={
                "T": self.host.token,
                "M": method,
                "U": f"{self.config['apiUrl']}{path}",
                "B": "" if body is None else json.dumps(body),
                "W": str(timeout),
            },
        )
        if code != 0:
            return 0, None
        text, _, status = out.rpartition("\n")
        try:
            parsed: Any = json.loads(text) if text else None
        except ValueError:
            parsed = None
        return (int(status) if status.isdigit() else 0), parsed

    def company(self) -> str:
        return urllib.parse.quote(self.host.setting("companyId", "LEON_PAPERCLIP_COMPANY_ID"))

    def view(self, now: float) -> dict[str, Any] | None:
        """What `decide` needs, or None when Paperclip did not answer."""
        company = self.company()
        if not company:
            return None
        code, body = self.api("GET", f"/api/companies/{company}/ai-connections")
        if code != 200 or not isinstance(body, dict):
            return None
        primary, backup, current = pick_connections(
            body.get("connections"),
            str(self.config.get("failoverPrimaryGrant") or ""),
            str(self.config.get("failoverBackupGrant") or ""),
        )
        view: dict[str, Any] = {
            "primary": primary,
            "backup": backup,
            "default": current.get("grantId") if current else None,
            "out": None,
            "spentUsd": None,
            "capUsd": float(self.config["failoverMonthlyCapUsd"]),
        }
        if primary:
            if primary.get("status") != "connected":
                view["out"] = {"why": "signed_out", "detail": str(primary.get("status"))}
            else:
                connection = urllib.parse.quote(str(primary.get("id")))
                grant = urllib.parse.quote(str(primary.get("grantId")))
                code, usage = self.api(
                    "GET",
                    f"/api/companies/{company}/ai-connections/{connection}/usage?grantId={grant}",
                    timeout=30,
                )
                view["out"] = provider_out(usage, now) if code == 200 else None
        month = datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-01T00:00:00Z")
        code, billers = self.api("GET", f"/api/companies/{company}/costs/by-biller?from={month}")
        if code == 200 and isinstance(billers, list):
            view["spentUsd"] = sum(
                float(b.get("costCentsExact") or b.get("costCents") or 0) / 100
                for b in billers
                if isinstance(b, dict) and b.get("biller") == "openai"
            )
        return view

    def make_default(self, grant: str) -> bool:
        code, _ = self.api(
            "PUT", f"/api/companies/{self.company()}/ai-connections/default", {"grantId": grant}
        )
        return code == 200

    def wake_agents(self) -> list[str]:
        """Starts one heartbeat of each agent that runs on Leon's OpenAI default."""
        code, agents = self.api("GET", f"/api/companies/{self.company()}/agents")
        if code != 200 or not isinstance(agents, list):
            return ["could not list the agents to wake"]
        done = []
        for agent in agents:
            if not isinstance(agent, dict) or agent.get("status") in ("paused", "terminated"):
                continue
            binding = (agent.get("runtimeConfig") or {}).get("aiConnection") or {}
            if binding.get("mode") != "responsible_user" or binding.get("provider") != "openai":
                continue
            code, _ = self.api(
                "POST",
                f"/api/agents/{urllib.parse.quote(str(agent.get('id')))}/heartbeat/invoke",
                {"reason": "The agent's model provider changed: its ChatGPT allowance is used up, so "
                 "it now runs on the backup OpenAI API key (provider_failover.py on the host)."},
            )
            done.append(f"woke {agent.get('name')} -> HTTP {code}")
        return done


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", default="/etc/paperclip-watchdog/config.json")
    parser.add_argument("--status", action="store_true", help="print what a check sees; switch nothing")
    args = parser.parse_args()

    config = {**DEFAULT_CONFIG, **FAILOVER_CONFIG, **load_json(args.config)}
    if not args.status and (
        str(config.get("failover")) == "off" or os.path.exists(str(config["pauseFile"]))
    ):
        return 0
    state_file = str(config["failoverStateFile"])
    state = load_json(state_file)
    now = time.time()
    failover = Failover(config)
    view = failover.view(now)
    grant, messages, new_state = (None, [], dict(state)) if view is None else decide(view, state, now)

    if args.status:
        print(json.dumps({"view": view, "state": state, "wouldMakeDefault": grant, "messages": messages}, indent=1))
        return 0

    if grant and view:
        if failover.make_default(grant):
            to_backup = bool(view["backup"]) and grant == view["backup"]["grantId"]
            new_state["active"], new_state["since"] = ("backup" if to_backup else "primary"), now
            print(f"made the {new_state['active']} connection Leon's OpenAI default", flush=True)
            if to_backup:
                for line in failover.wake_agents():
                    print(line, flush=True)
        else:
            # Kept as it was, so the next check tries the switch again; its messages wait for it.
            print(f"could not make grant {grant} the default; will retry", file=sys.stderr, flush=True)
            new_state, messages = {**state, "wantCount": CONFIRMATIONS - 1}, []

    # Messages that could not be sent wait for the next check.
    pending = [str(text) for text in state.get("pending") or []] + messages
    unsent: list[str] = []
    for index, text in enumerate(pending):
        print(text, flush=True)
        if not failover.host.notify(text):
            unsent = pending[index:]
            print("could not reach Slack; will retry", file=sys.stderr, flush=True)
            break
    new_state["pending"] = unsent[-10:]
    new_state.setdefault("active", "primary")
    new_state.setdefault("since", now)
    if view is not None:
        # For the watchdog, which warns Leon before the cap is reached (its `backup_cost`).
        new_state["cost"] = {"spentUsd": view.get("spentUsd"), "capUsd": view.get("capUsd"), "at": now}
    save_json(state_file, new_state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
