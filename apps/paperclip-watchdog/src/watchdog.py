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
import http.client
import json
import math
import os
import shutil
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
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
    # What provider_failover.py last did, when a second model provider is set up.
    "providerFailoverFile": "/var/lib/paperclip-watchdog/provider-failover.json",
    # The systemd timer and service that run it, by the name they share.
    "providerFailoverUnit": "paperclip-provider-failover",
    # Leon is told when the backup provider has cost this much of its monthly limit, in percent.
    "backupCostWarnPercent": 80,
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
    # The services the Beeper daemon starts. One that fails to start is left out of its status.
    "beeperdServices": [
        "discord2slack",
        "instagram2slack",
        "linear-issue-metadata",
        "linkedin2slack",
        "reddit2slack",
        "slack22grokbot",
        "wechat2slack",
        "whatsapp2slack",
        "x2slack",
    ],
    # The daemons stopped through systemd before the container is restarted, and started after: a
    # container that stops ends them without a warning, and these must finish what they are doing.
    "stopBeforeRestart": ["muse-gadget", "beeperd"],
    # In the container: the 1Password CLI, asked whether the agent's service account still works.
    "onePasswordCli": "/paperclip/.local/bin/op",
    # Where the plugin sends Leon's messages and routines, unless its env file names another.
    "autolinearUrl": "https://autolinear.leonsilicon.ai",
    # Where the volume's place on the host is kept, for the checks at which Docker does not answer.
    "volumeCache": "/var/lib/paperclip-watchdog/volume",
    # The unit whose log says whether the Muse link is registered.
    "museLinkUnit": "muse-gadget",
    # How long a daemon may go without working before that counts.
    "daemonStaleMinutes": 10,
    # The Linear team the agent works for, and the statuses an issue is in only until the agent
    # takes it up: the Linear sync mentions the agent for them in the issue's channel, and at the
    # agent's sign that it has the issue moves it to Executing. An issue that stays in one for
    # this many minutes has nobody working on it, and nothing else says so (2026-12-07: six issues
    # were due under the usage limit and never started; 2026-12-08: the agent parked one there
    # itself). An empty list turns the question off.
    "linearTeam": "LEON",
    "pickUpStatuses": ["Awaiting Start", "Awaiting Paperclip"],
    "pickUpWaitMinutes": 60,
    # The status the Linear sync's 15-minute timer parks an issue in when nothing works on it any
    # more, and how many days back its comments are looked for (`parked_answer`). 2026-12-10: for
    # two days an older sync could not read the agent's "move" command in some replies, and each
    # such issue was parked there with nobody told. `linearTeam` is the team looked in.
    "parkedStatus": "Awaiting Leon",
    "parkedDays": 7,
    # How often, in hours, the watchdog leaves the keeper a request to check the Grok box, so an
    # idle box is checked too (`box_check_next`). 2026-12-10: the box was down for five hours with
    # nobody using it. 0 turns it off.
    "boxCheckHours": 3,
    # The machines on the tailnet that are meant to be on at all times, by the name Tailscale
    # shows for each. Set on the server: the repository names none, and none is watched then.
    "watchPeers": [],
    "peerOfflineMinutes": 30,
    # The agent's tools whose server runs on this host while what they reach is somewhere else
    # (`FAR_ENDS`). The server's own health check says nothing of what is behind it, so each is
    # asked through its server with one small read, the way a call of the agent's would, every
    # this many hours. An empty list turns the question off. `farEndPeers` says which machine on
    # the tailnet a far end is (far end -> its name in `watchPeers`, set on the server): while
    # that machine is off the tailnet it is told as that, and not asked.
    "farEnds": ["kvm-pilot", "cronometer"],
    "farEndHours": 6,
    "farEndPeers": {},
}

MINUTE = 60

# What the Linear sync's `onLeaseEnded` (packages/ai/leonsilicon/services/slack22linear/sync.ts)
# opens its comment with when it moves an issue out of Executing. It must stay equal to what the
# sync writes: a test reads sync.ts and fails when the two differ.
PARKED_OPENS = "**slack22linear:** nothing is working on this any more"
# How long after the comment an issue may change and still count as untouched: the sync moves the
# issue and writes the comment within a second or two.
PARKED_GRACE = 120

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
    # A daemon that ends by itself again and again: systemd starts it each time, so it is "active"
    # at most checks. Three such restarts within a quarter of an hour is the problem itself.
    "crashing": {"alert": 1},
    # systemd has not said for this many checks whether a daemon runs.
    "systemd_silent": {"alert": 10},
    # A daemon that runs without working is restarted once, and again only hours later: a restart
    # does not bring back a login that expired or a service that is down at the other end.
    "daemon": {"alert": 10, "act": 5, "cooldown": 6 * 60 * MINUTE},
    # A part of a daemon that no restart mends (the other end refuses it, it was never started):
    # told, repeated weekly, and nothing is restarted for it.
    "service": {"alert": 10, "remind": 7 * 24 * 60 * MINUTE},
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
    # The gateway posts a reply again by itself for hours. Two checks are past its first tries.
    "replies_unposted": {"alert": 2},
    # What a reload did not clear in an hour, more reloads will not: it needs a look.
    "gateway_stuck": {"alert": 3},
    "api_key": {"alert": 3},
    "slack_auth": {"alert": 2},
    "outside_monitor": {"alert": 10},
    # An install swaps the files a minute or two before it records them.
    "plugin_files": {"alert": 5},
    "backup_failed": {"alert": 1},
    # The switch between the agent's two model providers runs every two minutes, and each check
    # reads how its last run ended. Five checks in a row are three runs that failed.
    "failover_failing": {"alert": 5},
    # The backup provider's cost nearing its monthly limit is told once, like an allowance.
    "backup_cost": {"alert": 1, "remind": 0},
    "backup_raw": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "dump_stale": {"alert": 5},
    "dumps_large": {"alert": 1},
    # A connection Leon leaves broken is his choice, so it is repeated weekly, not daily.
    "connection": {"alert": 30, "remind": 7 * 24 * 60 * MINUTE},
    "connections_stale": {"alert": 30, "remind": 7 * 24 * 60 * MINUTE},
    "tailscale_key": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    # An issue that waits for the agent and was not taken up. Leon may leave one there, so it is
    # repeated weekly. So is a status to look in that Linear does not have.
    "waiting": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "peer_offline": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "far_end": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    "waiting_status": {"alert": 3, "remind": 7 * 24 * 60 * MINUTE},
    # An issue the sync's timer parked with nobody told. Leon may leave one there, so weekly.
    "parked": {"alert": 1, "remind": 7 * 24 * 60 * MINUTE},
    # A refusal counts once a second answer has confirmed it (`credential_answers`).
    "credential": {"alert": 2, "remind": 7 * 24 * 60 * MINUTE},
}
REMIND_AFTER = 24 * 60 * MINUTE
# systemd's automatic restarts of a daemon are counted over this long, and this many is a daemon
# that keeps crashing.
RESTART_WINDOW = 15 * MINUTE
# A daemon that kept crashing is called recovered once it was watched for this long without one.
RESTART_WATCHED = 12 * MINUTE
CRASHES_TO_TELL = 3
# The seconds systemd waits before it starts a daemon again (`RestartSec` in the units' drop-ins):
# more restarts than fit between two looks were not made between them.
RESTART_EVERY = 5
# How long a repair is remembered after its problem is gone: longer than every cooldown.
REPAIRS_KEPT = 24 * 60 * MINUTE
# What a request raises when the other end did not answer, or answered what cannot be read.
NO_ANSWER = (urllib.error.URLError, OSError, ValueError, http.client.HTTPException)
# What Slack answers when it refuses a token for good. Anything else it answers may pass by itself.
SLACK_REFUSED = {"invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"}
# What an OAuth token address answers when the saved sign-in is gone for good.
OAUTH_REFUSED = {"invalid_grant", "invalid_client", "unauthorized_client", "deleted_client"}
# The credentials in the plugin's env file that no health check asks about: name -> (who is asked,
# who that is to Leon, what stops when it is refused). A Slack or Linear token that is revoked, or a
# sign-in that expired, otherwise shows only as a tool that fails or a channel nobody hears.
CREDENTIALS: dict[str, tuple[str, str, str]] = {
    "SLACK22MUSE_BOT_TOKEN": (
        "slack",
        "Slack",
        "Muse's messages cannot be posted in Slack, and these messages lose their second bot",
    ),
    "SLACK_AUTO_JOIN_USER_TOKEN": (
        "slack",
        "Slack",
        "the Paperclip bot is no longer invited into new private channels, and the agent hears"
        " nothing said in them",
    ),
    "LINEAR_API_KEY": (
        "linear",
        "Linear",
        "the Grok box's browser sessions of finished issues are no longer closed, and I can no"
        " longer see an issue that waits for the agent and was not taken up",
    ),
    "DROPBOX_TASK_MEMORY_REFRESH_TOKEN": (
        "dropbox",
        "Dropbox",
        "the agent's task memory in Dropbox can be neither read nor written",
    ),
    "GMAIL_FEED_GOOGLE_REFRESH_TOKEN": (
        "google",
        "Google",
        "the agent's tools cannot read your email",
    ),
    "OP_SERVICE_ACCOUNT_TOKEN": (
        "1password",
        "1Password",
        "the agent cannot read the secrets it keeps there",
    ),
    "AUTOLINEAR_TOKEN": (
        "autolinear",
        "AutoLinear",
        "your Slack messages get no Linear issue and no channel of their own, and the list of"
        " your routines no longer reaches Linear",
    ),
    "LEON_PAPERCLIP_API_KEY": (
        "paperclip",
        "Paperclip",
        "the gateway can no longer read how a run ended when its stream breaks, follow a run that"
        " Paperclip retries, or reload itself, so some answers never reach Slack; the plugin's"
        " deploy script needs the same key",
    ),
}
# The tools whose far end is asked: name -> (the port of its server inside the container, its env
# file under Paperclip's volume, the name of its bearer token there, a tool of it that reads and
# changes nothing, what is behind the server, what stops without it, where to look).
FAR_ENDS: dict[str, tuple[int, str, str, str, str, str, str]] = {
    "kvm-pilot": (
        7902,
        "kvm-pilot/env",
        "KVM_PILOT_HTTP_TOKEN",
        "info",
        "the Comet KVM",
        "the agent can neither see nor control the Mac mini through the KVM",
        "If the Comet's password was changed, `apps/kvm-pilot/README.md` (“Change the Comet's"
        " password”) says where the new one goes.",
    ),
    "cronometer": (
        7901,
        "cronometer/env",
        "CRONOMETER_HTTP_TOKEN",
        "get_streak",
        "Cronometer",
        "the agent's food diary tools fail",
        "Its server signs in again by itself when a session ends; when it cannot, or Cronometer"
        " has changed its app, `apps/cronometer/README.md` says what to do.",
    ),
}
# How long after a far end's first failure it is asked again. The second failure stands, and from
# then on it is asked at the usual pace: a sign-in that is refused is not tried every few minutes.
FAR_END_RETRY = 10 * MINUTE
# Where the watchdog notes that it told Leon of its own failure, when it cannot beside its state.
OWN_FAILURE_FALLBACK = "/run/paperclip-watchdog-own-failure"
# In a daemon's trouble, the words that say no restart mends it.
PAIR_AGAIN = "pair it again from a Mac"
# The part of the Muse daemon that only a new pairing mends.
MUSE_LINK = "link to the Muse"
# What `systemctl is-active` answers. Anything else (a command that timed out) is no answer.
UNIT_STATES = {"active", "inactive", "failed", "activating", "deactivating", "reloading", "maintenance"}
# What `systemctl is-enabled` answers, and which of it mean that someone turned the daemon off.
UNIT_ENABLEMENT = {
    "enabled", "enabled-runtime", "linked", "linked-runtime", "alias", "masked", "masked-runtime",
    "static", "indirect", "disabled", "generated", "transient", "bad", "not-found",
}  # fmt: skip
UNIT_OFF = {"disabled", "masked", "masked-runtime"}
# Paperclip checks each connection about every quarter of an hour. With no check for this long, what
# it says about them is old news.
CONNECTIONS_STALE_HOURS = 6
# A connection in one of these states has nothing wrong that Paperclip knows of.
CONNECTION_FINE = {"ok", "unchecked"}
# While one of these lasts, the gateway has no Slack connection and cannot keep what is sent.
DEAF_PROBLEMS = {"docker_down", "container_down", "api_down", "plugin_not_ready", "slack_auth"}
PROVIDER_LIMIT_CODES = {"provider_quota", "provider_limit_wait"}


# --------------------------------------------------------------------------------------------
# Deciding
# --------------------------------------------------------------------------------------------


def crash_loops(obs: dict[str, Any]) -> dict[str, int]:
    """The daemons that keep ending while systemd keeps starting them again: name -> how often
    lately. One that systemd has given up on is down, which is the unit's problem and is repaired
    as that. One without its pairing that ends for that reason is told as that: its launcher ended
    at each start until 2026-12-08 and said so, so that holds while its log said it lately. A
    pairing that is only still on record, with a daemon that has said nothing of it for a quarter
    of an hour, does not explain why it ends."""
    if obs.get("container") != "running" or obs.get("docker") is False:
        return {}
    units = obs.get("units") if isinstance(obs.get("units"), dict) else {}
    unpaired = obs.get("unpairedLately") if isinstance(obs.get("unpairedLately"), list) else []
    lately = obs.get("crashing") if isinstance(obs.get("crashing"), dict) else {}
    return {
        str(name): times
        for name, times in lately.items()
        if name not in unpaired and units.get(name) in ("active", "activating")
    }


def pairing_explains(obs: dict[str, Any]) -> set[str]:
    """The daemons whose lost pairing is why nothing else about them is judged.

    A daemon without its pairing says so every 30 seconds. One whose log was read and holds no
    word of it in four hours has a lost pairing on record only. That explains nothing it does
    now: it is judged like any other daemon, and restarted when it is down or stuck. At its start
    it says which of the two it is, and the record is then counted on or over.
    """
    unsaid = obs.get("pairingUnsaid") if isinstance(obs.get("pairingUnsaid"), list) else []
    lost = obs.get("unpaired") if isinstance(obs.get("unpaired"), list) else []
    return {name for name in lost if name not in unsaid}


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

    # What follows the container's own trouble is judged all the same: a Docker that does not
    # answer says nothing about the disk, the clock or a refused credential.
    container = obs.get("container")
    if obs.get("docker") is False:
        problems["docker_down"] = "Docker is not answering on the Paperclip host."
    elif container != "running":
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
            said = gateway.get("problems")
            reasons = [str(reason) for reason in said] if isinstance(said, list) else []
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
            failures = gateway.get("consecutiveFailures")
            if isinstance(failures, bool) or not isinstance(failures, int):
                failures = 0
            last = gateway.get("lastTurn") if isinstance(gateway.get("lastTurn"), dict) else {}
            if failures >= 3 and last.get("kind") != "provider_limit":
                # The gateway counts each try, and it tries one message several times.
                problems["turn_failures"] = (
                    f"The last {failures} tries to answer in Slack failed"
                    f" ({last.get('kind') or 'unknown reason'})."
                )
            unposted = gateway.get("repliesNotPosted")
            if isinstance(unposted, str) and unposted.strip():
                # Nothing to repair on the host: the gateway keeps each reply and posts it when
                # Slack takes it. Leon should know his answers are late, or where one is kept.
                problems["replies_unposted"] = (
                    f"Slack is not taking the agent's replies: {unposted.strip()}. A reply that waits"
                    " is posted when Slack takes it. One that could be posted nowhere is kept in the"
                    " gateway's database (`active_turns.reply`)."
                )
            stuck = gateway.get("stuck")
            if isinstance(stuck, str) and stuck.strip():
                # For its first hour this is among the gateway's `problems`, and the plugin is
                # loaded again for it. What is still there after that, a reload does not clear.
                problems["gateway_stuck"] = (
                    f"The Slack gateway has work it does not get to: {stuck.strip()}. Loading the"
                    " plugin again did not clear it, so it needs a look: `active_turns` and"
                    " `unsettled_messages` in the gateway's database say which."
                )

    if obs.get("pluginFiles") is False:
        problems["plugin_files"] = (
            "The Leon plugin's files on the server are not the ones its installer put there, so "
            "someone changed them by hand, and the build that runs may lack the gateway's "
            "protections. Deploy it again with `_deploy-paperclip-plugin.sh`, or put the last "
            "installed build back with `--rollback`."
        )

    # The daemons run in the container. While it is not running they are not judged: they come
    # back with it, and the container's own problem is the one to tell.
    hosted = container == "running" and obs.get("docker") is not False
    # A daemon without its pairing cannot be repaired by a restart, so it is reported as that alone.
    unpaired = {
        name
        for name in (obs.get("unpaired") or [] if hosted else [])
        if (obs.get("units") or {}).get(name) != "disabled"
    }
    for name in sorted(unpaired):
        problems[f"pairing:{name}"] = (
            f"The host daemon `{name}` has lost its pairing with the Muse: the Muse refused its "
            "token, so the agent and the Muse cannot reach each other. A restart does not bring it "
            "back. Pair it again from a Mac (`apps/muse-gadget/README.md`, “Pair again”)."
        )
    # What else is wrong with it is left unsaid, unless the pairing is on record only.
    unpaired &= pairing_explains(obs)

    # A daemon that keeps ending by itself is reported as that alone too: a restart of the
    # watchdog's would only be one more, and "active" between two crashes is not a recovery.
    crashing = crash_loops(obs)
    for name, times in sorted(crashing.items()):
        problems[f"crashing:{name}"] = (
            f"The host daemon `{name}` keeps crashing: systemd has started it again"
            f" {'once' if times == 1 else f'{times} times'} in the last"
            f" {RESTART_WINDOW // MINUTE} minutes. A restart of mine would not change"
            f" that, so I restart nothing for it. `journalctl -u {name} -n 50` on the server shows"
            " how it ends."
        )

    # A unit someone disabled is off on purpose: it is neither started again nor reported.
    for name, state in sorted((obs.get("units") or {}).items() if hosted else []):
        if state not in ("active", "disabled") and name not in unpaired and name not in crashing:
            problems[f"unit:{name}"] = f"The host daemon `{name}` is {state}."

    for name, why in sorted((obs.get("daemons") or {}).items() if hosted else []):
        if name in unpaired or name in crashing:
            continue
        if why and (obs.get("units") or {}).get(name, "active") == "active":
            problems[f"daemon:{name}"] = f"The host daemon `{name}` runs but does not work: {why}."

    silent = obs.get("unitsUnknown")
    if isinstance(silent, list) and silent:
        one = len(silent) == 1
        problems["systemd_silent"] = (
            "systemd gives no answer about "
            + listed([f"`{name}`" for name in sorted(map(str, silent))])
            + " (`systemctl` does not answer in time), so I cannot tell whether"
            + f" {'it runs' if one else 'they run'}, and restart nothing for {'it' if one else 'them'}."
        )
    # Each part that was looked at is there: with why it does not work, or "" when it does.
    for name, parts in sorted((obs.get("daemonParts") or {}).items() if hosted else []):
        if name in unpaired or (obs.get("units") or {}).get(name, "active") != "active":
            continue
        for part, why in sorted((parts or {}).items()):
            if why:
                # A stuck feed is mended by a restart, but one that ends a look that hangs may have to
                # kill it, and a post it was making could then go out twice: Leon decides.
                after = (
                    " I do not restart it myself: a look that hangs may have to be killed, and a post"
                    " it was making could then be sent twice."
                    if FEED_STUCK_CURE in why
                    else " A restart does not mend that, so I restart nothing for it."
                )
                problems[f"service:{name}/{part}"] = (
                    f"The host daemon `{name}` runs, but its {part} does not work: {why}.{after}"
                )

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

    checked = obs.get("connectionsCheckedHours")
    if isinstance(checked, (int, float)) and checked >= CONNECTIONS_STALE_HOURS:
        problems["connections_stale"] = (
            f"Paperclip last checked its connections {checked:.0f} hours ago, though it checks each"
            " about every quarter of an hour. A connection that broke since then is not reported"
            " here until it checks again."
        )

    for name, why in sorted((obs.get("connections") or {}).items()):
        problems[f"connection:{name}"] = (
            f"Paperclip's connection “{name}” is broken ({why}), so the agent's tools that go "
            "through it fail. Reconnect it in Paperclip under Connections, or disable it there "
            "if it is no longer used."
        )

    for name, why in sorted((obs.get("credentials") or {}).items()):
        if why and name in CREDENTIALS:
            _, who, effect = CREDENTIALS[name]
            problems[f"credential:{name}"] = (
                f"{who} refuses `{name}`, which the Leon plugin keeps in its env file ({why}), so"
                f" {effect}. Make a new one and put it there (`/paperclip/leon-plugin/env`), then"
                " reload the plugin."
            )

    waiting = obs.get("waiting")
    limit = obs.get("waitingLimit")
    limit = limit if finite(limit) else 60
    for issue, wait in sorted(waiting.items() if isinstance(waiting, dict) else []):
        if not isinstance(wait, dict) or not finite(wait.get("since")):
            continue
        if not finite(wait.get("minutes")) or wait["minutes"] < limit:
            continue
        problems[f"waiting:{issue}"] = (
            f"{issue} has been *{wait.get('status')}* since {slack_time(wait.get('since'))}, and the"
            " agent has not taken it up: when it does, the issue goes to Executing. Nobody is"
            " working on it and nothing is on its way to start it. A message from you in its"
            " channel starts it; if it waits for something else, move it to the status that says so."
        )
    for name in obs.get("waitingStatusesMissing") or []:
        problems[f"waiting_status:{name}"] = (
            f"Linear has no status called “{name}”, where I look for issues that wait for the agent"
            " and were not taken up. If it was renamed, an issue left in it under its new name is"
            " not reported. Set `pickUpStatuses` in `/etc/paperclip-watchdog/config.json` to the"
            " names Linear has now."
        )

    parked = obs.get("parked")
    for issue, park in sorted(parked.items() if isinstance(parked, dict) else []):
        if not isinstance(park, dict) or not finite(park.get("since")):
            continue
        problems[f"parked:{issue}"] = (
            f"{issue} was moved out of *Executing* by the sync's 15-minute timer"
            f" ({slack_time(park['since'])}), and nothing has touched it since. The agent's turn"
            " there ended without a"
            " command that moved the issue: it gave none, the sync did not read it, or the turn"
            f" was dropped. It is *{park.get('status')}* and nobody is working on it. A message"
            " from you in its channel starts the agent on it again; `/autolinear move <status>`"
            " there puts it where it belongs."
        )

    far_ends = obs.get("farEnds")
    for name, entry in sorted(far_ends.items() if isinstance(far_ends, dict) else []):
        if name not in FAR_ENDS or not isinstance(entry, dict):
            continue
        why, fails = entry.get("why"), entry.get("fails")
        # One failure is asked about again before it stands: a far end can be busy for a moment.
        if not isinstance(why, str) or not why or not finite(fails) or fails < 2:
            continue
        what, effect, hint = FAR_ENDS[name][4:]
        problems[f"far_end:{name}"] = (
            f"The agent's `{name}` tool does not work, though its server on the Paperclip host"
            f" answers: {what} behind it does not ({why}), so {effect}. {hint}"
        )

    peers = obs.get("peers")
    limit = obs.get("peerOfflineLimit")
    limit = limit if finite(limit) else 30
    for name, peer in sorted(peers.items() if isinstance(peers, dict) else []):
        if not isinstance(peer, dict) or not finite(peer.get("since")) or not finite(peer.get("minutes")):
            continue
        if peer["minutes"] < limit:
            continue
        problems[f"peer_offline:{name}"] = (
            f"`{name}` has not been on the tailnet since {slack_time(peer['since'])}: it is off,"
            " asleep or without a network. What the agent reaches on it fails until it is back"
            " (Orca's tools there, and what the KVM shows of it). If it is meant to be off, take it"
            " out of `watchPeers` in `/etc/paperclip-watchdog/config.json` on the server."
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

    # The switch between the agent's two model providers is a job of its own beside this one, and
    # nothing in it says when it stops: a run that fails leaves the provider as it was.
    switch = obs.get("providerFailoverUnit")
    switch = switch if isinstance(switch, dict) else {}
    stopped = (
        "its timer is not running"
        if switch.get("timer") not in (None, "active", "disabled", "absent")
        else "its last runs failed"
        if switch.get("timer") == "active" and switch.get("result") != "success"
        else ""
    )
    if stopped:
        problems["failover_failing"] = (
            f"The switch between the agent's two model providers has stopped working ({stopped})."
            + (
                " The agent stays on the backup key, which is paid for by use, also once the"
                " allowance is back, and the key's monthly limit is not applied."
                if obs.get("providerFailover") == "backup"
                else " Nothing takes over when the allowance runs out, and the agent then answers"
                " nothing until it resets."
            )
            + " `journalctl -u paperclip-provider-failover -n 30` on the server says more."
        )

    # The backup provider stops taking over at a monthly limit of its own. The switch says so when
    # it gets there, which is when the agent stops answering: this is the warning before it.
    cost = obs.get("backupCost")
    if isinstance(cost, dict) and finite(cost.get("spentUsd")) and finite(cost.get("capUsd")):
        spent, cap = float(cost["spentUsd"]), float(cost["capUsd"])
        warn_at = obs.get("backupCostLimit")
        warn_at = float(warn_at) if finite(warn_at) else 80.0
        if cap > 0 and spent * 100 >= warn_at * cap:
            problems["backup_cost"] = (
                f"The backup OpenAI API key has cost ${spent:,.2f} this month (Paperclip's estimate), "
                f"{min(spent * 100 / cap, 100):.0f}% of its monthly limit of ${cap:,.2f}. At the limit "
                "it stops taking over: when the ChatGPT allowance is used up then, the agent answers "
                "nothing until the allowance resets. To allow more, raise `failoverMonthlyCapUsd` in "
                "`/etc/paperclip-watchdog/config.json` on the server."
            )

    limit = provider_limit(obs.get("runs"))
    # Under the limit itself, the warning that it is coming has nothing left to say.
    for nearly in usage_nearly_gone(obs) if limit is None else []:
        who = f" ({nearly['account']})" if nearly.get("account") else ""
        # What takes over at 100%, when a second provider is set up to (provider_failover.py). A
        # switch that Leon turned off takes nothing over, whatever it last wrote down.
        takes_over = obs.get("providerFailover")
        if takes_over == "primary" and switch.get("timer") == "disabled":
            takes_over = None
        then = {
            "backup": " The backup provider answers meanwhile, paid for by use.",
            "primary": " At 100% the backup provider takes over, paid for by use.",
        }.get(
            str(takes_over),
            " At 100% the provider refuses new work and the agent answers nothing until then."
            " Add credits or another provider, or have it do less until the reset.",
        )
        problems[usage_key(nearly)] = (
            f"The agent has used {nearly['usedPercent']:.0f}% of its allowance with its model "
            f"provider{who}, which resets {slack_time(nearly['resetsAt'])}.{then}"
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


def set_up(extension: Any) -> bool:
    """Whether a service of the Beeper daemon is meant to run on this host."""
    return isinstance(extension, dict) and "no settings file" not in (
        extension.get("reason"),
        extension.get("problem"),
    )


def beeperd_trouble(status: Any, now: float, stale: float) -> str | None:
    """Why the Beeper daemon is not doing its work, from `beeperd status`, where a restart may
    help: it does not answer, its sync with Beeper has stopped, or a service of it has. Else None.
    """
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
    extensions = status.get("extensions")
    stopped = [
        f"{name} has stopped"
        for name, extension in sorted(extensions.items() if isinstance(extensions, dict) else [])
        if set_up(extension) and extension.get("running") is False and not extension.get("problem")
    ]
    return "of its services, " + listed(stopped) if stopped else None


def muse_link_part(why: str | None) -> bool:
    """Whether what is wrong with the Muse link is something no restart mends."""
    return bool(why) and PAIR_AGAIN in str(why)


def beeperd_parts(status: Any, now: float, stale: float, expected: list[str]) -> dict[str, str]:
    """The services of a healthy Beeper daemon that could be judged: service -> why it does not
    work, where no restart mends it, or "" when nothing is wrong with it. One that could not be
    judged is left out, and is then neither broken nor mended.

    A feed is judged by `failed`, and by its last look against the other feeds'. It looks only when
    the journal changes or a retry comes due (`apps/beeperd/internal/feeds/feed.go`), so the age of
    its last look says nothing by itself: in a quiet hour it is an hour old. But every journal
    change wakes every feed (`Subscribe` in `internal/journal`), so the feeds look together, and one
    whose last look is `FEED_STUCK` behind the newest of the others' missed a change it was woken
    for: it is inside one look that does not end, posts nothing, and `failed` stays false. In a
    quiet hour they all fall behind together, so the verdict needs no window of its own, and it
    holds until the stuck feed looks again. The issue publisher asks every 10 seconds, so how long ago it last
    worked does say something. A service that fails to start is left out of the status
    (`internal/daemon/daemon.go`), so each expected one has to be there, unless the daemon's home
    is fenced: then it runs none of them on purpose.

    What a service says about its own work is kept in the daemon's process and is empty after a
    start. So "nothing wrong" counts only once the service has done its work since then, or the
    daemon has been up for a while: a restart is not a recovery.
    """
    if not isinstance(status, dict) or status.get("healthy") is not True:
        return {}
    extensions = status.get("extensions") if isinstance(status.get("extensions"), dict) else {}
    booted = iso_time(status.get("booted_at"))
    settled = booted is not None and (now - booted) / 60 >= stale
    fenced = bool(status.get("writer_fence"))
    looked: dict[str, str] = {}
    ticks = [
        at
        for at in (
            iso_time(extension.get("last_tick_at"))
            for extension in extensions.values()
            if isinstance(extension, dict) and extension.get("running") is True and extension.get("failed") is False
        )
        if at is not None
    ]
    newest_tick = max(ticks) if ticks else None
    for name in expected:
        if name not in extensions and settled:
            looked[f"service {name}"] = "" if fenced else "it did not start (the daemon's log says why)"
    for name, extension in sorted(extensions.items()):
        if not isinstance(extension, dict):
            continue
        if set(extension) == {"error"}:
            # The daemon could not read the service's state (`serviceStatus` in daemon.go).
            looked[f"service {name}"] = (
                f"the daemon cannot read its state ({str(extension['error'])[:120]})"
            )
            continue
        if not set_up(extension):
            # Off on purpose.
            if settled:
                looked[f"service {name}"] = ""
            continue
        failure = str(extension.get("failure") or "").strip()
        why = f" ({failure[:120]})" if failure else ""
        worked = minutes_since(extension.get("lastSuccess"), now)
        problem = str(extension.get("problem") or "").strip()
        whys: list[str] = []
        proven = False
        if problem:
            whys.append(f"it is not set up right ({problem[:120]})")
        elif extension.get("running") is False:
            # The daemon is restarted for it. Until it runs again, nothing is said about it here.
            continue
        elif extension.get("failed") is True:
            whys.append("it fails each time it looks")
        elif worked is not None and worked >= stale:
            whys.append(f"it last worked {worked:.0f} min ago{why}")
        elif worked is None and failure and settled:
            whys.append(f"it has not worked since the daemon started{why}")
        else:
            looked_at = iso_time(extension.get("last_tick_at"))
            # Not since its last look, or since the daemon started when it has made none.
            since = looked_at if looked_at is not None else booted if "last_tick_at" in extension else None
            if (
                since is not None
                and newest_tick is not None
                and newest_tick - since >= FEED_STUCK
            ):
                whys.append(
                    f"it has not finished a look since {slack_time(since)}, while the other feeds"
                    f" looked as late as {slack_time(newest_tick)}, so it is most likely stuck inside"
                    f" one and posts nothing; {FEED_STUCK_CURE}"
                )
            proven = worked is not None or (
                extension.get("failed") is False
                and looked_at is not None
                and booted is not None
                and looked_at >= booted
            )
        whys += relay_trouble(extension, now)
        if whys:
            looked[f"service {name}"] = "; ".join(whys)
        elif (settled or proven) and box_repairs_failing(extension.get("grokBox"), now) is not None:
            looked[f"service {name}"] = ""
    return looked


# A feed is stuck when its last look is this far behind the newest of the others'.
FEED_STUCK = 30 * MINUTE
FEED_STUCK_CURE = "a restart of the daemon ends it (`systemctl restart beeperd` on the host)"


# The keeper repairs the Grok box at most once an hour and judges the repair five minutes later
# (`repairEveryMS`, `verifyAfterMS` in `internal/grokrelay/box.go`). Past this, its last verdict is
# older than the next one could be.
BOX_VERDICT_FRESH = 75 * MINUTE


def box_repairs_failing(box: Any, now: float) -> bool | None:
    """Whether the Beeper daemon's repairs of the Grok box keep failing: True while two or more in
    a row have failed and the last was made within the last 75 minutes, False when nothing says so,
    None when it cannot be told.

    The keeper judges a repair once, five minutes after it, and that verdict stays in its status
    until the next repair, which it makes only when the agent's browser asks for one. So one
    failed repair is not told: on 2026-12-08 the box answered again ten minutes after a repair
    that stayed "failed" in the status. And an old verdict says nothing about the box as it is
    now, so it is neither told again nor called over.
    """
    if not isinstance(box, dict) or not box.get("configured"):
        return False
    failures = box.get("failures")
    # While a further repair waits for its verdict, or could not be sent, the ones before it failed.
    if box.get("result") not in ("failed", "sent", "skipped") or not finite(failures) or failures < 2:
        return False
    repaired = box.get("repairAt")
    at = repaired / 1000 if isinstance(repaired, (int, float)) and not isinstance(repaired, bool) else None
    return True if finite(at) and 0 <= now - at < BOX_VERDICT_FRESH else None


# What the request the watchdog leaves the keeper says it is for.
BOX_CHECK_DETAIL = "the host watchdog's check of an idle box"
BOX_ASK_RETRY = 10 * MINUTE
BOX_RETRY_AFTER_FAILURE = 65 * MINUTE
BOX_AFTER_FAILURES = 24 * 60 * MINUTE


def box_check_next(box: Any, asked: Any, hours: Any, now: float) -> float | None:
    """When the keeper is next to be asked to check the Grok box, in seconds since 1970, from
    when it was last asked (`asked`, None or unreadable: now). None when it is not to be asked:
    the rule is off (`hours` is not a positive number), or the daemon does not run the keeper.

    Three hours after the last request, or an hour and five minutes after it when the keeper's
    last repair failed after that request: the keeper repairs at most once an hour, so a failed
    repair gets a second try, and two failures in a row are what `box_repairs_failing` tells.
    After those two it asks once a day: each repair is a message to Grok Bot in Leon's chat, and
    more of them would only repeat what he has been told. Not never: the keeper keeps a failed
    verdict until a repair of its own works, also when the box was mended some other way, and a
    request that finds the box answering sends nothing."""
    if not finite(hours) or hours <= 0:
        return None
    if not isinstance(box, dict) or box.get("configured") is not True:
        return None
    if not finite(asked) or asked < 0:
        return now
    asked = min(float(asked), now)
    failures = box.get("failures")
    if box.get("result") == "failed" and finite(failures) and failures >= 2:
        return asked + BOX_AFTER_FAILURES
    due = asked + hours * 3600
    repaired = box.get("repairAt")
    # In milliseconds, so not a number `finite` accepts.
    stamped = isinstance(repaired, (int, float)) and not isinstance(repaired, bool) and math.isfinite(repaired)
    if box.get("result") == "failed" and stamped and repaired / 1000 >= asked:
        due = min(due, asked + BOX_RETRY_AFTER_FAILURE)
    return due


def box_check(
    args: argparse.Namespace, config: dict[str, Any], host: Any, state: dict[str, Any], obs: dict[str, Any], now: float
) -> dict[str, Any]:
    """The idle Grok box rule: the state it keeps ({"boxAsked", "boxAskFailedAt"}, as far as it
    has them), and what `--status` shows in `obs["boxCheck"]`. Writes the request unless
    `--status`."""
    asked, failed = state.get("boxAsked"), state.get("boxAskFailedAt")
    asked = min(float(asked), now) if finite(asked) and asked >= 0 else None
    failed = min(float(failed), now) if finite(failed) else None
    due = box_check_next(obs.get("grokBox"), asked, config.get("boxCheckHours"), now)
    shown = {"asked": None if asked is None else iso_of(asked), "next": None if due is None else iso_of(due)}
    if due is not None and now >= due and not args.status and (failed is None or now - failed >= BOX_ASK_RETRY):
        if host.ask_box_check(int(now * 1000)):
            asked, failed = now, None
            shown["asked"] = iso_of(now)
        else:
            failed = now
            print("could not leave the keeper a request to check the Grok box; will retry", file=sys.stderr, flush=True)
    obs["boxCheck"] = shown
    kept = {}
    if asked is not None:
        kept["boxAsked"] = asked
    if failed is not None:
        kept["boxAskFailedAt"] = failed
    return kept


def iso_of(at: float) -> str:
    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


def relay_trouble(extension: dict[str, Any], now: float) -> list[str]:
    """What the Grok relay says is wrong with its own parts (`internal/grokrelay/service.go`)."""
    whys: list[str] = []
    approvals = extension.get("approvals")
    if isinstance(approvals, dict):
        # "connecting", "connected", or why it could not connect.
        socket = approvals.get("socket")
        if isinstance(socket, str) and socket != "connected":
            whys.append(
                f"its connection to Slack for approvals is not up ({socket[:80]}), so a Grok bot's"
                " request for your approval does not reach you"
            )
        if approvals.get("problem"):
            whys.append(f"its approvals are not set up right ({str(approvals['problem'])[:120]})")
    box = extension.get("grokBox")
    if box_repairs_failing(box, now) is True:
        whys.append(
            f"its last {int(box['failures'])} repairs of the Grok box did not bring the box back,"
            " so the agent's browser there does not work"
        )
    # One error for each bot it could not serve in its last round.
    errors, active = extension.get("errors"), extension.get("active")
    bots = active if isinstance(active, int) else len(active) if isinstance(active, (list, dict)) else 0
    if isinstance(errors, dict) and errors and len(errors) >= bots > 0:
        whys.append(f"it fails for every bot ({str(next(iter(errors.values())))[:120]})")
    return whys


def listed(items: list[str]) -> str:
    return ", ".join(items[:6]) + (f" and {len(items) - 6} more" if len(items) > 6 else "")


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


# What the Muse daemon logs when the Muse no longer accepts its pairing, or it has none saved, or
# the one it has saved lacks its tokens (the last of these ends "... pair --force` to pair again.").
MUSE_UNPAIRED = (
    "pairing revoked",
    "pairing removed",
    "not paired; run",
    "needs a saved Muse pairing",
    "pair --force` to pair again",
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


def muse_unpaired(lines: list[str]) -> bool | None:
    """Whether the Muse daemon has lost its pairing: True when it said so and has not registered
    since, False when it has registered since, None when its log says neither.

    The daemon repeats that it is not paired every 30 seconds, so the four hours read here hold it.
    Should a later version say it once, a pairing is still not called mended because the notice
    grew old: only a registration mends it.
    """
    unpaired: bool | None = None
    for _, text in muse_log_lines(lines):
        if MUSE_REGISTERED in text:
            unpaired = False
        elif any(mark in text for mark in MUSE_UNPAIRED):
            unpaired = True
    return unpaired


def muse_unpaired_at(lines: list[str]) -> float | None:
    """When the Muse daemon's log last said that its pairing is lost, with no registration since.
    None when it has registered since, or says nothing of it."""
    said: float | None = None
    for at, text in muse_log_lines(lines):
        if MUSE_REGISTERED in text:
            said = None
        elif any(mark in text for mark in MUSE_UNPAIRED):
            said = at
    return said


def muse_link(lines: list[str], now: float, stale: float) -> tuple[str, str]:
    """What the Muse daemon's log (`journalctl -o short-unix`, the last four hours) says about its
    link: ("up", ""), ("down", why), ("early", "") while it is down but not yet for long enough to
    count, or ("silent", why) when the log says nothing about the link at all.

    The link is reset about every hour (72 minutes at the longest in a week of its log) and
    registers again within seconds. So it counts when no registration has followed the end of a
    session, or the daemon's start, for a while, and when four hours hold no word of it.
    """
    down_since: float | None = None
    failed = ""
    heard = False
    for at, text in muse_log_lines(lines):
        if MUSE_REGISTERED in text:
            down_since, failed, heard = None, "", True
            continue
        if "session failed" in text:
            failed = text.split("session failed:", 1)[-1].strip()
        if "session ended" in text or "session failed" in text or "Started server process" in text:
            heard = True
            if down_since is None:
                down_since = at
    if not heard:
        return "silent", (
            "its link to the Muse has logged nothing for four hours, though it registers again"
            " about every hour"
        )
    if down_since is None:
        return "up", ""
    if now - down_since < stale * 60:
        return "early", ""
    why = f"its link to the Muse has been down for {(now - down_since) / 60:.0f} min"
    if failed:
        why += f" (last try: {failed[:120]})"
    # The Muse answers 401 once it no longer takes the saved tokens, and no restart mends that.
    if "401" in failed:
        why += (
            f"; the Muse no longer takes its saved tokens, so {PAIR_AGAIN}"
            " (`apps/muse-gadget/README.md`, “Pair again”)"
        )
    return "down", why


def muse_link_trouble(lines: list[str], now: float, stale: float) -> str | None:
    """Why the Muse link is down, from the daemon's log, else None."""
    state, why = muse_link(lines, now, stale)
    return why if state == "down" else None


def waiting_answer(body: Any, statuses: list[str]) -> dict[str, Any] | None:
    """Linear's answer about the issues in the statuses the agent picks work up from, as
    {"issues": identifier -> {"status", "changedAt"}, "missing": the statuses Linear lacks}.
    None when the answer is not one: an error, another shape, or a team it does not know."""
    data = body.get("data") if isinstance(body, dict) and not body.get("errors") else None
    try:
        teams = data["teams"]["nodes"]
        found = data["issues"]["nodes"]
        names = [state["name"] for state in teams[0]["states"]["nodes"]]
    except (KeyError, IndexError, TypeError):
        return None
    if not isinstance(found, list) or not all(isinstance(name, str) for name in names):
        return None
    issues: dict[str, dict[str, Any]] = {}
    for issue in found:
        state = issue.get("state") if isinstance(issue, dict) else None
        status = state.get("name") if isinstance(state, dict) else None
        identifier = issue.get("identifier") if isinstance(issue, dict) else None
        if not isinstance(identifier, str) or status not in statuses:
            return None
        issues[identifier[:40]] = {"status": status, "changedAt": iso_time(issue.get("updatedAt"))}
    return {"issues": issues, "missing": [name for name in statuses if name not in names]}


def parked_answer(body: Any, status: str, now: float) -> dict[str, dict[str, Any]] | None:
    """Linear's answer about the comments the sync's timer left (`PARKED_OPENS`), as
    identifier -> {"since": when the comment was written, "status"} for the issues still parked
    and untouched: in `status` now, and not changed later than `PARKED_GRACE` seconds after the
    comment. Of several comments on an issue the newest decides. None when the answer is not one,
    and when it is only a part: Linear gives one page, and an issue whose comment is on the next
    would read as no longer parked."""
    data = body.get("data") if isinstance(body, dict) and not body.get("errors") else None
    try:
        nodes = data["comments"]["nodes"]
        whole = data["comments"]["pageInfo"]["hasNextPage"] is False
    except (KeyError, TypeError):
        return None
    if not isinstance(nodes, list) or not whole:
        return None
    newest: dict[str, dict[str, Any]] = {}
    for node in nodes:
        issue = node.get("issue") if isinstance(node, dict) else None
        state = issue.get("state") if isinstance(issue, dict) else None
        name = state.get("name") if isinstance(state, dict) else None
        identifier = issue.get("identifier") if isinstance(issue, dict) else None
        wrote = iso_time(node.get("createdAt")) if isinstance(node, dict) else None
        if not isinstance(identifier, str) or not isinstance(name, str) or wrote is None:
            return None
        key = identifier[:40]
        if key not in newest or wrote > newest[key]["since"]:
            changed = iso_time(issue.get("updatedAt"))
            newest[key] = {"since": wrote, "status": name, "changedAt": changed}
    return {
        key: {"since": min(park["since"], now), "status": park["status"]}
        for key, park in newest.items()
        if park["status"] == status
        and park["changedAt"] is not None
        and park["changedAt"] <= park["since"] + PARKED_GRACE
    }


def waiting_since(before: Any, issues: dict[str, dict[str, Any]], now: float) -> dict[str, Any]:
    """Since when each issue has waited at the latest: identifier -> {"status", "since", "changedAt"}.

    Linear says when an issue last changed, and it entered its status then or before. So an issue
    has waited at least since its last change, which is what is kept; one whose last change cannot
    be read has waited since it was first seen so. An issue that has changed since the last answer
    counts from that change: it may have been taken up and put back in between.
    """
    before = before if isinstance(before, dict) else {}
    since: dict[str, Any] = {}
    for issue, seen in issues.items():
        changed = seen.get("changedAt")
        was = before.get(issue) if isinstance(before.get(issue), dict) else {}
        same = was.get("status") == seen["status"] and was.get("changedAt") == changed
        first = was["since"] if same and finite(was.get("since")) else now
        # A change dated ahead of the clock counts from this look.
        at = min(changed, first) if finite(changed) else first
        since[issue] = {"status": seen["status"], "since": at, "changedAt": changed}
    return since


def usage_key(window: dict[str, Any]) -> str:
    """The problem key of one allowance: each has its own warning."""
    return f"usage_high:{window.get('account') or ''}/{window.get('label') or ''}"


def backup_cost(record: Any, now: float) -> dict[str, float] | None:
    """What the backup provider has cost this month and may cost, from the switch's record.

    None when the record does not say, or last said more than a quarter of an hour ago. The switch
    looks every two minutes, so an older figure is from a switch that has stopped, and says nothing
    of what the key has cost since.
    """
    cost = record.get("cost") if isinstance(record, dict) else None
    if not isinstance(cost, dict):
        return None
    spent, cap, at = cost.get("spentUsd"), cost.get("capUsd"), cost.get("at")
    if not (finite(spent) and finite(cap) and finite(at)) or spent < 0 or cap <= 0:
        return None
    if not 0 <= now - at <= 15 * MINUTE:
        return None
    return {"spentUsd": float(spent), "capUsd": float(cap)}


def usage_nearly_gone(obs: dict[str, Any]) -> list[dict[str, Any]]:
    """The allowances that are nearly gone and do not come back soon."""
    nearly: list[dict[str, Any]] = []
    windows = obs.get("usage")
    for window in windows if isinstance(windows, list) else []:
        if not isinstance(window, dict):
            continue
        used, hours = window.get("usedPercent"), window.get("hoursToReset")
        if not isinstance(used, (int, float)) or not isinstance(hours, (int, float)):
            continue
        if used < obs.get("usageLimit", 80) or hours < obs.get("usageMinHours", 12):
            continue
        nearly.append(window)
    return nearly


def usage_warned(warned: Any) -> list[str]:
    """The allowances Leon was warned about, by problem key."""
    if not isinstance(warned, list):
        return []
    return [str(item) for item in warned if str(item).startswith("usage_high:")]


def usage_still_high(windows: Any, key: str, limit: float) -> bool:
    """Whether the allowance Leon was warned about is still used that much."""
    return any(
        isinstance(window, dict)
        and usage_key(window) == key
        and isinstance(window.get("usedPercent"), (int, float))
        and window["usedPercent"] >= limit
        for window in (windows if isinstance(windows, list) else [])
    )


def credential_answers(
    known: dict[str, str], waiting: list[str], asked: dict[str, str], env: dict[str, str]
) -> tuple[dict[str, str], list[str]]:
    """(The answer that stands for each credential still in the env file, the ones refused once
    and waiting for a second answer).

    A first refusal does not stand: its provider is asked again at the next check, and at each one
    after it until it answers plainly. One odd answer is then not what Leon is told. A credential
    whose provider did not answer keeps the answer it had.
    """
    here = lambda name: name in CREDENTIALS and bool(env.get(name))
    answers = {name: why for name, why in known.items() if here(name)}
    again = [name for name in waiting if here(name) and name not in asked]
    for name, why in asked.items():
        if not here(name):
            continue
        if not why or answers.get(name) or name in waiting:
            answers[name] = why
        else:
            again.append(name)
    return answers, again


def state_before(
    decided: dict[str, Any], was: dict[str, Any], waiting: list[dict[str, str]]
) -> dict[str, Any]:
    """The state a check has decided on, as it stands while `waiting` repairs have not run yet.

    `evaluate` records every repair it orders. Saved like that before the first one runs, a check
    cut off there would leave the others on record as made: not tried again for hours, and told as
    "I restarted it, and it did not help". So each is put on record just before it runs.
    """
    repairs = dict(decided.get("repairs") or {})
    problems = dict(decided.get("problems") or {})
    for action in waiting:
        key = action["problem"]
        before = (was.get("repairs") or {}).get(key)
        if before is None:
            repairs.pop(key, None)
        else:
            repairs[key] = before
        entry = dict(problems.get(key) or {})
        acted = ((was.get("problems") or {}).get(key) or {}).get("acted")
        if acted is None:
            entry.pop("acted", None)
        else:
            entry["acted"] = acted
        if key in problems:
            problems[key] = entry
    return {**decided, "repairs": repairs, "problems": problems}


def switched_off(key: str, obs: dict[str, Any]) -> bool:
    """Whether the problem is about a daemon someone has since disabled."""
    family, _, rest = key.partition(":")
    if family not in ("unit", "daemon", "service", "pairing", "crashing"):
        return False
    return (obs.get("units") or {}).get(rest.split("/", 1)[0]) == "disabled"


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
    """A time as Slack shows it in the reader's own time zone, with UTC for where it does not.
    A number no calendar holds is said to be that, and does not end the check that words it."""
    try:
        fallback = time.strftime("%b %d at %H:%M UTC", time.gmtime(at))
        return f"<!date^{int(at)}^{{date_short_pretty}} at {{time}}|{fallback}>"
    except (OverflowError, ValueError, OSError):
        return "at a time that cannot be read"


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
        code = run.get("errorCode")
        if isinstance(code, str) and code in PROVIDER_LIMIT_CODES:
            limited = True
            error = str(run.get("error") or "")
            if code == "provider_quota" and error and not hint:
                lines = [line.strip() for line in error.splitlines() if line.strip()]
                own = [line for line in lines if not line.startswith("ACP agent reported")]
                hint = " ".join(own or lines)[:300]
        elif status in ("failed", "timed_out"):
            # Another kind of failure came after the limit, so the limit is not what stops it now.
            if not limited:
                break
        # A run that was stopped (by an operator, or by the gateway for a newer message of Leon's)
        # says nothing of the provider: the runs before it still speak. Read as the end of the
        # limit, it would call the limit over between a stopped run and the next refused one.
    return hint if limited else None


def observed(key: str, obs: dict[str, Any], current: dict[str, str] | None = None) -> bool:
    """Whether this check could have seen the problem. `current` is what it did find.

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
        # Taken again only when the route that refused it has answered: one that gives no answer
        # for a check says nothing about the key.
        return obs.get("api") is True and obs.get("plugin") is not None
    if key == "plugin_not_ready":
        return obs.get("api") is True and obs.get("apiKey") is not False
    if key == "gateway_unhealthy":
        return obs.get("api") is True and obs.get("plugin") == "ready"
    if key == "gateway_unknown":
        # Known again only when the gateway has answered and nothing else is wrong with it: a
        # gateway that is broken at this check does not say what it knows of Paperclip.
        found = find_problems(obs) if current is None else current
        return isinstance(obs.get("gateway"), dict) and "gateway_unhealthy" not in found
    if key == "systemd_silent":
        return isinstance(obs.get("unitsUnknown"), list)
    if key == "turn_failures":
        # Over only when a turn has worked: the gateway's count starts at nothing each time the
        # plugin is loaded again, which the watchdog does itself.
        gateway = obs.get("gateway")
        last = gateway.get("lastTurn") if isinstance(gateway, dict) else None
        return isinstance(last, dict) and last.get("ok") is True
    if key in ("replies_unposted", "gateway_stuck"):
        return isinstance(obs.get("gateway"), dict)
    if key == "provider_limit":
        return isinstance(obs.get("runs"), list)
    if key == "usage_high" or key.startswith("usage_high:"):
        # It gives way to the limit when that is reached, and is not over then. Nor is it over
        # when the reset has come within hours and as much is used as before.
        still = obs.get("usageStillHigh")
        return (
            isinstance(obs.get("usage"), list)
            and key not in (still if isinstance(still, list) else [])
            and provider_limit(obs.get("runs")) is None
        )
    if key.startswith("connection:"):
        return isinstance(obs.get("connections"), dict)
    if key.startswith(("waiting:", "waiting_status:")):
        # Over when Linear has answered and the issue is no longer there, not when it was not asked.
        return isinstance(obs.get("waiting"), dict)
    if key.startswith("parked:"):
        # Over when Linear has answered and the issue is no longer in it, not when it was not asked.
        return isinstance(obs.get("parked"), dict)
    if key.startswith("far_end:"):
        # Over only by an answer: a far end whose server did not answer keeps what it said last.
        return isinstance(obs.get("farEnds"), dict)
    if key.startswith("peer_offline:"):
        # Over when Tailscale has answered and says the machine is connected, not when it did not.
        return isinstance(obs.get("peers"), dict)
    family, _, rest = key.partition(":")
    if family in ("unit", "daemon", "service", "pairing", "crashing"):
        name, _, part = rest.partition("/")
        # The daemons run in the container: while it is down, nothing is known about them.
        if obs.get("container") != "running" or obs.get("docker") is False:
            return False
        if family == "pairing":
            return isinstance(obs.get("unpaired"), list)
        units = obs.get("units") or {}
        if family == "crashing":
            # A daemon that says it has no pairing ends for that reason, however long it is watched.
            if name in (obs.get("unpairedLately") or []):
                return False
            # Over when the daemon runs and systemd has counted no restart for the time it is
            # counted over. After a restart of the container the counting has only begun, and says
            # nothing yet. One that stopped for good is the unit's problem from then on.
            watched = (obs.get("crashWatched") or {}).get(name, 0)
            return (
                name in (obs.get("unitRestarts") or {})
                and units.get(name) == "active"
                and watched >= RESTART_WATCHED
            )
        # A lost pairing is told alone, and hides what else is wrong with the daemon.
        if name in pairing_explains(obs):
            return False
        # So is a daemon that keeps crashing.
        if family in ("unit", "daemon") and name in crash_loops(obs):
            return False
        if family == "unit":
            return name in units
        if units.get(name, "active") != "active":
            return False
        if family == "daemon":
            return name in (obs.get("daemons") or {})
        return part in ((obs.get("daemonParts") or {}).get(name) or {})
    if key.startswith("credential:"):
        # Over when its provider accepts it again, or when it was taken out of the env file.
        return isinstance(obs.get("credentials"), dict)
    if key in ("backup_failed", "backup_raw"):
        return isinstance(obs.get("backup"), dict)
    fact = {
        "failover_failing": "providerFailoverUnit",
        "backup_cost": "backupCost",
        "connections_stale": "connectionsCheckedHours",
        "plugin_files": "pluginFiles",
        "memory": "memoryAvailableMb",
        "clock": "clockSynced",
        "dump_stale": "dumpAgeHours",
        "dumps_large": "dumpsMb",
        "tailscale_key": "tailscaleKeyDays",
        "slack_auth": "slackAuth",
    }.get(key)
    return fact is None or fact in obs


def far_end_answer(status: int, body: Any) -> str | None:
    """What one call of a tool, made through its server on the host, says of what is behind the
    server: "" when the tool worked, why when it did not, None when the server gave no answer that
    can be read (which says nothing of the far end, and is the server's own health to tell).

    A tool says that it failed in the answer's `isError`, or, as Cronometer's do, in a `status` of
    its own inside the text.
    """
    if status != 200 or not isinstance(body, dict) or not isinstance(body.get("result"), dict):
        return None
    result = body["result"]
    parts = result.get("content")
    text = " ".join(
        str(part.get("text") or "")
        for part in (parts if isinstance(parts, list) else [])
        if isinstance(part, dict)
    )
    silent = "it failed and did not say why"
    if result.get("isError") is True:
        why = text or silent
    else:
        try:
            said = json.loads(text)
        except ValueError:
            said = None
        if not isinstance(said, dict) or said.get("status") != "error":
            return ""
        why = str(said.get("message") or "") or silent
    return " ".join(why.split())[:200] or silent


def far_end_due(entry: Any, now: float, every: float) -> bool:
    """Whether a far end is to be asked at this check. One never asked is, and so is one whose
    next time cannot be counted with or lies further ahead than any wait (a clock that was
    ahead)."""
    at = entry.get("next") if isinstance(entry, dict) else None
    return not finite(at) or at <= now or at > now + max(every, FAR_END_RETRY)


def far_end_after(entry: Any, answer: str | None, now: float, every: float) -> dict[str, Any]:
    """A far end's record after one question: {"why": what it said last ("" when it worked),
    "fails": how many times in a row it has failed, "next": when it is asked again}.

    A first failure is asked about again ten minutes later. No answer changes nothing but the time
    of the next question, so a far end that was failing is neither over nor counted again.
    """
    entry = entry if isinstance(entry, dict) else {}
    why = entry.get("why")
    fails = entry.get("fails")
    fails = int(fails) if finite(fails) and fails > 0 and isinstance(why, str) and why else 0
    if answer is None:
        kept: dict[str, Any] = {"next": now + FAR_END_RETRY}
        if isinstance(why, str):
            kept.update(why=why, fails=fails)
        return kept
    if not answer:
        return {"why": "", "fails": 0, "next": now + every}
    fails = min(fails + 1, 1000)
    return {"why": answer, "fails": fails, "next": now + (FAR_END_RETRY if fails < 2 else every)}


def connected_peers(status: Any, names: list[str]) -> dict[str, bool] | None:
    """Which of the named machines Tailscale says are connected (name -> yes or no). None when its
    answer cannot be read. A name is a machine's host name or the first label of its DNS name,
    whatever the case. Tailscale keeps the entry of a machine that was set up again under its old
    name, so a name counts as connected when any machine of that name is. A name no machine has
    counts as not connected."""
    peers = status.get("Peer") if isinstance(status, dict) else None
    if not isinstance(peers, dict):
        return None
    connected = {name: False for name in names}
    for peer in peers.values():
        if not isinstance(peer, dict) or peer.get("Online") is not True:
            continue
        known = {
            str(peer.get("HostName") or "").strip().lower(),
            str(peer.get("DNSName") or "").split(".")[0].strip().lower(),
        }
        for name in names:
            if name.strip().lower() in known:
                connected[name] = True
    return connected


def peers_since(was: Any, connected: dict[str, bool], now: float) -> dict[str, dict[str, float]]:
    """Since when each machine that is not connected has been so (name -> {"since"}). One that is
    connected again is forgotten, and so is one that is no longer watched. A time that cannot be
    counted with, or lies ahead of the clock, counts from now."""
    was = was if isinstance(was, dict) else {}
    kept: dict[str, dict[str, float]] = {}
    for name, on in connected.items():
        if on:
            continue
        before = was.get(name)
        since = before.get("since") if isinstance(before, dict) else None
        kept[name] = {"since": float(since) if finite(since) and since <= now else now}
    return kept


def rule_for(key: str) -> dict[str, int]:
    for family in (
        "unit", "connection", "daemon", "service", "pairing", "credential", "crashing", "usage_high",
        "waiting", "waiting_status", "parked", "peer_offline", "far_end",
    ):  # fmt: skip
        if key.startswith(family + ":"):
            return RULES[family]
    return RULES[key]


def notices(obs: dict[str, Any], state: dict[str, Any]) -> tuple[list[str], dict[str, Any]]:
    """Changes that are not problems, each told once: (messages, what to remember as seen).

    A restart shorter than six minutes is told by nobody else, and a new image is the first
    suspect when the plugin misbehaves after it.
    """
    seen = dict(state.get("seen") or {}) if isinstance(state.get("seen"), dict) else {}
    # Nothing is told during a pause. What changed in it stays unseen, and is told after it.
    paused = bool(obs.get("paused"))
    messages: list[str] = []
    boot = obs.get("bootId")
    if boot and not (paused and seen.get("bootId")):
        if seen.get("bootId") and seen["bootId"] != boot:
            minutes = obs.get("uptimeMinutes")
            ago = f" {round(minutes)} min ago" if isinstance(minutes, (int, float)) else ""
            messages.append(
                f":information_source: The Paperclip server restarted{ago}. I check the "
                "container, the plugin and the daemons as usual and report what did not come back."
            )
        seen["bootId"] = boot
    image = obs.get("imageId")
    if image and not (paused and seen.get("imageId")):
        if seen.get("imageId") and seen["imageId"] != image:
            messages.append(
                ":information_source: The Paperclip container now runs another image "
                f"(`{str(seen['imageId'])[7:19]}` before, `{str(image)[7:19]}` now), so Paperclip "
                "was updated. If the Leon plugin misbehaves from here on, suspect the update first."
            )
        seen["imageId"] = image
    return messages, seen


def crashes_between(before: list[Any], after: list[Any]) -> float:
    """How often systemd started a daemon again by itself between two looks at its count.

    `systemctl restart` starts that count at nothing. So a count that fell is a restart someone
    ordered, and what it shows now is what systemd has done since. A count that stands where it
    stood, on another process, went the same way: it fell, and rose again to the same number.
    """
    if after[1] > before[1]:
        return after[1] - before[1]
    if not counted_again(before, after):
        return 0.0
    # What it shows now was reached since. A number that does not fit in the time between was not:
    # a unit that is stopped keeps showing the count of its last run.
    fit = (after[0] - before[0]) / RESTART_EVERY + 1
    return after[1] if after[1] <= fit else 0.0


def counted_again(before: list[Any], after: list[Any]) -> bool:
    """Whether systemd's count of a daemon's restarts started at nothing between two looks: it
    fell, or it stands where it stood on another process."""
    replaced = bool(before[2]) and bool(after[2]) and before[2] != after[2]
    return after[1] < before[1] or (after[1] == before[1] and replaced)


def restart_history(obs: dict[str, Any], state: dict[str, Any], now: float) -> dict[str, Any]:
    """systemd's count of its own restarts of each daemon, as read at the checks of the last
    quarter of an hour: {"container": when the container started, "units": {name: [[when, count,
    which process]]}}.

    The daemons run in the container, and every one of them ends and is started again while it is
    down. So nothing is counted then, and the counting starts anew when the container has.
    """
    kept = state.get("restarts") if isinstance(state.get("restarts"), dict) else {}
    started = obs.get("containerStartedAt")
    hosted = obs.get("container") == "running" and obs.get("docker") is not False
    if not hosted or not started:
        return {"container": kept.get("container"), "units": {}}
    before = kept.get("units") if kept.get("container") == started else None
    units: dict[str, list[list[Any]]] = {}
    for name, samples in (before.items() if isinstance(before, dict) else []):
        units[str(name)] = [
            [float(sample[0]), float(sample[1]), str(sample[2]) if len(sample) == 3 else ""]
            for sample in (samples if isinstance(samples, list) else [])
            if isinstance(sample, list)
            and len(sample) in (2, 3)
            and all(finite(part) for part in sample[:2])
            and 0 <= now - sample[0] < RESTART_WINDOW
        ]
    counts = obs.get("unitRestarts")
    starts = obs.get("unitStarts") if isinstance(obs.get("unitStarts"), dict) else {}
    for name, count in (counts.items() if isinstance(counts, dict) else []):
        samples = units.setdefault(str(name), [])
        if finite(count) and not (samples and samples[-1][0] == now):
            samples.append([now, float(count), str(starts.get(name) or "")])
    return {"container": started, "units": {name: kept for name, kept in units.items() if kept}}


def with_record(obs: dict[str, Any], state: dict[str, Any], now: float) -> dict[str, Any]:
    """What this check saw, with what only the record can add to it.

    How often systemd has restarted a daemon lately: three times in a quarter of an hour is a daemon
    that keeps crashing, and it goes on counting as one while systemd still restarts it at all.

    A pairing that was lost, at a check that could not read the daemon's log: it is over only when
    the daemon registers again, so it is still lost, and the daemon is still not restarted for it.

    A key that Paperclip refused, at a check its route did not answer: likewise.
    """
    known = state.get("problems") if isinstance(state.get("problems"), dict) else {}
    seen = dict(obs)
    crashing: dict[str, int] = {}
    watched: dict[str, float] = {}
    for name, samples in restart_history(obs, state, now)["units"].items():
        times = int(sum(crashes_between(a, b) for a, b in zip(samples, samples[1:])))
        if times >= CRASHES_TO_TELL or (times >= 1 and f"crashing:{name}" in known):
            crashing[name] = times
        # Watched since the count last started at nothing: what it had counted until then, and
        # whether the daemon ended once more just before, went with it.
        since = samples[0][0]
        for before, after in zip(samples, samples[1:]):
            if counted_again(before, after):
                since = after[0]
        watched[name] = samples[-1][0] - since
    seen["crashing"] = crashing
    seen["crashWatched"] = watched
    # What this check did not see and the record still holds. It is kept as it is: a check that
    # could not look counts nothing and tells nothing.
    carried: list[str] = []
    lost = sorted(key.split(":", 1)[1] for key in known if key.startswith("pairing:"))
    if not isinstance(obs.get("unpaired"), list) and lost:
        seen["unpaired"] = lost
        carried += [f"pairing:{name}" for name in lost]
    if not isinstance(obs.get("unpairedLately"), list) and lost:
        # The daemon's log could not be read: it may still say so at each start.
        seen["unpairedLately"] = lost
    if "api_key" in known and obs.get("api") is True and obs.get("plugin") is None:
        # Paperclip refused the key, and the route that did gives no answer now: refused still,
        # for all that is known. Else the plugin would be "not answering", and enabled for it.
        if "apiKey" not in seen:
            seen["apiKey"] = False
            carried.append("api_key")
    seen["carried"] = carried
    return seen


def not_ahead(record: Any, now: float) -> Any:
    """A record of problems or repairs with no time in it later than now. A clock that was ahead
    and has been put right would otherwise hold a repair back for as long as it was ahead."""
    if not isinstance(record, dict):
        return {}
    mended: dict[str, Any] = {}
    for key, entry in record.items():
        if not isinstance(entry, dict):
            continue
        mended[str(key)] = {
            field: min(value, now)
            if field in ("since", "at", "toldAt", "alertedAt", "actedAt")
            and isinstance(value, (int, float))
            and not isinstance(value, bool)
            else value
            for field, value in entry.items()
        }
    return mended


def counted_anew(entry: dict[str, Any]) -> dict[str, Any]:
    """A problem on record whose checks in a row start at nothing again."""
    return {**{field: value for field, value in entry.items() if field != "row"}, "count": 0}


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
    """Returns (repairs to make, messages for Leon, the state to keep).

    The state keeps the problems seen and, apart from them, the repairs made. A problem that goes
    away for one check and comes back is new, but its repair is not forgotten: the least time
    between two repairs holds, and Leon hears that it came back.
    """
    state = {
        **state,
        "problems": not_ahead(state.get("problems"), now),
        "repairs": not_ahead(state.get("repairs"), now),
    }
    known: dict[str, Any] = dict(state["problems"])
    actions: list[dict[str, str]] = []
    alerts: list[str] = []
    # Until 2026-12-08 the warning about the allowance had one key, whichever allowance it was,
    # and the record did not say which. It was the one that is high now, so the warning goes on
    # as that one's and is not told a second time. With no reading at this check it keeps its
    # old name until there is one.
    old = known.pop("usage_high", None)
    if old:
        usage = state.get("usage") if isinstance(state.get("usage"), dict) else {}
        still = obs.get("usageStillHigh") if isinstance(obs.get("usageStillHigh"), list) else []
        named = usage_warned(usage.get("warned")) or [key for key in still if isinstance(key, str)]
        known.setdefault(named[0] if named else "usage_high", old)

    if obs.get("paused"):
        # Someone is working on the host. Keep what is known, do nothing, and count from nothing
        # afterwards: what the pause left behind is not repaired at the first look.
        waiting = {key: counted_anew(entry) for key, entry in known.items()}
        # systemd's count of each daemon's restarts is read all the same: a daemon that ended
        # during the pause has not stopped crashing because nobody was told.
        restarts = restart_history(obs, state, now)
        return [], [], {**state, "problems": waiting, "restarts": restarts, "checkedAt": now}

    repairs: dict[str, Any] = {
        key: dict(repair)
        for key, repair in (state.get("repairs") or {}).items()
        if isinstance(repair, dict) and now - float(repair.get("at") or 0) < REPAIRS_KEPT
    }
    for key, entry in known.items():
        # What a watchdog before this one kept with the problem.
        at = float(entry.get("actedAt") or 0)
        if at and key not in repairs and now - at < REPAIRS_KEPT:
            repairs[key] = {"at": at, "kind": entry.get("acted")}

    restarts = restart_history(obs, state, now)
    obs = with_record(obs, state, now)
    current = find_problems(obs)
    problems: dict[str, Any] = {}

    carried = obs.get("carried") if isinstance(obs.get("carried"), list) else []
    for key, text in current.items():
        if key in carried and key in known:
            problems[key] = known[key]
            continue
        entry = dict(known.get(key) or {"since": now, "count": 0})
        entry["count"] = int(entry.get("count", 0)) + 1
        entry["text"] = text
        tries = entry["count"]
        if key.startswith("daemon:"):
            # The checks that earn a restart are checks of one process. One that systemd, a deploy
            # or a person has replaced since the last look is counted from its own first. What
            # Leon is told counts on: that the daemon does not work is as true of the next one.
            process = (obs.get("unitStarts") or {}).get(key.split(":", 1)[1])
            tries = int(entry.get("row", entry["count"] - 1)) + 1
            if process is not None:
                if entry.get("process") not in (None, process):
                    tries = 1
                entry["process"] = process
            entry["row"] = tries
        rule = rule_for(key)
        alerted = float(entry.get("alertedAt") or 0)

        action = action_for(key)
        ordered = False
        if action and tries >= rule.get("act", 10**9):
            # A container still starting is not restarted: Paperclip takes minutes to come up.
            starting = key == "api_down" and obs.get("containerHealth") != "unhealthy"
            repair = repairs.get(key) or {}
            last = float(repair.get("at") or 0)
            told = float(repair.get("toldAt") or 0)
            if starting:
                pass
            elif now - last >= rule.get("cooldown", 0):
                actions.append({**action, "problem": key})
                repairs[key] = {"at": now, "kind": action["kind"], "toldAt": told}
                entry["acted"] = action["kind"]
                ordered = True
            elif not entry.get("acted") and not alerted and now - told >= REMIND_AFTER:
                # It went away after the repair and is back before the next one is due.
                did = ACTION_TEXT.get(str(repair.get("kind") or ""), "repaired it")
                alerts.append(
                    f":warning: {text} It is back {int((now - last) // 60)} min after I {did},"
                    " so that did not last, and I wait before I do it again."
                )
                repairs[key] = {**repair, "toldAt": now}
                entry["alertedAt"] = alerted = now

        remind = rule.get("remind", REMIND_AFTER)
        again = bool(alerted) and remind > 0 and now - alerted >= remind
        if entry["count"] >= rule["alert"] and (not alerted or again):
            # Only a repair still on record, made while this problem lasted, is one that did not
            # help. One ordered at this very check has not had the time to help or not.
            made = repairs.get(key) or {}
            recent = float(made.get("at") or 0) >= float(entry["since"])
            did = ACTION_TEXT.get(str(entry.get("acted") or "")) if recent and not ordered else None
            minutes = int((now - float(entry["since"])) // 60)
            lasting = f" (for {minutes} min)" if alerted else ""
            tried = f" I {did}, and it did not help." if did and not alerted else ""
            alerts.append(f":warning: {text}{lasting}{tried}")
            entry["alertedAt"] = now
        problems[key] = entry

    for key, entry in known.items():
        if key in current:
            continue
        if switched_off(key, obs):
            # Someone turned the daemon off. That is not a recovery, and nothing is left to say.
            continue
        if not observed(key, obs, current):
            # Kept, until a check can look again. Where there is a repair, the count starts
            # again: several checks in a row earn a repair, a check that could not look breaks
            # the row, and what was not seen may have been replaced meanwhile (a daemon whose
            # unit was restarted is a new process, and gets its checks anew).
            problems[key] = counted_anew(entry) if action_for(key) else entry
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

    if any(action["kind"] == "restart_container" for action in actions):
        # Every daemon in the container starts again with it: what was counted against the old
        # processes is not held against the new ones.
        for key, entry in problems.items():
            if key.startswith(("unit:", "daemon:")):
                problems[key] = counted_anew(entry)

    return actions, alerts, {
        **state,
        "problems": problems,
        "repairs": repairs,
        "restarts": restarts,
        "checkedAt": now,
    }


# --------------------------------------------------------------------------------------------
# Observing and acting
# --------------------------------------------------------------------------------------------


def run(
    cmd: list[str], timeout: int = 30, env: dict[str, str] | None = None, stdin: str | None = None
) -> tuple[int, str]:
    try:
        done = subprocess.run(
            cmd,
            input=stdin,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=timeout,
            env={**os.environ, **(env or {})},
            check=False,
        )
        return done.returncode, done.stdout.strip()
    except (subprocess.TimeoutExpired, OSError) as err:
        return 255, str(err)


def timed_job(shown: str, timer: str, enabled: str, off: bool = False) -> dict[str, str] | None:
    """What systemd says of a job that a timer runs: {"timer": the timer's state, "result": how
    the job's last run ended}. None when systemd did not say, which is no answer.

    `shown` is `systemctl show -p LoadState -p Result <job>.service`, `timer` what `is-active` says
    of its timer, `enabled` what `is-enabled` says of a timer that is not active. A host without
    the job has the timer "absent", and one where it was turned off (`systemctl disable --now`, or
    `off`: the job's own setting) has it "disabled". Neither is a job that stopped working.
    """
    said = dict(line.split("=", 1) for line in shown.splitlines() if "=" in line)
    loaded = said.get("LoadState", "")
    if loaded == "not-found":
        return {"timer": "absent", "result": ""}
    if loaded != "loaded" or not said.get("Result"):
        return None
    state = timer.splitlines()[0].strip() if timer else ""
    if state not in UNIT_STATES:
        return None
    if off:
        state = "disabled"
    elif state != "active":
        turned = enabled.splitlines()[0].strip() if enabled else ""
        if turned not in UNIT_ENABLEMENT:
            return None
        if turned in UNIT_OFF:
            state = "disabled"
    return {"timer": state, "result": said["Result"]}


def read_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        text = Path(path).read_text(encoding="utf-8", errors="replace")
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
        # The Grok box's status in the daemon's answer, as `daemons` last read it. None: not read.
        self.grok_box: dict[str, Any] | None = None
        # Those of them whose log said so within the time restarts are counted over. None: the
        # log was not read.
        self.unpaired_lately: list[str] | None = None
        # The daemons whose log was read and says nothing of their pairing either way.
        self.pairing_unsaid: list[str] | None = None
        # When Paperclip last checked one of its connections, as `connections` last read it.
        self.connections_checked: float | None = None
        self.token = ""
        try:
            self.token = Path(config["tokenFile"]).read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            pass
        self._plugin_env: dict[str, str] | None = None
        # Whether the plugin's env file could be read. False: nothing is known of what it holds.
        self.plugin_env_read = True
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
                # The place is kept for the checks at which Docker does not answer: the plugin's
                # env file holds the token that tells Leon so.
                cache = str(self.config.get("volumeCache") or "")
                try:
                    if code == 0 and out:
                        self._volume = out
                        kept = Path(cache) if cache else None
                        if kept and (
                            not kept.exists()
                            or kept.read_text(encoding="utf-8", errors="replace") != out
                        ):
                            kept.write_text(out, encoding="utf-8")
                    elif cache:
                        self._volume = (
                            Path(cache).read_text(encoding="utf-8", errors="replace").strip()
                        )
                except OSError:
                    pass
        return self._volume

    def plugin_env(self) -> dict[str, str]:
        if self._plugin_env is None:
            path = str(self.config.get("pluginEnvFile") or "")
            if not path and self.volume():
                path = os.path.join(self.volume(), "leon-plugin", "env")
            # A file that is not there is not an empty one: its credentials are not "taken out".
            self.plugin_env_read = bool(path) and os.path.isfile(path)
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
        self.connections_checked = None
        for connection in found:
            if not isinstance(connection, dict):
                continue
            if connection.get("status") != "active" or connection.get("enabled") is not True:
                continue
            at = iso_time(connection.get("healthCheckedAt"))
            if at is not None:
                self.connections_checked = max(self.connections_checked or 0.0, at)
            health = str(connection.get("healthStatus") or "unchecked")
            if health in CONNECTION_FINE:
                continue
            why = str(connection.get("healthMessage") or health).strip().rstrip(".")
            broken[str(connection.get("name") or connection.get("id"))[:60]] = why[:160]
        return broken

    def daemons(
        self, units: dict[str, str]
    ) -> tuple[dict[str, str | None], dict[str, dict[str, str]]]:
        """What the running daemons say about their own work: (name -> what is wrong, or None when
        it works; name -> its parts that do not work and that no restart mends). A daemon that is
        not running, or that could not be asked, is left out of both."""
        config = self.config
        now = time.time()
        stale = float(config["daemonStaleMinutes"])
        running = {name for name, state in units.items() if state == "active"}
        asked: dict[str, str | None] = {}
        parts: dict[str, dict[str, str]] = {}
        self.grok_box = None

        home = str(config.get("beeperdHome") or "")
        if home and "beeperd" in running:
            code, out = run(
                ["docker", "exec", "-u", "node", "-e", f"BEEPERD_HOME={home}"]
                + ["-e", "PAPERCLIP_HOME=/paperclip", self.container, f"{home}/bin/beeperd", "status"],
                timeout=20,
            )
            try:
                status: Any = json.loads(out) if code == 0 else None
            except ValueError:
                status = None
            asked["beeperd"] = beeperd_trouble(status, now, stale)
            extensions = status.get("extensions") if isinstance(status, dict) else None
            relay = extensions.get("slack22grokbot") if isinstance(extensions, dict) else None
            box = relay.get("grokBox") if isinstance(relay, dict) else None
            self.grok_box = box if isinstance(box, dict) else None
            # A daemon that does not sync says nothing about its services: they are not asked then.
            if isinstance(status, dict) and status.get("healthy") is True:
                expected = [str(name) for name in config.get("beeperdServices") or []]
                parts["beeperd"] = beeperd_parts(status, now, stale, expected)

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
        health: dict[str, str | None] = {}
        if urls:
            script = 'for u in "$@"; do curl -s -o /dev/null -m 5 -w "%{http_code}\\n" "$u" || true; done'
            code, out = run(
                ["docker", "exec", self.container, "sh", "-c", script, "sh", *urls.values()],
                timeout=10 + 6 * len(urls),
            )
            answers = out.split()
            if code == 0 and len(answers) == len(urls):
                for name, answer in zip(urls, answers):
                    health[name] = (
                        None
                        if answer == "200"
                        else "its health address "
                        + ("does not answer" if answer == "000" else f"answers HTTP {answer}")
                    )

        # The Muse daemon is asked twice: its server's health address, and its log, where the link
        # registers. The log is read whatever its state: without its pairing it may not even start.
        unit = str(config.get("museLinkUnit") or "")
        for name, why in health.items():
            if name != unit:
                asked[name] = why
        self.unpaired = None
        self.unpaired_lately = None
        self.pairing_unsaid = None
        link = ("unknown", "")
        if unit in units:
            code, out = run(
                ["journalctl", "-u", unit, "--since", "-4h", "-o", "short-unix", "--no-pager", "-q"],
                timeout=20,
            )
            if code == 0:
                lines = out.splitlines()
                lost = muse_unpaired(lines)
                self.unpaired = None if lost is None else [unit] if lost else []
                self.pairing_unsaid = [unit] if lost is None else []
                said = muse_unpaired_at(lines)
                lately = said is not None and 0 <= now - said < RESTART_WINDOW
                self.unpaired_lately = [unit] if lately else []
                link = muse_link(lines, now, stale)
        if unit in running and not self.unpaired:
            state, why = link
            refused = state == "down" and muse_link_part(why)
            if health.get(unit):
                asked[unit] = health[unit]
            elif state in ("down", "silent") and not refused:
                asked[unit] = why
            elif state == "up" and (unit in health or unit not in urls):
                asked[unit] = None
            # Else nothing is said of the daemon as a whole: one of the two could not be asked, the
            # link is down for too short a time to count, or the Muse refuses it, which no restart
            # mends. What one answer says is not taken for the other's.
            if refused:
                parts[unit] = {MUSE_LINK: why}
            elif state == "up":
                parts[unit] = {MUSE_LINK: ""}
        return asked, parts

    def usage(self) -> list[dict[str, Any]] | None:
        """How much of each allowance with a model provider is used. None when not known."""
        company = urllib.parse.quote(self.setting("companyId", "LEON_PAPERCLIP_COMPANY_ID"))
        if not company:
            return None
        code, body = self.api("GET", f"/api/companies/{company}/costs/quota-windows", timeout=45)
        return usage_windows(body) if code == 200 else None

    def waiting_issues(self) -> dict[str, Any] | None:
        """The issues in the statuses the agent picks work up from (`waiting_answer`), asked of
        Linear with the plugin's key. None when not known. It reads, and changes nothing."""
        statuses = [str(name) for name in self.config.get("pickUpStatuses") or []]
        team = str(self.config.get("linearTeam") or "")
        if not statuses or not team:
            return {"issues": {}, "missing": []}
        key = self.plugin_env().get("LINEAR_API_KEY")
        if not key:
            return None
        query = (
            "query($team: String!, $statuses: [String!]) {"
            " teams(filter: { key: { eq: $team } }) { nodes { states { nodes { name } } } }"
            " issues(first: 100, filter: { team: { key: { eq: $team } },"
            " state: { name: { in: $statuses } } }) { nodes { identifier updatedAt state { name } } } }"
        )
        status, body = self.form(
            "https://api.linear.app/graphql",
            {"query": query, "variables": {"team": team, "statuses": statuses}},
            {"Authorization": key, "Content-Type": "application/json"},
        )
        return waiting_answer(body, statuses) if status == 200 else None

    def parked_issues(self) -> dict[str, dict[str, Any]] | None:
        """The issues the sync's 15-minute timer parked in `parkedStatus` that nothing has touched
        since (`parked_answer`), asked of Linear with the plugin's key. None when not known. It
        reads, and changes nothing."""
        team = str(self.config.get("linearTeam") or "")
        status = str(self.config.get("parkedStatus") or "")
        days = self.config.get("parkedDays")
        days = days if finite(days) and days > 0 else 7
        if not team or not status:
            return {}
        key = self.plugin_env().get("LINEAR_API_KEY")
        if not key:
            return None
        now = time.time()
        query = (
            "query($team: String!, $since: DateTimeOrDuration!, $opens: String!) {"
            " comments(first: 250, filter: { createdAt: { gte: $since }, body: { startsWith: $opens },"
            " issue: { team: { key: { eq: $team } } } }) {"
            " pageInfo { hasNextPage }"
            " nodes { createdAt issue { identifier updatedAt state { name } } } } }"
        )
        since = datetime.fromtimestamp(now - days * 24 * 60 * MINUTE, timezone.utc)
        http, body = self.form(
            "https://api.linear.app/graphql",
            {
                "query": query,
                "variables": {
                    "team": team,
                    "since": since.isoformat().replace("+00:00", "Z"),
                    "opens": PARKED_OPENS,
                },
            },
            {"Authorization": key, "Content-Type": "application/json"},
        )
        return parked_answer(body, status, now) if http == 200 else None

    def ask_box_check(self, at_ms: int) -> bool:
        """Leaves the keeper the request the plugin leaves when the agent's browser fails, so it
        checks the Grok box and repairs it if it is silent. Written inside the container as the
        plugin's user, to a temporary file in the same folder and renamed, as the plugin does.
        Whether it was written."""
        request = json.dumps({"at": at_ms, "detail": BOX_CHECK_DETAIL})
        script = (
            "umask 077; d=/paperclip/leon-plugin/grok-box-browser; t=\"$d/repair-request.watchdog.$$.tmp\";"
            ' cat > "$t" && mv -f "$t" "$d/repair-request.json"'
        )
        code, _ = run(
            ["docker", "exec", "-i", "-u", "node", self.container, "sh", "-c", script], stdin=request
        )
        return code == 0

    def far_end(self, name: str) -> str | None:
        """What is behind one of the agent's tools, asked through the tool's server from inside the
        container: "" when it works, why when it does not, None when the server gave no answer or
        its token cannot be read. A server that takes the request and has not answered after 20
        seconds is an answer too: what is behind it keeps it waiting."""
        port, env_file, token_name, tool = FAR_ENDS[name][:4]
        root = self.volume()
        token = read_env_file(os.path.join(root, env_file)).get(token_name) if root else None
        if not token:
            return None
        script = (
            'curl -sS -m "$W" -o /dev/stdout -w "\\n%{http_code}" -X POST '
            '-H "Authorization: Bearer $T" -H "Content-Type: application/json" '
            '-H "Accept: application/json, text/event-stream" -d "$B" "$U"'
        )
        call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call"}
        call["params"] = {"name": tool, "arguments": {}}
        code, out = run(
            ["docker", "exec", "-e", "T", "-e", "U", "-e", "B", "-e", "W"]
            + [self.container, "sh", "-c", script],
            timeout=30,
            env={"T": token, "U": f"http://127.0.0.1:{port}/mcp", "B": json.dumps(call), "W": "20"},
        )
        if code == 28:  # curl's own: the time ran out with the request taken
            return "no answer within 20 seconds"
        if code != 0:
            return None
        body, _, status = out.rpartition("\n")
        try:
            parsed: Any = json.loads(body) if body else None
        except ValueError:
            parsed = None
        return far_end_answer(int(status) if status.isdigit() else 0, parsed)

    def peers_online(self, names: list[str]) -> dict[str, bool] | None:
        """Which of these machines Tailscale says are connected. None when it does not answer."""
        code, out = run(["tailscale", "status", "--json"], timeout=15)
        if code != 0:
            return None
        try:
            return connected_peers(json.loads(out), names)
        except ValueError:
            return None

    def tailscale_key_days(self) -> tuple[bool, float | None]:
        """(Whether Tailscale answered, days until the host's key expires or None when it has no
        expiry)."""
        code, out = run(["tailscale", "status", "--json"], timeout=15)
        if code != 0:
            return False, None
        try:
            expiry = (json.loads(out).get("Self") or {}).get("KeyExpiry")
            if not expiry:
                return True, None
            at = time.mktime(time.strptime(str(expiry)[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
        except (ValueError, AttributeError):
            return False, None
        return True, (at - time.time()) / 86400

    def unit_processes(self, units: list[str]) -> tuple[dict[str, int], dict[str, str]]:
        """What systemd says of each daemon's process: (name -> how often it has started it again
        by itself, name -> when the one that runs now started). A daemon it says nothing of is in
        neither."""
        restarts: dict[str, int] = {}
        starts: dict[str, str] = {}
        if not units:
            return restarts, starts
        code, out = run(
            ["systemctl", "show", "-p", "Id", "-p", "NRestarts"]
            + ["-p", "ExecMainStartTimestampMonotonic"]
            + units,
            timeout=10,
        )
        if code != 0:
            return restarts, starts
        # One block of `Name=value` lines for each unit, with an empty line between two.
        for block in out.split("\n\n"):
            said = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
            name = said.get("Id", "").removesuffix(".service")
            if name not in units:
                continue
            if said.get("NRestarts", "").isdigit():
                restarts[name] = int(said["NRestarts"])
            if said.get("ExecMainStartTimestampMonotonic", "").isdigit():
                starts[name] = said["ExecMainStartTimestampMonotonic"]
        return restarts, starts

    def setting(self, name: str, env_name: str) -> str:
        return str(self.config.get(name) or self.plugin_env().get(env_name) or "")

    def api(
        self, method: str, path: str, timeout: int = 20, token: str | None = None
    ) -> tuple[int, Any]:
        """Calls Paperclip's API from inside its container, as the watchdog or with the token given.
        Returns (HTTP status, parsed body)."""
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
                "T": self.token if token is None else token,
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
        unknown: list[str] = []
        for unit in config["units"]:
            _, state = run(["systemctl", "is-active", unit], timeout=10)
            state = state.splitlines()[0].strip() if state else ""
            if state not in UNIT_STATES:
                # systemd did not answer in time. That is no state, and nothing is restarted for it.
                unknown.append(unit)
                continue
            if state != "active":
                # `systemctl disable --now` is how a daemon is turned off (its README says so).
                # Whether it was is part of the state: without that answer there is none.
                _, enabled = run(["systemctl", "is-enabled", unit], timeout=10)
                enabled = enabled.splitlines()[0].strip() if enabled else ""
                if enabled not in UNIT_ENABLEMENT:
                    unknown.append(unit)
                    continue
                if enabled in UNIT_OFF:
                    state = "disabled"
            units[unit] = state
        obs["unitRestarts"], obs["unitStarts"] = self.unit_processes(list(config["units"]))
        for unit in [unit for unit, state in units.items() if state == "active"]:
            # Which process it is belongs to what is known of a running daemon: the checks that
            # earn it a restart are checks of one process. Without that there is no state either.
            if unit not in obs["unitStarts"]:
                del units[unit]
                unknown.append(unit)
        obs["units"] = units
        obs["unitsUnknown"] = unknown
        failover = load_json(str(config.get("providerFailoverFile") or ""))
        if failover.get("active") in ("backup", "primary"):
            obs["providerFailover"] = failover["active"]
        cost = backup_cost(failover, time.time())
        if cost is not None:
            obs["backupCost"] = cost
        obs["backupCostLimit"] = config.get("backupCostWarnPercent")
        job = str(config.get("providerFailoverUnit") or "")
        if job:
            code, shown = run(
                ["systemctl", "show", "-p", "LoadState", "-p", "Result", f"{job}.service"],
                timeout=10,
            )
            _, timer = run(["systemctl", "is-active", f"{job}.timer"], timeout=10)
            enabled = ""
            if timer.strip() != "active":
                _, enabled = run(["systemctl", "is-enabled", f"{job}.timer"], timeout=10)
            # `"failover": "off"` in the settings is how provider_failover.py is turned off.
            off = str(config.get("failover")) == "off"
            switch = timed_job(shown, timer, enabled, off) if code == 0 else None
            if switch is not None:
                obs["providerFailoverUnit"] = switch

        code, out = run(
            [
                "docker",
                "inspect",
                "--format",
                "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}"
                " {{.Image}} {{.State.StartedAt}}",
                self.container,
            ]
        )
        if code != 0:
            docker_code, _ = run(["docker", "version", "--format", "{{.Server.Version}}"])
            # 255 is a question that did not end. Docker then does not answer, whatever it says to
            # another: only an answer to this one says that the container is missing.
            obs["docker"] = docker_code == 0 and code != 255
            obs["container"] = "missing" if obs["docker"] else None
            return obs
        obs["docker"] = True
        status, health, image, started = (out.split(" ") + ["", "", ""])[:4]
        obs["container"] = status
        obs["containerHealth"] = health
        if image:
            obs["imageId"] = image
        if started:
            obs["containerStartedAt"] = started
        if status != "running":
            return obs
        obs["daemons"], obs["daemonParts"] = self.daemons(units)
        if self.grok_box is not None:
            obs["grokBox"] = self.grok_box
        if self.unpaired is not None:
            obs["unpaired"] = self.unpaired
        if self.unpaired_lately is not None:
            obs["unpairedLately"] = self.unpaired_lately
        if self.pairing_unsaid is not None:
            obs["pairingUnsaid"] = self.pairing_unsaid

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
            code, _ = self.api("POST", f"/api/plugins/{key}/enable", timeout=30)
            return f"enable plugin -> HTTP {code}"
        if kind == "reload_plugin":
            # At the longest this takes 40 + 3 + 4 x 43 s, inside what the unit allows a check.
            first, _ = self.api("POST", f"/api/plugins/{key}/disable", timeout=30)
            # Paperclip's file watcher must settle while the plugin is disabled.
            time.sleep(3)
            second = 0
            for _ in range(4):
                second, _ = self.api("POST", f"/api/plugins/{key}/enable", timeout=30)
                if second == 200:
                    break
                time.sleep(3)
            return f"reload plugin -> disable HTTP {first}, enable HTTP {second}"
        if kind == "restart_unit":
            code, out = run(["systemctl", "restart", action["unit"]], timeout=90)
            return f"restart {action['unit']} -> {code} {out}"
        if kind == "restart_container":
            # A container that stops ends the daemons in it without a warning. Those that must
            # finish what they are doing are stopped through systemd first, which asks them to.
            stopped = []
            for unit in self.config.get("stopBeforeRestart") or []:
                if run(["systemctl", "is-active", str(unit)], timeout=10)[1] == "active":
                    run(["systemctl", "stop", str(unit)], timeout=45)
                    stopped.append(str(unit))
            code, out = run(["docker", "restart", "-t", "60", self.container], timeout=120)
            for unit in stopped:
                run(["systemctl", "start", "--no-block", unit], timeout=20)
            return f"restart container -> {code} {out}" + (
                f" (stopped before, started after: {', '.join(stopped)})" if stopped else ""
            )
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
        except NO_ANSWER as err:
            return {"ok": False, "error": f"unreachable: {err}", "unreachable": True}

    def slack_auth(self) -> tuple[bool | None, str]:
        """Whether Slack accepts the Paperclip bot's token. None when Slack could not be asked."""
        names = self.config["slackTokenNames"]
        token = self.plugin_env().get(names[0], "") if names else ""
        if not token:
            return None, ""
        body = self.slack(token, "auth.test", {})
        if body.get("ok"):
            return True, ""
        # A Slack that is down or busy answers other errors, and they pass by themselves.
        error = str(body.get("error") or "")
        return (False, error) if error in SLACK_REFUSED else (None, "")

    def form(self, url: str, fields: dict[str, Any] | None, headers: dict[str, str]) -> tuple[int, Any]:
        """One request to a provider: (HTTP status, parsed body). (0, None) when it did not answer."""
        data = None
        if fields is not None:
            json_body = headers.get("Content-Type") == "application/json"
            data = (json.dumps(fields) if json_body else urllib.parse.urlencode(fields)).encode()
        try:
            # An address without `https://` is refused here, as a ValueError.
            request = urllib.request.Request(url, data=data, headers=headers)
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as err:
            try:
                return err.code, json.load(err)
            except NO_ANSWER:
                return err.code, None
        except NO_ANSWER:
            return 0, None

    def credential(self, kind: str, value: str, env: dict[str, str]) -> str | None:
        """What its provider says to one saved credential: "" when it takes it, why when it refuses
        it for good, None when it did not answer plainly. Each question is one a client asks anyway
        and changes nothing: none of these providers replaces a token when it is used."""
        if kind == "slack":
            body = self.slack(value, "auth.test", {})
            if body.get("ok"):
                return ""
            error = str(body.get("error") or "")
            return error if error in SLACK_REFUSED else None
        if kind == "linear":
            status, body = self.form(
                "https://api.linear.app/graphql",
                {"query": "{ viewer { id } }"},
                {"Authorization": value, "Content-Type": "application/json"},
            )
            if status == 200 and isinstance(body, dict) and (body.get("data") or {}).get("viewer"):
                return ""
            return "HTTP 401" if status == 401 else None
        if kind in ("dropbox", "google"):
            fields = {"grant_type": "refresh_token", "refresh_token": value}
            if kind == "dropbox":
                url = "https://api.dropboxapi.com/oauth2/token"
                fields["client_id"] = env.get("DROPBOX_TASK_MEMORY_APP_KEY", "")
            else:
                url = "https://oauth2.googleapis.com/token"
                fields["client_id"] = env.get("GMAIL_FEED_GOOGLE_CLIENT_ID", "")
                fields["client_secret"] = env.get("GMAIL_FEED_GOOGLE_CLIENT_SECRET", "")
            if not fields["client_id"]:
                return None
            status, body = self.form(url, fields, {})
            if status == 200 and isinstance(body, dict) and body.get("access_token"):
                return ""
            error = str(body.get("error") or "") if isinstance(body, dict) else ""
            return error if status in (400, 401) and error in OAUTH_REFUSED else None
        if kind == "autolinear":
            base = env.get("AUTOLINEAR_URL") or str(self.config.get("autolinearUrl") or "")
            if not base:
                return None
            # What the plugin itself asks before it posts a routine's run. It changes nothing.
            status, _ = self.form(
                base.rstrip("/").removesuffix("/intake") + "/routine-channels",
                None,
                {"Authorization": f"Bearer {value}", "User-Agent": "paperclip-watchdog/1.0"},
            )
            return "" if status == 200 else "HTTP 401" if status == 401 else None
        if kind == "paperclip":
            company = str(self.config.get("companyId") or env.get("LEON_PAPERCLIP_COMPANY_ID") or "")
            if not company:
                return None
            # What the gateway itself asks to follow a run, for its own agent when that is known,
            # so a key that may read only that agent's runs is not called refused. It changes
            # nothing.
            agent = str(self.config.get("agentId") or env.get("LEON_PAPERCLIP_AGENT_ID") or "")
            query = urllib.parse.urlencode({**({"agentId": agent} if agent else {}), "limit": 1})
            path = f"/api/companies/{urllib.parse.quote(company)}/heartbeat-runs?{query}"
            status, _ = self.api("GET", path, timeout=10, token=value)
            return "" if status == 200 else f"HTTP {status}" if status in (401, 403) else None
        if kind == "1password":
            cli = str(self.config.get("onePasswordCli") or "")
            if not cli:
                return None
            # Its errors go to stderr, which `run` does not keep.
            code, out = run(
                ["docker", "exec", "-u", "node", "-e", "OP_SERVICE_ACCOUNT_TOKEN", self.container]
                + ["sh", "-c", 'exec "$0" whoami --format json 2>&1', cli],
                timeout=30,
                env={"OP_SERVICE_ACCOUNT_TOKEN": value},
            )
            if code == 0 and "SERVICE_ACCOUNT" in out:
                return ""
            said = out.lower()
            words = ("401", "403", "unauthorized", "forbidden", "expired", "revoked", "deleted")
            # What a network that fails says, a certificate that expired among it.
            network = ("x509", "certificate", "tls", "dial tcp", "no such host", "timeout", "timed out")
            # 255 is a command that did not run or did not end; Docker's own failures are 125 to 127.
            refused = (
                code not in (0, 125, 126, 127, 255)
                and any(word in said for word in words)
                and not any(word in said for word in network)
            )
            return "its sign-in is refused" if refused else None
        return None

    def credentials(self, only: list[str] | None = None) -> dict[str, str]:
        """The plugin's saved credentials as their providers take them now: name -> "" or why it is
        refused. One that is not set, or whose provider did not answer plainly, is left out."""
        env = self.plugin_env()
        answers: dict[str, str] = {}
        for name, (kind, _, _) in CREDENTIALS.items():
            if (only is None or name in only) and env.get(name):
                answer = self.credential(kind, env[name], env)
                if answer is not None:
                    answers[name] = answer
        return answers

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
        try:
            # An address without `https://` is refused here, as a ValueError.
            request = urllib.request.Request(
                url,
                data=json.dumps(report).encode(),
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                    "User-Agent": "paperclip-watchdog/1.0",
                },
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                body = json.load(response)
        except urllib.error.HTTPError as err:
            return {"ok": False, "error": f"HTTP {err.code}", "slack": "", "checking": True}
        except NO_ANSWER as err:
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


def attempt(ask: Any, otherwise: Any) -> Any:
    """What `ask` returns, or `otherwise` when it fails in a way nobody foresaw.

    For the questions a check can do without. One of them failing must not end the check before it
    has reported to the outside monitor and sent what it has to say.
    """
    try:
        return ask()
    except Exception as err:  # noqa: BLE001
        print(f"a question failed and was left out: {err!r}", file=sys.stderr, flush=True)
        return otherwise


def load_json(path: str) -> dict[str, Any]:
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8", errors="replace"))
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

    try:
        return check(args, config, host)
    except Exception as err:  # noqa: BLE001
        # A check that fails repairs and reports nothing, and may already have told the outside
        # monitor that all is well. So it says so itself, once a day, and the unit shows as failed.
        traceback.print_exc()
        if not args.status:
            # The outside monitor hears it too, and tells Leon when the checks keep failing: the
            # message from here is sent once a day, and only while Slack takes it.
            why = f"{type(err).__name__}: {err}"[:200]
            attempt(lambda: host.heartbeat({"failed": why}), None)
            attempt(lambda: tell_own_failure(config, host, err), None)
        return 1


def tell_own_failure(config: dict[str, Any], host: Host, err: Exception) -> None:
    # The mark is kept beside the state file, and under /run when that place cannot be written:
    # a disk that went read-only is one way for a check to fail, and it must not turn the one
    # message a day into one a minute.
    marks = [Path(str(config["stateFile"])).with_name("own-failure"), Path(OWN_FAILURE_FALLBACK)]
    told = 0.0
    for mark in marks:
        try:
            told = max(told, mark.stat().st_mtime)
        except OSError:
            pass
    if 0 <= time.time() - told < REMIND_AFTER:
        return
    sent = host.notify(
        ":x: The watchdog's own check failed, so it repairs and reports nothing until that is"
        f" mended: `{type(err).__name__}: {str(err)[:200]}`. `journalctl -u paperclip-watchdog -n 40`"
        " on the server shows where."
    )
    for mark in marks if sent else []:
        try:
            mark.parent.mkdir(parents=True, exist_ok=True)
            mark.write_text(str(time.time()), encoding="utf-8")
            break
        except OSError:
            continue


def asked_at(record: dict[str, Any], now: float) -> float:
    """When a question was last asked, from what was kept of its answer. A time ahead of the clock
    (the clock was wrong then) counts as now, so the question is asked again when it is due."""
    at = record.get("at")
    return min(float(at), now) if isinstance(at, (int, float)) and not isinstance(at, bool) else 0.0


# No time and no count the watchdog keeps gets this large: it is the year 5138 in seconds.
LARGEST_NUMBER = 1e11


def finite(value: Any) -> bool:
    """Whether a value read from a file is a number the rules can count with: not NaN, not
    infinite, and not so large that no calendar holds it as a time."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(value) and abs(value) < LARGEST_NUMBER


def sound_answer(key: str, record: dict[str, Any]) -> bool:
    """Whether what was kept of one question's answer has the shape it is written in."""
    absent_or = lambda field, test: record.get(field) is None or test(record[field])  # noqa: E731
    if not absent_or("at", finite):
        return False
    if key == "connections":
        return absent_or("broken", lambda value: isinstance(value, dict)) and absent_or("checkedAt", finite)
    if key == "tailscale":
        return absent_or("expiresAt", finite)
    if key == "credentials":
        return absent_or("answers", lambda value: isinstance(value, dict)) and absent_or(
            "again", lambda value: isinstance(value, list)
        )
    if key == "waiting":
        return absent_or("missing", lambda value: isinstance(value, list)) and absent_or(
            "issues",
            lambda value: isinstance(value, dict)
            and all(
                isinstance(entry, dict) and isinstance(entry.get("status"), str) and finite(entry.get("since"))
                for entry in value.values()
            ),
        )
    if key == "parked":
        return absent_or(
            "issues",
            lambda value: isinstance(value, dict)
            and all(
                isinstance(entry, dict) and isinstance(entry.get("status"), str) and finite(entry.get("since"))
                for entry in value.values()
            ),
        )
    if key == "usage":
        return absent_or(
            "windows",
            lambda value: isinstance(value, list)
            and all(isinstance(window, dict) and finite(window.get("resetsAt")) for window in value),
        )
    return True


def sound(state: dict[str, Any], now: float) -> dict[str, Any]:
    """The state file as read, without what is not of the shape it is written in, and with no
    answer in it kept from a time later than now. A file someone edited, that an older watchdog
    wrote, or that a full disk cut short must not end every check from then on: a problem or a
    repair that cannot be counted with is forgotten, and found again if it is still there; an
    answer that cannot be read is asked for again. An answer stamped while the clock was ahead
    would else not be asked about again until the clock got there."""
    shapes: dict[str, type] = {
        "problems": dict, "repairs": dict, "seen": dict, "slackAuth": dict, "connections": dict,
        "tailscale": dict, "credentials": dict, "usage": dict, "restarts": dict, "waiting": dict, "parked": dict,
        "peers": dict, "farEnds": dict, "pendingAlerts": list,
    }  # fmt: skip
    kept = {key: value for key, value in state.items() if isinstance(value, shapes.get(key, object))}
    numbers = ("since", "count", "row", "at", "toldAt", "alertedAt", "actedAt")
    for key in ("problems", "repairs"):
        kept[key] = {
            str(name): entry
            for name, entry in (kept.get(key) or {}).items()
            if isinstance(entry, dict)
            and all(finite(entry[field]) for field in numbers if field in entry)
            and (key == "repairs" or "since" in entry)
        }
    for key in ("slackAuth", "connections", "tailscale", "credentials", "usage", "waiting", "parked"):
        record = kept.get(key)
        if not isinstance(record, dict):
            continue
        if not sound_answer(key, record):
            del kept[key]
        elif asked_at(record, now + 1) > now:
            kept[key] = {**record, "at": now}
    return kept


def check(args: argparse.Namespace, config: dict[str, Any], host: Host) -> int:
    obs = host.observe()
    now = time.time()
    state = sound(load_json(config["stateFile"]), now)

    # Slack is asked about the bot's token every quarter of an hour, and the answer kept between.
    # A refusal is not kept: it is asked again at each check, so two checks are two answers.
    # A refusal that Slack could not be asked about again is neither counted once more nor over.
    auth = dict(state.get("slackAuth") or {})
    unanswered = False
    if args.status or auth.get("ok") is False or now - asked_at(auth, now) >= 15 * MINUTE:
        ok, error = attempt(host.slack_auth, (None, ""))
        if ok is not None:
            auth = {"at": now, "ok": ok, "error": error}
        else:
            unanswered = auth.get("ok") is False
    if "ok" in auth and not unanswered:
        obs["slackAuth"] = bool(auth["ok"])
        obs["slackAuthError"] = str(auth.get("error") or "")

    # Paperclip is asked about its connections every quarter of an hour, and Tailscale about the
    # host's key every hour.
    connections = dict(state.get("connections") or {})
    if obs.get("api") and (args.status or now - asked_at(connections, now) >= 15 * MINUTE):
        broken = attempt(host.connections, None)
        if broken is not None:
            connections = {"at": now, "broken": broken, "checkedAt": host.connections_checked}
    if isinstance(connections.get("broken"), dict):
        obs["connections"] = connections["broken"]
    # How long ago Paperclip checked them is only known while it can be asked: after hours without
    # its API, the last time on record says nothing about what it does now.
    fresh = now - asked_at(connections, now) < 20 * MINUTE
    if fresh and isinstance(connections.get("checkedAt"), (int, float)):
        obs["connectionsCheckedHours"] = (now - connections["checkedAt"]) / 3600
    tailscale = dict(state.get("tailscale") or {})
    if args.status or now - asked_at(tailscale, now) >= 60 * MINUTE:
        answered, days = attempt(host.tailscale_key_days, (False, None))
        tailscale = {
            "at": now,
            "answered": answered,
            "expiresAt": None if days is None else now + days * 86400,
        }
    if tailscale.get("expiresAt"):
        obs["tailscaleKeyDays"] = (float(tailscale["expiresAt"]) - now) / 86400
        obs["tailscaleKeyLimit"] = config["tailscaleKeyDays"]
    elif tailscale.get("answered"):
        # A key with no expiry: asked, and nothing to warn about.
        obs["tailscaleKeyDays"] = None

    # The providers are asked about the plugin's saved credentials every hour. A refusal is asked
    # about once more at the next check, so that one odd answer is not what Leon is told.
    credentials = dict(state.get("credentials") or {})
    answers = {str(name): str(why) for name, why in (credentials.get("answers") or {}).items()}
    again = [str(name) for name in credentials.get("again") or []]
    due = args.status or now - asked_at(credentials, now) >= 60 * MINUTE
    env = attempt(host.plugin_env, {})
    # An env file that could not be read (Docker did not say where the volume is) is not an empty
    # one: nothing is asked and nothing is known, and what was known is kept.
    if host.plugin_env_read:
        if due or again:
            asked = attempt(lambda: host.credentials(None if due else again), {})
            answers, again = credential_answers(answers, again, asked, env)
            at = now if due else credentials.get("at")
            credentials = {"at": at, "answers": answers, "again": again}
        obs["credentials"] = answers
        if again:
            obs["credentialsAskedAgain"] = again

    # Paperclip asks the provider how much of the agent's allowance is used, every half hour.
    usage = dict(state.get("usage") or {})
    if obs.get("api") and (args.status or now - asked_at(usage, now) >= 30 * MINUTE):
        windows = attempt(host.usage, None)
        if windows is not None:
            usage = {**usage, "at": now, "windows": windows}
    if isinstance(usage.get("windows"), list):
        obs["usage"] = [
            {**window, "hoursToReset": (float(window["resetsAt"]) - now) / 3600}
            for window in usage["windows"]
        ]
        obs["usageLimit"] = config["usagePercent"]
        obs["usageMinHours"] = config["usageMinHours"]
        # An allowance warned about is watched until less of it is used. Coming within hours of
        # its reset ends the warning's reason to be new, not the warning.
        warned = usage_warned(usage.get("warned"))
        warned += [key for key in map(usage_key, usage_nearly_gone(obs)) if key not in warned]
        obs["usageStillHigh"] = [
            key for key in warned if usage_still_high(obs["usage"], key, config["usagePercent"])
        ]
        usage["warned"] = obs["usageStillHigh"]

    # Linear is asked every ten minutes which issues wait for the agent to take them up. How long
    # each has waited is counted up to that answer and no further: an answer that is an hour old
    # does not say the issue is still there.
    waiting = dict(state.get("waiting") or {})
    if args.status or now - asked_at(waiting, now) >= 10 * MINUTE:
        found = attempt(host.waiting_issues, None)
        if found is not None:
            waiting = {
                "at": now,
                "issues": waiting_since(waiting.get("issues"), found["issues"], now),
                "missing": found["missing"],
            }
    if isinstance(waiting.get("issues"), dict):
        answered = asked_at(waiting, now)
        obs["waiting"] = {
            issue: {**entry, "minutes": (answered - float(entry["since"])) / 60}
            for issue, entry in waiting["issues"].items()
        }
        obs["waitingLimit"] = config["pickUpWaitMinutes"]
        obs["waitingStatusesMissing"] = [str(name) for name in waiting.get("missing") or []]

    # Linear is asked on the same cadence which issues the sync's timer parked and nothing has
    # touched since. The last answer is kept, and an issue is over only by a newer one.
    parked = dict(state.get("parked") or {})
    if args.status or now - asked_at(parked, now) >= 10 * MINUTE:
        found = attempt(host.parked_issues, None)
        if found is not None:
            parked = {"at": now, "issues": found}
    if isinstance(parked.get("issues"), dict):
        obs["parked"] = dict(parked["issues"])

    # The keeper only looks at the Grok box when the agent's browser fails, so an idle box that
    # went silent is not found. Every few hours the keeper is left the request the plugin leaves.
    box_state = attempt(lambda: box_check(args, config, host, state, obs, now), None)
    if not isinstance(box_state, dict):
        box_state = {key: state[key] for key in ("boxAsked", "boxAskFailedAt") if finite(state.get(key))}

    # Tailscale is asked at every check which of the machines that are meant to be on are
    # connected. It answers from the server itself, so the question costs nothing. With no machine
    # to watch there is nothing to ask, and a machine that was told about is over.
    names = [name for name in config.get("watchPeers") or [] if isinstance(name, str) and name.strip()]
    peers = state.get("peers") if isinstance(state.get("peers"), dict) else {}
    if not names:
        peers = {}
        obs["peers"] = {}
    else:
        connected = attempt(lambda: host.peers_online(names), None)
        if isinstance(connected, dict):
            peers = peers_since(peers, connected, now)
            obs["peers"] = {
                name: {**entry, "minutes": (now - entry["since"]) / 60} for name, entry in peers.items()
            }
            obs["peerOfflineLimit"] = config.get("peerOfflineMinutes")

    # What is behind a tool's server is asked through the server every few hours. One whose
    # machine is off the tailnet is told as that and not asked: the question would only say it
    # again. One that is no longer asked is forgotten, and what was told of it is over.
    asked = [name for name in config.get("farEnds") or [] if isinstance(name, str) and name in FAR_ENDS]
    before = state.get("farEnds") if isinstance(state.get("farEnds"), dict) else {}
    far_ends = {name: before[name] for name in asked if isinstance(before.get(name), dict)}
    hours = config.get("farEndHours")
    every = (hours if finite(hours) and hours > 0 else 6) * 60 * MINUTE
    machines = config.get("farEndPeers") if isinstance(config.get("farEndPeers"), dict) else {}
    for name in asked:
        machine = machines.get(name)
        if isinstance(machine, str) and machine in peers:
            continue
        if args.status or far_end_due(far_ends.get(name), now, every):
            answer = attempt(lambda name=name: host.far_end(name), None)
            answer = answer if isinstance(answer, str) else None
            far_ends[name] = far_end_after(far_ends.get(name), answer, now, every)
    obs["farEnds"] = {
        name: entry for name, entry in far_ends.items() if isinstance(entry.get("why"), str)
    }

    # The outside monitor hears from every check, a paused one too. `--status` shows the last
    # answer and sends nothing.
    outside = state.get("outsideMonitor")
    if not args.status:
        # `unsent` is what the last check could not hand to Slack. The monitor tells Leon when it
        # stays that way, since nothing this host says reaches him then.
        report = {
            "problems": sorted(find_problems(with_record(obs, state, now))),
            "paused": bool(obs.get("paused")),
            "unsent": len(state.get("pendingAlerts") or []),
        }
        outside = attempt(
            lambda: host.heartbeat(report),
            {"ok": False, "error": "the report could not be made", "slack": "", "checking": True},
        )
    if isinstance(outside, dict):
        obs["outsideMonitor"] = bool(outside.get("ok"))
        obs["outsideMonitorError"] = str(outside.get("error") or "")
        obs["outsideMonitorSlack"] = str(outside.get("slack") or "")
        obs["outsideMonitorChecking"] = outside.get("checking") is not False

    if args.status:
        obs = with_record(obs, state, now)
        problems = find_problems(obs)
        obs.pop("runs", None)
        print(json.dumps({"observed": obs, "problems": problems}, indent=1))
        return 0

    # Looking takes a while, and someone may have paused the watchdog meanwhile.
    obs["paused"] = bool(obs.get("paused")) or os.path.exists(config["pauseFile"])
    actions, alerts, new_state = evaluate(obs, state, now)
    told, new_state["seen"] = notices(obs, state)
    alerts += told
    new_state["slackAuth"] = auth
    new_state["connections"] = connections
    new_state["tailscale"] = tailscale
    new_state["usage"] = usage
    new_state["credentials"] = credentials
    new_state["waiting"] = waiting
    new_state["parked"] = parked
    for key in ("boxAsked", "boxAskFailedAt"):
        new_state.pop(key, None)
    new_state.update(box_state)
    new_state["peers"] = peers
    new_state["farEnds"] = far_ends
    new_state["outsideMonitor"] = outside

    # Messages that could not be sent wait for the next check. What this check decided is saved
    # before it repairs anything: a repair can outlast the time the unit allows a check, and a
    # check cut off there must not forget the repair or the message.
    pending = [str(text) for text in state.get("pendingAlerts") or []] + alerts
    new_state["pendingAlerts"] = pending[-20:]
    save_json(config["stateFile"], state_before(new_state, state, actions))
    for index, action in enumerate(actions):
        if os.path.exists(config["pauseFile"]):
            # Paused while it repaired (a reload of the plugin takes minutes): the rest is left
            # undone, and is not on record as made.
            new_state = state_before(new_state, state, actions[index:])
            print(f"paused; {len(actions) - index} repair(s) left undone", flush=True)
            break
        # On record just before it runs, and the ones after it not yet.
        save_json(config["stateFile"], state_before(new_state, state, actions[index + 1 :]))
        print(host.act(action), flush=True)

    # Each message leaves the list as it is sent, so a check cut off here sends none twice.
    unsent = list(pending)
    for text in pending:
        print(text, flush=True)
        if not host.notify(text):
            print("could not reach Slack; will retry", file=sys.stderr)
            break
        unsent = unsent[1:]
        new_state["pendingAlerts"] = unsent[-20:]
        save_json(config["stateFile"], new_state)
    new_state["pendingAlerts"] = unsent[-20:]
    save_json(config["stateFile"], new_state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
