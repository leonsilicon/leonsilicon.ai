# @-/ai.leonsilicon.services.slack22linear

The `22` in slack22linear stands for two-way sync between Slack and Linear.

Keeps one Slack channel per Linear issue, and one per Linear project. Leon works in Slack while his agents collaborate in Linear, so he follows their work through these channels. Each issue channel sits in the sidebar section named exactly after its issue's status, so the sidebar shows at a glance what is blocked on him and what is waiting on someone else. Issue comments are mirrored both ways. Since 2026-11-21 [autolinear](../autolinear/README.md) gives each of Leon's Slack messages an issue and channel at once, and this sync takes the channel over. Project channels belong to Linear's own Slack app, which posts project updates and project comments there and syncs their threads; this sync only makes sure every open project has one. It runs as a Cloudflare Worker; deployment is in [`apps/slack22linear`](../../../../../apps/slack22linear/README.md).

## What it does

| When                                    | It does                                                                                                                                        |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A Linear issue is created               | Creates or adopts a public `leon-<number>-<title words>` channel, invites Leon and Hermes, and files the channel in its status section.        |
| A status changes in Linear              | Files the channel in the new section. The sync can notify Leon or ping Hermes according to the status.                                         |
| An issue closes or is deleted           | Takes the channel out of its section and archives it. Reopening the issue unarchives the same channel.                                         |
| An issue's title changes                | Keeps the channel name and refreshes the issue metadata for Matrix.                                                                            |
| A comment or message is added or edited | Mirrors between Slack and Linear, keeping thread context. Bot messages, system events and copies posted as Leon by slack-as-leon are filtered. |
| AutoLinear opens a channel              | Adopts it, records its metadata, and links the issue to the source project or thread when applicable.                                          |
| Hermes sets a status reaction           | Updates the Linear issue and Slack sidebar silently.                                                                                           |
| Leon runs `/autolinear`                 | Applies the requested status or workflow details silently.                                                                                     |
| A Linear project opens or closes        | Keeps its Slack channel, sidebar placement and Matrix metadata in step. Daily project channels follow [dailylinear](../dailylinear/README.md). |
| A start, stop or due time arrives       | Applies [the issue's workflow timer](#times).                                                                                                  |
| A Muse routine snapshot arrives         | Keeps [Routine projects](#routine-and-watcher-projects) in step with Muse.                                                                     |
| The daily tick runs                     | Repairs stale issue or project mappings and restores missing date and due timers.                                                              |

**No echoes:**

- A comment made from Slack is created with an ID derived from the Slack message (`stableUuid`), and that ID is recorded first. Linear's webhook for it is then recognized and skipped.
- A retried Slack event reuses the same ID.

## Matrix metadata for Zami

The sync stores a full record per mapped Slack issue channel with its status, title, priority, URL, due date and workflow details. A protected, read-only endpoint serves the current records to the Beeper inbox. The publisher matches the Slack workspace and channel to a joined Matrix room and writes `ai.leonsilicon.linear.issue` as room account data. Closed issues keep their final status and deleted issues get a deletion marker.

The publisher writes project colors and icons as `ai.leonsilicon.linear.project` room account data. Zami displays issue details and project appearance as soon as their room account data arrives.

## Workflow details

Each issue keeps its title and Slack channel name. Create a new Linear issue for new work and link it to the original if related. The sync opens a separate Slack channel for it.

AutoLinear writes workflow details in the **AutoLinear workflow** section of the Linear description. Existing issues can still supply defaults from the old `[AWAITING: …]` prefix and backticked YAML at the end of the title:

```
switch to rogers `{event: Rogers unlimited BYOD deal, stop: 2026-12-01}`
```

- A bare date `YYYY-MM-DD` means midnight in Toronto. Times are RFC 3339 with an offset.
- `start` belongs to Awaiting Date. `who`, `event` and `stop` belong to Awaiting Trigger. `due` belongs to the issue.

## autolinear's issues

[autolinear](../autolinear/README.md) makes each of Leon's Slack messages an issue (Leon's rule, 2026-11-21) and opens its channel itself, as Leon, so the issue and channel appear at once. This sync then takes the channel over, off autolinear's path:

- **Hand-over (`Sync.adopt`).** autolinear calls slack22linear's Durable Object directly (`/adopt`, through a binding with `script_name: "linear-slack-sync"`; the public Worker doesn't route it) as soon as the channel exists. It invites the bot and Hermes in one call, records the channel, and queues an `adopted` job. Repeating it does nothing.
- **The rest (`adopted` job).** Files the issue in the project whose channel Leon wrote in (`projectByChannel`), quotes a reply's thread's first message in the description, then records the issue metadata and sets the Awaiting Init section like any sync.
- **No second channel.** autolinear's issue IDs start with `a7011ea7` (`AUTOLINEAR_ID_PREFIX`). When the issue's own webhook comes before the hand-over, `syncIssue` leaves the issue alone and looks again two minutes later (`ADOPT_WAIT_MS`); by then the channel is recorded, or, if autolinear failed before handing it over, the issue gets a channel the usual way, adopting autolinear's by its number when it exists.

The copied request links to the source message and the Linear issue. Hermes reacts to that copy in the issue channel.

## Status reactions

The sync accepts status reactions from Hermes's configured Slack user in a mapped, open issue channel. It updates Linear and the sidebar without posting a status message.

| Hermes reaction             | Linear status          | When Hermes uses it                                             |
| --------------------------- | ---------------------- | --------------------------------------------------------------- |
| ⚙️ `gear`                   | Executing              | Hermes or a delegated agent is actively working.                |
| ❓ `question`               | Awaiting Clarification | Leon needs to answer a question.                                |
| 👤 `bust_in_silhouette`     | Awaiting Leon          | A result is ready for Leon's review, or he has the next action. |
| ⏳ `hourglass_flowing_sand` | Awaiting Trigger       | An outside event or person is holding up the task.              |

The ordinary 👀, ✅ and ❌ reactions show receipt or turn outcome. Finished work waits in Awaiting Leon for review. Leon closes the issue in Linear or with `/autolinear move done` when he is ready to archive the channel.

Leon can use `/autolinear` to set details that require values, such as `move trigger --who "Apple App Review"`, `move trigger --event "Rogers BYOD deal" --stop 2026-12-01`, or `move date --start 2026-12-01T09:00:00-05:00`. The date and trigger timers run on those workflow details. The gateway separately reports active Hermes and Orca runs. When the final tracked run ends, an issue still in Executing moves to Awaiting Leon. Grok, Muse, and Silicon Dot handoffs without a run status stay in their chosen status until an explicit update. [Slack work](../../../../../apps/hermes-plugin-leon/slack_work/README.md).

## Routine and Watcher projects

Leon's rule (2026-11-25): what repeats and what keeps watching are projects, each in a project status of its own, never issues left open.

- **Routine** (the project status that was Backlog until then): one of Leon's routines, scheduled in Muse. The project's body starts with a line `Muse routine: <id>` (the ID Muse's `tasks.list` gives), and work about the routine goes in the project. Due runs appear in `#feed-muse` for the Watcher that holds Hermes's work instructions.
- **Watcher**: a standing watch. Its summary says what to watch for in the `#feed-*` channels and its body what to do with each case. [Autotrigger](../autotrigger/README.md#watchers) opens an Awaiting Hermes issue in it for each new case and sends follow-ups to that issue. The project stays open.

The [hermes22muse](../../../../../apps/hermes-plugin-leon/hermes22muse/README.md#reminders-and-routines) relay on Hermes Cloud reads Muse's scheduled tasks every ten minutes and sends them through [autolinear's Worker](../../../../../apps/autolinear/README.md) to this queue (job `routines`). `Routines` (`#routines`) then keeps the Routine projects in step:

- A routine (a repeating schedule, not Muse's heartbeat or a one-time reminder) that Muse runs and no Routine project links to gets a project: named after it, in Routine, with the link line, its schedule (`daily@08:00 (America/Toronto)`) and its file in Muse's workspace. Its ID comes from the routine, so it's made once. An unlinked Routine project with the routine's name gets the link instead. slack22linear then gives it a channel like any project. A paused routine without a project gets none.
- What needs judgment becomes an issue in **Awaiting Hermes**, filed in the project, asked once: a Routine project with no link line ("Link Taxes to its Muse routine"); a link to a routine Muse no longer has, after 20 minutes missing (`ROUTINE_MISSING_GRACE_MS`; one Muse can't read for the moment isn't missing); a routine still running whose project left Routine or was deleted. Hermes asks Leon, then links it, has Muse make or stop the routine, or moves the project.
- A day's project is never a routine. A snapshot older than 30 minutes, older than the last one, or empty (Muse always lists its heartbeat) changes nothing.

The table `routine_state` remembers each project's link (so a closed project still names its routine), how long a routine has been missing, and what was asked.

## Times

Nothing polls for times. Linear sends no webhook when a time arrives (checked 2026-11-19: SLA webhooks need its Business plan, and an SLA replaces the due date; a reminder set by an app reaches the app's inbox on time but not its webhook; due-date notifications go out once per issue, on Linear's hourly run), so each time is a timer in the sync's own queue:

- Every open issue has at most one timer, set for the earliest of its times still to act on: the `start` of an Awaiting Date issue, the `stop` of an Awaiting Trigger issue, and a due time not yet announced. `syncIssue` sets it whenever the issue changes, so a webhook that changes a time or status moves or clears it. A time already past goes off at once.
- A timer is a delayed job in the queue, ID `timer:<issue id>@<ms>` (`Store.setTimer`). The Durable Object's alarm is always set for the earliest job, so it wakes the Worker on time, to the second. When it goes off, the sync reads the issue again and acts only on what is still true, so a stale timer does nothing.
- The daily tick is the safety net for a lost timer or a missed webhook.

### Due dates

Linear's own due date is a day with no time, so AutoLinear keeps the time in the workflow details: `due: 2026-12-01T17:00:00-05:00`, or a bare date for midnight.

- When the workflow has `due`, the sync sets Linear's due date to its day in Toronto. Changing the date in Linear moves the workflow's due time to the same time of day on the new date. Clearing the date clears the workflow's due time.
- Without `due`, Linear's own due date counts, at midnight starting that day.
- When the time comes, the sync posts in `#feed-linear` (`LINEAR_FEED_CHANNEL`): `:date: Due: LEON-401: Send the invoice · due Tue, Dec 1, 5:00 PM · Awaiting Leon · #leon-401-…`, or "Overdue" when it posts more than an hour late (an issue first seen past its due time). It mentions no one.
- Each due time is announced once (the `fired` table keeps `due:<issue id>:<ms>`). A new due time is announced again.
- `#feed-linear` is created the first time it's needed (or by the daily tick): public, made by the slack22linear bot, with Leon and Hermes in it. An archived one is unarchived.

## Sidebar sections

Slack has no public API for a person's sidebar. `Sidebar` uses the web client's own methods with Leon's web session (`xoxc-` token plus `d` cookie), the same kind slack-as-leon holds:

- `users.channelSections.list` returns sections as a linked list through `next_channel_section_id`.
- `users.channelSections.create` needs `name` and `emoji` (`""` is fine). `next_channel_section_id` places the new section before that one.
- `users.channelSections.channels.bulkUpdate` takes `insert` and/or `remove`, each a JSON array of `{channel_section_id, channel_ids}`.
- `users.channelSections.delete`.

Sections are created only when a channel needs them, in `SECTION_ORDER`, as one block at the top. A status missing from the order gets its section after the block. Without the session, everything else still works and sections are skipped.

## Project channels

Linear connects a project to a Slack channel natively ("Project channels" in Linear → Settings → Integrations → Slack, turned on 2026-11-19 with "Automatically create channel for new projects" and prefix `project-`). Linear's Slack app must stay installed in the workspace: the 2026-11-19 app cleanup uninstalled it, and no project got a channel until it was reconnected the same day. `/healthz` now reports `projects` so that shows up. The connected channel gets the project's updates, with each update's Slack thread synced both ways, and top-level project comments. Its ID is the project's `slackChannelId`.

Linear's public schema has no way to give an existing project such a channel without an OAuth consent per project. Linear's own app uses `projectCreateSlackChannel(id, slackChannelName, integrationId)`, which is left out of the published schema but accepts a personal API key. `LinearClient.createProjectChannel` calls it. Linear's bot then creates the public channel, invites the project's members, sets the topic to the project summary, and fills in `slackChannelId` within seconds. Linear switches the project's updates and comments on (`integrationsSettings`) by default.

- The integration and prefix come from Linear (`organization.slackProjectChannelIntegration`, `slackProjectChannelPrefix`). Without them, no channel is requested.
- A taken name gets `-2`, `-3`… A channel that still hasn't appeared is requested again after 30 minutes, not before.
- The sync's own bot doesn't join project channels. Leon's session joins him and invites Hermes, and archives and unarchives.
- Project webhooks and the daily tick record colors and icons for the Matrix publisher, including for open day projects. Slack topics are available for project summaries.
- The Beeper inbox publishes closed project channel IDs as Matrix account data for Zami. The list combines Slack archives with archived, completed, and canceled Linear projects. Project webhooks, the daily tick, backfills, and Slack archive events refresh it.
- Messages in a project channel aren't mirrored by this sync: Linear syncs its own threads.

## Day projects

A day's project (a project named after a date, `20261122` or `2026-11-22`; `projectDay` reads it) belongs to [dailylinear](../dailylinear/README.md) since 2026-11-21. It makes the project at midnight in Toronto, asks Linear's Slack app for its channel named `project-YYYY-MM-DD` at once, keeps the day's channel in Leon's Starred section, and marks each past day's project Completed and archives its channel. This sync, which did the channel part from 2026-11-19 (and Grok Bot's midnight routine the project), now only:

- never asks for a day's channel, and never files one in a section or stars or renames it;
- makes sure Leon and Hermes are in a day's channel and records its appearance for Matrix, as for any project;
- archives the channel when the day's project closes or is deleted, and unarchives it if it reopens.

`projectChannelName` still gives a day's project `project-YYYY-MM-DD`, which is the name dailylinear asks for.

## API

- `Sync` handles channel adoption and the durable jobs for Linear webhooks, Slack messages and status reactions, Leon's slash commands, projects, timers, routines, reconciliation and backfill.
- `Store` records channel and comment mappings, jobs, timers, and applied status events. It runs over the Durable Object's SQLite storage or `node:sqlite` in tests.
- `LinearClient`: Linear's GraphQL API with a personal API key, including `createProjectChannel` above, `team` and `createIssue` (with an ID the caller picks) for autolinear, `projectsNamed`, `projectStatuses`, `createProject` (with an ID the caller picks) and `updateProject` for dailylinear, and `projectsInStatus`, `projectText` (a project with its summary and body) and `openIssuesInProjects` for Routine and Watcher projects.
- `Routines` (with `RoutinesDeps`): runs a `routines` job (see [Routine and Watcher projects](#routine-and-watcher-projects)), plus `routineLink`, `withRoutineLink`, `isRoutine`, `routineName`, `routineProjectText` and `readSnapshot`.
- `botClient`: the Slack Web API with a bot token. `Sidebar` covers the sections above, and `tolerate` treats the listed Slack errors as success.

- `verifySlack` and `verifyLinear`: request signatures with a five-minute window.
- autolinear's IDs: `AUTOLINEAR_ID_PREFIX`, `autolinearIssueId`, `isAutolinearIssue`.
- Format helpers: `linearToSlack`, `slackToLinear`, `intakeTitle`, `excerptQuote` (from `#sync`), `channelName`, `projectChannelName`, `projectDay`, `localDay`, `channelNumber` and `channelTopic`, and for times `metaInstant`, `hasTime`, `zonedIso` (RFC 3339 in Toronto's offset), `withDay` (a time moved to another day), `addDays` and `localLabel`.
- `parseCommand` and `matchStatus` read Leon's slash commands. `statusForReaction` maps Hermes's status reactions.
- `loadConfig(env)` reads the `#slack22linear` settings in `.env.schema`. `SLACK_LEON_USER_ID` and `SLACK_HERMES_USER_ID` are required.

## Test

```sh
node --test packages/ai/leonsilicon/services/slack22linear/__tests__/*.test.ts
```

The tests use a fake Linear (whose Slack app makes project channels), a fake Slack (bot and session views of one workspace, sidebar included) and an in-memory SQLite.
