# FeedWaker

`feedwaker.leonsilicon.ai` uses the OpenAI Decisions API to match a new Slack feed message to a Linear issue in **Watching** or to a **Watcher** project. It reads the conversation's parent and earlier replies to interpret short follow-ups, then returns the selected deliveries to slack22linear. A clear match can wake a waiting issue, open a case, or wake an existing case. An uncertain match can ask the Watcher in its Slack channel.

Slack events reach [slack22linear](../slack22linear/README.md) and AutoLinear through their existing signed webhooks. The sync deduplicates events and calls `POST /select` from its alarm-backed Waker job. Selection requires a FeedWaker-specific bearer derived from `LINEAR_SYNC_ADMIN_TOKEN`. FeedWaker reads the issue-to-channel mapping through the existing sync Durable Object binding. slack22linear applies the selected deliveries and handles Watcher replies. [Selection and delivery rules](../../packages/ai/leonsilicon/services/waker/README.md)

`GET /healthz` reports whether the required Worker bindings and secrets are configured. Its configuration comes from `#feedwaker` in [.env.schema](../../.env.schema), using the existing Infisical entries.

## Rollout

Deploy FeedWaker (`vpr -w deploy:feedwaker`) before slack22linear starts sending it jobs. Then deploy Gmail2Slack and update the Beeper daemon to switch the feeds to per-conversation threading. Verify delivery and Watcher matching, then archive `#feed-spam` and `#feed-flagged` in Slack. Each source feed creates a parent the next time a conversation receives a message.
