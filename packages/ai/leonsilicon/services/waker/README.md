# @-/ai.leonsilicon.services.waker

[FeedWaker](../../../../../apps/feedwaker/README.md) reads each eligible new Slack message in a `#feed-*` channel and wakes whatever it concerns, using the OpenAI Decisions API. It wakes Linear issues in **Watching** and Leon's [Watcher projects](#watchers). An email copied to `#feed-gmail` or a reply in a Slack feed thread can satisfy an issue's wait. Until 2026-11-28 it was called Autotrigger. Leon renamed it when he took feed selection away from watchers: the Waker decides on its own which watchers a message concerns.

## Watching issues

A Watching issue is a task waiting to be woken, not a project. Paperclip moves the issue itself to Watching (`move watching`) and makes no project for the wait (Leon, 2026-11-28). The decision uses the issue's title, description and AutoLinear workflow details, including `who` and `event`. For a short reply, it also reads the earlier messages in the Slack thread. When there is one clear match, the Waker mentions Paperclip in the issue's channel and links the exact source message. It checks the issue again before posting. The ping leaves the issue's status for Paperclip or Leon to update through the usual workflow. Ambiguous matches, expired waits, spam and flagged messages stay quiet.

## Watchers

Since 2026-11-25 (Leon's rule) a standing watch, one that handles every case of a kind, is a project in the **Watcher** status. Its Slack channel is `watcher-…`, in the Watchers sidebar section (since 2026-11-28).

A watcher never picks what it watches (Leon, 2026-11-28). It names no feeds, channels or senders. The Waker reads every feed message and decides which watchers it concerns. A watcher's job is to give the Waker as much context as it can up front. Its summary names the matter, and its body covers the people involved (names, email addresses, handles, companies) and identifiers (case and order numbers, subject lines). The body also gives the background and where things stand, what news would matter and what wouldn't, and what to do with each case. The Waker reads up to 6,000 characters of each watcher.

When no Watching issue matches a message, one decision asks one question per watcher, each with its open cases as choices. Each watcher gets one of four outcomes:

- **Wake, a new case**, when the Waker is at least 90% sure. It opens an issue in the watcher's project, in **Awaiting Paperclip** (the status `PAPERCLIP_STATE` names for whichever Worker opens it; [FeedWaker](../../../../../apps/feedwaker/README.md) opens the cases it selects itself). The title is the message's subject (the bold line of an email copied to `#feed-gmail`), or else its first line. The description links and quotes the source message and copies the watcher's text. slack22linear gives the issue its own channel, and the channel's intro mentions Paperclip. Paperclip handles the case there and closes it with an Autolinear command. The watcher stays open for the next case.
- **Wake, a follow-up** in one of the watcher's open cases, such as a reply in the same email thread. The Waker mentions Paperclip in that issue's channel with a link, as it does for a Watching match.
- **Ask**, when no answer is clear but the chance that the message concerns the watcher is at least 35%. The Waker asks the watcher in its channel ([below](#asking-a-watcher)).
- **Skip** otherwise.

One message can wake up to three watchers and ask up to two. A Watching issue that matches comes first. The watchers go before the message in the prompt, so the shared part can be cached (`prompt_cache_key: waker-watchers`). The new issue's ID comes from the watcher and the message, so a retry can't open a second one. A watcher that left the Watcher status before the issue was opened gets none.

### Asking a watcher

The Waker hands the question to slack22linear, which asks it in the watcher's `#watcher-…` channel. It posts as its bot under the name **Waker**, and invites the bot to the channel the first time so the bot can read the answers. The question mentions Paperclip, links and quotes the message without its mentions, and gives the Waker's best guess when it has one. It ends with the lines Paperclip can answer with. Paperclip answers as the watcher. It says whether the message concerns the watcher and why, and adds to the project's description what the Waker was missing, so the Waker can tell on its own next time. Then it ends with a line of its own:

```text
@Waker wake            a new case, with the rest of Paperclip's answer under "What the watcher told the Waker"
@Waker wake LEON-700   a follow-up in that open case of the watcher, with Paperclip's answer quoted
@Waker skip            not for this watcher
```

Each channel has one open question at a time, and the rest wait their turn. That way an answer always belongs to the open question, and one question's turn never interrupts another's. If the Waker can't read or carry out an answer, it asks again. It does the same when Paperclip's turn ends (✅ or ❌) with no answer. After two such reminders the Waker drops the question. So does a question left unanswered for three hours, or one that waited longer than that for its turn. A `@Waker wake` opens the same issue a clear wake would have opened, so the case is never opened twice.

### Muse runs

Muse reminders and routines use a direct route. The [Paperclip plugin](../../../../../apps/paperclip-plugin-leon/README.md) posts each top-level schedule run in `#feed-muse` as the Paperclip agent's Slack bot. The run opens a case in the Watcher whose body contains a `Muse schedule: <id>` line. A single Watcher with `Muse schedule: *` handles runs without a specific match. Each run opens a fresh Awaiting Paperclip case, with the same issue ID across Slack retries. A Watcher with a schedule line is still judged against every other feed message.

## Runtime

[AutoLinear](../../../../../apps/autolinear/README.md)'s Slack user event subscription covers public feeds Leon has joined. [slack22linear](../../../../../apps/slack22linear/README.md)'s bot event subscription also covers public and private feeds the bot has joined. The Waker handles each Slack channel and timestamp once, even if both subscriptions see it. Slack Connect channels and the retired `#feed-spam` and `#feed-flagged` channels are excluded. Spam, flagged messages, backfills and body continuations in a source feed stay quiet. The classifier reads earlier eligible messages in the same thread as context.

The slack22linear Worker queues one Durable Object, `WakerObject`, per Slack message. Its alarm calls FeedWaker to select deliveries using the Decisions API. FeedWaker reads feed threads with the Slack session and looks up issue channels via the sync binding. `WakerObject` saves the selection, delivers with the slack22linear bot, and retries transient failures from its last saved step. It keeps a completion marker for three days. Watcher questions go to the sync's queue as `waker-ask` jobs and use the `waker_asks` table.

To check on it, open `/healthz` on slack22linear (`waker`) for its configuration. In the Worker's logs, `waker_failed` marks a failed delivery. `waker_asked`, `waker_answered`, `waker_ask_expired`, `waker_gave_up` and `waker_ask_no_channel` follow the questions.
