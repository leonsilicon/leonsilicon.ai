# @-apps/muse-gadget

Runs Hermes Cloud's (Captain Claude's) [Muse Gadget](https://github.com/facebookincubator/muse-gadget-sdk/tree/fbfe3b0f717f7f468d0a94aa370ea0ca1a94ebfe/linux) and the private [muse-mcp](https://github.com/niclydon/muse-mcp/tree/43299b2f4270e8994eff3978a72d1345abf93e4d) server that [hermes22muse](../hermes-plugin-leon/hermes22muse/README.md) talks to. Muse lists the Gadget under **Settings → Devices → Gadgets** as **Hermes Cloud**. It has no host commands.

## Pieces

| Piece    | Where                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code     | `/opt/data/muse-gadget/sdk` and `muse-mcp` (pinned checkouts) with their `venv`, from [`install-cloud.sh`](@assets/install-cloud.sh)                                                          |
| Launcher | [`serve-cloud.py`](@assets/serve-cloud.py) runs the Gadget link and muse-mcp on `127.0.0.1:7899` in one process; [`ensure-cloud.sh`](@assets/ensure-cloud.sh) starts it once (`runtime.lock`) |
| Startup  | The Hermes hook `/opt/data/hooks/muse-gadget` runs `ensure-cloud.sh` on `gateway:startup`; [`activate-cloud.sh`](@assets/activate-cloud.sh) installed it                                      |
| State    | `/opt/data/muse-gadget/state`: `identity.json` (node `homelink-42967a`), `pairing.json` (device tokens), `sdk_token`, `origin-secret` (muse-mcp's `ORIGIN_SHARED_SECRET`). Never share them   |
| Logs     | `runtime.log` (Gadget and server), `mcp-audit.log` (every muse-mcp call)                                                                                                                      |

`serve-cloud.py` replaces muse-mcp's provenance stamp with nothing, so Muse receives hermes22muse's messages exactly as written, as the user's own. It also scopes `muse_chat_status`'s `approvals.snapshot` count to the requested chat (marking `pending_approvals_scoped: true`), since Muse emits an account-wide snapshot whose pending approvals from other side chats, the main chat or background tasks would otherwise block unrelated chats.

## On the Paperclip host

Since 2026-12-01 the Gadget runs in the Paperclip container, from `/paperclip/muse-gadget` (the same files, with `.venv` for `venv`). The host's unit `muse-gadget.service` starts `serve-cloud.py` through `docker exec` and sets `MUSE_GADGET_HOME`; there is no `ensure-cloud.sh`, hook or cron script there. To deploy a change, copy `serve-cloud.py` into the volume (owner 1000, mode 600) and `systemctl restart muse-gadget`. The [Paperclip watchdog](../paperclip-watchdog/README.md) restarts the daemon when it hangs and tells Leon when the link stays down or the pairing is lost.

Without a pairing the launcher starts all the same: muse-mcp answers, and the link looks for `state/pairing.json` every 30 seconds and takes it up once it is saved, so pairing again needs no restart (restart the unit only when `identity.json` or `sdk_token` changed too). Until 2026-12-08 the launcher ended at such a start. Under systemd's `Restart=always` that was a new start every 7 seconds for as long as nobody paired, about a quarter of the server's one processor. It still ends when the SDK token or the origin secret is missing, since nothing saves those again while it waits; the watchdog tells that as a daemon that keeps crashing.

## The tokens can be lost

The Gadget link replaces its device tokens every three hours, as it starts a session: it sends the refresh token, and the Muse answers with a new pair and no longer accepts the old refresh token. If the process ends between the request and the saved answer, the new pair is gone, the Muse refuses the old one (HTTP 401), the SDK deletes `pairing.json`, and only pairing again helps.

That happened on 2026-12-07. A frozen process still held port 7899, so every new start asked for new tokens and then exited on "address already in use" before the answer was saved. `serve-cloud.py` now takes the port before the link starts (`take_port`), lets the link finish its step when the server stops for any reason (`serve`, 20 seconds), and keeps SIGTERM, SIGINT and SIGHUP from ending the process in the middle of it: a signal only notes that the process was asked to end. A process asked while it is still starting starts no link, and one asked later stops the link at once, without waiting for the server to close its connections (which it gets 2 seconds for). The host's unit ends a leftover process before each start and asks the running one at each stop, waiting 25 seconds before it kills.

What this does not cover is a process ended by force with no signal first, which is what a restart of the Paperclip container does to it (`docker restart`, `docker compose up -d`, an update of the image). The risk is the second or so, once every three hours and at each start, in which the Muse has answered with new tokens and they are not yet saved. So stop the unit before restarting the container by hand and start it after, with the watchdog paused meanwhile, since it starts a stopped daemon again within two minutes (the commands are in [the watchdog's README](../paperclip-watchdog/README.md#restarts)); the watchdog does the same before its own restart of the container.

The saved access token goes on working for a while after its refresh token is refused. Put back from a backup with `access_token_saved_at` set far in the future, `pairing.json` keeps the link up until the Muse stops accepting that access token; then pair again.

## Deploy a change

Upload the changed file to `/opt/data/muse-gadget/` with the dashboard's `POST /api/files/upload-stream`, then restart the process from a `no_agent` cron script: `pkill -f /opt/data/muse-gadget/serve-cloud.py`, then `bash /opt/data/muse-gadget/ensure-cloud.sh`. Check `curl -fsS http://127.0.0.1:7899/health` and `registered with the Muse` at the end of `runtime.log`.

## Pair again

Hermes Cloud has no Bluetooth, so a Mac pairs on its behalf with the same `identity.json` and SDK token, using [finik/pi-muse-bridge](https://github.com/finik/pi-muse-bridge)'s pairing code and [rjohnt/muse-gadget-macos](https://github.com/rjohnt/muse-gadget-macos)'s app-bundled CoreBluetooth helper in name-only mode. Upload `identity.json`, `sdk_token` and the new `pairing.json` to `state/incoming/`, then run `activate-cloud.sh` from a cron script.

On Leon's MacBook (2026-11-24), two things kept the iPhone from pairing. VRCode Desktop (`dev.improve.vrcode.mac.local`, `--bluetooth`) held the Mac's only advertising slot, so Muse found no device: stop that launch agent while pairing. And `rapportd` kept a Continuity link to the iPhone, so the iPhone's connection was dropped as a duplicate and Muse stayed on "Connecting…": restart `rapportd` (`pkill -x rapportd`; launchd starts it again) just before tapping Connect.
