"""Random walks: a host that breaks in every way at once, and what the watchdog may never do.

The rules are each tested alone in `test_watchdog.py`. Four reviews found what those tests
missed where two rules met: a problem called over because the check could not look, a repair
repeated because a count outlived the process it counted, a message about a repair nobody made,
a daemon that crashed all day and was "active" at every check.
Here a made-up host changes at random, minute by minute: daemons die, hang, are replaced between
two checks and crash again and again; the Muse link drops, is refused and comes back; Paperclip's
API, the plugin, its routes and the gateway fail, and Paperclip refuses the watchdog's key;
Docker, `docker inspect` alone, systemd, one of its questions alone and the log stop answering,
for a check or for hours; someone pauses the watchdog or disables a daemon.
The real `Host.observe` reads that host and the real `evaluate` decides. After every check, what
it did is held against what was true:

- it repairs nothing while paused, nothing that is disabled, nothing that is not broken, nothing
  sooner than its rule's number of checks in a row on the same process, nothing twice within the
  rule's least time between repairs, and no Muse daemon whose lost pairing it has on record;
- it repairs what is broken and in sight once that number is reached;
- it calls nothing recovered that is still there or that it could not look at, drops nothing that
  is not over, and says "it is back" or "that did not help" only of a repair it made;
- it tells what stays broken and in sight, once until its reminder is due, nothing that is not
  there at that minute, and nothing about a daemon that is disabled;
- it tells a daemon that keeps crashing, only one that does, and restarts nothing for it;
- it never raises.
"""

from __future__ import annotations

import json
import random
import sys
import traceback
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from watchdog import (  # noqa: E402
    CRASHES_TO_TELL,
    DEFAULT_CONFIG,
    REMIND_AFTER,
    RESTART_WATCHED,
    RESTART_WINDOW,
    RULES,
    Host,
    action_for,
    evaluate,
    rule_for,
)

START = 1_796_677_600.0  # 2026-12-07T21:06:40Z
FEEDS = ["x2slack", "whatsapp2slack", "wechat2slack"]
UNITS = ["beeperd", "muse-gadget", "cronometer"]
# What can stop answering, each by itself: Docker, `docker inspect` alone, systemd, its
# `is-enabled` and its `show` alone, curl in the container, the journal, the Beeper daemon's status.
PROBES = ("docker", "inspect", "systemd", "enablement", "show", "curl", "journal", "status")
DAEMON_FAMILIES = ("unit", "daemon", "service", "pairing", "crashing")
REGISTERED = "registered with the Muse"
# Under these, a refused key or a silent route leaves nothing to say about the plugin.
BEHIND_THE_KEY = ("plugin_not_ready", "gateway_unhealthy", "gateway_unknown")
KEYS = (
    [f"unit:{name}" for name in UNITS]
    + [f"daemon:{name}" for name in UNITS]
    + [f"service:beeperd/service {name}" for name in FEEDS]
    + ["service:muse-gadget/link to the Muse", "pairing:muse-gadget"]
    + ["docker_down", "container_down", "api_down", "api_key", "plugin_not_ready"]
    + ["gateway_unhealthy", "gateway_unknown", "clock", "failover_failing"]
)
# Lines in the Muse daemon's journal that are no lines of its log.
NOISE = [
    "    Traceback (most recent call last):",
    "-- Boot 5f0c --",
    "    registered with the Muse",
    "    session ended: closed",
    "",
    "    pairing revoked; run `musegadget pair` to set up again",
]


def iso(at: float) -> str:
    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


def unit_of(key: str) -> str:
    """The daemon a problem is about, or "" when it is about none."""
    family, _, rest = key.partition(":")
    return rest.partition("/")[0] if family in DAEMON_FAMILIES else ""


class World:
    """A Paperclip host, and what of it can be asked at this minute."""

    def __init__(self, seed: int) -> None:
        self.random = random.Random(seed)
        self.now = START
        # In one walk of four, what stops answering stays silent for hours, not minutes.
        self.long = seed % 4 == 3
        # In every other, a Muse daemon that lost its pairing cannot start again without one.
        self.needs_pairing = seed % 2 == 1
        # What answers.
        for probe in PROBES:
            setattr(self, probe, True)
        # What is.
        self.container = "running"
        self.container_started = START - 3600
        self.paused = False
        self.clock = True
        self.api_ok = True
        self.api_down_since = START
        self.key_refused = False
        self.route_plugin = True
        self.route_status = True
        self.host_unknown = False
        self.plugin = "ready"
        self.gateway_ok = True
        self.units = {name: "active" for name in UNITS}
        self.enabled = {name: True for name in UNITS}
        # Which start of the daemon this is: a count against one process says nothing of the next.
        self.process = {name: 0 for name in UNITS}
        # What systemd counts as its own restarts of the daemon (`NRestarts`), when it made them
        # since the container started, and when someone last restarted it by hand.
        self.restarts = {name: 0 for name in UNITS}
        self.crashes: dict[str, list[tuple[float, int]]] = {name: [] for name in UNITS}
        self.by_hand = {name: 0.0 for name in UNITS}
        # How often a minute the daemon ends by itself (0: it does not), and whether this check
        # falls between two of its runs.
        self.loop = {name: 0.0 for name in UNITS}
        self.between = {name: False for name in UNITS}
        self.health = {"muse-gadget": "200", "cronometer": "200"}
        self.link = "up"
        # Since when the link is not up: the end of its last session, or the daemon's start.
        self.link_since = START - 50 * 60
        self.registered = START - 50 * 60
        self.unpaired = False
        # The Muse daemon cannot start: it says that it needs a pairing, ends, and is started again.
        self.stuck = False
        # When it last said that its pairing is lost. Where it can start without one it says so
        # once here, though the real daemon repeats it: the notice then grows older than the log
        # that is read.
        self.marked = 0.0
        self.log: list[tuple[float, str]] = [(START - 50 * 60, REGISTERED)]
        self.healthy = True
        self.booted = START - 3600
        self.feeds = {name: "ok" for name in FEEDS}
        # The job that switches between the agent's two model providers, which one host in five
        # does not have: whether its timer runs, whether someone turned it off, and how its last
        # run ended.
        self.job = {"there": seed % 5 != 4, "timer": "active", "enabled": True, "result": "success"}

    # ---- what the watchdog's commands answer

    def unit(self, name: str) -> str:
        if not self.enabled[name]:
            return "inactive"
        # Without their container the daemons cannot start, and systemd keeps trying.
        if self.container != "running":
            return "activating"
        state = self.units[name]
        if state == "active" and (self.between[name] or (name == "muse-gadget" and self.stuck)):
            return "activating"
        return state

    def container_health(self) -> str:
        if self.container != "running":
            return "none"
        if self.now - self.container_started < 5 * 60:
            return "starting"
        return "unhealthy" if not self.api_ok and self.now - self.api_down_since >= 3 * 60 else "healthy"

    def run(self, cmd: list[str], timeout: int = 30, env: object = None) -> tuple[int, str]:
        late = 255, f"Command '{cmd}' timed out after {timeout} seconds"
        if cmd[0] == "timedatectl":
            return 0, "yes" if self.clock else "no"
        if cmd[:2] == ["systemctl", "is-active"] and cmd[2].endswith(".timer"):
            if not self.systemd:
                return late
            state = self.job["timer"] if self.job["there"] else "inactive"
            return (0 if state == "active" else 3 if self.job["there"] else 4), state
        if cmd[:2] == ["systemctl", "is-enabled"] and cmd[2].endswith(".timer"):
            if not self.enablement:
                return late
            if not self.job["there"]:
                return 4, "not-found"
            return (0, "enabled") if self.job["enabled"] else (1, "disabled")
        if cmd[:2] == ["systemctl", "show"] and "LoadState" in cmd:
            if not self.systemd or not self.show:
                return late
            if not self.job["there"]:
                return 0, "Result=success\nLoadState=not-found"
            return 0, f"Result={self.job['result']}\nLoadState=loaded"
        if cmd[:2] == ["systemctl", "is-active"]:
            if not self.systemd:
                return late
            state = self.unit(cmd[2])
            return (0 if state == "active" else 3), state
        if cmd[:2] == ["systemctl", "is-enabled"]:
            if not self.enablement:
                return late
            return (0, "enabled") if self.enabled[cmd[2]] else (1, "disabled")
        if cmd[:2] == ["systemctl", "show"]:
            if not self.systemd or not self.show:
                return late
            return 0, "\n\n".join(
                f"NRestarts={self.restarts[name]}\n"
                f"ExecMainStartTimestampMonotonic={1000 + self.process[name]}\nId={name}.service"
                for name in cmd[8:]
            )
        if cmd[:2] == ["docker", "version"]:
            return (0, "27.0") if self.docker else (1, "")
        if cmd[:2] == ["docker", "inspect"]:
            if not self.docker:
                return 1, ""
            if not self.inspect:
                return late
            return 0, f"{self.container} {self.container_health()} sha256:image {iso(self.container_started)}"
        if cmd[0] == "journalctl":
            if not self.journal:
                return late
            lines = [f"{at:.6f} host docker[1]: {said}" for at, said in self.log if at >= self.now - 4 * 3600]
            lines.append(f"{self.now - 20:.6f} host systemd[1]: Started muse-gadget.service - Muse Gadget.")
            for line in NOISE:
                if self.random.random() < 0.2:
                    lines.insert(self.random.randint(0, len(lines)), line)
            return 0, "\n".join(lines)
        if cmd[:2] == ["docker", "exec"]:
            if not self.docker or self.container != "running":
                return 1, ""
            if cmd[-1] == "status":
                return (0, json.dumps(self.beeperd_status())) if self.status else late
            if not self.curl:
                return 1, ""
            ports = {"7899": "muse-gadget", "7901": "cronometer"}
            asked = [next(name for port, name in ports.items() if port in url) for url in cmd[7:]]
            return 0, "\n".join(self.health[name] for name in asked)
        return 1, ""

    def api(self, method: str, path: str) -> tuple[int, object]:
        if not self.docker or self.container != "running" or not self.api_ok:
            return 0, None
        if path == "/api/health":
            return 200, {"status": "ok"}
        if "/api/status" in path:
            if not self.route_status:
                return 0, None
            broken = [] if self.gateway_ok else ["Slack Socket Mode has been disconnected for 4 min"]
            return 200, {
                "gateway": {
                    "healthy": self.gateway_ok,
                    "problems": broken,
                    "hostState": "unknown" if self.host_unknown else "ok",
                    "socketModeEnabled": True,
                    "socketConnected": self.gateway_ok,
                }
            }
        if path.startswith("/api/plugins/"):
            # A route that gives no answer gives none to a refused key either.
            if not self.route_plugin:
                return self.random.choice([(0, None), (500, None), (502, None)])
            if self.key_refused:
                return 401, {"error": "Unauthorized"}
            return 200, {"status": self.plugin}
        return 200, []

    def fresh(self) -> bool:
        """Whether the Beeper daemon started so lately that its services have not looked yet."""
        return self.now - self.booted < 2 * 60

    def beeperd_status(self) -> dict:
        extensions = {}
        for name, state in self.feeds.items():
            if state == "missing":
                continue
            if state == "stopped":
                extensions[name] = {"running": False}
            elif self.fresh():
                # What a feed says about its work is kept in the process, and is empty at a start.
                extensions[name] = {"running": True, "failed": False, "last_tick_at": None}
            elif state == "failing":
                extensions[name] = {"running": True, "failed": True, "last_tick_at": None}
            else:
                extensions[name] = {"running": True, "failed": False, "last_tick_at": iso(self.booted + 5)}
        return {
            "healthy": self.healthy,
            "state": "ready" if self.healthy else "syncing",
            "booted_at": iso(self.booted),
            "sync": {"last_ok_at": iso(self.now if self.healthy else self.now - 12 * 60)},
            "extensions": extensions,
        }

    # ---- how it changes

    def said(self, text: str) -> None:
        self.log.append((self.now, text))
        if "pairing revoked" in text or "needs a saved Muse pairing" in text or "not paired" in text:
            self.marked = self.now

    def set_link(self, state: str) -> None:
        if state == self.link:
            return
        was, self.link = self.link, state
        if state == "up":
            self.said(REGISTERED)
            self.registered = self.now
        elif state == "silent":
            # Its process still runs and says nothing: what it said before has left the log.
            self.log = []
            self.link_since = self.now
        else:
            # Down and refused are both "not registered": the time counts from the first of them.
            if was in ("up", "silent"):
                self.link_since = self.now
            self.said("session ended: closed after 1700s")

    def started(self, name: str) -> None:
        self.units[name] = "active"
        self.process[name] += 1
        self.between[name] = False
        if name == "beeperd":
            self.booted = self.now
        if name == "muse-gadget":
            if self.unpaired and self.needs_pairing:
                # It says why and ends, and systemd tries again five seconds later, for good.
                self.stuck = True
                self.said("The Gadget needs a saved Muse pairing")
                return
            self.stuck = False
            self.said("INFO:     Started server process [1]")
            if self.unpaired:
                self.said("pairing revoked; run `musegadget pair` to set up again")
            elif self.link == "up":
                self.said(REGISTERED)
                self.registered = self.now
            elif self.link == "silent":
                # A new process is not the one that hung: it tries the link again, and says so.
                self.link, self.link_since = "down", self.now

    def crashed(self, name: str, times: int = 1) -> None:
        """The daemon ended by itself, and systemd started it again."""
        self.restarts[name] += times
        self.crashes[name].append((self.now, times))
        self.started(name)

    def restarted(self, name: str, works: bool = True) -> None:
        """Someone ran `systemctl restart`: systemd counts its own restarts from nothing again."""
        self.restarts[name] = 0
        self.by_hand[name] = self.now
        if works:
            self.started(name)
        elif name == "beeperd":
            self.booted = self.now

    def start_container(self) -> None:
        self.container, self.container_started = "running", self.now
        # What ended while their container was down was no crash of the daemons'.
        self.crashes = {name: [] for name in UNITS}
        for name in UNITS:
            if self.enabled[name]:
                self.started(name)

    def set_api(self, works: bool) -> None:
        if self.api_ok and not works:
            self.api_down_since = self.now
        self.api_ok = works

    def step(self) -> None:
        chance = self.random.random
        self.now += 60
        # What can be asked comes and goes within a check or two, or within hours.
        for probe in PROBES:
            answers = getattr(self, probe)
            setattr(self, probe, chance() < (0.02 if self.long else 0.6) if not answers else chance() >= 0.03)
        if chance() < 0.004:
            if self.container == "running":
                self.container = "exited"
            else:
                self.start_container()
        self.paused = chance() < 0.9 if self.paused else chance() < 0.005
        self.clock = chance() < 0.02 if not self.clock else chance() >= 0.004
        job = self.job
        # Its runs fail for a while, its timer is stopped, or someone turns the job off.
        job["result"] = (
            ("success" if chance() < 0.05 else job["result"])
            if job["result"] != "success"
            else ("exit-code" if chance() < 0.01 else "success")
        )
        if job["timer"] != "active":
            if chance() < 0.03:
                job["timer"], job["enabled"] = "active", True
        elif chance() < 0.006:
            job["timer"], job["enabled"] = "inactive", chance() < 0.5
        self.set_api(chance() < 0.03 if not self.api_ok else chance() >= 0.008)
        self.key_refused = chance() >= 0.02 if self.key_refused else chance() < 0.004
        self.route_plugin = chance() < 0.6 if not self.route_plugin else chance() >= 0.02
        self.route_status = chance() < 0.6 if not self.route_status else chance() >= 0.02
        self.host_unknown = chance() >= 0.03 if self.host_unknown else chance() < 0.006
        if self.plugin != "ready":
            self.plugin = "ready" if chance() < 0.05 else self.plugin
        elif chance() < 0.006:
            self.plugin = "error"
        self.gateway_ok = chance() < 0.05 if not self.gateway_ok else chance() >= 0.006
        for name in UNITS:
            runs = self.enabled[name] and self.container == "running"
            if chance() < 0.003:
                self.enabled[name] = not self.enabled[name]
                if self.enabled[name] and self.container == "running":
                    self.restarted(name)
            elif not runs:
                # Without its container systemd starts it every five seconds, in vain.
                self.restarts[name] += 12 if self.enabled[name] else 0
            elif self.units[name] != "active":
                if chance() < 0.15:
                    self.restarted(name)
            elif chance() < 0.012:
                self.units[name] = self.random.choice(["failed", "activating", "inactive"])
            elif chance() < 0.02:
                # Replaced between two checks: it crashed once, or someone deployed it.
                if chance() < 0.5:
                    self.crashed(name)
                else:
                    self.restarted(name)
            # A daemon that keeps ending by itself, once in five minutes or twelve times in one.
            if self.loop[name]:
                if chance() < 0.04:
                    self.loop[name] = 0.0
            elif chance() < 0.004:
                self.loop[name] = self.random.choice([0.2, 1.0, 3.0, 12.0])
            self.between[name] = False
            if self.loop[name] and runs and self.units[name] == "active":
                rate = self.loop[name]
                times = int(rate) if rate >= 1 else int(chance() < rate)
                if times:
                    self.crashed(name, times)
                    self.between[name] = chance() < 0.25
        for name in self.health:
            if self.health[name] == "200":
                if chance() < 0.01:
                    self.health[name] = self.random.choice(["503", "000"])
            elif chance() < 0.04:
                self.health[name] = "200"
        if chance() < 0.004:
            self.unpaired = not self.unpaired
            if self.unpaired:
                self.said("pairing revoked; run `musegadget pair` to set up again")
            else:
                self.link = "down"
                if self.stuck:
                    # Paired again: its next start works. That start is one more of systemd's own.
                    self.crashed("muse-gadget")
                self.set_link("up")
        if self.unpaired and self.needs_pairing and self.enabled["muse-gadget"] and self.container == "running":
            if self.stuck:
                self.restarts["muse-gadget"] += 12
                self.crashes["muse-gadget"].append((self.now, 12))
                self.said("The Gadget needs a saved Muse pairing")
            elif self.units["muse-gadget"] == "active":
                if chance() < 0.05:
                    # The process that had lost its pairing ends, and its next start does not work.
                    self.crashed("muse-gadget")
                else:
                    # The real daemon repeats it every 30 seconds while it lives.
                    self.said("not paired; run `musegadget pair` to set up")
        if self.link == "up" and not self.unpaired and self.now - self.registered >= 62 * 60:
            # The Muse resets the link about every hour, and the daemon registers again at once.
            self.said("session ended: closed after 3700s")
            self.said(REGISTERED)
            self.registered = self.now
        if not self.unpaired:
            moves = {
                "up": [("down", 0.012), ("refused", 0.004), ("silent", 0.002)],
                "down": [("up", 0.08), ("refused", 0.02)],
                "refused": [("up", 0.01), ("down", 0.02)],
                "silent": [("up", 0.04)],
            }[self.link]
            for state, odds in moves:
                if chance() < odds:
                    self.set_link(state)
                    break
            if self.link in ("down", "refused"):
                self.said("session failed: " + ("timed out" if self.link == "down" else "HTTP 401"))
        self.healthy = chance() < 0.12 if not self.healthy else chance() >= 0.01
        for name in FEEDS:
            state = self.feeds[name]
            odds = chance()
            if state == "ok":
                self.feeds[name] = "failing" if odds < 0.01 else "stopped" if odds < 0.013 else "missing" if odds < 0.014 else "ok"
            elif odds < {"failing": 0.03, "stopped": 0.1, "missing": 0.03}[state]:
                self.feeds[name] = "ok"

    # ---- what is true

    def hosted(self) -> bool:
        return self.container == "running"

    def identity(self, key: str) -> object:
        """What a count of checks is held against: the process, or the container's start."""
        family = key.partition(":")[0]
        if family in ("daemon", "service"):
            return self.process[unit_of(key)]
        return self.container_started if key in ("api_down", "plugin_not_ready", "gateway_unhealthy") else 0

    def lost_word_lately(self, within: float) -> bool:
        """Whether the Muse daemon's log said within `within` seconds that its pairing is lost,
        with no registration since. A daemon that ends for lack of its pairing says so at each
        start, so a crash loop under such a word is told as the lost pairing, and not as its own."""
        for at, text in reversed(self.log):
            if REGISTERED in text:
                return False
            if "pairing revoked" in text or "needs a saved Muse pairing" in text or "not paired" in text:
                return self.now - at < within
        return False

    def crashed_lately(self, name: str, within: float) -> int:
        """How often systemd has started the daemon again by itself in the last `within` seconds."""
        return sum(times for at, times in self.crashes[name] if self.now - at < within)

    def systemd_silent(self) -> bool:
        """Whether systemd leaves a daemon's state unsaid at this check."""
        states = [self.unit(name) for name in UNITS]
        return (
            not self.systemd
            or (not self.show and "active" in states)
            or (not self.enablement and any(state != "active" for state in states))
        )

    def trouble(self, key: str) -> bool | None:
        """Whether the problem is there: True, False, or None where it is neither (a link down for
        too short a time to count, a part of a daemon that does not run, a daemon that is off)."""
        family, _, rest = key.partition(":")
        name, _, part = rest.partition("/")
        up = self.hosted() and self.api_ok
        if key == "docker_down":
            # Docker that leaves the one question about the container unanswered does not answer.
            return not self.docker or not self.inspect
        if key == "container_down":
            return self.container != "running"
        if key == "clock":
            return not self.clock
        if key == "failover_failing":
            job = self.job
            if not job["there"] or not job["enabled"]:
                return False
            return job["timer"] != "active" or job["result"] != "success"
        if key == "api_down":
            return (not self.api_ok) if self.hosted() else None
        if key == "api_key":
            return self.key_refused if up else None
        if key == "plugin_not_ready" and up and not self.route_plugin:
            # By the watchdog's own rule, a plugin that is not answered about is not ready.
            return True
        if key in BEHIND_THE_KEY and (not up or self.key_refused):
            return None
        if key == "plugin_not_ready":
            return self.plugin != "ready"
        if key == "gateway_unknown":
            return self.host_unknown if self.plugin == "ready" else None
        if key == "gateway_unhealthy":
            if self.plugin != "ready":
                return None
            # By the same rule, a status route that gives no answer is a broken gateway.
            return not self.gateway_ok or not self.route_status
        if not self.enabled[name]:
            return None
        if family == "pairing":
            return self.unpaired
        if family == "unit":
            return self.unit(name) != "active"
        if self.unit(name) != "active":
            return None
        if name == "muse-gadget" and self.unpaired:
            # Without its pairing the daemon does no work, whatever its link last said.
            return True if family == "daemon" else None
        long_down = self.now - self.link_since >= 10 * 60
        if family == "daemon":
            if name == "beeperd":
                return (not self.status) or (not self.healthy) or "stopped" in self.feeds.values()
            if self.health[name] != "200":
                return True
            if name == "cronometer":
                return False
            if self.link == "up":
                return False
            return True if self.link == "silent" or (self.link == "down" and long_down) else None
        if name == "muse-gadget":
            return False if self.link == "up" else (True if self.link == "refused" and long_down else None)
        state = self.feeds[part.removeprefix("service ")]
        return {"ok": False, "failing": True, "missing": True, "stopped": None}[state]

    def seen(self, key: str) -> bool:
        """Whether a check at this minute can see the problem, with everything answering."""
        family = key.partition(":")[0]
        name = unit_of(key)
        if self.paused or not all(getattr(self, probe) for probe in PROBES):
            return False
        if key in ("docker_down", "container_down", "clock", "failover_failing"):
            return True
        if not self.hosted():
            return False
        if key == "api_down":
            return True
        if key in ("api_key", *BEHIND_THE_KEY):
            if not self.api_ok:
                return False
            if key == "api_key":
                return self.route_plugin
            if self.key_refused:
                return False
            if key == "plugin_not_ready":
                return True
            if self.plugin != "ready" or not self.route_plugin:
                return False
            # Under a broken gateway, whether it can tell is not in sight.
            return key == "gateway_unhealthy" or (self.route_status and self.gateway_ok)
        if not self.enabled[name]:
            return False
        if family == "pairing":
            # In sight while the log that is read still holds what the daemon said of it.
            return not self.unpaired or self.marked >= self.now - 4 * 3600
        if name == "muse-gadget" and self.unpaired:
            return False
        if family in ("unit", "daemon") and self.crashed_lately(name, RESTART_WINDOW + 60):
            # A daemon that keeps crashing is told as that, and nothing else is said of it.
            return False
        if family == "service" and name == "beeperd":
            # A daemon that does not sync is that problem alone. One that has just started has not
            # had the time to show which of its services never came up, nor have they looked yet.
            missing = self.feeds[key.partition("/")[2].removeprefix("service ")] == "missing"
            return self.healthy and not self.fresh() and not (missing and self.now - self.booted < 10 * 60)
        return True


def walk(seed: int, minutes: int) -> list[str]:
    """Runs one walk. Returns what the watchdog did that it must not."""
    world = World(seed)
    config = {
        **DEFAULT_CONFIG,
        "tokenFile": "/nonexistent/token",
        "volume": "/nonexistent",
        "pauseFile": "/nonexistent/paused",
        "backupResultFile": "/nonexistent/backup.json",
        "providerFailoverFile": "/nonexistent/provider-failover.json",
        "units": UNITS,
        "beeperdServices": FEEDS,
        "daemonHealthUrls": {
            "muse-gadget": "http://127.0.0.1:7899/health",
            "cronometer": "http://127.0.0.1:7901/healthz",
        },
    }

    def api(self: Host, method: str, path: str, timeout: int = 20, token: object = None) -> tuple[int, object]:
        return world.api(method, path)

    wrong: list[str] = []
    state: dict = {}
    repaired: dict[str, float] = {}
    gone_since_repair: dict[str, bool] = {}
    lasting: dict[str, int] = {}
    row: dict[str, tuple[object, int]] = {}
    told: dict[str, float] = {}
    history: list[str] = []
    # Checks in a row at which a daemon crashed three times and more, in full sight.
    fast: dict[str, int] = {}
    fast_since: dict[str, float] = {}
    # Checks in a row at which systemd left a daemon's state unsaid.
    silent = 0
    # Whether Paperclip may still have the watchdog's key on record as refused.
    doubt = False

    def fault(what: str) -> None:
        wrong.append(f"seed {seed}, minute {minute}: {what}\n    " + "\n    ".join(history[-4:]))

    with (
        mock.patch("watchdog.run", world.run),
        mock.patch.object(Host, "api", api),
        mock.patch("watchdog.time.time", lambda: world.now),
        mock.patch("watchdog.shutil.disk_usage", return_value=mock.Mock(used=1, total=2)),
    ):
        for minute in range(minutes):
            world.step()
            before = state
            try:
                obs = Host(config).observe()
                obs["paused"] = world.paused
                actions, alerts, state = evaluate(obs, before, world.now)
            except Exception:  # noqa: BLE001
                fault("raised " + traceback.format_exc().strip().splitlines()[-1])
                return wrong
            now_known, was_known = state["problems"], before.get("problems") or {}
            ordered = {action["problem"] for action in actions}
            history.append(
                f"{minute}: units={ {n: world.unit(n) for n in UNITS} } off={[n for n in UNITS if not world.enabled[n]]}"
                f" process={world.process} restarts={world.restarts} loop={ {n: r for n, r in world.loop.items() if r} }"
                f" health={world.health} link={world.link} unpaired={world.unpaired}{' (cannot start)' if world.stuck else ''}"
                f" healthy={world.healthy} feeds={world.feeds} silent={[p for p in PROBES if not getattr(world, p)]}"
                f" container={world.container}/{world.container_health()} api={world.api_ok}"
                f" key={'refused' if world.key_refused else 'ok'} routes={world.route_plugin}/{world.route_status}"
                f" plugin={world.plugin} gateway={world.gateway_ok}{' (host unknown)' if world.host_unknown else ''}"
                f" clock={world.clock} paused={world.paused}"
                f" -> problems={ {k: v.get('count') for k, v in sorted(now_known.items())} } actions={sorted(ordered)}"
                + (f" alerts={[text[:70] for text in alerts]}" if alerts else "")
            )

            in_sight = not world.paused and all(getattr(world, probe) for probe in PROBES)

            # A refused key stays on the watchdog's record until it has seen it taken again.
            if world.key_refused:
                doubt = True
            elif world.route_plugin and world.seen("api_key"):
                doubt = False

            # How many checks in a row each problem has truly been there, on the same process.
            for key in KEYS:
                same, count = row.get(key, (None, 0))
                there = world.trouble(key) is True
                row[key] = (world.identity(key), (count + 1 if same == world.identity(key) else 1) if there else 0)

            # What is there, and can be seen at every check, is counted by the watchdog too.
            for key in KEYS:
                hidden = doubt and key in BEHIND_THE_KEY
                counts = world.trouble(key) is True and world.seen(key) and not hidden
                lasting[key] = lasting.get(key, 0) + 1 if counts else 0

            # A daemon that crashes three times a minute, with nothing in the way of seeing it.
            for name in UNITS:
                crashing = (
                    in_sight
                    and world.hosted()
                    and world.enabled[name]
                    and world.units[name] == "active"
                    and not (name == "muse-gadget" and (world.unpaired or world.lost_word_lately(RESTART_WINDOW + 120)))
                    and world.crashed_lately(name, 60) >= CRASHES_TO_TELL
                    and world.by_hand[name] < world.now - 60
                    and fast_since.get(name, world.container_started) == world.container_started
                )
                fast[name] = fast.get(name, 0) + 1 if crashing else 0
                fast_since[name] = world.container_started

            silent = silent + 1 if world.systemd_silent() and not world.paused else 0

            for key in KEYS:
                rule = rule_for(key)
                due = key not in repaired or world.now - repaired[key] >= rule.get("cooldown", 0)
                waits = key == "api_down" and world.container_health() != "unhealthy"
                # A daemon is repaired for checks of one process, and told for checks of any.
                tries = min(lasting[key], row[key][1]) if key.startswith("daemon:") else lasting[key]
                if action_for(key) and tries >= rule["act"] and due and not waits and key not in ordered:
                    fault(f"{key} has been there and in sight for {tries} checks and was not repaired")

            for action in actions:
                key, kind, unit = action["problem"], action["kind"], action.get("unit", "")
                rule = rule_for(key)
                if world.paused:
                    fault(f"repaired {key} while paused")
                if world.trouble(key) is not True:
                    fault(f"ordered {kind} for {key}, which is not there")
                if row[key][1] < rule["act"]:
                    fault(f"ordered {kind} for {key} after {row[key][1]} checks in a row on this process, not {rule['act']}")
                if key in repaired and world.now - repaired[key] < rule.get("cooldown", 0):
                    fault(f"repaired {key} again {int((world.now - repaired[key]) // 60)} min after the last time")
                if kind == "restart_unit" and not world.enabled[unit]:
                    fault(f"restarted {unit}, which is disabled")
                if kind == "restart_unit" and not world.hosted():
                    fault(f"restarted {unit} while its container is down")
                if kind == "restart_unit" and unit == "muse-gadget" and world.unpaired and "pairing:muse-gadget" in was_known:
                    fault(f"restarted {unit} ({key}) though it has lost its pairing, which the watchdog has on record")
                crashing = now_known.get(f"crashing:{unit}") or {}
                if kind == "restart_unit" and crashing.get("count", 0) > (was_known.get(f"crashing:{unit}") or {}).get("count", 0):
                    fault(f"restarted {unit} ({key}) at the check that counted it as crashing")
                if kind == "restart_container" and world.container_health() != "unhealthy":
                    fault(f"restarted a container that is {world.container_health()}")
                repaired[key] = world.now
                gone_since_repair[key] = False

            # What was true at the check, before its repairs change it.
            there_at_check = {key: world.trouble(key) for key in KEYS}
            crashed_at_check = {name: world.crashed_lately(name, RESTART_WINDOW) for name in UNITS}
            calm_at_check = {name: not world.crashed_lately(name, RESTART_WATCHED) for name in UNITS}
            silent_at_check = world.systemd_silent()
            off_at_check = {name: not world.enabled[name] for name in UNITS}

            # What the repairs do. Most of the time they work.
            for action in actions:
                kind, works = action["kind"], world.random.random() < 0.7
                if kind == "restart_unit":
                    world.restarted(action["unit"], works)
                elif kind == "restart_container":
                    world.start_container()
                    world.set_api(works)
                    # The watchdog starts its counts against the daemons again, as they have.
                    for key in KEYS:
                        if key.startswith(("unit:", "daemon:")):
                            lasting[key] = 0
                elif kind == "enable_plugin" and works:
                    world.plugin = "ready"
                elif kind == "reload_plugin" and works:
                    world.gateway_ok = True

            for key in gone_since_repair:
                # Gone, or its daemon turned off meanwhile: either way it is not the same trouble
                # going on.
                unit = unit_of(key)
                if world.trouble(key) is False or (unit and not world.enabled[unit]):
                    gone_since_repair[key] = True

            # Nothing may leave the record unless it is over, or its daemon was turned off.
            for key in was_known:
                if key in now_known:
                    continue
                told.pop(key, None)
                unit = unit_of(key)
                if unit and off_at_check[unit]:
                    continue
                if key.startswith("crashing:"):
                    if not calm_at_check[unit]:
                        fault(f"dropped {key}, and it crashed within the last {RESTART_WATCHED // 60} min")
                elif key == "systemd_silent":
                    if silent_at_check:
                        fault(f"dropped {key}, and systemd still leaves a daemon's state unsaid")
                elif key not in KEYS:
                    fault(f"had {key} on record, which this host does not have")
                elif there_at_check[key] is not False:
                    fault(f"dropped {key}, which is not over (is it there: {there_at_check[key]})")

            for text in alerts:
                about = [key for key, entry in {**was_known, **now_known}.items() if entry.get("text") and entry["text"] in text]
                key = about[0] if about else "?"
                unit = unit_of(key)
                recovered = "Recovered" in text
                if world.paused:
                    fault(f"told while paused: {text[:90]}")
                if recovered and key in now_known:
                    fault(f"called {key} recovered and kept it: {text[:90]}")
                if unit and off_at_check[unit] and not recovered:
                    fault(f"told about {unit}, which is disabled: {text[:90]}")
                if key in told and not recovered:
                    # Told again only as the reminder its rule allows, a day or a week later.
                    remind = rule_for(key).get("remind", REMIND_AFTER)
                    if not ("(for " in text and 0 < remind <= world.now - told[key]):
                        fault(f"told {key} a second time: {text[:90]}")
                if key.startswith("crashing:"):
                    if recovered and not calm_at_check[unit]:
                        fault(f"called {key} recovered, and it crashed within the last {RESTART_WATCHED // 60} min: {text[:90]}")
                    if not recovered and crashed_at_check[unit] < (1 if key in told else CRASHES_TO_TELL):
                        fault(f"told {key} after {crashed_at_check[unit]} crashes in {RESTART_WINDOW // 60} min: {text[:110]}")
                elif key == "systemd_silent":
                    if recovered and silent_at_check:
                        fault(f"called {key} recovered, and it is not: {text[:90]}")
                    if not recovered and silent < RULES[key]["alert"]:
                        fault(f"told {key} after {silent} checks in a row without an answer: {text[:90]}")
                elif key not in KEYS:
                    fault(f"said something about {key}, which this host does not have: {text[:90]}")
                    continue
                elif recovered:
                    if there_at_check[key] is not False:
                        fault(f"called {key} recovered, and it is not: {text[:90]}")
                elif there_at_check[key] is False:
                    fault(f"told {key}, which is not there: {text[:110]}")
                if recovered:
                    continue
                told[key] = world.now
                if "It is back" in text and not gone_since_repair.get(key):
                    fault(f"said {key} is back, and it never left: {text[:90]}")
                if "did not help" in text and repaired.get(key, 0) < float((now_known.get(key) or {}).get("since") or 0):
                    fault(f"said a repair of {key} did not help, and none was made: {text[:90]}")

            for key in KEYS:
                if lasting[key] > rule_for(key)["alert"] and not (now_known.get(key) or {}).get("alertedAt"):
                    fault(f"{key} has been there and in sight for {lasting[key]} checks and was not told")
            for name in UNITS:
                if fast[name] >= 2 and not (now_known.get(f"crashing:{name}") or {}).get("alertedAt"):
                    fault(f"{name} has crashed again and again in sight for {fast[name]} checks and was not told")
            if silent > RULES["systemd_silent"]["alert"] and not (now_known.get("systemd_silent") or {}).get("alertedAt"):
                fault(f"systemd has left a daemon's state unsaid for {silent} checks and that was not told")
    return wrong


class Walks(unittest.TestCase):
    def test_whatever_happens_to_the_host_the_watchdog_keeps_its_rules(self):
        wrong: list[str] = []
        for seed in range(200):
            wrong += walk(seed, 240)
            if len(wrong) > 5:
                break
        self.assertEqual(wrong, [], "\n\n" + "\n\n".join(wrong[:5]))


if __name__ == "__main__":
    unittest.main()
