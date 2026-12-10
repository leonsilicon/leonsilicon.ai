# @-/ai.leonsilicon.services.orcarouter

Orca Router answers Orca's chat in GitHub Copilot's place and runs each task with whichever of Leon's subscriptions has room for it: Claude Max (Claude Code), ChatGPT (Codex), and Antigravity's two pools (Gemini, and Claude/GPT). The chosen agent works inside the router's chat as its subagent, not in a tab of its own. Copilot Fusion picks the model, but Copilot doesn't do the work, so no Copilot credits are spent, unless a task asks for Copilot itself with `@copilot`. Elsewhere it routes among whichever of those agents are installed (`pools.ts`), and anyone can set it up from [orcarouter.leonsilicon.ai](https://orcarouter.leonsilicon.ai). The executable, the site and the setup are in [`apps/orcarouter`](../../../../../apps/orcarouter/README.md). Status: live in Leon's Orca since 2026-12-09.

## What it does with a message

1. It reads the live limits of every plan it can use at the same time, without a model call: `claude -p /usage` with Orca's active Claude account (from `orca account list`), `codex app-server` → `account/rateLimits/read`, and `agy usage --json`.
2. It asks Copilot Fusion which model fits, at two tiers at once (see below): Max picks for quality alone (Astra or Opus for nearly everything), High also weighs cost (Sol or Luna for easy tasks). Fusion's scores (reasoning, code, debugging, tool use, 0–1) rate the task simple, standard or hard, and simple tasks take High's pick, the rest Max's. If Fusion can't be reached, Claude Haiku rates the task instead, or keyword rules if that fails too.
3. It tries Fusion's model on each plan that has it (Opus and Sonnet: Claude Code, then Antigravity; GPT: Codex; Gemini: Antigravity), then Fusion's fallback model, then `ROUTES` for the rating, and picks the first whose plan is on pace. A plan is on pace while its weekly use is at most `PACE_MARGIN` (15) points ahead of the share of the week that has passed, and its five-hour limit is under 90%. Hard tasks skip only plans that are used up, but take the same model on a plan with room over one running ahead. Effort is Fusion's, capped at medium for simple tasks and high for standard ones, and never more than extra high: never max.
4. It says where the task went and why, then runs that agent in the same chat (below). The chat's turn lasts as long as the agent's, so Orca shows the router's tab running exactly while the agent works.

The plans it can use are those whose CLI is installed (`claude`; `codex`; `agy` for both Antigravity pools), narrowed by `pools` in the config file, `~/.config/orcarouter/config.json` (or `$XDG_CONFIG_HOME/orcarouter/config.json`, or `ORCAROUTER_CONFIG`), such as `{"pools": ["claude", "agy-gemini"]}`. With none, the chat says what to install and starts nothing; `--check` shows what it finds.

In the chat: later messages go to the same agent, as follow-ups. `/new <task>` routes a task afresh (ending the current agent), as does `@claude`, `@codex`, `@gemini` or `@antigravity` before a task, which also picks the agent; the router still picks the model and checks the plan. `@copilot` before a task runs GitHub Copilot itself instead of routing (below), on Copilot's credits. `/limits` shows what's left on each plan; `/dry <task>` shows where a task would go without starting it. Stopping the chat's turn stops the agent's. Images and other attachments aren't passed on.

## How each agent runs inside the chat

- **Claude Code** runs as its interactive terminal program, not the headless mode Orca's own Claude chat uses, because the terminal costs less of the plan: its sessions are recorded as `cli`, Orca's chats as `orca`. The terminal is hidden: a pseudo-terminal from macOS's `script` (`hidden-terminal.ts`), on Orca's active Claude account. Hooks given with `--settings` tell the router when a turn starts and ends (`UserPromptSubmit`, `Stop`, `StopFailure`), and the session's transcript is streamed into the chat as text, tool calls and a plan. Follow-ups are pasted into the terminal; stopping the turn presses Esc; closing the chat quits Claude Code with Ctrl-C, which also ends its background commands. The router answers the "trust this folder" question with yes, as Orca's own chat never asks it. If Claude Code doesn't start the task within a minute, or exits, the chat shows what its terminal shows.
- **Codex** runs as `codex exec --json`, and `codex exec resume` for follow-ups, with its events streamed into the chat.
- **Antigravity** runs as its ACP server (`agy acp`); its updates are already ACP, so they go to the chat as they are, and the model and thinking level are its session options.
- **GitHub Copilot** (`@copilot` only; the router never picks it) runs as the real `copilot --acp`, the same way, and bills the Copilot plan's credits. Copilot's ACP mode ignores the `fusionTier` setting (its Auto model is plain Auto), so before the first task the router sends `/model fusion <tier>`, which the chat never sees, with the tier from `ORCAROUTER_COPILOT_TIER` or else Copilot's own `fusionTier` setting. Copilot then picks the model and effort itself, which on Max can be max effort. Its permission option `allow_all` takes the chat's setting as it is. Copilot's own slash commands (`/model`, `/compact`, …) sent as follow-ups go to it.

Permissions follow the chat's setting (Orca passes `--yolo` for Allow All):

| Orca      | Claude Code                                        | Codex                          | Antigravity                      |
| --------- | -------------------------------------------------- | ------------------------------ | -------------------------------- |
| Allow All | `--dangerously-skip-permissions`                   | bypasses approvals and sandbox | `--dangerously-skip-permissions` |
| Assisted  | `--permission-mode auto`                           | workspace-write sandbox        | its `auto` mode                  |
| Manual    | asks in Orca, through its `PermissionRequest` hook | workspace-write sandbox        | asks in Orca                     |

Claude Code's permission hook is the router run with `--permission-hook`: it leaves the request in the session's folder and waits (up to 15 minutes) for the answer the chat gets from Orca. `codex exec` can't ask, so Manual gets the sandbox.

## How the Fusion probe costs nothing

Copilot decides Fusion's plan before it sends the task to any model, logs it (`session.fusion_resolved` in the session's `events.jsonl`), and then runs `userPromptSubmitted` hooks before calling the model. The router runs `copilot -p <task>` with its own Copilot home per tier (`~/Library/Application Support/orcarouter/copilot/max` and `…/high`, since the tier is a Copilot setting), whose only hook is the router run with `--fusion-hook`: it copies the plan out and kills Copilot, and the router kills the probe's process group too. Routing isn't billed and the model call never happens; Copilot's credit balance stayed the same across dozens of probes. Both probes take about two seconds, alongside the limit reads.

This relies on Copilot CLI internals: the event's name, and hooks running before the model call. If an update changes them, the router falls back to Claude Haiku and says so in its reply. `ORCAROUTER_FUSION=0` turns the probes off.

## Changing the policy

In [`config.ts`](config.ts):

- `FUSION_PICKER`: which Fusion tier's pick each rating takes (both tiers are asked).
- `HARD_SCORE`, `SIMPLE_SCORE`: where Fusion's scores make a task hard or simple.
- `TIER_MAX_EFFORT`: the most effort each rating gets.
- `CANDIDATES` (plan, model, effort) and `ROUTES` (preference order per rating and kind): the choices after Fusion's.
- `POOL_MODELS`: the models each plan offers in Orca (`orca agent models --agent <id>`).
- `PACE_MARGIN`, `OUT_AT`, `FIVE_HOUR_TIGHT`: when a plan counts as ahead of pace or used up.

## Environment

| Variable                  | Effect                                                       |
| ------------------------- | ------------------------------------------------------------ |
| `ORCAROUTER_LOG`          | Log file (default `~/Library/Logs/orcarouter.log`)           |
| `ORCAROUTER_DEBUG`        | `1` also logs the ACP traffic                                |
| `ORCAROUTER_FUSION`       | `0` skips Copilot Fusion and rates tasks with Claude Haiku   |
| `ORCAROUTER_COPILOT_HOME` | Where the Fusion probes' Copilot homes live                  |
| `ORCAROUTER_REAL_COPILOT` | The real `copilot`, when it isn't on PATH                    |
| `ORCAROUTER_COPILOT_TIER` | `@copilot`'s Fusion tier, instead of Copilot's setting       |
| `ORCAROUTER_CONFIG`       | The config file (default `~/.config/orcarouter/config.json`) |

## Modules

| File                    | What                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `orcarouter-command.ts` | The citty command: `--acp`, `--check`, `--dry`, the hooks, else the real copilot     |
| `orcarouter.ts`         | Routing a chat message and following up, the dry run, and passing through to copilot |
| `acp.ts`                | The ACP server Orca's chat talks to                                                  |
| `json-rpc.ts`           | JSON-RPC over lines, for ACP both ways                                               |
| `subagent.ts`           | What a subagent is, and helpers for its updates                                      |
| `claude-terminal.ts`    | Claude Code in a hidden terminal, its transcript streamed                            |
| `hidden-terminal.ts`    | A pseudo-terminal from `script`                                                      |
| `permission-hook.ts`    | Claude Code's permission requests, answered in Orca                                  |
| `codex-exec.ts`         | Codex through `codex exec --json`                                                    |
| `acp-subagent.ts`       | An agent with its own ACP server, as a subagent                                      |
| `antigravity-acp.ts`    | Antigravity through `agy acp`                                                        |
| `copilot-acp.ts`        | GitHub Copilot itself through `copilot --acp`, on Fusion, for `@copilot`             |
| `pools.ts`              | The plans this machine can use: CLIs installed, and the config file                  |
| `check.ts`              | `--check`: the agents, plans, Fusion and Node, and the Command for Orca              |
| `limits.ts`             | Reading each plan's limits                                                           |
| `fusion.ts`             | The Fusion probe, its hook, and turning a plan into a rating and choices             |
| `rating.ts`             | Fusion, then Claude Haiku, then keyword rules                                        |
| `choosing.ts`           | Whether a plan has room, and the choice                                              |
| `candidates.ts`         | Agents and models as Orca launches them                                              |
| `explain.ts`            | The reply text and limits table                                                      |

Tests: `node --test packages/ai/leonsilicon/services/orcarouter/__tests__/*.test.ts` (part of `vpr -w test`). They need no agent CLIs or credentials; the hidden terminal's test runs only on macOS.
