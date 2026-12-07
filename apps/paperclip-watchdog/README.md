# @-apps/paperclip-watchdog

Watches Paperclip on its host. Once a minute it checks the container, Paperclip's API, the [Leon plugin](../paperclip-plugin-leon/README.md) and its Slack gateway, the host's daemons, the disk, memory and clock, and the agent's model provider. It repairs what a restart repairs and sends Leon a Slack message about the rest.

[`src/watchdog.py`](src/watchdog.py) is one file with no dependencies, because the host has Python and nothing else. `evaluate` holds the rules and has no side effects; [`__tests__/test_watchdog.py`](__tests__/test_watchdog.py) tests them (`vpr -w test:paperclip-watchdog`).

## What it does

A problem must be seen on several checks in a row before anything happens, so a deploy or a restart in progress is left alone.

| Problem                                                                 | Repair                                                                                                      | Leon is told             |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------ |
| The plugin is `disabled` or `error`                                     | Enable it, after 2 checks (again after 5 minutes)                                                           | after 4 checks           |
| The gateway is broken: host disposed, Socket Mode down, no status route | Disable and enable the plugin, after 2 checks (again after 10 min)                                          | after 5 checks           |
| A host daemon is not `active`                                           | `systemctl restart`, after 2 checks (again after 10 min)                                                    | after 4 checks           |
| Paperclip's API does not answer                                         | `docker restart`, after 10 checks and only once Docker reports the container unhealthy (again after 1 hour) | after 3 checks           |
| The gateway cannot tell whether Paperclip accepts its messages          | None                                                                                                        | after 10 checks          |
| The container is stopped or missing                                     | None: someone stopped it                                                                                    | after 2 checks           |
| The model provider's usage limit is reached                             | None                                                                                                        | at once, one time        |
| The last 3 Slack turns failed                                           | None                                                                                                        | at once                  |
| Slack refuses the bot's token (asked every 15 minutes)                  | None                                                                                                        | after 2 checks           |
| Disk at 90%, under 150 MB of memory available, clock not synchronised   | None                                                                                                        | at once, 5 and 10 checks |

Leon gets one message when a problem is reported, one when it is over (saying that Slack messages may have been lost when the agent was unreachable for more than 5 minutes), and a reminder after 24 hours if it lasts (the usage limit is not repeated). A problem repaired before its report is due is only logged. Messages come from the Paperclip bot in Leon's DM (`AUTODEPLOY_SLACK_CHANNEL` in the plugin's env file), or from the Muse bot when Slack refuses the Paperclip bot. A message that could not be sent is kept and sent on the next check.

The watchdog runs on the host it watches. When the whole host is down, nothing reports it.

## Pieces

| Piece    | Where                                                                                                                                    |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Code     | `/opt/paperclip-watchdog/watchdog.py` on the Paperclip host                                                                              |
| Schedule | systemd `paperclip-watchdog.timer`, every minute, runs `paperclip-watchdog.service`                                                      |
| Settings | `/etc/paperclip-watchdog/config.json`: overrides for `DEFAULT_CONFIG` in the code (the container, the daemons to watch, the limits)      |
| API key  | `/etc/paperclip-watchdog/token` (mode 600): a board API key of the instance admin, named "paperclip-host-watchdog" in Paperclip          |
| State    | `/var/lib/paperclip-watchdog/state.json`: the problems it knows and the messages it still has to send                                    |
| Log      | `journalctl -u paperclip-watchdog`: one line per repair and per message, nothing for a clean check                                       |
| Slack    | The bot tokens and Leon's user ID come from the plugin's env file, `/paperclip/leon-plugin/env`, read from the Docker volume on the host |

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

Without `--start` it replaces the code. With it, it also writes the settings file and the systemd units, creates the API key when the host has none, and starts the timer.
