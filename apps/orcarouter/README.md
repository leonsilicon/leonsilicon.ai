# @-apps/orcarouter

Orca Router on Leon's Macs: the command Orca runs as its GitHub Copilot agent. Each task runs inside the router's chat, with the Claude Code, Codex or Antigravity plan that has room for it. The logic is in [`@-/ai.leonsilicon.services.orcarouter`](../../packages/ai/leonsilicon/services/orcarouter/README.md); this app is the executable `_orcarouter.ts`. It runs locally inside Orca, so nothing deploys it and there is no site.

## Setup

Orca can't add agents, so the router takes GitHub Copilot's place. In Orca, open Settings → Agents → GitHub Copilot and set **Command** to the absolute path of `apps/orcarouter/_orcarouter.ts` in this checkout. Then pick **GitHub Copilot** from the new-tab menu to get the router. Its Permissions setting is the one the agents it runs get.

It needs Node 24+ as `node` on Orca's PATH, `vp install` in this checkout, and the agent CLIs it routes to: `orca`, `claude`, `codex`, `agy`, and the real `copilot`, signed in on a plan with Copilot Fusion Max (Pro+ or Business).

## Running it

| Command                                   | What it does                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `_orcarouter.ts --acp [--yolo]`           | What Orca runs: serves the chat over ACP (`--yolo`: chats start with Allow All)     |
| `_orcarouter.ts --dry <task>`             | Shows where a task would go, with the limits table, and starts nothing              |
| `_orcarouter.ts` with any other arguments | Runs the real `copilot` with them: Orca's `--version` check, terminal mode, `login` |
| `_orcarouter.ts --fusion-hook`            | Internal: Copilot's hook inside a Fusion probe                                      |
| `_orcarouter.ts --permission-hook`        | Internal: Claude Code's permission hook, answered in Orca                           |

## Logs

`~/Library/Logs/orcarouter.log` has every decision, with both Fusion plans, and every agent the router starts. Create `~/Library/Logs/orcarouter.log.debug` (or set `ORCAROUTER_DEBUG=1`) to log the ACP traffic too.

## Undo

Clear the GitHub Copilot Command in Orca's settings.
