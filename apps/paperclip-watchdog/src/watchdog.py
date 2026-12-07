#!/usr/bin/env python3
"""Watches Paperclip on its host, repairs what a restart repairs, and tells Leon about the rest.

A systemd timer runs one check a minute. Each check reads the state of the Paperclip container,
its API, the Leon plugin and its Slack gateway, the host's own daemons, the disk, memory and clock,
and the agent's model provider. `evaluate` decides from that and from what earlier checks saw. It
has no side effects, so the rules are tested without a host.

Repairs are the ones that are safe to repeat: enable a plugin that is stopped, reload a plugin
whose gateway is broken, restart a daemon that is down, restart a container whose API has been
dead for ten minutes. A stopped container is reported and left alone, since someone stopped it.

Each check also reports to the outside monitor (worker.ts, a Cloudflare Worker), which tells Leon
when the reports stop: a host that is down cannot say so itself. backup.py, beside this file, sends
the daily offsite backup there; a check reports a backup that failed.

Standard library only: the host has Python and no project environment.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

DEFAULT_CONFIG: dict[str, Any] = {
    "container": "paperclip-microvm-snda-paperclip-1",
    "apiUrl": "http://127.0.0.1:3100",
    "pluginKey": "leonsilicon.leon",
    # Read from the plugin's env file when empty.
    "companyId": "",
    "agentId": "",
    "units": [
        "beeperd",
        "muse-gadget",
        "orca-device",
        "cronometer",
        "kvm-pilot",
        "paperclip-tunnel",
    ],
    "tokenFile": "/etc/paperclip-watchdog/token",
    "pauseFile": "/etc/paperclip-watchdog/paused",
    "stateFile": "/var/lib/paperclip-watchdog/state.json",
    # Where the outside monitor is and the token it asks for (PAPERCLIP_WATCHDOG_HEARTBEAT_URL and
    # _TOKEN), written by the deploy script. Without it the host reports to no one.
    "envFile": "/etc/paperclip-watchdog/env",
    # The plugin's env file on the host, for the Slack token. Found through Docker when empty.
    "pluginEnvFile": "",
    # Paperclip's volume (/paperclip in the container) on the host. Found through Docker when empty.
    "volume": "",
    # In that volume: the plugin's bundle, and what its installer last recorded about it.
    "pluginWorker": "custom-plugins/paperclip-plugin-leon/dist/worker.js",
    "pluginInstallRecord": "leon-plugin/plugin-installs/current.json",
    "slackChannel": "",
    # The bot that reports, then the one that reports when Slack refuses the first.
    "slackTokenNames": ["SLACK_BOT_TOKEN", "SLACK22MUSE_BOT_TOKEN"],
    "diskPercent": 90,
    "memoryAvailableMb": 150,
    # What backup.py last did.
    "backupResultFile": "/var/lib/paperclip-watchdog/backup.json",
    # In the volume: where Paperclip writes its own database dumps, one every three hours.
    "backupDumps": "instances/default/data/backups",
    # With no dump newer than this, Paperclip's own backups have stopped.
    "dumpMaxAgeHours": 13,
    # Its dumps together above this, it keeps them too long for the disk.
    "dumpsMaxMb": 8000,
    # Leon is told this many days before the server's Tailscale key expires.
    "tailscaleKeyDays": 21,
    # Leon is told when this much of the agent's allowance with its model provider is used, unless
    # the allowance resets within these hours: a short one comes back before anyone could act.
    "usagePercent": 80,
    "usageMinHours": 12,
    # A daemon can run and still do nothing, so each one that can say whether it works is asked.
    # The Beeper daemon's home in the container: `bin/beeperd status` there prints its health.
    "beeperdHome": "/paperclip/beeperd",
    # In the volume: what the Orca link writes about itself every few seconds.
    "orcaLinkStatus": "orca-device/state/link-status.json",
    # In the container: the address each of these daemons answers 200 on while it serves.
    "daemonHealthUrls": {
        "muse-gadget": "http://127.0.0.1:7899/health",
        "cronometer": "http://127.0.0.1:7901/healthz",
        "kvm-pilot": "http://127.0.0.1:7902/healthz",
    },
    # The unit whose log says whether the Muse link is registered.
    "museLinkUnit": "muse-gadget",
    # How long a daemon may go without working before that counts.
    "daemonStaleMinutes": 10,
}

MINUTE = 60

# How many checks in a row a problem must be seen before it is repaired or reported, and the
# least time between two repairs of it. Checks are a minute apart.
RULES: dict[str, dict[str, int]] = {
    "docker_down": {"alert": 2},
    "container_down": {"alert": 2},
    "api_down": {"alert": 3, "act": 10, "cooldown": 60 * MINUTE},
    "plugin_not_ready": {"alert": 4, "act": 2, "cooldown": 5 * MINUTE},
    "gateway_unhealthy": {"alert": 5, "act": 2, "cooldown": 10 * MINUTE},
    "gateway_unknown": {"alert": 10},
    "unit": {"alert": 4, "act": 2, "cooldown": 10 * MINUTE},
    # A daemon that runs without working is restarted once, and again only hours later: a restart
    # does not bring back a login that expired or a service that is down at the other end.
    "daemon": {"alert": 10, "act": 5, "cooldown": 6 * 60 * MINUTE},
    # A pairing the other side revoked comes back only when Leon pairs again: told at once, and
    # nothing is restarted for it.
    "pairing": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "disk": {"alert": 1},
    "memory": {"alert": 5},
    "clock": {"alert": 10},
    # The provider says when its limit resets, so once is enough.
    "provider_limit": {"alert": 1, "remind": 0},
    # The warning that comes before that limit is told once too.
    "usage_high": {"alert": 1, "remind": 0},
    "turn_failures": {"alert": 1},
    "api_key": {"alert": 3},
    "slack_auth": {"alert": 2},
    "outside_monitor": {"alert": 10},
    # An install swaps the files a minute or two before it records them.
    "plugin_files": {"alert": 5},
    "backup_failed": {"alert": 1},
    "backup_raw": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "dump_stale": {"alert": 5},
    "dumps_large": {"alert": 1},
    # A connection Leon leaves broken is his choice, so it is repeated weekly, not daily.
    "connection": {"alert": 30, "remind": 7 * 24 * 60 * MINUTE},
    "tailscale_key": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
}
REMIND_AFTER = 24 * 60 * MINUTE
# A connection in one of these states has nothing wrong that Paperclip knows of.
CONNECTION_FINE = {"ok", "unchecked"}
# While one of these lasts, the gateway has no Slack connection and cannot keep what is sent.
DEAF_PROBLEMS = {"docker_down", "container_down", "api_down", "plugin_not_ready", "slack_auth"}
PROVIDER_LIMIT_CODES = {"provider_quota", "provider_limit_wait"}


# --------------------------------------------------------------------------------------------
# Deciding
# --------------------------------------------------------------------------------------------


def find_problems(obs: dict[str, Any]) -> dict[str, str]:
    """What is wrong now: problem key -> one sentence for Leon."""
    problems: dict[str, str] = {}

    if obs.get("outsideMonitor") is False:
        problems["outside_monitor"] = (
            "The outside monitor does not take this server's reports"
            + (f" ({obs['outsideMonitorError']})" if obs.get("outsideMonitorError") else "")
            + ", so nothing would tell you if the server went down."
        )
    elif obs.get("outsideMonitorSlack"):
        problems["outside_monitor"] = (
            f"The outside monitor cannot send Slack messages ({obs['outsideMonitorSlack']}), "
            "so it could not tell you if the server went down."
        )
    elif obs.get("outsideMonitorChecking") is False:
        problems["outside_monitor"] = (
            "The outside monitor takes this server's reports but has stopped checking them, "
            "so it would not notice the server going down."
        )

    if obs.get("docker") is False:
        problems["docker_down"] = "Docker is not answering on the Paperclip host."
        return problems

    container = obs.get("container")
    if container != "running":
        problems["container_down"] = (
            f"The Paperclip container is {container or 'missing'}. "
            "I leave a stopped container alone; start it with `docker compose up -d`."
        )
    elif obs.get("api") is False:
        problems["api_down"] = "Paperclip's API is not answering inside its container."
    elif obs.get("apiKey") is False:
        problems["api_key"] = (
            "Paperclip refuses the watchdog's API key, so I can't check or repair the plugin."
        )
    else:
        plugin = obs.get("plugin")
        gateway = obs.get("gateway")
        if plugin != "ready":
            problems["plugin_not_ready"] = (
                f"The Leon plugin is {plugin or 'not answering'}, so Slack messages reach no agent."
            )
        elif not isinstance(gateway, dict):
            problems["gateway_unhealthy"] = "The Leon plugin's status route is not answering."
        else:
            reasons = [str(reason) for reason in gateway.get("problems") or []]
            if gateway.get("hostState") == "disposed" and not reasons:
                reasons.append("Paperclip no longer accepts messages from the plugin worker")
            if gateway.get("socketModeEnabled") and gateway.get("socketConnected") is False:
                if not any("Socket Mode" in reason for reason in reasons):
                    # The gateway reconnects by itself; this only counts when it lasts.
                    reasons.append("Slack Socket Mode is disconnected")
            if reasons:
                problems["gateway_unhealthy"] = "The Slack gateway is broken: " + "; ".join(reasons) + "."
            elif gateway.get("hostState") == "unknown":
                problems["gateway_unknown"] = (
                    "The Slack gateway cannot tell whether Paperclip accepts its messages."
                )
            failures = gateway.get("consecutiveFailures") or 0
            last = gateway.get("lastTurn") or {}
            if failures >= 3 and last.get("kind") != "provider_limit":
                problems["turn_failures"] = (
                    f"The last {failures} Slack turns failed ({last.get('kind') or 'unknown reason'})."
                )

    if obs.get("pluginFiles") is False:
        problems["plugin_files"] = (
            "The Leon plugin's files on the server are not the ones its installer put there, so "
            "someone changed them by hand, and the build that runs may lack the gateway's "
            "protections. Deploy it again with `_deploy-paperclip-plugin.sh`, or put the last "
            "installed build back with `--rollback`."
        )

    # A daemon without its pairing cannot be repaired by a restart, so it is reported as that alone.
    unpaired = set(obs.get("unpaired") or [])
    for name in sorted(unpaired):
        problems[f"pairing:{name}"] = (
            f"The host daemon `{name}` has lost its pairing with the Muse: the Muse refused its "
            "token, so the agent and the Muse cannot reach each other. A restart does not bring it "
            "back. Pair it again from a Mac (`apps/muse-gadget/README.md`, “Pair again”)."
        )

    for name, state in sorted((obs.get("units") or {}).items()):
        if state != "active" and name not in unpaired:
            problems[f"unit:{name}"] = f"The host daemon `{name}` is {state}."

    for name, why in sorted((obs.get("daemons") or {}).items()):
        if why and name not in unpaired and (obs.get("units") or {}).get(name, "active") == "active":
            problems[f"daemon:{name}"] = f"The host daemon `{name}` runs but does not work: {why}."

    disk = obs.get("diskPercent")
    if isinstance(disk, (int, float)) and disk >= obs.get("diskLimit", 90):
        problems["disk"] = f"The Paperclip host's disk is {disk:.0f}% full."
    memory = obs.get("memoryAvailableMb")
    if isinstance(memory, (int, float)) and memory < obs.get("memoryLimit", 150):
        problems["memory"] = f"The Paperclip host has only {memory:.0f} MB of memory available."
    if obs.get("clockSynced") is False:
        problems["clock"] = "The Paperclip host's clock is not synchronised."

    backup = obs.get("backup")
    if isinstance(backup, dict) and backup.get("ok") is False:
        problems["backup_failed"] = (
            "The last offsite backup of Paperclip failed: "
            + str(backup.get("error") or "no reason is on record.")
            + " `journalctl -u paperclip-backup -n 30` on the server says more."
        )
    raw = backup.get("raw") if isinstance(backup, dict) and backup.get("ok") else None
    if isinstance(raw, list) and raw:
        problems["backup_raw"] = (
            "The last offsite backup could not take a snapshot of "
            + ", ".join(f"`{name}`" for name in raw[:5])
            + (f" and {len(raw) - 5} more" if len(raw) > 5 else "")
            + f", so {'it was' if len(raw) == 1 else 'they were'} copied while in use and may not "
            "restore whole. `journalctl -u paperclip-backup -n 30` on the server says more."
        )
    dump_age = obs.get("dumpAgeHours")
    if isinstance(dump_age, (int, float)) and dump_age >= obs.get("dumpAgeLimit", 13):
        problems["dump_stale"] = (
            f"Paperclip has not written a database backup for {dump_age:.0f} hours, though it "
            "writes one every few hours. The offsite backup keeps sending the last one it wrote."
        )
    dumps = obs.get("dumpsMb")
    if isinstance(dumps, (int, float)) and dumps >= obs.get("dumpsLimit", 8000):
        problems["dumps_large"] = (
            f"Paperclip's own database backups take {dumps / 1024:.1f} GB of the server's disk "
            "and grow with the database. Shorten how long it keeps them: Instance settings, "
            "Backup retention."
        )

    for name, why in sorted((obs.get("connections") or {}).items()):
        problems[f"connection:{name}"] = (
            f"Paperclip's connection “{name}” is broken ({why}), so the agent's tools that go "
            "through it fail. Reconnect it in Paperclip under Connections, or disable it there "
            "if it is no longer used."
        )

    key_days = obs.get("tailscaleKeyDays")
    if isinstance(key_days, (int, float)) and key_days < obs.get("tailscaleKeyLimit", 21):
        when = "has expired" if key_days <= 0 else f"expires in {max(1, round(key_days))} days"
        problems["tailscale_key"] = (
            f"The Paperclip server's Tailscale key {when}. After that its Tailscale address "
            "stops answering. Disable key expiry for the machine in the Tailscale admin console, "
            "or run `tailscale up --force-reauth` on the server."
        )

    if obs.get("slackAuth") is False:
        problems["slack_auth"] = (
            "Slack refuses the Paperclip bot's token"
            + (f" ({obs['slackAuthError']})" if obs.get("slackAuthError") else "")
            + ", so the agent can neither hear nor answer in Slack."
        )

    limit = provider_limit(obs.get("runs"))
    # Under the limit itself, the warning that it is coming has nothing left to say.
    nearly = usage_nearly_gone(obs) if limit is None else None
    if nearly is not None:
        who = f" ({nearly['account']})" if nearly.get("account") else ""
        problems["usage_high"] = (
            f"The agent has used {nearly['usedPercent']:.0f}% of its allowance with its model "
            f"provider{who}, which resets {slack_time(nearly['resetsAt'])}. At 100% the provider "
            "refuses new work and the agent answers nothing until then. Add credits or another "
            "provider, or have it do less until the reset."
        )
    if limit is not None:
        problems["provider_limit"] = (
            "The agent's model provider refuses new work: its usage limit was reached."
            + (f" The provider said: “{limit}”" if limit else "")
            + " Paperclip retries what arrives meanwhile for a few hours, then gives up on it;"
            + " resend those messages once the limit resets or you add credits or another provider."
        )
    return problems


def iso_time(value: Any) -> float | None:
    """A time such as 2026-12-07T21:05:29.326Z as seconds since 1970, or None."""
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def minutes_since(value: Any, now: float) -> float | None:
    at = iso_time(value)
    return None if at is None else (now - at) / 60


def beeperd_trouble(status: Any, now: float, stale: float) -> str | None:
    """Why the Beeper daemon is not doing its work, from `beeperd status`, else None.

    A feed is judged by `running` and `failed` alone. It looks only when the journal changes or a
    retry comes due (`apps/beeperd/internal/feeds/feed.go`), so the age of its last look says
    nothing: in a quiet hour it is an hour old. The issue publisher asks every 10 seconds, so how
    long ago it last worked does say something."""
    if not isinstance(status, dict):
        return "its status command does not answer"
    if status.get("healthy") is not True:
        sync = status.get("sync") if isinstance(status.get("sync"), dict) else {}
        ago = minutes_since(sync.get("last_ok_at"), now)
        last = "has not worked since it started" if ago is None else f"last worked {ago:.0f} min ago"
        error = str(sync.get("last_error") or status.get("state_error") or "").strip()
        return (
            f"its sync with Beeper {last} (state: {status.get('state') or 'unknown'}"
            + (f"; {error[:160]}" if error else "")
            + "), so no message reaches the feeds, the Grok relay or the agent's inbox"
        )
    broken: list[str] = []
    extensions = status.get("extensions")
    for name, extension in sorted(extensions.items() if isinstance(extensions, dict) else []):
        if not isinstance(extension, dict) or extension.get("reason") == "no settings file":
            continue
        worked = minutes_since(extension.get("lastSuccess"), now)
        if extension.get("running") is False:
            broken.append(f"{name} has stopped")
        elif extension.get("failed") is True:
            broken.append(f"{name} has failed")
        elif worked is not None and worked >= stale:
            failure = str(extension.get("failure") or "").strip()
            broken.append(
                f"{name} last worked {worked:.0f} min ago" + (f" ({failure[:120]})" if failure else "")
            )
    if broken:
        return "of its services, " + ", ".join(broken[:6]) + (
            f" and {len(broken) - 6} more" if len(broken) > 6 else ""
        )
    return None


def orca_trouble(status: Any, now: float, stale: float) -> str | None:
    """Why the Orca link is not doing its work, from the status it writes, else None."""
    if not isinstance(status, dict):
        return None
    written = minutes_since(status.get("updatedAt"), now)
    if written is not None and written >= stale:
        return f"it last wrote its status {written:.0f} min ago, so it hangs"
    tailscale = status.get("tailscale") if isinstance(status.get("tailscale"), dict) else {}
    state = tailscale.get("backendState")
    if state != "Running" or tailscale.get("error"):
        error = str(tailscale.get("error") or "").strip()
        return (
            f"its Tailscale is {state or 'not running'}"
            + (f" ({error[:160]})" if error else "")
            + ", so the agent cannot reach Orca on the Macs"
        )
    return None


# What the Muse daemon logs when the Muse no longer accepts its pairing, or it has none saved.
MUSE_UNPAIRED = (
    "pairing revoked",
    "pairing removed",
    "not paired; run",
    "needs a saved Muse pairing",
)
MUSE_REGISTERED = "registered with the Muse"


def muse_log_lines(lines: list[str]) -> list[tuple[float, str]]:
    """The daemon's log (`journalctl -o short-unix`) as (time, text), oldest first."""
    read: list[tuple[float, str]] = []
    for line in lines:
        stamp, _, text = line.partition(" ")
        try:
            read.append((float(stamp), text))
        except ValueError:
            continue
    return read


def muse_unpaired(lines: list[str]) -> bool:
    """Whether the Muse daemon has lost its pairing: it said so, and has not registered since."""
    unpaired = False
    for _, text in muse_log_lines(lines):
        if MUSE_REGISTERED in text:
            unpaired = False
        elif any(mark in text for mark in MUSE_UNPAIRED):
            unpaired = True
    return unpaired


def muse_link_trouble(lines: list[str], now: float, stale: float) -> str | None:
    """Why the Muse link is down, from the daemon's log (`journalctl -o short-unix`), else None.

    The link is reset every two hours or so and registers again within seconds. It counts when no
    registration has followed the end of a session, or the daemon's start, for a while.
    """
    down_since: float | None = None
    failed = ""
    for at, text in muse_log_lines(lines):
        if MUSE_REGISTERED in text:
            down_since, failed = None, ""
            continue
        if "session failed" in text:
            failed = text.split("session failed:", 1)[-1].strip()
        if down_since is None and (
            "session ended" in text or "session failed" in text or "Started server process" in text
        ):
            down_since = at
    if down_since is None or now - down_since < stale * 60:
        return None
    why = f"its link to the Muse has been down for {(now - down_since) / 60:.0f} min"
    if failed:
        why += f" (last try: {failed[:120]})"
    # The Muse answers 401 once it no longer takes the saved tokens, and no restart mends that.
    if "401" in failed:
        why += (
            "; the Muse no longer takes its saved tokens, so pair it again from a Mac"
            " (`apps/muse-gadget/README.md`, “Pair again”)"
        )
    return why


def usage_nearly_gone(obs: dict[str, Any]) -> dict[str, Any] | None:
    """The most used allowance that is nearly gone and does not come back soon, else None."""
    worst: dict[str, Any] | None = None
    for window in obs.get("usage") or []:
        if not isinstance(window, dict):
            continue
        used, hours = window.get("usedPercent"), window.get("hoursToReset")
        if not isinstance(used, (int, float)) or not isinstance(hours, (int, float)):
            continue
        if used < obs.get("usageLimit", 80) or hours < obs.get("usageMinHours", 12):
            continue
        if worst is None or used > worst["usedPercent"]:
            worst = window
    return worst


def usage_windows(body: Any) -> list[dict[str, Any]] | None:
    """Paperclip's answer about the allowances with model providers, as the ones that say how much
    is used and when they reset. None when it is no such answer."""
    if not isinstance(body, list):
        return None
    windows: list[dict[str, Any]] = []
    for account in body:
        if not isinstance(account, dict):
            continue
        for window in account.get("windows") or []:
            if not isinstance(window, dict):
                continue
            used = window.get("usedPercent")
            if isinstance(used, bool) or not isinstance(used, (int, float)):
                continue
            try:
                resets = datetime.fromisoformat(str(window.get("resetsAt")).replace("Z", "+00:00"))
            except ValueError:
                continue
            windows.append(
                {
                    "account": str(account.get("accountLabel") or account.get("provider") or "")[:60],
                    "label": str(window.get("label") or "")[:40],
                    "usedPercent": float(used),
                    "resetsAt": resets.timestamp(),
                }
            )
    return windows


def slack_time(at: float) -> str:
    """A time as Slack shows it in the reader's own time zone, with UTC for where it does not."""
    fallback = time.strftime("%b %d at %H:%M UTC", time.gmtime(at))
    return f"<!date^{int(at)}^{{date_short_pretty}} at {{time}}|{fallback}>"


def provider_limit(runs: Any) -> str | None:
    """The provider's message when the agent's newest finished run hit a usage limit, else None.

    An empty string means the limit is in force but the provider's own words are not on record.
    """
    if not isinstance(runs, list):
        return None
    hint = ""
    limited = False
    for run in runs:  # newest first
        if not isinstance(run, dict):
            continue
        status = run.get("status")
        if status == "succeeded":
            break
        if run.get("errorCode") in PROVIDER_LIMIT_CODES:
            limited = True
            error = str(run.get("error") or "")
            if run.get("errorCode") == "provider_quota" and error and not hint:
                lines = [line.strip() for line in error.splitlines() if line.strip()]
                own = [line for line in lines if not line.startswith("ACP agent reported")]
                hint = " ".join(own or lines)[:300]
        elif status in ("failed", "cancelled", "timed_out"):
            # Another kind of failure came after the limit, so the limit is not what stops it now.
            if not limited:
                break
    return hint if limited else None


def observed(key: str, obs: dict[str, Any]) -> bool:
    """Whether this check could have seen the problem.

    A problem the check could not look for is neither there nor over: while Paperclip restarts,
    nothing says whether the provider's limit still holds. Calling it recovered then, and new a
    minute later, sent Leon both messages on 2026-12-07.
    """
    if key == "outside_monitor":
        return "outsideMonitor" in obs
    if key == "container_down":
        return obs.get("docker") is True
    if key == "api_down":
        return "api" in obs
    if key == "api_key":
        return obs.get("api") is True
    if key == "plugin_not_ready":
        return obs.get("api") is True and obs.get("apiKey") is not False
    if key in ("gateway_unhealthy", "gateway_unknown"):
        return obs.get("api") is True and obs.get("plugin") == "ready"
    if key == "turn_failures":
        return isinstance(obs.get("gateway"), dict)
    if key == "provider_limit":
        return isinstance(obs.get("runs"), list)
    if key == "usage_high":
        # It gives way to the limit when that is reached, and is not over then.
        return isinstance(obs.get("usage"), list) and provider_limit(obs.get("runs")) is None
    if key.startswith("connection:"):
        return isinstance(obs.get("connections"), dict)
    if key.startswith("daemon:"):
        return key.split(":", 1)[1] in (obs.get("daemons") or {})
    if key.startswith("pairing:"):
        return isinstance(obs.get("unpaired"), list)
    if key in ("backup_failed", "backup_raw"):
        return isinstance(obs.get("backup"), dict)
    fact = {
        "plugin_files": "pluginFiles",
        "memory": "memoryAvailableMb",
        "clock": "clockSynced",
        "dump_stale": "dumpAgeHours",
        "dumps_large": "dumpsMb",
        "tailscale_key": "tailscaleKeyDays",
        "slack_auth": "slackAuth",
    }.get(key)
    return fact is None or fact in obs


def rule_for(key: str) -> dict[str, int]:
    for family in ("unit", "connection", "daemon", "pairing"):
        if key.startswith(family + ":"):
            return RULES[family]
    return RULES[key]


def notices(obs: dict[str, Any], state: dict[str, Any]) -> tuple[list[str], dict[str, Any]]:
    """Changes that are not problems, each told once: (messages, what to remember as seen).

    A restart shorter than six minutes is told by nobody else, and a new image is the first
    suspect when the plugin misbehaves after it.
    """
    seen = dict(state.get("seen") or {})
    messages: list[str] = []
    boot = obs.get("bootId")
    if boot:
        if seen.get("bootId") and seen["bootId"] != boot:
            minutes = obs.get("uptimeMinutes")
            ago = f" {round(minutes)} min ago" if isinstance(minutes, (int, float)) else ""
            messages.append(
                f":information_source: The Paperclip server restarted{ago}. I check the "
                "container, the plugin and the daemons as usual and report what did not come back."
            )
        seen["bootId"] = boot
    image = obs.get("imageId")
    if image:
        if seen.get("imageId") and seen["imageId"] != image:
            messages.append(
                ":information_source: The Paperclip container now runs another image "
                f"(`{str(seen['imageId'])[7:19]}` before, `{str(image)[7:19]}` now), so Paperclip "
                "was updated. If the Leon plugin misbehaves from here on, suspect the update first."
            )
        seen["imageId"] = image
    return ([] if obs.get("paused") else messages), seen


def action_for(key: str) -> dict[str, str] | None:
    if key == "api_down":
        return {"kind": "restart_container"}
    if key == "plugin_not_ready":
        return {"kind": "enable_plugin"}
    if key == "gateway_unhealthy":
        return {"kind": "reload_plugin"}
    if key.startswith(("unit:", "daemon:")):
        return {"kind": "restart_unit", "unit": key.split(":", 1)[1]}
    return None


ACTION_TEXT = {
    "restart_container": "restarted the Paperclip container",
    "enable_plugin": "enabled the plugin",
    "reload_plugin": "reloaded the plugin",
    "restart_unit": "restarted it",
}


def evaluate(
    obs: dict[str, Any], state: dict[str, Any], now: float
) -> tuple[list[dict[str, str]], list[str], dict[str, Any]]:
    """Returns (repairs to make, messages for Leon, the state to keep)."""
    known: dict[str, Any] = dict(state.get("problems") or {})
    actions: list[dict[str, str]] = []
    alerts: list[str] = []

    if obs.get("paused"):
        # Someone is working on the host. Keep what is known, do nothing.
        return [], [], {**state, "problems": known, "checkedAt": now}

    current = find_problems(obs)
    problems: dict[str, Any] = {}

    for key, text in current.items():
        entry = dict(known.get(key) or {"since": now, "count": 0})
        entry["count"] = int(entry.get("count", 0)) + 1
        entry["text"] = text
        rule = rule_for(key)

        action = action_for(key)
        if action and entry["count"] >= rule.get("act", 10**9):
            # A container still starting is not restarted: Paperclip takes minutes to come up.
            starting = key == "api_down" and obs.get("containerHealth") != "unhealthy"
            last = float(entry.get("actedAt") or 0)
            if not starting and now - last >= rule.get("cooldown", 0):
                actions.append({**action, "problem": key})
                entry["actedAt"] = now
                entry["acted"] = action["kind"]

        alerted = float(entry.get("alertedAt") or 0)
        remind = rule.get("remind", REMIND_AFTER)
        again = bool(alerted) and remind > 0 and now - alerted >= remind
        if entry["count"] >= rule["alert"] and (not alerted or again):
            did = ACTION_TEXT.get(str(entry.get("acted") or ""))
            minutes = int((now - float(entry["since"])) // 60)
            lasting = f" (for {minutes} min)" if alerted else ""
            tried = f" I {did}, and it did not help." if did and not alerted else ""
            alerts.append(f":warning: {text}{lasting}{tried}")
            entry["alertedAt"] = now
        problems[key] = entry

    for key, entry in known.items():
        if key in current:
            continue
        if not observed(key, obs):
            # Kept as it was, until a check can look again.
            problems[key] = entry
            continue
        if entry.get("alertedAt"):
            minutes = max(1, int((now - float(entry.get("since") or now)) // 60))
            did = ACTION_TEXT.get(str(entry.get("acted") or ""))
            how = f" after I {did}" if did else ""
            # Slack gives up on an event it could not deliver after about five minutes. The gateway
            # reads the conversations' history when it reconnects (slack-catch-up.ts).
            lost = (
                " The agent reads back the Slack messages sent meanwhile: it answers those less "
                "than two hours old and lists the older ones for you."
                if key in DEAF_PROBLEMS and minutes > 5
                else ""
            )
            alerts.append(
                f":white_check_mark: Recovered{how}, {minutes} min after it started: {entry.get('text', key)}{lost}"
            )

    return actions, alerts, {**state, "problems": problems, "checkedAt": now}


# --------------------------------------------------------------------------------------------
# Observing and acting
# --------------------------------------------------------------------------------------------


def run(cmd: list[str], timeout: int = 30, env: dict[str, str] | None = None) -> tuple[int, str]:
    try:
        done = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env={**os.environ, **(env or {})},
            check=False,
        )
        return done.returncode, done.stdout.strip()
    except (subprocess.TimeoutExpired, OSError) as err:
        return 255, str(err)


def read_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return values
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key] = value
    return values


class Host:
    """The Paperclip host as the watchdog reaches it: Docker, systemd and the API in the container."""

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.container = str(config["container"])
        # The daemons that have lost their pairing, as `daemons` last found them. None: not read.
        self.unpaired: list[str] | None = None
        self.token = ""
        try:
            self.token = Path(config["tokenFile"]).read_text(encoding="utf-8").strip()
        except OSError:
            pass
        self._plugin_env: dict[str, str] | None = None
        self._volume: str | None = None

    def volume(self) -> str:
        """Paperclip's volume (/paperclip in the container) as a directory on the host, or ""."""
        if self._volume is None:
            self._volume = str(self.config.get("volume") or "")
            if not self._volume:
                code, out = run(
                    [
                        "docker",
                        "inspect",
                        "--format",
                        '{{range .Mounts}}{{if eq .Destination "/paperclip"}}{{.Source}}{{end}}{{end}}',
                        self.container,
                    ]
                )
                if code == 0 and out:
                    self._volume = out
        return self._volume

    def plugin_env(self) -> dict[str, str]:
        if self._plugin_env is None:
            path = str(self.config.get("pluginEnvFile") or "")
            if not path and self.volume():
                path = os.path.join(self.volume(), "leon-plugin", "env")
            self._plugin_env = read_env_file(path) if path else {}
        return self._plugin_env

    def plugin_files(self) -> bool | None:
        """Whether the plugin's bundle is the one its installer last put there. None when unknown.

        A bundle copied in by hand is what stopped the gateway on 2026-12-07. The gateway now
        recovers from the copy itself, so only this tells that a build nobody installed is running.
        """
        root = self.volume()
        if not root:
            return None
        try:
            record = json.loads(
                Path(root, str(self.config["pluginInstallRecord"])).read_text(encoding="utf-8")
            )
            worker = Path(root, str(self.config["pluginWorker"])).read_bytes()
        except (OSError, ValueError):
            return None
        expected = record.get("workerSha256") if isinstance(record, dict) else None
        if not isinstance(expected, str) or not expected:
            return None
        return hashlib.sha256(worker).hexdigest() == expected

    def dumps(self) -> dict[str, float]:
        """Paperclip's own database dumps: the age of the newest in hours, and their size in MB."""
        root = self.volume()
        if not root:
            return {}
        newest = 0.0
        size = 0
        try:
            with os.scandir(os.path.join(root, str(self.config["backupDumps"]))) as entries:
                for entry in entries:
                    if not entry.name.endswith(".sql.gz"):
                        continue
                    info = entry.stat()
                    newest = max(newest, info.st_mtime)
                    size += info.st_size
        except OSError:
            return {}
        if not newest:
            return {}
        return {"dumpAgeHours": (time.time() - newest) / 3600, "dumpsMb": size / 1024 / 1024}

    def connections(self) -> dict[str, str] | None:
        """Paperclip's connections that are in use and broken: name -> why. None when not known."""
        company = urllib.parse.quote(self.setting("companyId", "LEON_PAPERCLIP_COMPANY_ID"))
        if not company:
            return None
        code, body = self.api("GET", f"/api/companies/{company}/tools/connections")
        found = body.get("connections") if isinstance(body, dict) else body
        if code != 200 or not isinstance(found, list):
            return None
        broken: dict[str, str] = {}
        for connection in found:
            if not isinstance(connection, dict):
                continue
            if connection.get("status") != "active" or connection.get("enabled") is not True:
                continue
            health = str(connection.get("healthStatus") or "unchecked")
            if health in CONNECTION_FINE:
                continue
            why = str(connection.get("healthMessage") or health).strip().rstrip(".")
            broken[str(connection.get("name") or connection.get("id"))[:60]] = why[:160]
        return broken

    def daemons(self, units: dict[str, str]) -> dict[str, str | None]:
        """What the running daemons say about their own work: name -> what is wrong, or None when it
        works. A daemon that is not running, or that could not be asked, is left out."""
        config = self.config
        now = time.time()
        stale = float(config["daemonStaleMinutes"])
        running = {name for name, state in units.items() if state == "active"}
        asked: dict[str, str | None] = {}

        home = str(config.get("beeperdHome") or "")
        if home and "beeperd" in running:
            code, out = run(
                ["docker", "exec", "-u", "node", "-e", f"BEEPERD_HOME={home}"]
                + ["-e", "HERMES_HOME=/paperclip", self.container, f"{home}/bin/beeperd", "status"],
                timeout=20,
            )
            try:
                status: Any = json.loads(out) if code == 0 else None
            except ValueError:
                status = None
            asked["beeperd"] = beeperd_trouble(status, now, stale)

        path = str(config.get("orcaLinkStatus") or "")
        if path and "orca-device" in running and self.volume():
            status = load_json(os.path.join(self.volume(), path))
            if status:
                asked["orca-device"] = orca_trouble(status, now, stale)

        urls = {
            name: str(url)
            for name, url in (config.get("daemonHealthUrls") or {}).items()
            if name in running and url
        }
        if urls:
            script = 'for u in "$@"; do curl -s -o /dev/null -m 5 -w "%{http_code}\\n" "$u" || true; done'
            code, out = run(
                ["docker", "exec", self.container, "sh", "-c", script, "sh", *urls.values()],
                timeout=10 + 6 * len(urls),
            )
            answers = out.split()
            if code == 0 and len(answers) == len(urls):
                for name, answer in zip(urls, answers):
                    asked[name] = (
                        None
                        if answer == "200"
                        else "its health address "
                        + ("does not answer" if answer == "000" else f"answers HTTP {answer}")
                    )

        # The Muse daemon's log is read whatever its state: without its pairing it may not even start.
        unit = str(config.get("museLinkUnit") or "")
        self.unpaired = None
        if unit in units:
            code, out = run(
                ["journalctl", "-u", unit, "--since", "-4h", "-o", "short-unix", "--no-pager", "-q"],
                timeout=20,
            )
            if code == 0:
                lines = out.splitlines()
                self.unpaired = [unit] if muse_unpaired(lines) else []
                if unit in running and not asked.get(unit) and not self.unpaired:
                    asked[unit] = muse_link_trouble(lines, now, stale)
        return asked

    def usage(self) -> list[dict[str, Any]] | None:
        """How much of each allowance with a model provider is used. None when not known."""
        company = urllib.parse.quote(self.setting("companyId", "LEON_PAPERCLIP_COMPANY_ID"))
        if not company:
            return None
        code, body = self.api("GET", f"/api/companies/{company}/costs/quota-windows", timeout=45)
        return usage_windows(body) if code == 200 else None

    def tailscale_key_days(self) -> float | None:
        """Days until the host's Tailscale key expires. None when it has no expiry or no Tailscale."""
        code, out = run(["tailscale", "status", "--json"], timeout=15)
        if code != 0:
            return None
        try:
            expiry = (json.loads(out).get("Self") or {}).get("KeyExpiry")
            if not expiry:
                return None
            at = time.mktime(time.strptime(str(expiry)[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
        except (ValueError, AttributeError):
            return None
        return (at - time.time()) / 86400

    def setting(self, name: str, env_name: str) -> str:
        return str(self.config.get(name) or self.plugin_env().get(env_name) or "")

    def api(self, method: str, path: str, timeout: int = 20) -> tuple[int, Any]:
        """Calls Paperclip's API from inside its container. Returns (HTTP status, parsed body)."""
        script = (
            'curl -sS -m "$W" -o /dev/stdout -w "\\n%{http_code}" -X "$M" '
            '-H "Authorization: Bearer $T" -H "Content-Type: application/json" '
            '${B:+-d "$B"} "$U"'
        )
        code, out = run(
            ["docker", "exec", "-e", "T", "-e", "M", "-e", "U", "-e", "B", "-e", "W"]
            + [self.container, "sh", "-c", script],
            timeout=timeout + 10,
            env={
                "T": self.token,
                "M": method,
                "U": f"{self.config['apiUrl']}{path}",
                "B": "" if method == "GET" else "{}",
                "W": str(timeout),
            },
        )
        if code != 0:
            return 0, None
        body, _, status = out.rpartition("\n")
        try:
            parsed: Any = json.loads(body) if body else None
        except ValueError:
            parsed = None
        return (int(status) if status.isdigit() else 0), parsed

    def observe(self) -> dict[str, Any]:
        config = self.config
        obs: dict[str, Any] = {
            "paused": os.path.exists(config["pauseFile"]),
            "diskLimit": config["diskPercent"],
            "memoryLimit": config["memoryAvailableMb"],
        }

        usage = shutil.disk_usage("/")
        obs["diskPercent"] = 100 * usage.used / usage.total
        try:
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if line.startswith("MemAvailable:"):
                    obs["memoryAvailableMb"] = int(line.split()[1]) / 1024
        except (OSError, ValueError):
            pass
        code, out = run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"], timeout=10)
        if code == 0 and out in ("yes", "no"):
            obs["clockSynced"] = out == "yes"

        try:
            obs["bootId"] = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip()
            obs["uptimeMinutes"] = float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0]) / 60
        except (OSError, ValueError, IndexError):
            pass

        files = self.plugin_files()
        if files is not None:
            obs["pluginFiles"] = files

        backup = load_json(str(config["backupResultFile"]))
        if backup:
            obs["backup"] = {
                "ok": backup.get("ok"),
                "error": backup.get("error"),
                "at": backup.get("at"),
                "raw": backup.get("rawSqlite"),
            }
        obs["dumpAgeLimit"] = config["dumpMaxAgeHours"]
        obs["dumpsLimit"] = config["dumpsMaxMb"]
        obs.update(self.dumps())

        units: dict[str, str] = {}
        for unit in config["units"]:
            _, state = run(["systemctl", "is-active", unit], timeout=10)
            units[unit] = state.splitlines()[0] if state else "unknown"
        obs["units"] = units

        code, out = run(
            [
                "docker",
                "inspect",
                "--format",
                "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.Image}}",
                self.container,
            ]
        )
        if code != 0:
            docker_code, _ = run(["docker", "version", "--format", "{{.Server.Version}}"])
            obs["docker"] = docker_code == 0
            obs["container"] = "missing" if docker_code == 0 else None
            return obs
        obs["docker"] = True
        status, health, image = (out.split(" ") + ["", ""])[:3]
        obs["container"] = status
        obs["containerHealth"] = health
        if image:
            obs["imageId"] = image
        if status != "running":
            return obs
        obs["daemons"] = self.daemons(units)
        if self.unpaired is not None:
            obs["unpaired"] = self.unpaired

        code, body = self.api("GET", "/api/health", timeout=8)
        obs["api"] = code == 200 and isinstance(body, dict) and body.get("status") == "ok"
        if not obs["api"]:
            return obs

        key = urllib.parse.quote(str(config["pluginKey"]))
        company = urllib.parse.quote(self.setting("companyId", "LEON_PAPERCLIP_COMPANY_ID"))
        agent = urllib.parse.quote(self.setting("agentId", "LEON_PAPERCLIP_AGENT_ID"))

        code, body = self.api("GET", f"/api/plugins/{key}")
        if code in (401, 403):
            obs["apiKey"] = False
            return obs
        obs["plugin"] = body.get("status") if code == 200 and isinstance(body, dict) else None
        if obs["plugin"] == "ready":
            code, body = self.api(
                "GET", f"/api/plugins/{key}/api/status?companyId={company}&brief=1"
            )
            gateway = body.get("gateway") if code == 200 and isinstance(body, dict) else None
            obs["gateway"] = gateway if isinstance(gateway, dict) else None

        if company and agent:
            code, body = self.api(
                "GET", f"/api/companies/{company}/heartbeat-runs?agentId={agent}&limit=20"
            )
            if code == 200 and isinstance(body, list):
                obs["runs"] = [
                    {
                        "status": run_.get("status"),
                        "errorCode": run_.get("errorCode"),
                        "error": run_.get("error"),
                    }
                    for run_ in body
                    if isinstance(run_, dict)
                ]
        return obs

    def act(self, action: dict[str, str]) -> str:
        kind = action["kind"]
        key = urllib.parse.quote(str(self.config["pluginKey"]))
        if kind == "enable_plugin":
            code, _ = self.api("POST", f"/api/plugins/{key}/enable", timeout=60)
            return f"enable plugin -> HTTP {code}"
        if kind == "reload_plugin":
            first, _ = self.api("POST", f"/api/plugins/{key}/disable", timeout=60)
            # Paperclip's file watcher must settle while the plugin is disabled.
            time.sleep(3)
            second = 0
            for _ in range(5):
                second, _ = self.api("POST", f"/api/plugins/{key}/enable", timeout=60)
                if second == 200:
                    break
                time.sleep(3)
            return f"reload plugin -> disable HTTP {first}, enable HTTP {second}"
        if kind == "restart_unit":
            code, out = run(["systemctl", "restart", action["unit"]], timeout=90)
            return f"restart {action['unit']} -> {code} {out}"
        if kind == "restart_container":
            code, out = run(["docker", "restart", "-t", "60", self.container], timeout=180)
            return f"restart container -> {code} {out}"
        return f"unknown action {kind}"

    def slack(self, token: str, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"https://slack.com/api/{method}",
            data=json.dumps(payload).encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json; charset=utf-8",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                body = json.load(response)
                return body if isinstance(body, dict) else {}
        except (urllib.error.URLError, OSError, ValueError) as err:
            return {"ok": False, "error": f"unreachable: {err}", "unreachable": True}

    def slack_auth(self) -> tuple[bool | None, str]:
        """Whether Slack accepts the Paperclip bot's token. None when Slack could not be asked."""
        names = self.config["slackTokenNames"]
        token = self.plugin_env().get(names[0], "") if names else ""
        if not token:
            return None, ""
        body = self.slack(token, "auth.test", {})
        if body.get("unreachable"):
            return None, ""
        return bool(body.get("ok")), str(body.get("error") or "")

    def heartbeat(self, report: dict[str, Any]) -> dict[str, Any] | None:
        """Reports to the outside monitor. None when this host has no monitor to report to.

        Returns {"ok": whether it took the report, "error": why not, "slack": why it cannot write
        to Leon, when it cannot, "checking": whether it still runs its own checks}.
        """
        env = read_env_file(str(self.config.get("envFile") or ""))
        url = env.get("PAPERCLIP_WATCHDOG_HEARTBEAT_URL", "")
        token = env.get("PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN", "")
        if not url or not token:
            return None
        request = urllib.request.Request(
            url,
            data=json.dumps(report).encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "paperclip-watchdog/1.0",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                body = json.load(response)
        except urllib.error.HTTPError as err:
            return {"ok": False, "error": f"HTTP {err.code}", "slack": "", "checking": True}
        except (urllib.error.URLError, OSError, ValueError) as err:
            reason = str(getattr(err, "reason", "") or err)
            return {
                "ok": False,
                "error": f"unreachable: {reason}"[:120],
                "slack": "",
                "checking": True,
            }
        if not isinstance(body, dict) or not body.get("ok"):
            return {"ok": False, "error": "unexpected answer", "slack": "", "checking": True}
        slack = str(body.get("slack") or "ok")
        return {
            "ok": True,
            "error": "",
            "slack": "" if slack == "ok" else slack[:120],
            "checking": body.get("checking") is not False,
        }

    def notify(self, text: str) -> bool:
        channel = self.setting("slackChannel", "AUTODEPLOY_SLACK_CHANNEL")
        if not channel:
            return False
        for name in self.config["slackTokenNames"]:
            token = self.plugin_env().get(name, "")
            if not token:
                continue
            body = self.slack(
                token,
                "chat.postMessage",
                {"channel": channel, "text": f"*Paperclip watchdog*\n{text}", "unfurl_links": False},
            )
            if body.get("ok"):
                return True
        return False


def load_json(path: str) -> dict[str, Any]:
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def save_json(path: str, value: dict[str, Any]) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(".tmp")
    temp.write_text(json.dumps(value, indent=1), encoding="utf-8")
    os.chmod(temp, 0o600)
    temp.replace(target)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", default="/etc/paperclip-watchdog/config.json")
    parser.add_argument(
        "--status", action="store_true", help="print what a check sees; repair and report nothing"
    )
    parser.add_argument("--test-alert", action="store_true", help="send Leon a test message")
    args = parser.parse_args()

    config = {**DEFAULT_CONFIG, **load_json(args.config)}
    host = Host(config)
    if args.test_alert:
        sent = host.notify(":white_check_mark: Test message. Alerts from the Paperclip host reach you here.")
        print("sent" if sent else "could not send")
        return 0 if sent else 1

    obs = host.observe()
    state = load_json(config["stateFile"])
    now = time.time()

    # Slack is asked about the bot's token every quarter of an hour, and the answer kept between.
    auth = dict(state.get("slackAuth") or {})
    if args.status or now - float(auth.get("at") or 0) >= 15 * MINUTE:
        ok, error = host.slack_auth()
        if ok is not None:
            auth = {"at": now, "ok": ok, "error": error}
    if "ok" in auth:
        obs["slackAuth"] = bool(auth["ok"])
        obs["slackAuthError"] = str(auth.get("error") or "")

    # Paperclip is asked about its connections every quarter of an hour, and Tailscale about the
    # host's key every hour.
    connections = dict(state.get("connections") or {})
    if obs.get("api") and (args.status or now - float(connections.get("at") or 0) >= 15 * MINUTE):
        broken = host.connections()
        if broken is not None:
            connections = {"at": now, "broken": broken}
    if isinstance(connections.get("broken"), dict):
        obs["connections"] = connections["broken"]
    tailscale = dict(state.get("tailscale") or {})
    if args.status or now - float(tailscale.get("at") or 0) >= 60 * MINUTE:
        tailscale = {"at": now, "expiresAt": None}
        days = host.tailscale_key_days()
        if days is not None:
            tailscale["expiresAt"] = now + days * 86400
    if tailscale.get("expiresAt"):
        obs["tailscaleKeyDays"] = (float(tailscale["expiresAt"]) - now) / 86400
        obs["tailscaleKeyLimit"] = config["tailscaleKeyDays"]

    # Paperclip asks the provider how much of the agent's allowance is used, every half hour.
    usage = dict(state.get("usage") or {})
    if obs.get("api") and (args.status or now - float(usage.get("at") or 0) >= 30 * MINUTE):
        windows = host.usage()
        if windows is not None:
            usage = {"at": now, "windows": windows}
    if isinstance(usage.get("windows"), list):
        obs["usage"] = [
            {**window, "hoursToReset": (float(window["resetsAt"]) - now) / 3600}
            for window in usage["windows"]
        ]
        obs["usageLimit"] = config["usagePercent"]
        obs["usageMinHours"] = config["usageMinHours"]

    # The outside monitor hears from every check, a paused one too. `--status` shows the last
    # answer and sends nothing.
    outside = state.get("outsideMonitor")
    if not args.status:
        report = {"problems": sorted(find_problems(obs)), "paused": bool(obs.get("paused"))}
        outside = host.heartbeat(report)
    if isinstance(outside, dict):
        obs["outsideMonitor"] = bool(outside.get("ok"))
        obs["outsideMonitorError"] = str(outside.get("error") or "")
        obs["outsideMonitorSlack"] = str(outside.get("slack") or "")
        obs["outsideMonitorChecking"] = outside.get("checking") is not False

    if args.status:
        problems = find_problems(obs)
        obs.pop("runs", None)
        print(json.dumps({"observed": obs, "problems": problems}, indent=1))
        return 0

    actions, alerts, new_state = evaluate(obs, state, now)
    told, new_state["seen"] = notices(obs, state)
    alerts += told
    new_state["slackAuth"] = auth
    new_state["connections"] = connections
    new_state["tailscale"] = tailscale
    new_state["usage"] = usage
    new_state["outsideMonitor"] = outside
    for action in actions:
        print(host.act(action), flush=True)

    # Messages that could not be sent wait for the next check.
    pending = [str(text) for text in state.get("pendingAlerts") or []] + alerts
    unsent: list[str] = []
    for index, text in enumerate(pending):
        print(text, flush=True)
        if not host.notify(text):
            unsent = pending[index:]
            print("could not reach Slack; will retry", file=sys.stderr)
            break
    new_state["pendingAlerts"] = unsent[-20:]
    save_json(config["stateFile"], new_state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
