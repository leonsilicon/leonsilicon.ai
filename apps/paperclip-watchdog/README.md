# @-apps/paperclip-watchdog

Watches Paperclip on its host. Once a minute it checks the container, Paperclip's API, the [Leon plugin](../paperclip-plugin-leon/README.md) and its Slack gateway, the host's daemons, the disk, memory and clock, and the agent's model provider. It repairs what a restart repairs and sends Leon a Slack message about the rest.

It has two halves. [`src/watchdog.py`](src/watchdog.py) runs on the host: one file with no dependencies, because the host has Python and nothing else. `evaluate` holds the rules and has no side effects; [`__tests__/test_watchdog.py`](__tests__/test_watchdog.py) tests them (`vpr -w test:paperclip-watchdog`). [`worker.ts`](worker.ts) is the [outside monitor](#outside-monitor), a Cloudflare Worker that the host reports to, for the one failure the host cannot report itself: being down. The Worker also checks the services Paperclip relies on, and keeps the host's daily [offsite backup](#offsite-backup).

## What it does

A problem must be seen on several checks in a row before anything happens, so a deploy or a restart in progress is left alone.

| Problem                                                                                                                       | Repair                                                                                                      | Leon is told             |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------ |
| The plugin is `disabled` or `error`                                                                                           | Enable it, after 2 checks (again after 5 minutes)                                                           | after 4 checks           |
| The gateway is broken: host disposed, Socket Mode down, no status route                                                       | Disable and enable the plugin, after 2 checks (again after 10 min)                                          | after 5 checks           |
| A host daemon is not `active`                                                                                                 | `systemctl restart`, after 2 checks (again after 10 min)                                                    | after 4 checks           |
| A host daemon runs but does not work (it is asked every check; see below)                                                     | Restart it after 5 checks, and again only 6 hours later                                                     | after 10 checks          |
| The Muse daemon has lost its pairing: the Muse refused its token                                                              | None: only pairing it again helps                                                                           | at once, then weekly     |
| Paperclip's API does not answer                                                                                               | `docker restart`, after 10 checks and only once Docker reports the container unhealthy (again after 1 hour) | after 3 checks           |
| The gateway cannot tell whether Paperclip accepts its messages                                                                | None                                                                                                        | after 10 checks          |
| The container is stopped or missing                                                                                           | None: someone stopped it                                                                                    | after 2 checks           |
| The model provider's usage limit is reached                                                                                   | None                                                                                                        | at once, one time        |
| 80% of the agent's allowance with its model provider is used, with its reset more than 12 hours away (asked every 30 minutes) | None                                                                                                        | at once, one time        |
| The plugin's bundle is not the one its installer recorded: a hand copy                                                        | None                                                                                                        | after 5 checks           |
| The last 3 Slack turns failed                                                                                                 | None                                                                                                        | at once                  |
| Slack refuses the bot's token (asked every 15 minutes)                                                                        | None                                                                                                        | after 2 checks           |
| The outside monitor refuses the reports, is mute, or has stopped checking                                                     | None                                                                                                        | after 10 checks          |
| Disk at 90%, under 150 MB of memory available, clock not synchronised                                                         | None                                                                                                        | at once, 5 and 10 checks |
| The last offsite backup failed                                                                                                | None                                                                                                        | at once, with the reason |
| The last offsite backup copied a database in use, without a snapshot                                                          | None                                                                                                        | at once, weekly          |
| Paperclip wrote no database dump for 13 hours, or its dumps exceed 8 GB                                                       | None                                                                                                        | after 5 checks, at once  |
| A connection that is in use is broken (asked every 15 minutes)                                                                | None                                                                                                        | after 30 checks, weekly  |
| The server's Tailscale key expires within 21 days (asked every hour)                                                          | None                                                                                                        | at once, weekly          |

Leon gets one message when a problem is reported, one when it is over, and a reminder after 24 hours if it lasts (the usage limit and the warning before it are not repeated; a broken connection, a lost pairing, a database copied in use and the Tailscale key are repeated weekly). A problem a check could not look for, such as the usage limit while Paperclip restarts, is kept as it was, neither over nor new.

A daemon can be running and do nothing, so the watchdog also asks each one that can answer whether it works:

- **`beeperd`**: `beeperd status` in the container. It counts when the sync with Beeper has not worked for 5 minutes (the daemon's own rule), or when one of its services (a feed to Slack, the Grok relay, the Linear publisher) has stopped or failed, or when the Linear publisher, which asks every 10 seconds, has not worked for 10 minutes. How long ago a feed last looked is not judged: a feed looks only when a message arrives or a retry is due, so in a quiet hour its last look is an hour old. A feed that hangs inside one look, without failing, is therefore not seen from here.
- **`orca-device`**: the status file its link writes every few seconds. It counts when the file is 10 minutes old or its Tailscale is not running.
- **`muse-gadget`**: its health address, and its log, where the link registers with the Muse. The link is reset every two hours or so and registers again within seconds; it counts when no registration has followed the end of a session, or the daemon's start, for 10 minutes. A log that says the pairing was revoked, or that none is saved, is the lost pairing of the table above: it is read even when the daemon does not run, since without its pairing it cannot start, and nothing is restarted for it.
- **`cronometer`** and **`kvm-pilot`**: their health addresses in the container. The outside monitor also calls both through the Cloudflare Tunnel, which is what checks `paperclip-tunnel`.

A restart does not bring back a login that expired or a service that is down at the other end, so the daemon is restarted once and the message says that this did not help.

A restart must also end the process it replaces. systemd starts each daemon through `docker exec`, which does not carry a signal to the process it started, and a process that hangs ignores a polite `SIGTERM`: its port then stays taken and every new start fails. So each unit first runs [`end-leftover`](src/end-leftover.sh), which asks the old process to end, waits (5 seconds; 25 for `muse-gadget`, whose launcher lets a token refresh finish), and kills what is still there. Tried on 2026-12-07 by freezing `muse-gadget`: without it the unit failed 29 starts in four minutes on "address already in use"; with it the restart took 27 seconds and the daemon registered again.

The warning about the allowance reads what Paperclip itself shows under Costs (`GET /api/companies/<id>/costs/quota-windows`); it gives way to the usage limit once that is reached, and a five-hour allowance that is full is not reported, because it comes back by itself. When the agent was unreachable for more than 5 minutes, the message that it is over says what happens to the Slack messages sent meanwhile: the gateway reads them back, answers those under two hours old and lists the older ones. Two changes that are not problems are told once each: a restart of the server, and a new image under the Paperclip container. A problem repaired before its report is due is only logged. Messages come from the Paperclip bot in Leon's DM (`AUTODEPLOY_SLACK_CHANNEL` in the plugin's env file), or from the Muse bot when Slack refuses the Paperclip bot. A message that could not be sent is kept and sent on the next check.

## Outside monitor

The watchdog runs on the host it watches, so it cannot say that the host is down. Every check therefore ends with a report to `https://paperclip-watchdog.leonsilicon.ai/beat`: the problems it sees and whether it is paused. The Worker keeps the time of the last report in a Durable Object and checks every two minutes, when it also asks Paperclip's public address for its health. [`monitor.ts`](monitor.ts) holds its rules, again without side effects.

| What the Worker sees                                                | Leon is told                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The first report ever                                               | That the monitor is listening                                                                  |
| No report for 6 minutes, and the public address is dead too         | That the server has gone silent and is probably down. Again every 24 hours                     |
| No report for 6 minutes, but the public address answers             | That the watchdog has stopped on a living server, with the commands to look                    |
| Reports again                                                       | How long the silence lasted, and that the agent reads back the Slack messages sent meanwhile   |
| Reports arrive, but the public address has failed 3 checks in a row | That the dashboard does not open from outside. Again every 24 hours, and when it answers again |
| The watchdog has said "paused" for 2 hours                          | That it was left paused. Again every 24 hours, and when it resumes                             |
| A service fails its health check 3 times in a row (about 8 minutes) | Which one and what stops working without it. Again every 24 hours, and when it passes again    |
| A service's count of failures for good rises                        | By how many (the Linear sync's dead jobs)                                                      |
| No backup set has arrived for 36 hours, from a host that reports    | That backups have stopped, with the commands to look. Again every 24 hours, and when one comes |

The services are the Workers in `SERVICES` in [`worker.ts`](worker.ts): Slack Puppet, the Linear sync, AutoLinear, DailyLinear, Gmail2Slack, the feed waker, Grok Bot Admin, grokbot22zami and the Cronometer and kvm-pilot MCP servers. Each is asked for `/healthz` every four minutes and passes when it answers 200 without `ok` or `up` being false. A new Worker that the agent depends on belongs in that list.

An answer of 200 can still prove too little, so some services have a rule of their own (`judge` in the list):

| Service                  | It also fails when                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack Puppet             | its `session` is not `ok`. It answers 200 with `unknown` when Slack could not be asked                                                             |
| Grok Bot Admin           | its `session` is not `ok`                                                                                                                          |
| The Linear sync          | its answer has no `dead` count, which is what the monitor watches for a rise                                                                       |
| Gmail2Slack              | its Gmail watch runs out in under 5 days (it lasts 7 and is renewed daily), or its `screener` is `unavailable`                                     |
| grokbot22zami            | it last read Grok Bot more than 10 minutes ago (`polled_at`). Its answer is always 200                                                             |
| Cronometer and kvm-pilot | the server on the Paperclip host does not answer its own health check through the tunnel. Until 2026-12-07 the Worker answered `ok` without asking |

What each service's own health check asks before it answers 200:

| Service                  | Its health check asks                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Slack Puppet             | Slack, whether it accepts Leon's session                                                                                                                     |
| The Linear sync          | Slack (its bot, Leon's session, AutoLinear's bot) and Linear (project channels are on, and each status the sync moves issues into exists)                    |
| AutoLinear               | Slack (Leon's session) and Linear (the team, and the status new issues start in)                                                                             |
| DailyLinear              | Slack (Leon's session), Linear (the team, project channels), and its own record: today's project is ready and no run has failed                              |
| Gmail2Slack              | its own record: the Gmail watch, changes and deliveries that have waited too long, and whether the screener's last call worked                               |
| The feed waker           | Linear (the team, the statuses it reads and opens cases in, the Watcher project status), Slack (its bot, Leon's session) and OpenAI (the key, and the model) |
| Grok Bot Admin           | Grok, whether it accepts the sign-in                                                                                                                         |
| grokbot22zami            | nothing: it reports when it last read Grok Bot, and the monitor judges that                                                                                  |
| Cronometer and kvm-pilot | the server on the Paperclip host, through the tunnel                                                                                                         |

No check spends money: none asks a model to answer. So an OpenAI allowance that has run out shows in Gmail2Slack's `screener`, which reports the last real call, and in the Linear sync's `dead` count.

A field the rule needs and the answer no longer has fails too: a health check that stopped saying something proves nothing about it. Slack Puppet, Grok Bot Admin and the Linear sync answer only `ok` or `up` to a caller without a token once their relay settings are on (`apps/beeperd/SERVERLESS.md`). So the monitor asks those three with `PAPERCLIP_WATCHDOG_HEALTH_TOKEN` (`asMonitor` in the list), which each of them takes for its full health answer and for nothing else. The token is in Infisical under `/paperclip-watchdog`; if it is removed, or one of the three stops taking it, the monitor reports that service as no longer saying what it needs. When a check fails with a status other than 200, the message quotes the field of the answer that says why (`explains` in the list).

A reboot, or anything else under 6 minutes, is not reported here (the host's watchdog mentions a restart once). Messages come from the feeds' bot (`SLACK_BOT_TOKEN`, which does not depend on the Paperclip host) in Leon's DM, headed "Paperclip outside monitor". One that Slack refuses is kept and sent with the next check, and the Worker's answer to each report says whether Slack takes its messages, and whether its own checks still run, so the watchdog reports a monitor that has gone mute or has stopped checking. `GET /healthz` shows whether the host is reporting, which services fail, and the last backup set.

Neither half reports the other's failures twice: the Worker says only what the host cannot.

## Offsite backup

Everything Paperclip is lives on one disk of one server. So once a day, at 09:20 UTC, [`src/backup.py`](src/backup.py) sends a set of three files to the Worker's `/backups`, which keeps them in a Durable Object ([`backup-store.ts`](backup-store.ts)):

| File            | What it holds                                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db.sql.gz`     | The newest database dump Paperclip wrote itself (it writes one every three hours), checked to read to its end                                                                                                                                            |
| `volume.tar.gz` | Paperclip's volume: the secrets' master key, the plugin's env file and state, the daemons' state, the agent's files. SQLite databases are copied through SQLite, so each is a consistent snapshot; one SQLite refuses is copied as it lies, and reported |
| `host.tar.gz`   | What the host adds: `/etc/systemd/system`, `/etc/paperclip-watchdog`, `/docker`, root's `authorized_keys`, the SSH daemon's settings, the Tailscale state                                                                                                |

The volume's archive leaves out what can be rebuilt (`backupExclude` in `backup.py`): the live database, the dumps, and the programs, virtual environments and caches that each component's deploy script puts back. A set goes in parts of 16 MB, each with its SHA-256, which the store checks. When the host declares a set complete, the store removes sets older than 14 days (it always keeps the newest three) and, above 2 GB in all, the oldest. A set over 600 MB is not sent, and the watchdog reports why: something large and new is in the volume.

The host's token can add files and list the sets. It cannot read a file back or remove one, so whoever takes over the host learns nothing from the store and cannot empty it. Reading takes `PAPERCLIP_WATCHDOG_RESTORE_TOKEN`, which is only in Infisical (`/paperclip-watchdog`).

```sh
python3 /opt/paperclip-watchdog/backup.py --dry-run   # make the files, print what a set would hold, send nothing
systemctl start paperclip-backup                      # send a set now
cat /var/lib/paperclip-watchdog/backup.json           # how the last run went
```

### Restore

On a machine with the restore token, fetch the newest complete set and check it against its own list:

```sh
base=https://paperclip-watchdog.leonsilicon.ai/backups
auth="Authorization: Bearer $PAPERCLIP_WATCHDOG_RESTORE_TOKEN"
curl -fsS -H "$auth" $base | jq '.sets[0]'                       # the newest set; take its id
curl -fsS -H "$auth" $base/<set> > set.json
for name in $(jq -r '.files[].name' set.json); do curl -fsS -H "$auth" -o "$name" "$base/<set>/$name"; done
for file in db.sql.gz volume.tar.gz host.tar.gz; do
  cat "$file".[0-9][0-9][0-9] > "$file"
  echo "$(jq -r --arg f "$file" '.manifest.whole[$f].sha256' set.json)  $file" | shasum -a 256 -c
done
```

Then, on a new server with Docker and the Paperclip image (Hostinger's Paperclip template gives both):

1. Stop the container (`docker compose down` in `/docker/<project>`). Unpack `host.tar.gz` and put back what applies: the units, `/etc/paperclip-watchdog`, `authorized_keys`, the Compose override. Put `/var/lib/tailscale` back only if the old server is gone, since two machines cannot share one Tailscale identity.
2. Unpack `volume.tar.gz` into the container's volume (`docker volume inspect <project>_data` gives the directory). It restores owners and modes, so unpack it as root with `tar --numeric-owner -xzpf`.
3. Start the container. Paperclip creates an empty database. Stop the agent from working (pause it in the dashboard), then load the dump with Paperclip's own restore, `runDatabaseRestore` in `/app/packages/db/src/backup-lib.ts`, against `postgres://paperclip:paperclip@127.0.0.1:<port>/paperclip` (the port is line 4 of `/paperclip/instances/default/db/postmaster.pid`), and restart the container.
4. Put back the programs the archive leaves out by running each component's deploy script: the plugin (`apps/paperclip-plugin-leon/_deploy-paperclip-plugin.sh`), this watchdog (`--start`), and the daemons whose units came back in step 1 (beeperd, muse-gadget, orca-device, cronometer, kvm-pilot, the tunnel).
5. Point the Hostinger address, or a new one, at the server, and check `python3 /opt/paperclip-watchdog/watchdog.py --status`.

The dump is at most three hours older than the set, and a set is at most a day old, so a restore loses up to about a day.

Paperclip's own dumps stay on the server's disk, and Paperclip keeps every dump of the last days, so their number decides how much disk they take. Two settings hold that down: the Compose override in `/docker/<project>` sets `PAPERCLIP_DB_BACKUP_INTERVAL_MINUTES` to 180 (Paperclip's default is 60), and Instance settings, Backup retention is 3 days, then one a week for 4 weeks and one a month. The watchdog reports dumps that exceed 8 GB or stop coming.

## The host

Hostinger's image is bare, and the deploy script's `--start` sets up what Paperclip needs from it. Each of these was first made by hand on 2026-12-07 and is in the script since, so a rebuilt host gets them:

- **The daemons' restart rules**: a drop-in for each daemon's unit (`/etc/systemd/system/<unit>.service.d/10-robust.conf`) with `Restart=always`, five seconds between tries, and `end-leftover` before each start. The daemons' own deploy scripts write the units themselves.
- **The clock**: `chrony`, following the hypervisor's clock (`/dev/ptp_kvm`) beside the NTP pool, and stepping whenever the clock is more than a second off. The image has no clock service, and a microVM's clock jumps when the VM is paused or moved; Slack and Cloudflare refuse requests signed with a wrong time.
- **Swap**: a 4 GB file, `/var/lib/docker/swapfile`, turned on by `paperclip-swap.service` (the microVM ignores `fstab`), with `vm.swappiness = 10` so it is used only under real pressure. The container has reached its memory limit before.

## Security updates

The host's image has Debian's main archive only, so until 2026-12-07 it received no security fix. The deploy script's `--start` adds Debian's security archive and `unattended-upgrades`, set in `/etc/apt/apt.conf.d/52paperclip-security-updates`:

- Only packages from Debian's security archive are installed, once a day. Nothing reboots the server.
- `docker.io`, `containerd` and `runc` are left out, because updating Docker restarts the Paperclip container. Update them by hand when no agent runs (`live-runs` is empty): `apt-get update && apt-get install --only-upgrade docker.io containerd runc`.
- `needrestart` only lists the services that still run an old library (`needrestart -b -r l`) and restarts none. `systemctl restart ssh` is safe at any time; a reboot brings everything onto the new libraries.
- Tailscale comes from its own archive and is not updated by this. `apt-get install --only-upgrade tailscale` restarts `tailscaled`, which interrupts the server's Tailscale address for a few seconds.

`/var/log/unattended-upgrades/unattended-upgrades.log` says what each run installed. To turn it off, delete `52paperclip-security-updates` and run `apt-get purge unattended-upgrades`.

The server takes no password logins: `root` is its only account that can log in, has no password, and is let in by SSH key alone. One key is authorised, the laptop's; without it the way in is Hostinger's panel.

## Restarts

A restart of the container (`docker restart`, `docker compose up -d`) or of the whole server needs no hands. Docker starts the container again, the daemons' units retry every five seconds until it answers, the gateway reads back the Slack messages sent meanwhile, and the timers are enabled. The server keeps `/etc`, `/opt` and `/root` across a restart: the upper layer of its root overlay is on the same persistent disk as Docker's data. After a restart of the server the watchdog tells Leon once that it restarted, and reports only what did not come back.

Tried on 2026-12-07 with the agent idle: Paperclip's API answered 24 and 40 seconds after a restart and a recreation of the container, and 33 seconds after `systemctl reboot`, which the server came back from by itself. Check for running agents first (`GET /api/companies/<id>/live-runs`): a restart ends their runs.

## Pieces

| Piece    | Where                                                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Code     | `/opt/paperclip-watchdog/watchdog.py` and `backup.py` on the Paperclip host                                                                                              |
| Schedule | systemd `paperclip-watchdog.timer`, every minute, runs `paperclip-watchdog.service`; `paperclip-backup.timer`, daily at 09:20 UTC                                        |
| Settings | `/etc/paperclip-watchdog/config.json`: overrides for `DEFAULT_CONFIG` in the code (the container, the daemons to watch, the limits)                                      |
| API key  | `/etc/paperclip-watchdog/token` (mode 600): a board API key of the instance admin, named "paperclip-host-watchdog" in Paperclip                                          |
| Monitor  | `/etc/paperclip-watchdog/env` (mode 600): the outside monitor's address and the token for it, from Infisical (`#paperclip-watchdog-host`)                                |
| Worker   | `paperclip-watchdog` on Cloudflare, at `paperclip-watchdog.leonsilicon.ai`, with two Durable Objects (the monitor's state, the backup sets) and a cron every two minutes |
| State    | `/var/lib/paperclip-watchdog/state.json`: the problems it knows and the messages it still has to send; `backup.json`: the last backup run                                |
| Log      | `journalctl -u paperclip-watchdog`: one line per repair and per message, nothing for a clean check; `journalctl -u paperclip-backup`                                     |
| Slack    | The bot tokens and Leon's user ID come from the plugin's env file, `/paperclip/leon-plugin/env`, read from the Docker volume on the host                                 |

## Use

```sh
python3 /opt/paperclip-watchdog/watchdog.py --status      # what a check sees now; repairs and reports nothing
python3 /opt/paperclip-watchdog/watchdog.py --test-alert  # send Leon a test message
touch /etc/paperclip-watchdog/paused                      # stop repairs and reports during work on the host
rm /etc/paperclip-watchdog/paused
```

To revoke the API key, revoke "paperclip-host-watchdog" under Paperclip's board API keys, delete `/etc/paperclip-watchdog/token` and run the deploy script with `--start`, which makes a new one.

## Deploy

```sh
PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh [--start]
```

Without `--start` it replaces the code (`watchdog.py`, `backup.py` and `end-leftover`). With it, it also writes the settings file, the outside monitor's address and token (which needs Infisical access in the root `.env`) and the systemd units, creates the API key when the host has none, starts the two timers, and sets up the host (above) and its security updates. It restarts no daemon: a changed drop-in takes effect at the daemon's next start.

The Worker deploys on a push to `main`, like the other Workers. Its token, `PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN` in Infisical's `/paperclip-watchdog`, is shared with the host: after changing it, deploy the Worker and run the host script with `--start`.
