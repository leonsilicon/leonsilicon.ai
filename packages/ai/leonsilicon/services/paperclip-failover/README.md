# @-/ai.leonsilicon.services.paperclip-failover

Keeps the Paperclip agent answering when its ChatGPT allowance runs out, on Leon's Claude subscription, and never on API credits.

The agent runs Codex (`codex_local`) on its responsible user's default OpenAI connection, which is Leon's ChatGPT subscription. When that allowance is used up, every run fails until it resets, sometimes days later. A systemd timer on the Paperclip host runs one check every two minutes (`_paperclip-failover` in [apps/paperclip-watchdog](../../../../../apps/paperclip-watchdog/README.md#backup-model-provider), built to one file and run with Bun).

- **How it knows.** Each check asks Paperclip whether the ChatGPT subscription can run the agent (`GET /api/companies/<id>/ai-connections/<id>/usage`, Paperclip's own probe of the allowance).
- **The move to Claude.** While the allowance is used up with no credits, or the subscription is signed out, the check moves the agent to Claude Code (`claude_local`) on Paperclip's shared "Anthropic (Claude)" subscription connection. It sends `PATCH /api/agents/<id>` with these changes:
  - the adapter type;
  - a `shared` AI connection binding;
  - `dangerouslySkipPermissions`;
  - model `claude-sonnet-5-5` (Sonnet 5.5) and effort `high`, never `max`;
  - `IS_SANDBOX=1`, without which Claude Code refuses to skip permissions as root.

  Instructions, skills and env go along unchanged. Each run takes the agent's settings when it starts, so nothing restarts.

- **The move back.** Codex's own settings and its `responsible_user` binding are kept in the state file (`moved`), and put back exactly once the allowance returns. A Claude agent the check did not move is not its to move.
- **When it acts.** A move needs two checks in a row that call for it, so one odd answer changes nothing. An agent left behind by a move that half failed is moved by the next checks.
- **No lost record.** The record of a moved agent is saved as soon as Paperclip takes the change, so a check that dies halfway can't strand the agent on Claude.
- **Releasing held work.** After a move to Claude it starts one heartbeat of each agent it moved. Paperclip holds an agent's new work for up to a day after a run hit the limit, until a run succeeds, and that heartbeat is the run that succeeds.
- **What Leon hears.** He gets a Slack message at each move, and once when something stops it:
  - the Claude connection is not connected (the agent then waits on Codex);
  - there is no single ChatGPT subscription to read;
  - an agent's env names `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`. Such an agent is not moved, as it would bill an API account.

**Never API credits.** From 2026-12-08 to 12-15 the backup was an OpenAI API key connection, billed per token, with a $50 monthly cap. The cap never held: Paperclip prices only the models it knows, so 395 of the 664 runs on the key in December counted as $0. On 12-15 the key's connection was revoked in Paperclip and this replaced the Python switch. Should an OpenAI API key ever become Leon's OpenAI default again, the next check makes the ChatGPT subscription the default and tells Leon.

**Claude's own limits are not probed.** Paperclip's usage probe is refused for the Claude sign-in (`permission_denied`). When Claude's allowance runs out too, its runs fail and the watchdog's usage-limit message says so.

## Settings

These are in the watchdog's `/etc/paperclip-watchdog/config.json`, beside its own:

| Setting                                       | Default                                              | What                                                                         |
| --------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| `failover`                                    | `"on"`                                               | `"off"` leaves the agents and Leon's default alone                           |
| `failoverPrimaryGrant`, `failoverClaudeGrant` | found                                                | for when there is more than one subscription of either                       |
| `failoverClaudeModel`                         | `"claude-sonnet-5-5"`                                | the model Claude runs (Leon's choice); empty for the adapter's default, Opus |
| `failoverClaudeEffort`                        | `"high"`                                             | never `max`                                                                  |
| `failoverStateFile`                           | `/var/lib/paperclip-watchdog/provider-failover.json` | `active` (`primary` for Codex, `backup` for Claude), read by `watchdog.py`   |

It also does nothing while the watchdog is paused (`pauseFile`). It reads the watchdog's API token (`tokenFile`) and the plugin's env file for the company ID and the Slack bots.

## Files

- `decide.ts`: what one check decides, with no side effects.
- `paperclip.ts`: the host, which covers Paperclip's API through `docker exec … curl`, Slack and the state file.
- `paperclip-failover.ts`: one check.
- `paperclip-failover-command.ts`: its CLI (`--config`, `--status`).

The tests (`__tests__`) run with the rest (`vpr -w test`). `check.test.ts` runs whole checks against a fake Paperclip.
