# @-apps/nanoclaw-leon

Leon's assistant on [NanoClaw](https://github.com/nanocoai/nanoclaw), replacing Paperclip (`apps/paperclip-plugin-leon`), which replaced Hermes Cloud. NanoClaw runs on the exe.dev VM `nanoclaw` (`ssh nanoclaw.exe.xyz`) from the fork [`leonsilicon/nanoclaw`](https://github.com/leonsilicon/nanoclaw).

Everything Paperclip ran moves into one of two NanoClaw extension points, both built from this app:

- **The `leon` host module**: what runs _in NanoClaw's host process_. That is the Slack gateway, the services behind the agent's tools, and the tool server they are called through. The code is this app, built to one bundle (`dist/leon-host.js`, `vpr -w build:nanoclaw-leon`). The fork's `add-leon` skill installs `src/modules/leon/index.ts`, the whole seam: it builds a [`NanoclawHostApi`](nanoclaw-host-api.ts) from NanoClaw's own functions, loads the bundle and calls [`startLeon`](host.ts).
- **The `leon` plugin** ([`plugin/leon`](plugin/leon), an [Agent Plugin](https://agent-plugins.org) stamped onto the agent group): what runs _inside_ the agent's container. That is the MCP server [`server.ts`](plugin/leon/server.ts) (Bun, no dependencies), which lists the host module's tools and forwards each call, and the remote MCP servers. The persona, memory and personal skills are private and are not in this public repository: they are added to the plugin on the VM only (see [Deploying](#deploying)).

Status: migration in progress (started 2026-12-18). The host module, the plugin and the run layer are built and tested; the heartbeat to the outside monitor and the offsite backup are built and wait for the cutover; the failover and the daemons are still to move, and Paperclip serves Slack until the cutover at the end of this page.

## How it fits together

The gateway ([`slack-gateway.ts`](slack-gateway.ts) and everything it uses) is the Paperclip plugin's, carried over with its tests; only its seam to the agent changed. It was written against Paperclip's agent sessions (`ctx.agents.sessions`: open a session, send a message, follow the run's events) and Paperclip's API for runs (read a run, list runs, stop one). [`nanoclaw-runs.ts`](nanoclaw-runs.ts) gives it both on NanoClaw:

- A Paperclip session (one per Slack conversation, named by its task key) is a NanoClaw session of the `leon-slack` channel: the Slack channel is the messaging group, the conversation's thread key the thread.
- A run is one message the gateway writes into that session. It runs while the agent's container works on the message, and ends when NanoClaw has the message done and every reply to it delivered to the `leon-slack` adapter; the replies, joined, are the run's final text, which the gateway posts to Slack as it did Paperclip's. A failure notice from NanoClaw (a usage limit, a provider error) ends it as an error with the provider's words.
- Stopping a run marks its message failed, so NanoClaw does not retry it, and stops the session's container.
- What the gateway asks about runs (how one ended, which message started it, which session a conversation holds) is answered from the run layer's own record (`nanoclaw-runs.db`), exactly.
- A reply that belongs to no run (a scheduled task's, a late one) is posted to the conversation it was written in, and files the agent sends are shared in its thread.

Tools: the host module serves the 43 tools of the Paperclip plugin ([`tools.ts`](tools.ts), declarations in [`tools-manifest.ts`](tools-manifest.ts)) on the Docker bridge ([`tool-server.ts`](tool-server.ts), `172.17.0.1:7911`). It writes the address and a fresh token to the group's `plugin-data/leon/host.json`, which only that group's containers can read. The plugin's MCP server sends each call with the session id from `/app/.nanoclaw-session.json`; the module maps it to the session's running turn, so a tool acts in that Slack thread as it did on Paperclip. Credentials (Gmail, Dropbox, Slack tokens, Beeper, Grok box) stay on the host, in the module's env file.

Configuration is read from `~/leon/data/env` on the VM (`LEON_HOME` moves `~/leon`), with the same variable names the Paperclip plugin read from its env file; `LEON_AGENT_GROUP` names the NanoClaw agent group (folder or id). The daemons' state sits under `~/leon/<daemon>`, where Paperclip had `/paperclip/<daemon>`.

## Where each piece goes

### The Paperclip agent

| Paperclip                                                                                  | NanoClaw                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent "Chief of staff", `codex_local` gpt-6.1-terra, failover to `claude_local` Sonnet 5.5 | Agent group stamped from the `leon` plugin, provider `codex`; the host module's failover switches the group to `claude` (`ncl groups config update --provider`) when Codex reports its usage limit, and back when it resets                                             |
| `instructions/AGENTS.md` (persona and Paperclip runtime map), `USER.md`                    | Plugin `ai.nanoco.nanoclaw/context/instructions.md` (persona, under 200 lines) and `additional_context/` (profile, projects, rules); the runtime map is rewritten for NanoClaw                                                                                          |
| `instructions/MEMORY.md`                                                                   | Seeded into the group's NanoClaw memory once at stamp time                                                                                                                                                                                                              |
| Company skills (27 assigned)                                                               | Plugin `skills/`. Dropped: `paperclip`, `paperclip-board`, `paperclip-create-agent`, `paperclip-converting-plans-to-tasks`, `paperclip-lite`, `first-task` (Paperclip's own task system). Renamed: `hermes-slack-thread` → `slack-thread`, `orcahermes` → `orca-server` |
| Heartbeat every 5 minutes (owned-issue sweep)                                              | Plugin task `issue-execution-sweep` (recurring, created paused; resume once after cutover)                                                                                                                                                                              |
| Env `OP_SERVICE_ACCOUNT_TOKEN` + `/paperclip/.local/bin/op`                                | 1Password through OneCLI's secret injection (to do), so the token never enters a container                                                                                                                                                                              |
| Env `PAPERCLIP_ADMIN_API_KEY`                                                              | Not needed                                                                                                                                                                                                                                                              |

### Paperclip connections

| Connection                                                                          | NanoClaw                                                                                |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Anthropic (Claude), My OpenAI subscription                                          | OneCLI gateway secrets (Codex connected 2026-12-18; Claude at failover setup)           |
| Cronometer, Grok Bot Admin, Kernel, Slack Puppet, kvm-pilot (API key)               | Plugin `mcp.json` HTTP servers; their bearer tokens are OneCLI secrets injected by host |
| Linear, Notion, Todoist (OAuth)                                                     | Plugin `mcp.json` HTTP servers; OAuth tokens connected once in OneCLI                   |
| Arcade                                                                              | Added on the VM (`ncl groups config add-mcp-server`): its gateway URL is private        |
| Plugin "Leon"                                                                       | The `leon` plugin MCP server and the host module below                                  |
| Archived/draft (Dropbox, One, Remote.it, Slack, Stripe, Cloudflare, OpenAI API key) | Not migrated                                                                            |

### `apps/paperclip-plugin-leon`

| Part                                                                                                                                                                                                                                                    | NanoClaw                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack Socket Mode gateway (`slack-gateway.ts`, catch-up, history, images, turn failures, lost turns) and the `leon-policies` it runs (autolinear, always-react, flat replies, as-leon guard, auto-join, own-thread reply, slack22orca, paperclip22muse) | Host module, unchanged, on the run layer above, with NanoClaw's own Slack app. The Slack conventions the Workers parse are kept as they were: 👀/✅/❌ from the bot user, the progress-card block ids, gateway-notice wording, the `/intake` place label, `/turns` heartbeats, Muse runs in #feed-muse, the Autolinear line |
| `gmail_*`, `dropbox_task_memory_*`                                                                                                                                                                                                                      | Host module, called through the plugin's MCP server. Their refresh tokens stay on the host. `gmail_send`/`gmail_create_draft` still check that the turn is Leon's own request                                                                                                                                               |
| `grok_box_browser_*`                                                                                                                                                                                                                                    | Host module (needs the tailnet to reach `grok-box:9400` and writes the repair request beeperd reads)                                                                                                                                                                                                                        |
| `beeper_*`, `grok_*`                                                                                                                                                                                                                                    | Host module, calling beeperd's MCP                                                                                                                                                                                                                                                                                          |
| `muse_*`, `slack_task_progress`, `slack_reply_own_thread`, `slack22orca_delegate`, agent threads / Codex relay                                                                                                                                          | Host module (they need the live Slack turn)                                                                                                                                                                                                                                                                                 |
| `orca_cli`, `orca_guide`, `orca_projects`                                                                                                                                                                                                               | Host module, calling the `orca` CLI of orca-device                                                                                                                                                                                                                                                                          |
| Autodeploy API                                                                                                                                                                                                                                          | Replaced by the deploy script below                                                                                                                                                                                                                                                                                         |

### Daemons that ran inside the Paperclip container (VPS)

All of them are started by host systemd units with `docker exec` into the Paperclip container and keep their state under `/paperclip/<name>`. They move to the `nanoclaw` VM, supervised by the host module (it installs and watches their systemd user units, so they outlive a NanoClaw restart), with their state copied while stopped:

| Daemon                                                                         | Notes                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| beeperd (`apps/beeperd`)                                                       | Copy `/paperclip/beeperd` whole (crypto store); `SLACK_PAPERCLIP_USER_ID` becomes the new bot's id                                                                                        |
| muse-gadget (`apps/muse-gadget`)                                               | Copy `state/`; stop it cleanly (25 s) first                                                                                                                                               |
| orca-device link + Tailscale (`apps/orca-device`)                              | New tailnet node with the `tag:hermes-cloud` grants (Macs :6768, Comet :443, grok-box :9400)                                                                                              |
| Orca server (the "Paperclip" Orca machine)                                     | Optional on the $15 plan: coding agents need more than 4 GB; the Mac mini stays the default                                                                                               |
| cronometer, kvm-pilot (`apps/cronometer`, `apps/kvm-pilot`)                    | Python servers; the Cloudflare tunnel `paperclip-host` (cloudflared) moves with them, so the Workers VPC services need no change                                                          |
| Watchdog + failover (`apps/paperclip-watchdog`, `services/paperclip-failover`) | Rewritten in the host module: the heartbeat and the offsite backup, to the same outside-monitor Worker ([`outside-monitor.ts`](outside-monitor.ts), below); the failover is still to come |
| Backups                                                                        | Host module: daily NanoClaw state and daemon state to the offsite store                                                                                                                   |

### Workers (no code calls Paperclip's API)

They reach the agent through Slack and identify it by `SLACK_PAPERCLIP_USER_ID`. At cutover: set it (Infisical `/shared`) to the new bot's user id, clear `SLACK_PAPERCLIP_DM_ID` (`/autolinear`), redeploy the Workers that read it, and invite the new bot to the `leon-*`, `project-*`, `watcher-*`, `feed-*` channels and #feed-muse. NanoClaw gets the inbound tokens the plugin holds (`AUTOLINEAR_TOKEN`, `SLACK_AS_LEON_MCP_TOKEN`, `SLACK22GROKBOT_MCP_TOKEN`, `BEEPER_INBOX_MCP_TOKEN`).

## Deploying

The VM is not reached by the deploy workflow, so the module is deployed by hand: [`_deploy-nanoclaw-leon.sh`](_deploy-nanoclaw-leon.sh) builds the bundle, copies it and the plugin to the VM (`~/nanoclaw/leon/`), copies the Muse app client from `@assets` into the data directory, restamps the agent group from the plugin and restarts NanoClaw. On the VM, the plugin stamped is `~/nanoclaw/templates/leon`: this app's `plugin/leon` plus the private persona (`ai.nanoco.nanoclaw/context/`), skills (`skills/`) and tasks that only the VM holds. They came from the Paperclip export and are backed up with the VM's state, never committed.

## Outside monitor and offsite backup

[`outside-monitor.ts`](outside-monitor.ts) does for NanoClaw's VM what the Paperclip watchdog does for the VPS, against the same Worker (`apps/paperclip-watchdog`):

- Every two minutes it reports to `/beat`: the problems it sees, by key (`slack-gateway` when the gateway is not healthy, `backup` when the last backup failed), and whether `~/leon/data/paused` exists. The monitor tells Leon when the reports stop.
- Every day at 09:20 UTC it sends a backup set to `/backups`, in parts of 16 MB with their SHA-256, and declares it complete. A set over 600 MB is not sent, and the next report names `backup`.

| File                 | What it holds                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `files.tar.gz`       | `~/nanoclaw/data`, `groups`, `templates` (the private persona, skills and tasks) and `.env`, and `~/leon/data`; without SQLite databases, programs, and Codex's caches and plugin downloads |
| `databases.tar.gz`   | Every SQLite database in those, copied through SQLite, so each is consistent with its -wal. One SQLite will not copy goes in `databases-raw.tar.gz` as it lies, and the manifest names it   |
| `host.tar.gz`        | `~/.config/systemd/user`, `~/.onecli` (OneCLI's compose file and its database password), `~/.ssh/authorized_keys`, `~/.gitconfig`                                                           |
| `onecli.sql.gz`      | `pg_dump` of OneCLI's database: the credential vault, encrypted                                                                                                                             |
| `onecli-data.tar.gz` | OneCLI's data volume, which holds the key to that encryption                                                                                                                                |

A set was 1.2 MB on 2026-12-18 and took 3 seconds. Both stay off until `LEON_MONITOR_TOKEN` (the host's token, `PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN` in the Worker) is in `~/leon/data/env`: the monitor watches one host, so it is set when Paperclip stops. `/webhook/leon-status` shows the last report and backup; `curl -X POST 127.0.0.1:3000/webhook/leon-backup` sends a set now.

To restore, fetch the newest complete set with the restore token as in the watchdog's README (Restore), join each file's parts in order and check its SHA-256 against the manifest. Then, on a NanoClaw install of the same fork commit: unpack `files.tar.gz` and `databases.tar.gz` into `~`, `host.tar.gz` into `~`, restore the volume (`docker run --rm -i -v onecli_app-data:/data alpine tar -xzf - -C /data < onecli-data.tar.gz`) and the database (`gunzip -c onecli.sql.gz | docker exec -i onecli-postgres-1 psql -U onecli onecli`), then start NanoClaw.

## Tests

`__tests__` holds the Paperclip plugin's tests, unchanged but for their imports (the gateway's against a fake Paperclip session contract), and the new ones: [`nanoclaw-runs.test.ts`](__tests__/nanoclaw-runs.test.ts) runs the run layer against a fake NanoClaw, [`tool-server.test.ts`](__tests__/tool-server.test.ts) runs the plugin's MCP server under Bun against the tool server, and [`outside-monitor.test.ts`](__tests__/outside-monitor.test.ts) sends a backup set to a fake store and unpacks what arrived. They run with the rest (`vpr -w test`); the Muse app client's Python test runs in CI.

## Cutover

1. Build and test everything against a test channel with the new Slack app.
2. Stop each daemon on the VPS, copy its state, start it on `nanoclaw`.
3. Point the Workers at the new bot (above) and invite it to the channels.
4. Disable the Paperclip plugin, stop the Paperclip container and its host units, including the watchdog. Keep the VPS volume until NanoClaw has run a week.
5. Put `LEON_MONITOR_TOKEN` in `~/leon/data/env` and restart NanoClaw, so the VM reports to the outside monitor and backs itself up. Point the monitor's public address check at the VM.
