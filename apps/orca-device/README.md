# Orca Device

Runs the [Orca Device service](../../packages/ai/leonsilicon/services/orca-device/README.md) on the Paperclip host so the Paperclip agent can reach the paired Orca installations on Leon's Macs over Tailscale. Beside it, the host runs [its own Orca server](#the-paperclip-machine-papercliporca-server), the `Paperclip` machine, where the agent can start coding agents when the MacBook is away.

## On the Paperclip host (`/paperclip/orca-device`)

Everything is in the Paperclip container's volume, under `$ORCA_DEVICE_HOME`, else `$PAPERCLIP_HOME/orca-device`. The container sets `PAPERCLIP_HOME=/paperclip`. The host's systemd unit `orca-device` runs the link in the container (`node /paperclip/orca-device/app/orca-device.mjs link`), and the [Paperclip watchdog](../paperclip-watchdog/README.md) adds its restart rules. The Paperclip plugin's `orca_cli`, `orca_guide` and `orca_projects` tools and `slack22orca` run `bin/orca`.

| Path                                 | What                                                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bundle/`                            | Orca's Linux runtime bundle (`orcad-template` common files + the `linux-x64-glibc` target) from Orca.app 1.4.263, every file checked against `orcad-template.json`, plus `ripgrep/linux-x64/rg` and the `.version` stamp |
| `runtimes/node-<sha>/bin/node`       | Node 24.22.1, Orca's pinned runtime, from nodejs.org, checked against the archive and executable hashes Orca pins                                                                                                        |
| `bin/orca`                           | The CLI wrapper: `ORCA_USER_DATA=data/`, default environment from `default-environment`. It runs the CLI of the host's own Orca server release (`../orca-server/current`) where there is one, else `bundle/`'s           |
| `data/` (0700)                       | The Orca profile: pairing store and device keys                                                                                                                                                                          |
| `tailscale/`                         | Tailscale 1.104.7 (`bin/`, `state/`, socket), from pkgs.tailscale.com with its published sha256                                                                                                                          |
| `app/orca-device.mjs`                | This app, bundled (`mcp`, `link`, `start`, `status`, `stop`)                                                                                                                                                             |
| `device.json`, `default-environment` | Peers (tailnet addresses), roots and the default Mac; not in this repo                                                                                                                                                   |
| `state/`, `logs/`                    | The link's lock and status; `link.log`, `tailscaled.log`                                                                                                                                                                 |

How the bundle is put together: Orca's `orcad.js` refuses to start without `.version`, which must equal the digest its own preflight computes (`orcad-server.js --orcad-startup-preflight <uuid>` prints `artifactVersion`). The Paperclip agent only needs the CLI, but the stamp keeps the bundle startable as a server too.

- **Tailnet.** The policy below was written for node `paperclip-host` (`tag:paperclip-host`), joined with a one-time pre-approved tagged key. The device's Tailscale state is the old OrcaHermes node's: since then it has been node `hermes-cloud` (`tag:hermes-cloud`, `hermes-cloud.tail74a2fc.ts.net`), as checked on 2026-12-13, so the rules for `tag:hermes-cloud` are the ones that apply. Policy:
  - `tagOwners`: `"tag:paperclip-host": ["autogroup:admin"]`.
  - The catch-all grant's `src` is `["autogroup:member"]`, not `["*"]`, because `*` covers tagged nodes too.
  - `tag:paperclip-host` may reach only `tcp:6768` on the mini and the MacBook, and the Comet KVM's `tcp:443` ([kvm-pilot](../kvm-pilot/README.md)).
  - `tests` assert that: accept on both Macs' 6768, deny on 22 and on other devices, and Leon still reaches 22 and 6768.
- **The mini's two Tailscales.** The mini is on the tailnet through its standalone `tailscaled` (100.70.72.15, socket `/var/run/tailscaled.socket`; `ssh mini` is Tailscale SSH through it). Its Tailscale app (node 100.124.169.25) must stay stopped: while it runs, it routes the mini's replies to each peer out of its own interface, so nothing but Tailscale SSH reaches 100.70.72.15, Orca's 6768 included. It came back at a reboot on 2026-12-16 and cut off the MacBook's and this device's Orca until 2026-12-19, when it was set to stopped (`Tailscale down`) and not to start at login (`defaults write io.tailscale.ipn.macsys TailscaleStartOnLogin -bool false`). On the mini, a bare `tailscale` talks to the app; pass `--socket=/var/run/tailscaled.socket` for the standalone.
- **Pairings.** `Mac mini` (the default) and `MacBook`, both with desktop control, and `Paperclip` (`ws://127.0.0.1:16768`), the host's own Orca server below.

## The Paperclip machine (`/paperclip/orca-server`)

Since 2026-12-13 the host is also an Orca machine: an Orca server runs in the container, and Leon's Orca and the Paperclip agent both open workspaces on it.

**Since 2026-12-19 it runs on the NanoClaw VM** (`ssh nanosilicon.exe.xyz`), as user `exedev`, with `/paperclip` a link to `~/leon`, so every path below holds. It was copied from the VPS volume without its release and moved to Orca 1.4.313, the MacBook's version. It is the systemd user unit `leon-orca-server` ([`@assets/leon-orca-server.service`](@assets/leon-orca-server.service)), with the same start rule (only a leftover supervisor and server are ended) and `KillMode=process`, so the terminal daemon outlives a restart. The agent's Orca CLI keeps its pairings in `~/.config/orca` (`HOME` was `/paperclip` in the container); `~/leon/.config/orca` links to it. Both are in the daily offsite backup, without the release and Codex's caches. The VPS notes below are history. The agent's instructions tell it to start coding agents there when the MacBook is away, before Codex in the cloud through ChatGPT Dots.

- **Server.** Orca's Linux server 1.4.308 (`orca-server-linux-x64.tar.gz` from the stablyai/orca release, checked against its published sha256) in `releases/`, with `current` and `bin/orca-ide` linking to it. The host's systemd unit `orca-server` ([`@assets/orca-server.service`](@assets/orca-server.service)) runs `orca-ide serve --bind 127.0.0.1 --port 16768 --refuse-public --supervise --no-pairing` as `node`, with `HOME=/paperclip/orca-server/home`.
  - Before a start it ends only the supervisor and the server a last start may have left. Orca's terminal daemon (`daemon-entry.js`) is left alone: it keeps running agents alive across a restart of the server, and the new server takes them back.
  - The server's state (`home/.config/orca`) and its worktrees (`home/orca/workspaces`) are in `home/`. Clones go in `workspaces/<repo>`.
- **Reach.** Only over the tailnet: this device's Tailscale serves `https://hermes-cloud.tail74a2fc.ts.net:16768` (tailnet only) to `http://127.0.0.1:16768`. Leon's MacBook has it as the environment `Paperclip` (`wss://hermes-cloud.tail74a2fc.ts.net:16768`); this device's `bin/orca` has it as `Paperclip` at `ws://127.0.0.1:16768`.
- **Accounts.** Codex is signed in with Leon's ChatGPT account (`home/.codex`), and `gh` as `leonsilicon` (`home/.config/gh`, with `gh auth setup-git`), git as Leon Si. The server also finds Claude Code, OpenCode, Gemini and Kimi installed, but none of them is signed in.
- **Size.** The host has 1 CPU and 4 GB of memory, which Paperclip shares; the server takes about 500 MB. One agent at a time.

To start a task there, as the agent does:

```sh
bin/orca repo add --environment Paperclip --path /paperclip/orca-server/workspaces/<repo>
bin/orca worktree create --environment Paperclip --repo name:<repo> --name <task> --agent codex --surface terminal --prompt "<task>"
```

To update it, and the agent's CLI with it (`bin/orca` runs this release's), unpack the new `orca-server-linux-x64.tar.gz` under `releases/`, point `current` at it and restart the unit (`leon-orca-server` on the NanoClaw VM). Keep it at the Macs' Orca version. To turn it off, disable the unit, remove the `Paperclip` environment from the MacBook's Orca and from `bin/orca` (`orca environment rm`), and run `tailscale serve --https=16768 off` on this device.

## Updating

On the NanoClaw VM, update the Orca server (above): the CLI is its release's, and `install.sh` is not for that VM, where systemd (`leon-orca-device`) runs the link, not the script. `_build-orca-device.ts` fails on Orca 1.4.316 as of 2026-12-21: the app no longer has `emojibase-data` where its `orcad-template.json` says.

Elsewhere:

Rebuild after Orca updates on the Macs, so the host's CLI keeps their version:

1. Run `node apps/orca-device/_build-orca-device.ts` on a Mac with the new Orca.
2. Upload `dist/orca-device.tgz` to the Paperclip host, unpack it in the container under `/paperclip/orca-device/releases/`, and run its `install.sh` there. It keeps the previous `bundle` and `app` as `*.prev`, and restarts the link.
3. A running `orca-device.mjs mcp` keeps the old code until it restarts.

## Turning it off

kvm-pilot, the Paperclip plugin's Grok box browser, beeperd's box keeper and the Paperclip machine's Orca server reach the tailnet through this device's Tailscale, so they stop working too.

1. Stop the `orca-device` unit, then run `node /paperclip/orca-device/app/orca-device.mjs stop` in the container.
2. Remove the `paperclip-host` node in the tailnet admin console, and drop the `tag:paperclip-host` grants, its tag owner and its tests from the policy.
3. Remove this device from each Mac's paired devices in Orca's settings.
