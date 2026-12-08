# Orca Device

Runs the [Orca Device service](../../packages/ai/leonsilicon/services/orca-device/README.md) on the Paperclip host so the Paperclip agent can reach the paired Orca installations on Leon's Macs over Tailscale.

## On the Paperclip host (`/paperclip/orca-device`)

Everything is in the Paperclip container's volume, under `$ORCA_DEVICE_HOME`, else `$PAPERCLIP_HOME/orca-device`. The container sets `PAPERCLIP_HOME=/paperclip`. The host's systemd unit `orca-device` runs the link in the container (`node /paperclip/orca-device/app/orca-device.mjs link`), and the [Paperclip watchdog](../paperclip-watchdog/README.md) adds its restart rules. The Paperclip plugin's `orca_cli`, `orca_guide` and `orca_projects` tools and `slack22orca` run `bin/orca`.

| Path                                 | What                                                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bundle/`                            | Orca's Linux runtime bundle (`orcad-template` common files + the `linux-x64-glibc` target) from Orca.app 1.4.263, every file checked against `orcad-template.json`, plus `ripgrep/linux-x64/rg` and the `.version` stamp |
| `runtimes/node-<sha>/bin/node`       | Node 24.22.1, Orca's pinned runtime, from nodejs.org, checked against the archive and executable hashes Orca pins                                                                                                        |
| `bin/orca`                           | The CLI wrapper: `ORCA_USER_DATA=data/`, default environment from `default-environment`                                                                                                                                  |
| `data/` (0700)                       | The Orca profile: pairing store and device keys                                                                                                                                                                          |
| `tailscale/`                         | Tailscale 1.104.7 (`bin/`, `state/`, socket), from pkgs.tailscale.com with its published sha256                                                                                                                          |
| `app/orca-device.mjs`                | This app, bundled (`mcp`, `link`, `start`, `status`, `stop`)                                                                                                                                                             |
| `device.json`, `default-environment` | Peers (tailnet addresses), roots and the default Mac; not in this repo                                                                                                                                                   |
| `state/`, `logs/`                    | The link's lock and status; `link.log`, `tailscaled.log`                                                                                                                                                                 |

How the bundle is put together: Orca's `orcad.js` refuses to start without `.version`, which must equal the digest its own preflight computes (`orcad-server.js --orcad-startup-preflight <uuid>` prints `artifactVersion`). The Paperclip agent only needs the CLI, but the stamp keeps the bundle startable as a server too.

- **Tailnet.** Node `paperclip-host` (`tag:paperclip-host`), joined with a one-time pre-approved tagged key. Policy:
  - `tagOwners`: `"tag:paperclip-host": ["autogroup:admin"]`.
  - The catch-all grant's `src` is `["autogroup:member"]`, not `["*"]`, because `*` covers tagged nodes too.
  - `tag:paperclip-host` may reach only `tcp:6768` on the mini and the MacBook, and the Comet KVM's `tcp:443` ([kvm-pilot](../kvm-pilot/README.md)).
  - `tests` assert that: accept on both Macs' 6768, deny on 22 and on other devices, and Leon still reaches 22 and 6768.
- **Pairings.** `Mac mini` (the default) and `MacBook`, both with desktop control.

## Updating

Rebuild after Orca updates on the Macs, so the host's CLI keeps their version:

1. Run `node apps/orca-device/_build-orca-device.ts` on a Mac with the new Orca.
2. Upload `dist/orca-device.tgz` to the Paperclip host, unpack it in the container under `/paperclip/orca-device/releases/`, and run its `install.sh` there. It keeps the previous `bundle` and `app` as `*.prev`, and restarts the link.
3. A running `orca-device.mjs mcp` keeps the old code until it restarts.

## Turning it off

kvm-pilot, the Paperclip plugin's Grok box browser and beeperd's box keeper reach the tailnet through this device's Tailscale, so they stop working too.

1. Stop the `orca-device` unit, then run `node /paperclip/orca-device/app/orca-device.mjs stop` in the container.
2. Remove the `paperclip-host` node in the tailnet admin console, and drop the `tag:paperclip-host` grants, its tag owner and its tests from the policy.
3. Remove this device from each Mac's paired devices in Orca's settings.
