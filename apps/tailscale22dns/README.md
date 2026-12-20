# @-apps/tailscale22dns

Runs [tailscale22dns](../../packages/ai/leonsilicon/services/tailscale22dns/README.md) as a Cloudflare Worker (since 2026-12-19): every five minutes it reads the machines on Leon's tailnet and keeps a name for each in `leonsilicon.io`, so `laptop.leonsilicon.io` reaches the machine Tailscale calls `laptop`, from anywhere on the tailnet. It depends on no machine of Leon's.

```text
cron */5 ─▶ Worker ─┬─▶ Tailscale API: OAuth token, GET /tailnet/-/devices (devices:core:read)
                    └─▶ Cloudflare API: the leonsilicon.io zone's records; create, update, delete its own
```

A name only resolves the machine. HTTPS under the new name needs a certificate on the machine that serves it, set up per machine: `nanoclaw.leonsilicon.io` has one (Caddy on the VM, [nanoclaw-leon](../nanoclaw-leon/README.md#the-onecli-dashboard-on-the-tailnet)).

## Pieces

| Piece  | Where                                                                                                                                                                                                                                                                                              |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker | `tailscale22dns` in the leonsilicon Cloudflare account; Custom Domain `tailscale22dns.leonsilicon.ai` for its page ([`www/`](../../www/ai/leonsilicon/tailscale22dns/index.html)) and `/healthz`, no workers.dev address. Config in [`cloudflare.config.ts`](cloudflare.config.ts)                                                                                        |
| State  | None: each run compares the machine list with the zone. Its records carry the comment `tailscale22dns: tailnet machine <MagicDNS name>`                                                                                                                                                            |
| Config | The `#tailscale22dns` items of the root [`.env.schema`](../../.env.schema), in Infisical under `/tailscale22dns`: the Tailscale OAuth client (`devices:core:read` only), and a Cloudflare token limited to DNS Write and Zone Read on `leonsilicon.io`. Each deploy uploads them as Worker secrets |

## Deploy

Pushes to `main` deploy it automatically when they change its code ([Deploy workflow](../../.github/workflows/deploy.yml)). By hand:

```sh
vpr -w deploy:tailscale22dns
```

Check `curl -s https://tailscale22dns.leonsilicon.ai/healthz`: a dry run that answers `{"ok":true,"machines":13,"inSync":true,…}` with the changes a run would make and the machines it leaves out, or 503 with the error. Logs: `vpx cf observability tail --worker tailscale22dns` (`synced`, `in-sync`, `sync-failed`).
