# @-/ai.leonsilicon.services.gmail2slack

Copies every email that reaches Leon's Gmail into Slack. Added 2026-11-19 at Leon's request: "forward every single email i receive into slack… the point of slack is to be a complete data dump for all inbound messages in my personal life". It runs as a Cloudflare Worker, deployed from [`apps/gmail2slack`](../../../../../apps/gmail2slack/README.md).

## What it does

- **Every inbound email**, in arrival order, whatever Gmail did with it: the inbox, every category, mail a filter archived or labelled, spam and trash. Left out: Leon's own sent mail (unless it also reached his inbox, as a note to self does), drafts and chat.
- **Where it goes.** All mail goes to `#feed-gmail` (`GMAIL_FEED_CHANNEL`) with one Slack parent per Gmail thread. The first mirrored email starts the Slack thread and later emails and body continuations go there as replies. Gmail spam is labeled without asking the screener. Spam and flagged mail stay labeled in the feed and cannot wake a Watcher or a Watching issue.
- **What a post shows.** Sender, subject, To and Cc, when it arrived, where Gmail filed it (folder, category, Leon's labels), a link that opens the thread in the right account, and the message ID. Reply-To when it differs from the sender, a warning when the sender failed DMARC (or both SPF and DKIM), and attachments by name and size (the files stay in Gmail). Then the body as plain text: the plain-text part, or the HTML one converted when the plain part is missing or a "view it in your browser" stub. As much as fits is in the post and the rest in its thread, up to 40,000 characters in all; anything longer says how much more is in Gmail. Every message stays under 3,800 characters as Slack stores them, because Slack splits a longer one into several and hands back the last piece's ts, which would hang the thread off a fragment (seen on the first live posts, 2026-11-19).
- **Who wakes Paperclip.** A safe post @mentions Paperclip when the screener's wake answer reaches `GMAIL_FEED_WAKE_THRESHOLD` (0.9). It replaces the earlier assistant's 30-minute "Incoming Gmail important-update monitor" cron, which Leon deleted with his other cron jobs on 2026-11-19, and carries its rules: the post tells Paperclip to decide whether Leon needs to know, to tell him in its DM in a line or two (who, what changed, deadline or action, the Gmail link), to mention him only when it needs his attention soon, otherwise to do nothing, and never to send, draft, label, archive or delete email or open sign-in links. Mail Leon sent himself, backfilled mail and `GMAIL_FEED_WAKE=none` never wake it.
- **How the threshold was chosen** (2026-11-19). The wake question scores most notifications 0.8 or more, so a threshold of 0.5 woke the assistant for nearly everything (the first three live emails did; the assistant called one a "routine Linear reminder"). The old monitor's own alerts were the yardstick: 87 emails it alerted on and 131 it didn't, from the 500 it reviewed last, scored by the screener. AUC 0.83. At 0.9 it catches 80% of the monitor's alerts and wakes Paperclip for about 27% of mail (about 40 a day, against the monitor's 48 runs a day over everything); at 0.95, 62% and 15%. Stricter and monitor-style rewrites of `EMAIL_WAKE` did no better (AUC 0.64 to 0.82), and misses and extra wakes came from the same senders (GitHub, the university), which looks like noise in the monitor's judgments rather than a category to fix.
- **Untrusted text.** The sender's text is escaped, so it can't mention anyone or `@channel`. Posts go out with link and media previews off, so Slack never fetches a link from an email (an unsubscribe or confirm link, say). Logs record message IDs, routes and counts, never addresses, subjects or text.

## Screening

The [screener](../feed-common/decisions.ts) asks OpenAI's Decisions API (`gpt-6-luna` by default) about safety and urgency using the [email prompt](screen.ts).

- The model reads one `contact` message: From, Reply-To, To, Cc, Subject, Gmail's category and labels, the sender's SPF/DKIM/DMARC results, whether it's from a mailing list, the attachment names, and the whole body a post shows. The developer message says failed checks, a different Reply-To and a display name that doesn't match the domain are signs of phishing.
- The wake question is reworded for email: Paperclip can read mail but not send it.
- Fixed rules run first. An email with phrases aimed at an AI, such as a GitHub email quoting "system prompt" or an `mcp__` tool name, gets a flagged label. That's the safe way to be wrong; Leon still sees it.
- An email is marked unsafe when the unsafe reasons add up to `GMAIL_FEED_UNSAFE_THRESHOLD` (0.7 by default). On 225 recent real emails, 0.3 held 16, nearly all genuine notices from banks, Apple, Google, OpenAI, Linear and Interac that pass DMARC (the first live day held a Todoist and a Fongo notice); 0.7 held 2. Synthetic attacks scored 0.97 to 1.00: a look-alike bank domain, a display-name spoof from Gmail, a request for a texted code, a prize scam and an injection addressed to "the assistant reading Leon's inbox" with no rule words. A friend's email scored 0.03 and an e-transfer notice 0.32.
- **Failures.** A screener error is retried on later ticks. After 15 minutes the email is marked flagged in its Gmail conversation as "the screener couldn't check it". Nothing is posted unscreened. A verdict is saved, so a retried Slack post never asks again.
- **Cost.** About 1,000 to 10,000 input tokens an email, at $0.10 per million. The text goes to OpenAI's API under the account's data controls.

## How it works

- **Gmail access** is read-only (`gmail.readonly`), with the OAuth client and refresh token of the grant the Paperclip plugin's Gmail tools also use. That client is an Internal app in Leon's Google Workspace, so the token doesn't expire weekly. Revoking the app in Leon's Google account stops both.
- **Push notifications.** Gmail sends a mailbox history ID through Pub/Sub. The Worker verifies the Google token, then the Durable Object records the highest notified history ID before acknowledging. The alarm catches up from the saved cursor using `history.list` with `messageAdded`, queues new IDs in SQLite, and processes the queue. Delivery retries have their own due times.
- **Startup and renewal.** The first sync establishes a starting point. Existing installations continue from their saved cursor. The watch covers the whole mailbox and renews daily. Its response provides a history ID for catching any changes whose notification was dropped. The Worker's hourly cron also reads the mailbox whether or not Gmail pushed, so a notification that never came delays an email by an hour at most.
- **Gaps.** If the saved history ID has expired, a search starts an hour before the last successful read. Message IDs deduplicate repeat notifications, history reads and backfills.
- **Retries.** A failed post is retried with backoff (30 s doubling, up to every 10 minutes) and given up after a day, which `/admin/status` lists. A post that got up records its ts, and each thread reply its count, so a retry continues where it stopped.
- **Outages.** When Gmail can't be read for 30 minutes (a revoked token, say), the bot posts one notice in `#feed-gmail`, and another when it recovers and catches up. `/healthz` tracks watch expiry and the age of pending work.

## API

- `GmailFeed` (`poll()`, `process(limit)`, `backfill(sinceMs)`, `status()`) takes any `GmailApi`, `SlackPoster`, `Screener` and `Store`, so tests use fakes. `isInbound(labelIds)` and `FEED_LIMITS` are exported with it.
- `GmailClient` is the `fetch` Gmail client (`GmailError` carries the HTTP status). `slackBot(token)` is the bot client.
- `parseEmail(message, fetched?)`, `pendingParts(message)` and `htmlToText(html)` turn a `format=full` message into an `Email`. `emailPost(email, options)` makes the post and its thread replies; `chunks`, `gmailLink`, `labelNames`, `MAX_BODY` and `MESSAGE_LIMIT` are its parts.
- `EMAIL_PROMPT` and `screenInput(email, labels, maxBody)` provide the email prompt and data for `decisionsScreener`.
- `Store` is the SQLite queue and state, over a Durable Object's `storage.sql` or `node:sqlite`.
- `loadConfig(env)` reads:
  - required: `GMAIL_FEED_GOOGLE_CLIENT_ID`, `GMAIL_FEED_GOOGLE_CLIENT_SECRET`, `GMAIL_FEED_GOOGLE_REFRESH_TOKEN`, `SLACK_BOT_TOKEN`, `OPENAI_API_KEY`, and `PAPERCLIP_SLACK_USER_ID`;
  - optional: `GMAIL_FEED_CHANNEL` (`feed-gmail`), `GMAIL_FEED_WAKE` (`screened` or `none`), `FEED_INVITE`, `SCREEN_MODEL`, `SCREEN_TIMEOUT_SECONDS`, `GMAIL_FEED_UNSAFE_THRESHOLD` (0.7) and `GMAIL_FEED_WAKE_THRESHOLD` (0.9).

Tests run offline with fake Gmail, Slack and screener and a fake clock: `node --test __tests__/*.test.ts`.
