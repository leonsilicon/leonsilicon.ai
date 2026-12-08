# @-apps/autolinear

Runs [autolinear](../../packages/ai/leonsilicon/services/autolinear/README.md) as a Cloudflare Worker (since 2026-11-21): each of Leon's Slack messages that Paperclip answers in his DM or a project channel (`project-…`, or a Watcher project's `watcher-…`; replies in task channels stay put, Leon 2026-11-26) gets a Linear issue in Awaiting Init and its own channel the moment it arrives, his message is edited to link the channel, and Paperclip answers him there. Slack's own events, through the autolinear Slack app, start it as soon as Leon sends a message; the [Paperclip plugin](../paperclip-plugin-leon/README.md) calls it too, and gets the same issue. [slack22linear](../slack22linear/README.md) takes the channel over.

Since 2026-11-23 the autolinear Slack app is also a bot, **Autolinear** (Leon's rule): Paperclip ends every turn in an issue channel with a line that tells it what to do with the channel (`@Autolinear move done`, `@Autolinear move leon`, `@Autolinear stay`…), and nothing moves on Paperclip's answer otherwise. When a turn ends without one, Autolinear reminds Paperclip. slack22linear reads the commands and posts as Autolinear ([Autolinear's commands](../../packages/ai/leonsilicon/services/slack22linear/README.md#autolinears-commands)); this Worker answers Leon's `/autolinear` with the same commands and hands them to slack22linear's queue.

```text
Slack Events (autolinear app, Leon's messages) ── POST /slack/events ─┐
Paperclip plugin (autolinear) ────────────────── POST /intake ───────┴─▶ Worker ─▶ IntakeObject (one per message, eastern North America)
                                                          ├─▶ Linear API: issueCreate
                                                          ├─▶ Slack as Leon: conversations.create
                                                          ├─▶ Slack: chat.postMessage (copy) → chat.update (channel link)
                                                          └─▶ slack22linear's SyncObject /adopt (runs alongside the copy)
Slack's /autolinear (Leon) ──────────────────── POST /slack/commands ──▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `command`)
Paperclip plugin (Muse's routines, every 10 min) ──── POST /routines ──▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `routines`)
Paperclip plugin (running turns, every minute) ────── POST /turns ─────▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `turns`)
Nothing today (a Muse answer nobody read) ─────────── POST /muse-answer ▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `muse-answer`)
```

Since 2026-11-25 it also carries Leon's routines from Muse to Linear: the Muse relay in the [Paperclip plugin](../paperclip-plugin-leon/README.md) posts Muse's scheduled tasks to `/routines` with the same bearer token as `/intake`, and slack22linear keeps a Routine project for each ([Routine and Watcher projects](../../packages/ai/leonsilicon/services/slack22linear/README.md#routine-and-watcher-projects)).

The plugin's Slack gateway also helps Autolinear tell when Paperclip has dropped a turn (LEON-509: a gateway restart dropped the turn waiting for Muse's answer, and the issue sat in Executing for an hour). It posts the issue channels with a running turn to `/turns`. `/muse-answer` takes a Muse answer that no running turn will read; the Paperclip plugin doesn't send one. slack22linear reminds Paperclip about each ([What it does](../../packages/ai/leonsilicon/services/slack22linear/README.md#what-it-does)).

## Speed

Everything Leon sees is on one short path, and everything else is off it:

- Slack sends Leon's message to autolinear as soon as he sends it (the autolinear app's user events), so the intake starts before Paperclip has even received the message. Only messages Paperclip is sure to answer start this way: his own, in his DM with Paperclip or a public project channel, with no command and no mention of anyone but Paperclip. The Paperclip plugin asks for the same message moments later and gets the running or finished intake: one Durable Object per message runs it once.
- For any other message, the plugin's Slack gateway asks for the intake while it handles the message, and waits for it before it builds the turn.
- AutoLinear creates the issue and channel, then posts the copy with its attached files and hands over the channel in parallel. After Slack confirms the copy, AutoLinear replaces the source text with the channel link and detaches the files from the source message. The team and status IDs and the workspace URL come from config or a lookup cached per isolate. The title, description and permalink come from the message itself.
- Each message gets its own Durable Object, created in eastern North America (`locationHint: "enam"`), next to Slack's and Linear's APIs, so each of those requests is a short hop. There's no queue or global lock: messages run in parallel.
- The topic, sidebar section, project and thread quote are left to slack22linear's queue, which does them a second or two later.

Every intake logs `intake` with `ms`, the milliseconds until each step was done (`issue`, `channel`, `copy`, `linked`, `adopted`). One started by Slack's event also logs `event_intake`.

## Pieces

| Piece     | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker    | `autolinear` in the Cloudflare account that holds the leonsilicon.ai zone; Custom Domain `autolinear.leonsilicon.ai`, no workers.dev address. Config in [`wrangler.jsonc`](wrangler.jsonc)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| State     | Durable Object `IntakeObject`, one per message (named `<channel>:<ts>`): the intake's progress and answer, so concurrent or repeated requests share one run. It clears itself a day later. slack22linear's `SyncObject` is bound as `SYNC` (`script_name: "linear-slack-sync"`) for the hand-over                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Slack app | **autolinear**, created 2026-11-21 through `apps.manifest.create` with Leon's session and installed by him for himself. User scopes `channels:history` and `im:history`, for the user events `message.channels` and `message.im` (every message in his public channels and DMs) sent to `/slack/events`; the Worker drops all but his own, and all DMs but the one with Paperclip. Since 2026-11-23 it also has a bot user, **Autolinear** (`chat:write`, `reactions:write`, `commands`), which Paperclip tells what to do with an issue channel after every turn, and the `/autolinear` command, sent to `/slack/commands`. slack22linear holds the bot's token and posts as it; this Worker keeps no token. Its client ID and secret are in Infisical under `/autolinear`, for reinstalling |
| Config    | The `#autolinear` items of the root [`.env.schema`](../../.env.schema): `AUTOLINEAR_TOKEN`, `AUTOLINEAR_SLACK_SIGNING_SECRET` and the optional `LINEAR_TEAM_ID`, `LINEAR_INTAKE_STATE_ID`, `SLACK_WORKSPACE_URL` and `SLACK_PAPERCLIP_DM_ID` in Infisical under `/autolinear`; `AUTOLINEAR_SKIP_CHANNELS`, shared with the Paperclip plugin; slack22linear's `LINEAR_API_KEY` (issues are created as its Linear account); Leon's Slack session and both Slack user IDs from `/shared`                                                                                                                                                                                                                                                                                                         |
| Page      | [`www/ai/leonsilicon/autolinear/index.html`](../../www/ai/leonsilicon/autolinear/index.html), for browsers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Deploy

Pushes to `main` deploy it automatically when they change its code ([Deploy workflow](../../.github/workflows/deploy.yml)). By hand:

```sh
vpr -w deploy:autolinear
```

slack22linear must already have `/adopt` (deployed with it on 2026-11-21): autolinear calls it on every intake. Check `curl -s https://autolinear.leonsilicon.ai/healthz`, which returns `{"ok":true,"token":"ok","events":"ok","session":"ok","linear":"ok","statuses":"ok","webhook":"ok"}`, or 503. `statuses` says whether Linear has the status new issues start in: the one `LINEAR_INTAKE_STATE_ID` names when it is set, else `INTAKE_STATE` by name. `webhook` says whether Linear still sends its changes to slack22linear, which is what gives a new issue its channel: Linear turns a webhook off when its deliveries keep failing, and nothing turns it on again (Linear → Settings → API → Webhooks). slack22linear's own health check asks the same. Logs: `vpx wrangler tail autolinear`.

## Operating it

- **`/autolinear`:** Leon types it in an issue channel with a command (`/autolinear move done`, `/autolinear help`). The Worker checks the signature and that Leon sent it, answers a command it can't read at once, and queues the rest in slack22linear's Durable Object (`/enqueue`, job `command`), which answers him privately through Slack's response URL. Logs: `slash_command`.
- **Turn it off:** remove `AUTOLINEAR_TOKEN` from the Paperclip plugin's env file (or disable its `autolinear` feature), and uninstall the autolinear Slack app (or remove `AUTOLINEAR_SLACK_SIGNING_SECRET` from Infisical and deploy): Paperclip answers messages where they are again. With only the app gone, it still works, a little later, through the plugin's call.
- **Skip a channel:** add its ID to `AUTOLINEAR_SKIP_CHANNELS` in `.env.schema`, deploy, and set the same value in the Paperclip plugin's env file (`/paperclip/leon-plugin/env`), so neither path starts on it.
- **A message that should have moved didn't:** the Paperclip plugin's log says why (`autolinear: skipped <channel>/<ts> (<reason>)`, or a warning with the error); `vpx wrangler tail autolinear` shows `intake` or `intake_failed`.
- **Session expired:** intakes fail and Paperclip answers in place. Re-copy the session into Infisical's `/shared` folder the way the slack-as-leon README describes, then deploy slack-as-leon, slack22linear and autolinear: they hold the same login.

## Security

- It acts as Leon through his Slack web session and creates issues with slack22linear's personal Linear key, both stored as Worker secrets.
- `/intake` needs the bearer token. It only edits the message it was told about, and Slack lets the session edit only Leon's own messages.
- `/routines` needs the same token. It only queues the schedule list for slack22linear, which checks it field by field.
- `/turns` and `/muse-answer` need the same token. They only queue channel IDs and a handoff's thread for slack22linear, which reminds Paperclip in channels of open issues only.
