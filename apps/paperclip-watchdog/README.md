# @-apps/paperclip-watchdog

Watches Paperclip on its host. Once a minute it checks the container, Paperclip's API, the [Leon plugin](../paperclip-plugin-leon/README.md) and its Slack gateway, the host's daemons, the disk, memory and clock, and the agent's model provider. It repairs what a restart repairs and sends Leon a Slack message about the rest.

It has two halves. [`src/watchdog.py`](src/watchdog.py) runs on the host: one file with no dependencies, because the host has Python and nothing else. `evaluate` holds the rules and has no side effects; [`__tests__/test_watchdog.py`](__tests__/test_watchdog.py) tests them one by one, and [`__tests__/test_walks.py`](__tests__/test_walks.py) runs the real observation and the rules against a made-up host that breaks at random, minute by minute, and holds every check against what was true (`vpr -w test:paperclip-watchdog`). [`worker.ts`](worker.ts) is the [outside monitor](#outside-monitor), a Cloudflare Worker that the host reports to, for the one failure the host cannot report itself: being down. The Worker also checks the services Paperclip relies on, and keeps the host's daily [offsite backup](#offsite-backup).

## What it does

A problem must be seen on several checks in a row before anything happens, so a deploy or a restart in progress is left alone. The checks that earn a repair are counted against what is running: a check that could not look (systemd or Docker did not answer in time, the daemon's unit was down, the watchdog was paused) starts the count again, and so does the watchdog's own restart of the container, which starts every daemon anew. A daemon that runs without working earns its restart from checks of one process: when systemd says the process is a new one (`ExecMainStartTimestampMonotonic`), the checks towards the restart start again, while the checks towards the message go on, so a daemon that is replaced every few minutes and never works is still told.

| Problem                                                                                                                               | Repair                                                                                                      | Leon is told                         |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The plugin is `disabled` or `error`                                                                                                   | Enable it, after 2 checks (again after 5 minutes)                                                           | after 4 checks                       |
| The gateway is broken: host disposed, Socket Mode down, no status route                                                               | Disable and enable the plugin, after 2 checks (again after 10 min)                                          | after 5 checks                       |
| A host daemon is not `active` (one that was disabled is off on purpose and left alone)                                                | `systemctl restart`, after 2 checks (again after 10 min)                                                    | after 4 checks                       |
| A host daemon runs but does not work (it is asked every check; see below)                                                             | Restart it after 5 checks, and again only 6 hours later                                                     | after 10 checks                      |
| A part of a running daemon does not work and no restart mends it (see below)                                                          | None                                                                                                        | after 10 checks, weekly              |
| A host daemon keeps crashing: systemd has started it again 3 times within 15 minutes (see below)                                      | None: one more restart would not change it                                                                  | at once                              |
| systemd gives no answer about a daemon                                                                                                | None: nothing is restarted for a state nobody gave                                                          | after 10 checks                      |
| The Muse daemon has lost its pairing: the Muse refused its token                                                                      | None: only pairing it again helps                                                                           | at once, then weekly                 |
| Paperclip's API does not answer                                                                                                       | `docker restart`, after 10 checks and only once Docker reports the container unhealthy (again after 1 hour) | after 3 checks                       |
| The gateway cannot tell whether Paperclip accepts its messages                                                                        | None                                                                                                        | after 10 checks                      |
| The container is stopped or missing                                                                                                   | None: someone stopped it                                                                                    | after 2 checks                       |
| The model provider's usage limit is reached                                                                                           | None                                                                                                        | at once, one time                    |
| 80% of one of the agent's allowances with its model provider is used, with its reset more than 12 hours away (asked every 30 minutes) | None                                                                                                        | at once, one time for each allowance |
| The plugin's bundle is not the one its installer recorded: a hand copy                                                                | None                                                                                                        | after 5 checks                       |
| The last 3 tries to answer in Slack failed (the gateway tries one message several times)                                              | None                                                                                                        | at once                              |
| Slack refuses the bot's token (asked every 15 minutes, and every check while it refuses)                                              | None                                                                                                        | after 2 refusals                     |
| The outside monitor refuses the reports, is mute, or has stopped checking                                                             | None                                                                                                        | after 10 checks                      |
| Disk at 90%, under 150 MB of memory available, clock not synchronised                                                                 | None                                                                                                        | at once, 5 and 10 checks             |
| The last offsite backup failed                                                                                                        | None                                                                                                        | at once, with the reason             |
| The last offsite backup copied a database in use, without a snapshot                                                                  | None                                                                                                        | at once, weekly                      |
| The switch between the agent's two model providers stopped: its runs fail, or its timer does not run and was not turned off           | None                                                                                                        | after 5 checks, with what follows    |
| Paperclip wrote no database dump for 13 hours, or its dumps exceed 8 GB                                                               | None                                                                                                        | after 5 checks, at once              |
| A connection that is in use is broken (asked every 15 minutes)                                                                        | None                                                                                                        | after 30 checks, weekly              |
| Paperclip has not checked its connections for 6 hours (it checks each every quarter of an hour; judged while its API answers)         | None                                                                                                        | after 30 checks, weekly              |
| The server's Tailscale key expires within 21 days (asked every hour)                                                                  | None                                                                                                        | at once, weekly                      |
| A provider refuses a credential the plugin keeps in its env file (asked every hour; see below)                                        | None                                                                                                        | after 2 refusals, weekly             |

Leon gets one message when a problem is reported, one when it is over, and a reminder after 24 hours if it lasts (the usage limit and the warning before it are not repeated; a broken connection, a lost pairing, a database copied in use and the Tailscale key are repeated weekly). A problem a check could not look for, such as the usage limit while Paperclip restarts, is kept as it was, neither over nor new. The same holds where the absence of the problem proves nothing: failed tries to answer are over only once a turn has worked (a reload of the plugin starts the gateway's count again), and the warning about the allowance is over once less of that allowance is used, not when its reset comes within 12 hours. Slack refuses the bot's token only when it says so (`invalid_auth`, `token_revoked` and the like): an error of Slack's own is no answer, and a refusal Slack could not be asked about again is neither counted a second time nor over. How long ago Paperclip checked its connections is judged only from a reading less than 20 minutes old: after hours without its API, the time on record says nothing. A daemon someone disables while its problem is reported is dropped without a message, its pairing and its parts with it: turning it off is not a recovery.

What is known about a daemon comes with what was looked at, and only a look that found it working ends its problem:

- While the container is not running or Docker does not answer, nothing is said about the daemons, their parts or the pairing. Their problems are kept, none is repaired, and what else the check sees (the disk, the clock, a refused credential) is judged as usual.
- A state systemd did not give in time is no state: nothing is restarted for it, and no problem of that daemon is called over. The same holds for an answer to `is-enabled` that is none of systemd's words, and for a daemon systemd calls active without saying when it started. When that lasts 10 checks, Leon is told that systemd does not answer.
- A daemon that keeps crashing is told as that: systemd starts each daemon again 5 seconds after it ends, so between two crashes it reads as `active`, and a check once a minute would see nothing wrong. The watchdog reads systemd's own count of those restarts (`NRestarts`) at every check and keeps the last 15 minutes of it. Three in that time are told at once. While it lasts, nothing is restarted for that daemon and nothing else is said about it; it is over when 12 watched minutes have passed without one. A restart by hand sets systemd's count back to 0, so a count that falls, or one that stands still under a new process, is read as the restarts since, and the 12 minutes start again at the first look after it: what the daemon did just before went with the count. A number that systemd cannot have reached in the time between two looks (it waits 5 seconds before each start) is not counted, because a stopped unit keeps showing the count of its last run. The count is read during a pause as well. A daemon without its pairing ends for that reason and says so at each start, so its crash loop is told as the lost pairing while its log said so within the last 15 minutes; under a pairing that is only still on record, a crash loop is told as one.
- A daemon whose pairing is lost is told as that alone, and whatever else was known about it waits. The lost pairing is over only when the daemon registers with the Muse again, not when its last word about it has grown older than the log that is read. The daemon says every 30 seconds that it has no pairing. When its log is read and holds no word of the pairing in four hours, the pairing is lost on record only: the daemon is judged like any other again, and restarted when it is down or stuck, and at its start it says which of the two it is.
- What a check did not see and the record still holds (a lost pairing while the daemon's log cannot be read, a refused API key while its route gives no answer) is kept as it is. That check counts nothing towards its message and sends none: the third refusal that tells Leon is one that was seen.
- A part of a daemon is mended only when it was looked at and found working. After a start, a service of the Beeper daemon has not looked at anything yet, so it is neither broken nor mended until it has done its work once or the daemon has been up for 10 minutes; a restart is not a recovery. A service that has stopped is the daemon's problem, and nothing is said about it as a part until it runs again.
- A Muse link that the Muse refuses says nothing about the daemon as a whole: the problem reported for the link going down is kept, not called over, while the refusal is told as its own.

Repairs are remembered apart from the problems (`repairs` in the state file, for a day). A problem that goes away after its repair and comes back before the next repair is due is not repaired again at once: Leon gets one message that it is back, at most once a day for each problem, and the least time between two repairs holds. What a check decided is saved before it repairs anything, so a check that systemd cuts off in the middle of a repair forgets neither the repair nor its message. Each repair goes on record just before it is made, not with the ones before it: cut off at the first of two, the check leaves the second to the next one. The pause file is read again before each repair, so a pause made while a check runs stops the repairs it has not made yet. Each message leaves the list as it is sent, so a check cut off between two messages sends neither twice. The message that a repair did not help is never written at the check that orders the repair, and only about a repair made while this problem lasted.

The questions a check can do without (the bot's token, the connections, the Tailscale key, the credentials, the allowance) are each asked on their own. One that fails in a way nobody foresaw is logged and left out, and the check still reports to the outside monitor and sends what it has to say. A request that cannot be made or read (an address without `https://`, a connection closed halfway) is no answer, like a provider that is down. The report to the outside monitor is one of them: when it cannot be made, the check goes on and says so.

The state file is read as what it may hold after a crash, a full disk or an older version, not as what the code wrote last: a part of it with the wrong shape is dropped and built again, and a check never fails on it. So is a number in it that cannot be counted with (JSON as Python reads it holds `NaN` and `Infinity`, and a time larger than any calendar holds): a problem or a repair with such a number, or a problem without its start, is forgotten and found again if it is still there, and an answer kept in another shape is asked for again. Nothing in it is trusted to lie in the future either. After the server's clock was set back, an answer on record from "later" would never be asked for again, and a repair made "later" would never be due again, so each such time is set to now.

A check that fails as a whole says so too. A watchdog that crashes every minute repairs and reports nothing, so `main` catches what nobody foresaw, logs it, sends Leon one message a day about it (the mark is `own-failure` beside the state file, or in `/run` when that place cannot be written, as on a full disk) and exits as failed. It tells the outside monitor at each failed check as well (`failed` in the report), and the monitor tells Leon when five checks in a row have failed, whether or not Slack took the message from the host, and again when they run. A check that fails so early that it cannot report at all shows there as a watchdog that has stopped on a living server, after 6 minutes.

The plugin's env file holds credentials that no health check asks about, and a revoked token or an expired sign-in otherwise shows only as a tool that fails or a channel nobody hears. So once an hour the watchdog asks each provider the question its client asks anyway, which changes nothing (none of these providers replaces a token when it is used):

| Credential                          | Asked                                                                        | Without it                                                                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SLACK22MUSE_BOT_TOKEN`             | Slack, `auth.test`                                                           | Muse's messages are not posted, and the watchdog loses its second bot                                                                                     |
| `SLACK_AUTO_JOIN_USER_TOKEN`        | Slack, `auth.test`                                                           | the bot is not invited into new private channels                                                                                                          |
| `LINEAR_API_KEY`                    | Linear, `viewer`                                                             | the Grok box's browser sessions of finished issues are not closed                                                                                         |
| `DROPBOX_TASK_MEMORY_REFRESH_TOKEN` | Dropbox, a new access token                                                  | the agent's task memory can be neither read nor written                                                                                                   |
| `GMAIL_FEED_GOOGLE_REFRESH_TOKEN`   | Google, a new access token                                                   | the agent's tools cannot read email                                                                                                                       |
| `OP_SERVICE_ACCOUNT_TOKEN`          | 1Password, `op whoami` in the container                                      | the agent cannot read the secrets it keeps there                                                                                                          |
| `AUTOLINEAR_TOKEN`                  | AutoLinear, `GET /routine-channels`, as the plugin does                      | messages get no Linear issue, and the routines list does not reach Linear                                                                                 |
| `LEON_PAPERCLIP_API_KEY`            | Paperclip itself, the newest run of the gateway's agent, as the gateway does | the gateway cannot read how a run ended after its stream broke, follow a run Paperclip retries, or reload itself; the plugin's deploy script needs it too |

Only a plain refusal counts (`invalid_auth`, `invalid_grant`, HTTP 401, and HTTP 403 from Paperclip): a provider that is down, busy or limiting says nothing about the credential, and the last answer is kept. So is a certificate or a network error from 1Password's CLI, whatever words it uses. The env file is read from Paperclip's Docker volume, whose place `docker inspect` gives; that place is kept in `/var/lib/paperclip-watchdog/volume` for the checks Docker does not answer, and when the file cannot be read at all, no credential is asked about and none is called accepted. A first refusal does not stand: its provider is asked again at each check until it answers plainly, and the credential counts as refused only when that second answer is a refusal too. The message follows at the check after. The bot's own token (`SLACK_BOT_TOKEN`) and the app token have their own rows above; the tokens the Workers hold are asked about by the Workers' health checks.

A daemon can be running and do nothing, so the watchdog also asks each one that can answer whether it works:

- **`beeperd`**: `beeperd status` in the container. The daemon is restarted when the sync with Beeper has not worked for 5 minutes (the daemon's own rule) or one of its services (a feed to Slack, the Grok relay, the Linear publisher) has stopped. Five things are told and nothing is restarted for them, because the cause is at the other end or in a settings file: a feed that fails each time it looks; the Linear publisher, which asks every 10 seconds, when it has not worked for 10 minutes or not once since the daemon started; a service that is set up wrong; a service the daemon is expected to run (`beeperdServices` in the settings) that its status leaves out, which is how a service that failed to start shows; and what the Grok relay says about its own parts (its connection to Slack for approvals is not up, its last two or more repairs of the Grok box did not bring the box back, or it failed for every bot in its last round). The relay repairs the box at most once an hour, judges the repair once, five minutes later, and keeps that verdict in its status until the next repair. So one failed repair is not told (the box often answers a few minutes after the verdict), and a verdict older than 75 minutes says nothing about the box as it is now: it is neither told again nor called over. A service without a settings file is off on purpose, and so is every service of a daemon whose home is fenced. How long ago a feed last looked is not judged: a feed looks only when a message arrives or a retry is due, so in a quiet hour its last look is an hour old. A feed that hangs inside one look, without failing, is therefore not seen from here.
- **`orca-device`**: the status file its link writes every few seconds. It counts when the file is 10 minutes old or its Tailscale is not running.
- **`muse-gadget`**: its health address, and its log, where the link registers with the Muse. Both answers are needed to call it working, and either is enough to call it broken; when one of the two could not be asked, nothing is said about the daemon at that check. The link is reset about every hour (72 minutes at the longest in a week of its log) and registers again within seconds; it counts when no registration has followed the end of a session, or the daemon's start, for 10 minutes, and when the last four hours of the log hold no word of the link at all. When the last try was answered with 401, the Muse no longer takes the saved tokens: that is told with the way to pair again, and the daemon is not restarted. A log that says the pairing was revoked, that none is saved, or that the saved one lacks its tokens, is the lost pairing of the table above. Without a pairing the daemon stays up and waits for one, and takes it up within half a minute of its being saved; its launcher ended at each start until 2026-12-08, and systemd then started it again every 7 seconds for as long as nobody paired. The log is read even when the daemon does not run, and nothing is restarted for a lost pairing.
- **`cronometer`** and **`kvm-pilot`**: their health addresses in the container. The outside monitor also calls both through the Cloudflare Tunnel, which is what checks `paperclip-tunnel`. kvm-pilot's long tools (`wait_for_state`, `ssh_exec`) run off the loop that answers its health address, so a tool at work does not look like a daemon that hangs.

A restart does not bring back a login that expired or a service that is down at the other end, so the daemon is restarted once and the message says that this did not help.

A restart must also end the process it replaces. systemd starts each daemon through `docker exec`, which does not carry a signal to the process it started, and a process that hangs ignores a polite `SIGTERM`: its port then stays taken and every new start fails. So each unit first runs [`end-leftover`](src/end-leftover.sh), which asks the old process to end, waits (5 seconds; 25 for `muse-gadget`, whose launcher lets a token refresh finish), and kills what is still there. `muse-gadget` runs it when the unit stops as well, so `systemctl stop` and a shutdown of the server ask the process and wait for it. For `orca-device` it also ends a link the agent's Orca tools started themselves: left alive, that one holds the lock, and the unit's own link exits at once, over and over. Tried on 2026-12-07 by freezing `muse-gadget`: without it the unit failed 29 starts in four minutes on "address already in use"; with it the restart took 27 seconds and the daemon registered again.

The warning about the allowance reads what Paperclip itself shows under Costs (`GET /api/companies/<id>/costs/quota-windows`); it gives way to the usage limit once that is reached, and a five-hour allowance that is full is not reported, because it comes back by itself. Each allowance of each account has its own warning, so the weekly one is told even when another was told before it, and each is over when less of that allowance is used. The message says what happens at 100%. Where a backup provider is set up (`provider-failover.json` beside the state file says which provider is in use), it says that the backup takes over, paid for by use, or that it answers already. When the agent was unreachable for more than 5 minutes, the message that it is over says what happens to the Slack messages sent meanwhile: the gateway reads them back, answers those under two hours old and lists the older ones. Two changes that are not problems are told once each: a restart of the server, and a new image under the Paperclip container. One that happens while the watchdog is paused is told when the pause ends. A problem repaired before its report is due is only logged. Messages come from the Paperclip bot in Leon's DM (`AUTODEPLOY_SLACK_CHANNEL` in the plugin's env file), or from the Muse bot when Slack refuses the Paperclip bot. A message that could not be sent is kept and sent on the next check.

## Outside monitor

The watchdog runs on the host it watches, so it cannot say that the host is down. Every check therefore ends with a report to `https://paperclip-watchdog.leonsilicon.ai/beat`: the problems it sees, whether it is paused, and how many messages its last check could not hand to Slack. The Worker keeps the time of the last report in a Durable Object and checks every two minutes, when it also asks Paperclip's public address for its health. [`monitor.ts`](monitor.ts) holds its rules, again without side effects.

| What the Worker sees                                                      | Leon is told                                                                                                                                          |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| The first report ever                                                     | That the monitor is listening                                                                                                                         |
| No report for 6 minutes, and the public address is dead too               | That the server has gone silent and is probably down. Again every 24 hours                                                                            |
| No report for 6 minutes, but the public address answers                   | That the watchdog has stopped on a living server, with the commands to look                                                                           |
| Reports again                                                             | How long the silence lasted, and that the agent reads back the Slack messages sent meanwhile                                                          |
| Reports arrive, but the public address has failed 3 checks in a row       | That the dashboard does not open from outside. Again every 24 hours, and when it answers again                                                        |
| The watchdog has said "paused" for 2 hours                                | That it was left paused. Again every 24 hours, and when it resumes                                                                                    |
| The watchdog has held messages Slack does not take from it for 10 minutes | That what it finds does not reach him, with the problems it sees now, and whether it still repairs. Again every 24 hours, and when it can write again |
| Five checks of the watchdog in a row have failed                          | The error, and that nothing is repaired or reported meanwhile. Again every 24 hours, and when it runs again                                           |
| A service fails its health check 3 times in a row (about 8 minutes)       | Which one and what stops working without it. Again every 24 hours, and when it passes again                                                           |
| A service's count of failures for good rises                              | By how many (the Linear sync's dead jobs)                                                                                                             |
| No backup set has arrived for 36 hours, from a host that reports          | That backups have stopped, with the commands to look. Again every 24 hours, and when one comes                                                        |

The services are the Workers in `SERVICES` in [`worker.ts`](worker.ts): Slack Puppet, the Linear sync, AutoLinear, DailyLinear, Gmail2Slack, the feed waker, Grok Bot Admin, grokbot22zami and the Cronometer and kvm-pilot MCP servers. Each is asked for `/healthz` every four minutes and passes when it answers 200 without `ok` or `up` being false. A new Worker that the agent depends on belongs in that list.

An answer of 200 can still prove too little, so some services have a rule of their own (`judge` in the list):

| Service                  | It also fails when                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack Puppet             | its `session` is not `ok`. It answers 200 with `unknown` when Slack could not be asked                                                                                                                                  |
| Grok Bot Admin           | its `session` is not `ok`                                                                                                                                                                                               |
| The Linear sync          | its answer has no `dead` count, which is what the monitor watches for a rise                                                                                                                                            |
| Gmail2Slack              | its Gmail watch runs out in under 5 days (it lasts 7 and is renewed daily), or its `screener` is `unavailable`, or its `push` is `missed`: two hourly reads of the mailbox in a row found mail that no push had told of |
| grokbot22zami            | it last read Grok Bot more than 10 minutes ago (`polled_at`). Its answer is always 200                                                                                                                                  |
| Cronometer and kvm-pilot | the server on the Paperclip host does not answer its own health check through the tunnel. Until 2026-12-07 the Worker answered `ok` without asking                                                                      |

What each service's own health check asks before it answers 200:

| Service                  | Its health check asks                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack Puppet             | Slack, whether it accepts Leon's session                                                                                                                            |
| The Linear sync          | Slack (its bot, Leon's session, AutoLinear's bot) and Linear (project channels are on, and each status the sync moves issues into exists)                           |
| AutoLinear               | Slack (Leon's session) and Linear (the team, the status new issues start in, and that Linear's webhook to the sync is still on, which gives each issue its channel) |
| DailyLinear              | Slack (Leon's session), Linear (the team, project channels), and its own record: today's project is ready and no run has failed                                     |
| Gmail2Slack              | its own record: the Gmail watch, whether Gmail's pushes arrive, changes and deliveries that have waited too long, and whether the screener's last call worked       |
| The feed waker           | Linear (the team, the statuses it reads and opens cases in, the Watcher project status), Slack (its bot, Leon's session) and OpenAI (the key, and the model)        |
| Grok Bot Admin           | Grok, whether it accepts the sign-in                                                                                                                                |
| grokbot22zami            | nothing: it reports when it last read Grok Bot, and the monitor judges that                                                                                         |
| Cronometer and kvm-pilot | the server on the Paperclip host, through the tunnel                                                                                                                |

No check spends money: none asks a model to answer. So an OpenAI allowance that has run out shows in Gmail2Slack's `screener`, which reports the last real call, and in the Linear sync's `dead` count. The Beeper feeds on the host are screened with the same OpenAI key as Gmail2Slack and the feed waker, and have no check of their own for it: a feed whose screener fails still posts each message, 15 minutes late and marked as flagged. So a key OpenAI refuses shows in the feed waker's check, whose message says what it means for the feeds.

A field the rule needs and the answer no longer has fails too: a health check that stopped saying something proves nothing about it. Slack Puppet, Grok Bot Admin and the Linear sync answer only `ok` or `up` to a caller without a token once their relay settings are on (`apps/beeperd/SERVERLESS.md`). So the monitor asks those three with `PAPERCLIP_WATCHDOG_HEALTH_TOKEN` (`asMonitor` in the list), which each of them takes for its full health answer and for nothing else. The token is in Infisical under `/paperclip-watchdog`; if it is removed, or one of the three stops taking it, the monitor reports that service as no longer saying what it needs. When a check fails with a status other than 200, the message quotes the field of the answer that says why (`explains` in the list). A service whose work goes on while one part of it fails has that part in a rule of its own (`partial` in the list), and its message then says what the part is and leaves out what stops without the whole service: Gmail2Slack with pushes that do not arrive still mirrors every email, up to an hour late.

What the watchdog reports is judged only while it reports: the last report must be under 2 minutes old. A watchdog that has gone silent is told as silent, not as mute or failing on the word of its last report, and time it was silent for does not count towards the 10 minutes. A failed check among good ones is an odd minute and starts no count.

A reboot, or anything else under 6 minutes, is not reported here (the host's watchdog mentions a restart once). Messages come from the feeds' bot (`SLACK_BOT_TOKEN`, which does not depend on the Paperclip host) in Leon's DM, headed "Paperclip outside monitor". One that Slack refuses is kept and sent with the next check, and the Worker's answer to each report says whether Slack takes its messages, and whether its own checks still run, so the watchdog reports a monitor that has gone mute or has stopped checking. `GET /healthz` shows whether the host is reporting, what it holds unsent, whether its check fails, which services fail, and the last backup set.

The two halves overlap in one place: a `cronometer` or `kvm-pilot` server that is down is reported by the host, which also restarts it, and by the Worker, which calls it through the tunnel. Everything else is said once: the Worker says what the host cannot.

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

- **The daemons' restart rules**: a drop-in for each daemon's unit (`/etc/systemd/system/<unit>.service.d/10-robust.conf`) with `Restart=always`, five seconds between tries, and `end-leftover` before each start (for `muse-gadget` at each stop too). The daemons' own deploy scripts write the units themselves.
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

A restart of the container (`docker restart`, `docker compose up -d`) or of the whole server needs no hands. A container that stops ends the daemons in it without a warning, and `muse-gadget` must not be ended in the middle of a token refresh, so stop it before a restart by hand and start it after. Pause the watchdog first: it starts a stopped daemon again at its second check.

```sh
touch /etc/paperclip-watchdog/paused
systemctl stop muse-gadget
docker restart <container>
systemctl start muse-gadget
rm /etc/paperclip-watchdog/paused
```

The watchdog does that itself before it restarts the container (`stopBeforeRestart` in its settings, `muse-gadget` and `beeperd`), and a shutdown of the server stops the unit before Docker. Docker starts the container again, the daemons' units retry every five seconds until it answers, the gateway reads back the Slack messages sent meanwhile, and the timers are enabled. The server keeps `/etc`, `/opt` and `/root` across a restart: the upper layer of its root overlay is on the same persistent disk as Docker's data. After a restart of the server the watchdog tells Leon once that it restarted, and reports only what did not come back.

Tried on 2026-12-07 with the agent idle: Paperclip's API answered 24 and 40 seconds after a restart and a recreation of the container, and 33 seconds after `systemctl reboot`, which the server came back from by itself. Check for running agents first (`GET /api/companies/<id>/live-runs`): a restart ends their runs.

## Pieces

| Piece    | Where                                                                                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code     | `/opt/paperclip-watchdog/watchdog.py` and `backup.py` on the Paperclip host                                                                                                                                                                                                                                         |
| Schedule | systemd `paperclip-watchdog.timer`, every minute, runs `paperclip-watchdog.service`; `paperclip-backup.timer`, daily at 09:20 UTC                                                                                                                                                                                   |
| Settings | `/etc/paperclip-watchdog/config.json`: overrides for `DEFAULT_CONFIG` in the code (the container, the daemons to watch, the limits)                                                                                                                                                                                 |
| API key  | `/etc/paperclip-watchdog/token` (mode 600): a board API key of the instance admin, named "paperclip-host-watchdog" in Paperclip                                                                                                                                                                                     |
| Monitor  | `/etc/paperclip-watchdog/env` (mode 600): the outside monitor's address and the token for it, from Infisical (`#paperclip-watchdog-host`)                                                                                                                                                                           |
| Worker   | `paperclip-watchdog` on Cloudflare, at `paperclip-watchdog.leonsilicon.ai`, with two Durable Objects (the monitor's state, the backup sets) and a cron every two minutes                                                                                                                                            |
| State    | `/var/lib/paperclip-watchdog/state.json`: the problems it knows and the messages it still has to send; `backup.json`: the last backup run; `volume`: where Paperclip's volume is; `own-failure`: when it last told Leon that a check failed (`/run/paperclip-watchdog-own-failure` when this one cannot be written) |
| Log      | `journalctl -u paperclip-watchdog`: one line per repair and per message, nothing for a clean check; `journalctl -u paperclip-backup`                                                                                                                                                                                |
| Slack    | The bot tokens and Leon's user ID come from the plugin's env file, `/paperclip/leon-plugin/env`, read from the Docker volume on the host                                                                                                                                                                            |

## Use

```sh
python3 /opt/paperclip-watchdog/watchdog.py --status      # what a check sees now; repairs and reports nothing
python3 /opt/paperclip-watchdog/watchdog.py --test-alert  # send Leon a test message
touch /etc/paperclip-watchdog/paused                      # stop repairs and reports during work on the host; counts start again after it
rm /etc/paperclip-watchdog/paused
```

To revoke the API key, revoke "paperclip-host-watchdog" under Paperclip's board API keys, delete `/etc/paperclip-watchdog/token` and run the deploy script with `--start`, which makes a new one.

## Deploy

```sh
PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh [--start]
```

Without `--start` it replaces the code (`watchdog.py`, `backup.py` and `end-leftover`). With it, it also writes the settings file, the outside monitor's address and token (which needs Infisical access in the root `.env`) and the systemd units, creates the API key when the host has none, starts the two timers, and sets up the host (above) and its security updates. It restarts no daemon: a changed drop-in takes effect at the daemon's next start.

The Worker deploys on a push to `main`, like the other Workers. Its token, `PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN` in Infisical's `/paperclip-watchdog`, is shared with the host: after changing it, deploy the Worker and run the host script with `--start`.

## Backup model provider

The agent runs Codex on its responsible user's default OpenAI connection in Paperclip, which is Leon's ChatGPT subscription. When the subscription's allowance runs out, every run fails until it resets, sometimes days later. So Leon has a second OpenAI connection in Paperclip, "OpenAI API key (backup)" (personal, added 2026-12-08). It holds the API key from Infisical `/gmail-feed` `OPENAI_API_KEY`, which feed screening also uses, and is billed per token. [`src/provider_failover.py`](src/provider_failover.py) on the host switches between the two:

- Every two minutes it asks Paperclip whether the subscription can run the agent (`GET /api/companies/<id>/ai-connections/<id>/usage`, Paperclip's own probe of the ChatGPT allowance).
- While the allowance is used up with no credits, or the subscription is signed out, it makes the API key Leon's default (`PUT /api/companies/<id>/ai-connections/default`). Once the allowance is back, it makes the subscription the default again. Each run takes the default when it starts, so nothing restarts. A switch needs two checks in a row that call for it.
- After a switch to the key it starts one heartbeat of the agent. Paperclip holds the agent's new work for up to a day after a run hit the limit, unless a later run succeeded, and that heartbeat is the run that succeeds. Slack turns that already wait for a retry run at their retry time, within the hour.
- It stops using the key once Paperclip's estimate of the key's cost this month (`GET /api/companies/<id>/costs/by-biller`, biller `openai`) reaches `failoverMonthlyCapUsd`, $50 by default. The agent then waits for the reset, as it did before.
- Leon gets a Slack message at each switch, with the reset time and the month's cost so far. He also gets one when the agent has to wait because the cap is reached or the key's connection is broken.

Nothing in the job says when it stops working: a run that fails leaves the default as it was, which is the paid key with no monthly limit applied, or the subscription with nothing to take over. So the watchdog asks systemd at each check how the job's last run ended and whether its timer runs, and tells Leon after five checks in a row (three runs that failed). A job turned off with `"failover": "off"` or `systemctl disable --now paperclip-provider-failover.timer` is left alone, and the watchdog's message about the allowance then no longer says that the backup takes over.

It leaves Leon's default alone when that is a third connection, when the watchdog is paused, and when `"failover": "off"` is in `/etc/paperclip-watchdog/config.json`. The same file takes `failoverMonthlyCapUsd`, and `failoverPrimaryGrant` and `failoverBackupGrant` for when Leon has more than one OpenAI subscription or key. It writes what is in use to `/var/lib/paperclip-watchdog/provider-failover.json` (`active`: `primary` or `backup`, `since`), which `watchdog.py` reads to word its message about the allowance.

The model can differ. The agent's config names none, and Codex picks its own default: `gpt-6.1-terra` on the subscription, `gpt-6.1-sol` with the key. Paperclip estimated the first run on the key at $0.05 (26,000 tokens, no cache). The agent's use in the first week of December would have come to about $2–4 a day at that rate, most of it the email feed.

| Piece    | Where                                                                                                                      |
| -------- | -------------------------------------------------------------------------------------------------------------------------- |
| Code     | `/opt/paperclip-watchdog/provider_failover.py`, beside `watchdog.py`, whose helpers it imports                             |
| Schedule | systemd `paperclip-provider-failover.timer`, every two minutes, runs `paperclip-provider-failover.service`                 |
| State    | `/var/lib/paperclip-watchdog/provider-failover.json`: what is in use since when, a switch being confirmed, unsent messages |
| Log      | `journalctl -u paperclip-provider-failover`: one line per switch and per message, nothing for a check that changes nothing |

```sh
python3 /opt/paperclip-watchdog/provider_failover.py --status  # what a check sees and would do; switches nothing
```

The deploy script copies it with the rest of the code, and installs and starts its timer with `--start`. To change the key, replace it in Paperclip → Connections and in Infisical.
