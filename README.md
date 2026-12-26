# leonsilicon.ai

<p align="center">
  <img src=".github/assets/clippy.png" alt="Clippy, the Microsoft Office paperclip assistant" width="240">
</p>

Leon's AI setup, in public: what runs on `leonsilicon.ai` and its subdomains, the Paperclip plugin and agent tooling around it, organized as a [Flatcap](https://github.com/leonsilicon/flatcap) workspace with Vite+. Secrets and anything identifying (Slack IDs, tailnet hosts, usernames, private paths) live in Infisical, not here.

Each site's entrypoint is `www/<hostname, labels reversed>/index.html`: `cronometer.leonsilicon.ai` is [`www/ai/leonsilicon/cronometer/index.html`](www/ai/leonsilicon/cronometer/index.html).

[leonsilicon.ai](https://leonsilicon.ai/) is the public directory for the services and the Paperclip agent's tools.

## `*.leonsilicon.ai`

Services for Leon's agents (Paperclip and others), each a Cloudflare Worker of its own. The MCP servers each check their own bearer token. Browsers get the page in `www/`.

| Live service                                                     | What it does                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Cronometer MCP](https://cronometer.leonsilicon.ai/)             | Gives authorized agents access to Leon's Cronometer food diary         |
| [kvm-pilot MCP](https://kvm-pilot.leonsilicon.ai/)               | Out-of-band control of Leon's Mac mini through his Comet KVM           |
| [Slack Puppet](https://slack-puppet.leonsilicon.ai/)             | Lets Paperclip post as Leon and delegated agents reply in task threads |
| [slack22linear](https://linear-slack.leonsilicon.ai/)            | Syncs Slack issue channels and Linear comments                         |
| [AutoLinear](https://autolinear.leonsilicon.ai/)                 | Makes a Linear issue and channel for eligible Slack messages           |
| [DailyLinear](https://dailylinear.leonsilicon.ai/)               | Creates the day's Linear project and Slack channel                     |
| [Grok Bot Admin](https://grokbot-admin.leonsilicon.ai/)          | Lists and deletes bots through MCP; reads and answers a bot's cards    |
| [grokbot22zami](https://grokbot22zami.leonsilicon.ai/)           | Brings a Grok bot's 1Password requests to Zami                         |
| [Gmail2Slack](https://gmail2slack.leonsilicon.ai/)               | Mirrors incoming email into Slack                                      |
| [Paperclip watchdog](https://paperclip-watchdog.leonsilicon.ai/) | Tells Leon when his Paperclip server stops reporting                   |

The [FeedWaker integration](apps/feedwaker/README.md) routes relevant Slack feed messages to Watching issue channels. It also decides on its own which of Leon's [Watcher projects](packages/ai/leonsilicon/services/slack22linear/README.md#routine-and-watcher-projects) a message concerns, opens an issue for each new case, and asks a watcher in its channel when it isn't sure. Routine projects follow his routines in Muse.

[Slack Puppet migration](https://slack-as-leon.leonsilicon.ai/) covers the temporary `slack-as-leon` hostname. Each live service page links its source and deployment runbook.

Until 2026-11-21 an edge Worker, a tunnel and a gateway on Leon's Mac mini also served `orca`, `grok`, `beeper` and `watch` here, and `cronometer` ran there too. What they did now runs on the Paperclip host (below) or as a Worker, so those four names and all three pieces were removed, and the mini serves nothing public. The git history has them.

## On the Paperclip host

Services that run in the Paperclip container on the Paperclip host, without a public address.

| What                                                        | State                                                                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [Orca Device](apps/orca-device/README.md)                   | Paperclip reaches the Macs' Orca directly. It replaced the Orca bridge                                      |
| [beeperd](apps/beeperd/README.md)                           | Paperclip's Beeper inbox as one 20 MB Go daemon. It replaced the Pickle daemon of 2026-11-19                |
| [slack22grokbot](apps/beeperd/internal/grokrelay/README.md) | Paperclip delegates to Grok bots through the Beeper inbox and follows up in their Slack threads             |
| [slack22muse](apps/paperclip-plugin-leon/README.md)         | Muse side chats and editable Paperclip progress in the Slack issue channel                                  |
| [slack22chatgpt](apps/beeperd/internal/handoff/README.md)   | ChatGPT Dots handoffs and Codex collaboration through Slack Puppet                                          |
| [Slack feeds](apps/beeperd/internal/feeds/README.md)        | Copies Discord, Instagram, LinkedIn, Reddit, WeChat, WhatsApp and X conversations into Slack as they arrive |

## Also here

| What                            | Where                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paperclip plugin                | [leon](apps/paperclip-plugin-leon/README.md), one plugin for all of these: Slack 👀 everywhere, answers in the channel rather than a thread, an issue and channel per Slack message (autolinear), every Slack channel, follow-ups in its own threads, the slack-as-leon guard, Dropbox task memory, Slack-to-Orca delegation, Muse side chats, the Grok box browser, and Beeper, Gmail and Orca tools |
| Paperclip's Beeper inbox        | [Direct Beeper Cloud conversations over Matrix (beeperd, on mautrix-go), no Beeper Desktop](apps/beeperd/README.md)                                                                                                                                                                                                                                                                                   |
| Silicon Dot's 1Password sign-in | [agents-vault command and skill](packages/ai/leonsilicon/configs/silicon-dot/agents-vault/README.md)                                                                                                                                                                                                                                                                                                  |
| Unsnooze connection-loss fix    | [Codemod](packages/ai/leonsilicon/configs/patching/codemods/unsnooze/README.md) · [generator and apply commands](packages/ai/leonsilicon/configs/patching/generator/README.md) · [generated diffs](patches.gen/)                                                                                                                                                                                      |
| Todoist Automations             | [Linear → Todoist mirror and Todoist → Linear completion, published on every deploy](packages/ai/leonsilicon/configs/todoist-automations/README.md)                                                                                                                                                                                                                                                   |

[Agent conversations in Slack](apps/paperclip-plugin-leon/README.md) give each Muse, Grok Bot, Codex, or Orca handoff its own thread. Muse posts routine updates in the Slack channel linked to the Routine project.

Personal prefs that aren't part of the setup (agent personas and memory, for example) stay in the private `leonsilicon/ai` workspace.

## Commands

Install with Node 26.8.2+, Bun 1.5.0 and Vite+ 1.11.1:

```sh
vp install
vpr -w test
vp check
vp dev        # pages at http://localhost:5173/ai/leonsilicon/<name>/
vp build      # dist/www
vpr -w patch:unsnooze   # reapply the Unsnooze fix after updating the global package
```

Put Infisical access in `.env` before deploying. Deploy commands are in each app's README. See [DEVELOPMENT.md](DEVELOPMENT.md) for the layout, conventions and secrets.
