# @-/ai.leonsilicon.services.autotrigger

## Watchers

Set an issue to **Watcher** when it should resume on an external event in a Slack `#feed-*` channel. Describe the expected event or reply in the issue. Autotrigger uses the incoming message and earlier thread context to find a clear match.

A match reopens work on the same issue by moving it to **Awaiting Hermes**. The issue and its existing Slack channel receive the link to the source message. If it needs to wait again after Hermes handles the event, set it back to **Watcher**.

Backfill and the daily sync move existing **Awaiting Trigger** issues to **Watcher**, preserve their wait details, and archive the retired status once it has no active issues.

## Routines

A repeating Muse schedule has a **Routine** project and a persistent Linear task in **Routine**, both linked to its Muse schedule ID. A verified `#feed-muse` run opens an **Awaiting Hermes** sub-issue under the Routine task. Retries reuse the same run issue. A due run whose project link is still pending waits for the Muse snapshot.

A one-time Muse reminder can reactivate a Watcher with `Muse schedule: <id>` in its description. A single fallback Watcher with `Muse schedule: *` opens an issue for each otherwise unlinked reminder. See [Muse reminders and routines](../../../../../apps/hermes-plugin-leon/hermes22muse/README.md#reminders-and-routines).

## Delivery and configuration

[AutoLinear](../../../../../apps/autolinear/README.md)'s Slack user subscription covers public feeds Leon has joined. [slack22linear](../../../../../apps/slack22linear/README.md)'s bot subscription covers public and private feeds the bot has joined. Autotrigger skips Slack Connect and the configured spam and flagged channels.

The slack22linear Worker runs each delivery in a Durable Object, retrying transient failures and deduplicating by Slack message or Muse run. It uses `WATCHER_STATE`, `ROUTINE_STATE`, `ROUTINE_PROJECT_STATUS` and `HERMES_STATE`. Feed matching uses the configured Decisions API key. Look for `autotrigger_failed` in the Worker logs for delivery failures.
