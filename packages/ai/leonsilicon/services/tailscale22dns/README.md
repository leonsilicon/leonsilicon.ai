# @-/ai.leonsilicon.services.tailscale22dns

Gives every machine on Leon's tailnet a name in `leonsilicon.io` (Leon's ask, 2026-12-19: everything on the tailnet uses his own domain, kept in step with Tailscale's machine list, public names are fine). A machine whose MagicDNS name is `laptop.<tailnet>.ts.net` gets `laptop.leonsilicon.io`: an A record for its Tailscale IPv4 address and an AAAA record for its IPv6 one, DNS only (never proxied), TTL 300. The names resolve anywhere, but the addresses answer only on the tailnet. It runs as a Cloudflare Worker, deployed from [`apps/tailscale22dns`](../../../../../apps/tailscale22dns/README.md).

- [`plan.ts`](plan.ts): what the zone should hold and the changes that get it there. Pure; the tests cover it.
- [`sync.ts`](sync.ts): one run. It reads the machines (Tailscale API, OAuth client credentials) and the zone's records (Cloudflare API), then creates, updates and finally deletes.

## Rules

- **Only its own records.** A record is the sync's when its comment starts with `tailscale22dns`. The sync never creates over, changes or deletes any other record in the zone.
- **Never shadows a hand-made name.** A machine whose name already has someone else's A, AAAA or CNAME record (`app.leonsilicon.io`, the apex, `www`) is left out and reported as skipped. To hand such a name to the sync, delete the other record or put the marker at the start of its comment.
- **Machines that leave the tailnet lose their names**, at the next run. Offline machines keep theirs: they are still on the machine list.
- **An empty machine list changes nothing.** It is a broken answer (the tailnet always has machines), and acting on it would delete every name.
- Machines shared in from other tailnets (Mullvad exit nodes, Funnel ingress) are not Leon's and get no name.
- A machine's name is its MagicDNS label, so renaming a machine in Tailscale renames its record; the old name is deleted after the new one exists.

## Test

```sh
node --test packages/ai/leonsilicon/services/tailscale22dns/__tests__/*.test.ts
```
