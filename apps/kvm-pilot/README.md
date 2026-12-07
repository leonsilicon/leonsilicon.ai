# @-apps/kvm-pilot

Out-of-band control of Leon's Mac mini for Paperclip's agents at `https://kvm-pilot.leonsilicon.ai`, through his GL.iNet Comet (GL-RM1) KVM: screenshots of the mini's screen, its USB keyboard and mouse, power and Wake-on-LAN, virtual media. It works when the mini's own network or SSH is down, as long as the Comet is up (since 2026-12-02).

```
Paperclip ──HTTPS + bearer──▶ kvm-pilot.leonsilicon.ai: Worker "kvm-pilot" (worker.ts)
    ──Workers VPC service "paperclip-kvm-pilot"──▶ Tunnel "paperclip-host" ──▶ Paperclip container:
    cloudflared ──▶ src/serve.py on 127.0.0.1:7902 ──forwarder 127.0.0.1:7443──▶ tailscale nc ──▶ Comet :443
```

## What runs

- **[kvm-pilot](https://github.com/DustinTrap/kvm-pilot) 1.0.1** (Apache-2.0), pinned in [`pyproject.toml`](pyproject.toml) and [`uv.lock`](uv.lock). Its 1.0.1 wheel was reviewed on 2026-12-01: it contacts only the KVM, plus optional vision backends and an opt-in GitHub report, neither used here. Its own MCP server speaks stdio only.
- **[`src/serve.py`](src/serve.py)** is ours: kvm-pilot's tools as a stateless MCP endpoint over HTTP (JSON answers), with the bearer token on every request (401 otherwise) and a Host check (`kvm-pilot.leonsilicon.ai`, or `127.0.0.1`/`localhost`, which the VPC binding uses). `GET /healthz` answers without a token.
  - The Paperclip container reaches the tailnet only through the Orca device's userspace `tailscaled` (`/paperclip/orca-device/tailscale`), which has no proxy, so a forwarder on `127.0.0.1:7443` pipes each connection through `tailscale nc <Comet> 443`. It has its own thread: kvm-pilot's tools block while they wait on the Comet.
  - **Posture: full power** (Leon, 2026-12-01). Every control gate is open (HID, power, media, SSH, config, appliance reboot) and there is no per-call approval prompt (`KVM_PILOT_MCP_ELICIT=off`; act tools run when the caller passes `confirm=true`). Filing GitHub reports and Intel AMT's consent switch stay closed.
- **[`worker.ts`](worker.ts)** is the public face, like [`apps/cronometer`](../cronometer/README.md): the page in `www/`, `GET /healthz` (which asks the server's own through the VPC binding and answers 503 when it gets no answer), the same bearer check, then the request to the server through the VPC binding. 502 `{"error":"paperclip_host_unreachable"}` when the tunnel or the server is down.

## Pieces

| Piece     | Where                                                                                                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker    | `kvm-pilot`, config in [`wrangler.jsonc`](wrangler.jsonc); Custom Domain `kvm-pilot.leonsilicon.ai`                                                                                                                           |
| VPC       | Workers VPC service `paperclip-kvm-pilot` (`01a23748-b141-7782-a037-1b6a3150f0e7`): HTTP to `127.0.0.1:7902` through tunnel `paperclip-host`, shared with Cronometer (see [its README](../cronometer/README.md#pieces))       |
| Server    | Paperclip container, `/paperclip/kvm-pilot`: `src/serve.py`, `.venv` (synced to `uv.lock`), `env` (mode 600); host systemd unit `kvm-pilot.service`                                                                           |
| Tailnet   | Policy grant `tag:hermes-cloud` (the Paperclip host's Orca device) → the Comet's `tcp:443`                                                                                                                                    |
| Secrets   | Root [`.env.schema`](../../.env.schema), values in Infisical under `/kvm-pilot`: `#kvm-pilot` (the Worker: `KVM_PILOT_HTTP_TOKEN`), `#kvm-pilot-host` (the server: that token, `KVM_PILOT_PASSWD`, `KVM_PILOT_COMET_ADDRESS`) |
| Page      | [`www/ai/leonsilicon/kvm-pilot/index.html`](../../www/ai/leonsilicon/kvm-pilot/index.html)                                                                                                                                    |
| Paperclip | Tool connection "kvm-pilot (Comet KVM)" for Chief of staff, URL `https://kvm-pilot.leonsilicon.ai/mcp`, bearer `KVM_PILOT_HTTP_TOKEN`                                                                                         |

## The Comet

- Firmware V1.10.3 release1 (updated 2026-12-02 from V1.3.1, whose H.264-only encoder made screenshots impossible). Update through its own API: `GET /api/upgrade/compare`, `GET /api/upgrade/download` (poll `/api/upgrade/download_info`), `POST /api/upgrade/start?save_config=true`; about 75 s, settings kept.
- `/etc/kvmd/override.yaml` sets `kvmd.streamer.forever: true` (backup `override.yaml.bak-20261202`): V1.10.3 starts its video encoder only for a WebRTC viewer, so without it every screenshot answers 503. A firmware update may drop the override; check screenshots after one.
- It is the Mac mini's only display and its USB keyboard and mouse. A Mac mini has no reset header, and the mini is on Wi-Fi, so neither a hard power cycle nor Wake-on-LAN reaches it.

## Deploy

- **Worker.** Pushes to `main` deploy it when they change it ([Deploy workflow](../../.github/workflows/deploy.yml)); by hand, `vpr -w deploy:kvm-pilot`.
- **Server.** By hand, from the MacBook:

  ```sh
  PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/kvm-pilot/_deploy-kvm-pilot-host.sh
  ```

  It copies `src/serve.py`, syncs the venv to `uv.lock` and restarts the server. `--start` also rewrites its settings from Infisical (`vpx _env-file kvm-pilot-host`) and its systemd unit. `PAPERCLIP_SSH_OPTS="-J mini"` helps on a network that blocks SSH.

Locally: `KVM_PILOT_HOME=<dir with an env file> uv run src/serve.py` in this directory serves on `127.0.0.1:7902`; on a Mac, point `KVM_PILOT_TAILSCALE` at a script that runs `nc "$3" "$4"`.

## Operating it

- **Change the Comet's password.** In the Comet's console, then `KVM_PILOT_PASSWD` in Infisical, then the server deploy with `--start`. On the MacBook, also `security add-generic-password -U -s kvm-pilot-comet -a admin -w` (its own kvm-pilot MCP).
- **Rotate the token.** A new `openssl rand -hex 32` as `KVM_PILOT_HTTP_TOKEN` in Infisical, deploy the Worker, run the server deploy with `--start`, then reconnect Paperclip's connection with it.
- **Logs.** `journalctl -u kvm-pilot -u paperclip-tunnel` on the Paperclip host; the Worker's in Cloudflare (`wrangler tail kvm-pilot`).
- **Turn it off.** `systemctl disable --now kvm-pilot` on the host; for good, also `vpx wrangler delete --config apps/kvm-pilot/wrangler.jsonc` and `vpx wrangler vpc service delete 01a23748-b141-7782-a037-1b6a3150f0e7`, and drop the tailnet grant.
