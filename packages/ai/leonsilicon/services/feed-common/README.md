# @-/ai.leonsilicon.services.feed-common

Shared by gmail2slack and the Beeper inbox Slack feeds. `slackBot` posts to Slack with link previews off and resolves or creates feed channels. `decisionsScreener` uses fixed injection rules and OpenAI Decisions to route messages to the safe, flagged or spam channel. A feed can supply an optional wake question alongside the safety classification.

The [Waker](../waker/README.md) uses `decisionsClient` for issue and watcher matching and `ruleVerdict` to screen for prompt injection.
