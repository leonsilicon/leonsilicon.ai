# @-apps/muse-gadget

Runs the Paperclip agent's [Muse Gadget](https://github.com/facebookincubator/muse-gadget-sdk/tree/fbfe3b0f717f7f468d0a94aa370ea0ca1a94ebfe/linux) and the private [muse-mcp](https://github.com/niclydon/muse-mcp/tree/43299b2f4270e8994eff3978a72d1345abf93e4d) server that the [Paperclip plugin](../paperclip-plugin-leon/README.md)'s paperclip22muse tools talk to. Muse lists the Gadget under **Settings → Devices → Gadgets** as **Paperclip**. It has no host commands.

## Pieces

| Piece    | Where                                                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code     | `/paperclip/muse-gadget/sdk` and `muse-mcp` (pinned checkouts) with their `.venv`, from [`install-cloud.sh`](@assets/install-cloud.sh)                                                       |
| Launcher | [`serve-cloud.py`](@assets/serve-cloud.py) runs the Gadget link and muse-mcp on `127.0.0.1:7899` in one process                                                                              |
| Startup  | The host's unit `muse-gadget.service`                                                                                                                                                        |
| State    | `/paperclip/muse-gadget/state`: `identity.json` (node `homelink-42967a`), `pairing.json` (device tokens), `sdk_token`, `origin-secret` (muse-mcp's `ORIGIN_SHARED_SECRET`). Never share them |
| Logs     | `runtime.log` (Gadget and server), `mcp-audit.log` (every muse-mcp call)                                                                                                                     |

`serve-cloud.py` replaces muse-mcp's provenance stamp with nothing, so Muse receives paperclip22muse's messages exactly as written, as the user's own. It also scopes `muse_chat_status`'s `approvals.snapshot` count to the requested chat (marking `pending_approvals_scoped: true`), since Muse emits an account-wide snapshot whose pending approvals from other side chats, the main chat or background tasks would otherwise block unrelated chats.

## On the Paperclip host

The Gadget runs in the Paperclip container, from `/paperclip/muse-gadget`. The host's unit `muse-gadget.service` starts `serve-cloud.py` through `docker exec` and sets `MUSE_GADGET_HOME`. To deploy a change, copy `serve-cloud.py` into the volume (owner 1000, mode 600) and `systemctl restart muse-gadget`; then check `curl -fsS http://127.0.0.1:7899/health` in the container and `registered with the Muse` at the end of `runtime.log`. To install from scratch, run `install-cloud.sh` in the container as the `node` user. The [Paperclip watchdog](../paperclip-watchdog/README.md) restarts the daemon when it hangs and tells Leon when the link stays down or the pairing is lost.

Without a pairing the launcher starts all the same: muse-mcp answers, and the link looks for `state/pairing.json` every 30 seconds and takes it up once it is saved, so pairing again needs no restart (restart the unit only when `identity.json` or `sdk_token` changed too). Until 2026-12-08 the launcher ended at such a start. Under systemd's `Restart=always` that was a new start every 7 seconds for as long as nobody paired, about a quarter of the server's one processor. It still ends when the SDK token or the origin secret is missing, since nothing saves those again while it waits; the watchdog tells that as a daemon that keeps crashing.

## The tokens can be lost

The Gadget link replaces its device tokens every three hours, as it starts a session: it sends the refresh token, and the Muse answers with a new pair and no longer accepts the old refresh token. If the process ends between the request and the saved answer, the new pair is gone, the Muse refuses the old one (HTTP 401), the SDK deletes `pairing.json`, and only pairing again helps.

That happened on 2026-12-07. A frozen process still held port 7899, so every new start asked for new tokens and then exited on "address already in use" before the answer was saved. `serve-cloud.py` now takes the port before the link starts (`take_port`), lets the link finish its step when the server stops for any reason (`serve`, 20 seconds), and keeps SIGTERM, SIGINT and SIGHUP from ending the process in the middle of it: a signal only notes that the process was asked to end. A process asked while it is still starting starts no link, and one asked later stops the link at once, without waiting for the server to close its connections (which it gets 2 seconds for). The host's unit ends a leftover process before each start and asks the running one at each stop, waiting 25 seconds before it kills.

What this does not cover is a process ended by force with no signal first, which is what a restart of the Paperclip container does to it (`docker restart`, `docker compose up -d`, an update of the image). The risk is the second or so, once every three hours and at each start, in which the Muse has answered with new tokens and they are not yet saved. So stop the unit before restarting the container by hand and start it after, with the watchdog paused meanwhile, since it starts a stopped daemon again within two minutes (the commands are in [the watchdog's README](../paperclip-watchdog/README.md#restarts)); the watchdog does the same before its own restart of the container.

The saved access token goes on working for a while after its refresh token is refused. Put back from a backup with `access_token_saved_at` set far in the future, `pairing.json` keeps the link up until the Muse stops accepting that access token; then pair again.

## Pair again

The Paperclip host has no Bluetooth, so a Mac pairs on its behalf with the same `identity.json` and SDK token, using the pairing code of the pinned [Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk/tree/fbfe3b0f717f7f468d0a94aa370ea0ca1a94ebfe/linux) (the code [finik/pi-muse-bridge](https://github.com/finik/pi-muse-bridge) ported) and [rjohnt/muse-gadget-macos](https://github.com/rjohnt/muse-gadget-macos)'s app-bundled CoreBluetooth helper in name-only mode. [`pair-mac.sh`](@assets/pair-mac.sh) does the work and [`pair_mac.py`](@assets/pair_mac.py) is the pairing itself. The script stops once `pairing.json` is saved and does not start a Muse session, because a session replaces the device tokens, and only the `pairing.json` handed to the server may be the live one. It needs `uv`, Xcode's command-line tools and SSH access to the host. It prints no token or identity value, and it changes nothing on the host until `install`.

The script reaches the host through `PAPERCLIP_SSH` (`user@host`) and `PAPERCLIP_CONTAINER`, the same variables as the watchdog's deploy script. Its work directory is `$MUSE_PAIR_HOME`, by default `~/.local/share/muse-pair`.

On Leon's MacBook (2026-11-24), two things kept the iPhone from pairing. VRCode Desktop (`dev.improve.vrcode.desktop.local`, started with `--bluetooth`) held the Mac's only advertising slot, so Muse found no device. And `rapportd` kept a Continuity link to the iPhone, so the iPhone's connection was dropped as a duplicate and Muse stayed on "Connecting...". The steps below deal with both, in this order:

1. Build the tools, copy the host's `identity.json` and `sdk_token` into `state/` (modes 700 and 600), and check them. Running `prepare` again is safe.

   ```sh
   export PAPERCLIP_SSH=user@host PAPERCLIP_CONTAINER=<container>
   apps/muse-gadget/@assets/pair-mac.sh prepare
   apps/muse-gadget/@assets/pair-mac.sh check
   ```

2. Stop VRCode's three launch agents. Stopping only the Bluetooth one is not enough: on 2026-12-11 `dev.improve.vrcode.connect` started it and the updater again within 30 seconds, it took the advertising slot back, and Muse listed nothing until a fresh `pair` ran with all three stopped.

   ```sh
   for agent in connect updater desktop.local; do launchctl bootout gui/$(id -u)/dev.improve.vrcode.$agent; done
   ```

3. Start the pairing. It advertises for up to ten minutes (the SDK's setup window), writes `out/pairing.json` and exits, or exits without writing anything when the window closes or the helper fails. macOS may ask once to allow Bluetooth for the helper.

   ```sh
   apps/muse-gadget/@assets/pair-mac.sh pair
   ```

4. Just before tapping Connect, restart `rapportd` from a second terminal. launchd starts it again.

   ```sh
   launchctl kickstart -k gui/$(id -u)/com.apple.rapportd
   ```

5. On the iPhone, in Muse: Settings → Devices, turn on Developer mode, tap Add Device, choose the device named `MuseGadget` plus the last six hex digits of the MAC in `identity.json` (the script prints the name), continue past the community-device notice and choose "Use current connection". The script ends with `PAIRED`.

6. Start the three VRCode agents again, whether or not the pairing worked.

   ```sh
   for agent in desktop.local updater connect; do launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.improve.vrcode.$agent.plist; done
   ```

7. Copy `out/pairing.json` to `/paperclip/muse-gadget/state/pairing.json` in the container (owner 1000, mode 600, written to a temporary file and moved into place). `install` refuses when the host already has a `pairing.json`; `install --force` replaces it. The running launcher takes the file up within 30 seconds. If `identity.json` or `sdk_token` changed too, copy them as well and restart the unit.

   ```sh
   apps/muse-gadget/@assets/pair-mac.sh install
   ```

8. Check that `registered with the Muse` is at the end of `runtime.log` (and `curl -fsS http://127.0.0.1:7899/health` in the container answers).

9. Remove the secrets from the Mac (`state/` and `out/`; the clones and the venv stay for next time).

   ```sh
   apps/muse-gadget/@assets/pair-mac.sh clean
   ```

The recipe was prepared on 2026-12-11. Its phone step has not been run with this script yet; the build, `check`, and the refusal of `install` without a `pairing.json` were tested without a phone. The VRCode label and plist path in steps 2 and 6 and the `rapportd` label in step 4 were checked read-only with `launchctl print` on that MacBook.

On 2026-12-11 the phone step ran with Leon, and pairing did not complete. With all three VRCode agents stopped, Muse found the gadget, connected, and answered at once that it "needs a firmware update". The same answer came when the gadget offered a `gadget-` node id instead of the pinned SDK's default `homelink-` (`MUSEGADGET_GADGET_NODE_ID=1`; upstream's default since its commit `48a8db5`), and when it reported firmware version `1.0.0` instead of `0.1.0`. What the gadget sends on connect (`device_info`: model `hatch_link`, pairing protocol 5, auth `none`, policy `confirm_app`, version `0.1.0`) is the same in the pinned SDK and in upstream's newest (`83e5d88`, 2026-12-10), and nothing in upstream's code or issues names the check. The Nov 24 pairing, which worked, reported `0.1.0-macos`. Until the cause is known, pairing again needs a newer SDK or Muse app, or word from upstream.
