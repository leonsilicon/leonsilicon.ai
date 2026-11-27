# @-/ai.leonsilicon.services.autotrigger

Autotrigger matches incoming Slack messages in `#feed-*` channels to Linear issues. It checks existing **Awaiting Trigger** issues first, using their titles, descriptions and workflow details such as `who` and `event`. A clear match posts a link in the issue channel and mentions Hermes. Earlier Slack thread messages provide context for short replies.

## Watchers

Give a feed-monitoring issue the **Watcher** backlog status. Its title and description tell Autotrigger what to watch for and tell Hermes what to do with a match.

- **New case.** Autotrigger opens an **Awaiting Hermes** sub-issue. It uses the message subject or first line as the title and links the feed message and watcher. The case carries the watcher's instructions and inherits its project when present. slack22linear opens the case channel and mentions Hermes.
- **Follow-up.** Autotrigger routes a reply that continues an open case to that case's channel and mentions Hermes. Completing the Watcher ends monitoring.
- **Unclear match.** Autotrigger leaves the message alone.

A verified Muse schedule run in `#feed-muse` opens an **Awaiting Hermes** issue in the **Routine** project linked by `Muse routine: <id>`. If there is no linked Routine project, Autotrigger uses the Watcher issue with `Muse schedule: <id>` or a single fallback Watcher with `Muse schedule: *` in its description. Slack retries reuse the same issue ID. See [Muse reminders and routines](../../../../../apps/hermes-plugin-leon/hermes22muse/README.md#reminders-and-routines).

## Delivery and configuration

[AutoLinear](../../../../../apps/autolinear/README.md)'s Slack user subscription covers public feeds Leon has joined. [slack22linear](../../../../../apps/slack22linear/README.md)'s bot subscription covers public and private feeds the bot has joined. Autotrigger deduplicates by Slack channel and timestamp. It skips Slack Connect and the configured spam and flagged channels.

The slack22linear Worker runs each delivery in a Durable Object, retrying transient failures and keeping a completion marker for three days. It uses `WATCHER_STATE`, `ROUTINE_PROJECT_STATUS` and `HERMES_STATE` (defaulting to Watcher, Routine and Awaiting Hermes). Feed matching uses the configured Decisions API key. Look for `autotrigger_failed` in the Worker logs for delivery failures.
