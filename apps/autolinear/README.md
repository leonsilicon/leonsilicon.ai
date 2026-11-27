# @-apps/autolinear

Runs [autolinear](../../packages/ai/leonsilicon/services/autolinear/README.md) as a Cloudflare Worker (since 2026-11-21): each of Leon's Slack messages that Hermes answers in his DM or a project channel (`project-…`; replies in task channels stay put, Leon 2026-11-26) gets a Linear issue in Awaiting Init and its own channel the moment it arrives, his message is edited to link the channel, and Hermes answers him there. Slack's own events, through the autolinear Slack app, start it as soon as Leon sends a message; Hermes's [autolinear plugin](../hermes-plugin-leon/autolinear/README.md) calls it too, and gets the same issue. [slack22linear](../slack22linear/README.md) takes the channel over.

Hermes marks the status on the original request with a Slack reaction. slack22linear updates the issue and sidebar without posting a message. Leon closes the issue after reviewing the answer.

```text
Slack Events (autolinear app, Leon's messages) ── POST /slack/events ─┐
Hermes (autolinear plugin) ───────────────────── POST /intake ───────┴─▶ Worker ─▶ IntakeObject (one per message, eastern North America)
                                                          ├─▶ Linear API: issueCreate
                                                          ├─▶ Slack as Leon: conversations.create
                                                          ├─▶ Slack: chat.postMessage (copy) → chat.update (channel link)
                                                          └─▶ slack22linear's SyncObject /adopt (runs alongside the copy)
Slack's /autolinear (Leon) ──────────────────── POST /slack/commands ──▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `command`)
hermes22muse relay (Muse's routines, every 10 min) ── POST /routines ──▶ Worker ─▶ slack22linear's SyncObject /enqueue (job `routines`)

```

Since 2026-11-25 it also carries Leon's routines from Muse to Linear: the [hermes22muse](../hermes-plugin-leon/hermes22muse/README.md#reminders-and-routines) relay on Hermes Cloud posts Muse's scheduled tasks to `/routines` with the same bearer token as `/intake`, and slack22linear keeps a Routine project for each ([Routine and Watcher projects](../../packages/ai/leonsilicon/services/slack22linear/README.md#routine-and-watcher-projects)).

## Speed

Everything Leon sees is on one short path, and everything else is off it:

- Slack sends Leon's message to autolinear as soon as he sends it (the autolinear app's user events), so the intake starts before Hermes has even received the message. Only messages Hermes is sure to answer start this way: his own, in his DM with Hermes or a public project channel, with no command and no mention of anyone but Hermes. Hermes's plugin asks for the same message moments later and gets the running or finished intake: one Durable Object per message runs it once.
- For any other message, the plugin starts the request the moment Hermes receives it, before Hermes reads the thread or downloads files, and waits for it only when it builds the turn.
- AutoLinear creates the issue and channel, then posts the copy with its attached files and hands over the channel in parallel. After Slack confirms the copy, AutoLinear replaces the source text with the channel link and detaches the files from the source message. The team and status IDs and the workspace URL come from config or a lookup cached per isolate. The title, description and permalink come from the message itself.
- Each message gets its own Durable Object, created in eastern North America (`locationHint: "enam"`), next to Slack's and Linear's APIs, so each of those requests is a short hop. There's no queue or global lock: messages run in parallel.
- The topic, sidebar section, project and thread quote are left to slack22linear's queue, which does them a second or two later.

Every intake logs `intake` with `ms`, the milliseconds until each step was done (`issue`, `channel`, `copy`, `linked`, `adopted`), and Hermes's gateway log repeats them. One started by Slack's event also logs `event_intake`.

## Pieces

| Piece     | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker    | `autolinear` in the Cloudflare account that holds the leonsilicon.ai zone; Custom Domain `autolinear.leonsilicon.ai`, no workers.dev address. Config in [`wrangler.jsonc`](wrangler.jsonc)                                                                                                                                                                                                                                                                           |
| State     | Durable Object `IntakeObject`, one per message (named `<channel>:<ts>`): the intake's progress and answer, so concurrent or repeated requests share one run. It clears itself a day later. slack22linear's `SyncObject` is bound as `SYNC` (`script_name: "linear-slack-sync"`) for the hand-over                                                                                                                                                                    |
| Slack app | **AutoLinear** accepts the signed `/autolinear` slash command. Its user event subscriptions can start intake early. Keep them paused when the Hermes gateway needs to recognize collaboration threads before intake. The separate slack22linear app receives `reaction_added`.                                                                                                                                                                                       |
| Config    | The `#autolinear` items of the root [`.env.schema`](../../.env.schema): `AUTOLINEAR_TOKEN`, `AUTOLINEAR_SLACK_SIGNING_SECRET` and the optional `LINEAR_TEAM_ID`, `LINEAR_INTAKE_STATE_ID`, `SLACK_WORKSPACE_URL` and `SLACK_HERMES_DM_ID` in Infisical under `/autolinear`; `AUTOLINEAR_SKIP_CHANNELS`, shared with Hermes; slack22linear's `LINEAR_API_KEY` (issues are created as its Linear account); Leon's Slack session and both Slack user IDs from `/shared` |
| Page      | [`www/ai/leonsilicon/autolinear/index.html`](../../www/ai/leonsilicon/autolinear/index.html), for browsers                                                                                                                                                                                                                                                                                                                                                           |

## Deploy

Pushes to `main` deploy it automatically when they change its code ([Deploy workflow](../../.github/workflows/deploy.yml)). By hand:

```sh
vpr -w deploy:autolinear
```

slack22linear must already have `/adopt` (deployed with it on 2026-11-21): autolinear calls it on every intake. Check `curl -s https://autolinear.leonsilicon.ai/healthz`, which returns `{"ok":true,"token":"ok","events":"ok","session":"ok","linear":"ok"}`, or 503. Logs: `vpx wrangler tail autolinear`.

## Operating it

- **`/autolinear`** lets Leon explicitly move or close an issue from its channel. For example, `/autolinear move done` closes it after review. The Worker verifies the Slack signature and Leon's user ID and queues the command without sending a reply. Logs use `slash_command`.
- **Status reactions** from Hermes update Linear and the Slack sidebar silently. See the [reaction mapping](../../packages/ai/leonsilicon/services/slack22linear/README.md#status-reactions).
- **Turn it off:** remove `AUTOLINEAR_TOKEN` from Hermes's env (or disable the plugin), and uninstall the autolinear Slack app (or remove `AUTOLINEAR_SLACK_SIGNING_SECRET` from Infisical and deploy): Hermes answers messages where they are again. With only the app gone, it still works, a little later, through Hermes's call.
- **Skip a channel:** add its ID to `AUTOLINEAR_SKIP_CHANNELS` in `.env.schema`, deploy, and set the same value in Hermes's env, so neither path starts on it.
- **A message that should have moved didn't:** the gateway log says why (`autolinear: left … alone (<reason>)`, or a warning with the error); `vpx wrangler tail autolinear` shows `intake` or `intake_failed`.
- **Session expired:** intakes fail and Hermes answers in place. Re-copy the session into Infisical's `/shared` folder the way the slack-as-leon README describes, then deploy slack-as-leon, slack22linear and autolinear: they hold the same login.

The Hermes gateway reports current Hermes and Orca runs to `/work`. When the Worker sees the final tracked run leave an issue in Executing it moves the issue to Awaiting Leon. See [Slack work](../hermes-plugin-leon/slack_work/README.md).

## Security

- It acts as Leon through his Slack web session and creates issues with slack22linear's personal Linear key, both stored as Worker secrets.
- `/intake` needs the bearer token. It only edits the message it was told about, and Slack lets the session edit only Leon's own messages.
- `/routines` needs the same token. It only queues the schedule list for slack22linear, which checks it field by field.
