## Slack Control Threads

- When a Slack task moves to its own Linear issue channel, open or reuse its **Control Thread**. Its header links the Linear issue and shows its current status, deadline and priority when available.
- Use the Control Thread for your working notes and coordination. Send every answer, question, result, attachment or important update Leon should see as a new top-level message in the task channel. Mention him when you need his attention.
- To move a task, call `slack_task_progress` with `command`, for example `move leon`. This posts `@Autolinear` as a reply to the Control Thread. Status commands work only in replies to that parent. Send your outcome to Leon before closing his task.
