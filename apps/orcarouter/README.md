# @-apps/orcarouter

Orca Router: the command Orca runs as its GitHub Copilot agent. Each task runs inside the router's chat, with the Claude Code, Codex or Antigravity plan that has room for it. The logic is in [`@-/ai.leonsilicon.services.orcarouter`](../../packages/ai/leonsilicon/services/orcarouter/README.md). This app is the executable `_orcarouter.ts`, which runs locally inside Orca, and the Worker for [orcarouter.leonsilicon.ai](https://orcarouter.leonsilicon.ai), where anyone can set it up from one downloadable file.

## Setup

Orca can't add agents, so the router takes GitHub Copilot's place. In Orca, open Settings → Agents → GitHub Copilot and set **Command** to the absolute path of `apps/orcarouter/_orcarouter.ts` in this checkout (on another Mac, the downloaded file: see the site). Then pick **GitHub Copilot** from the new-tab menu to get the router. Its Permissions setting is the one the agents it runs get. `_orcarouter.ts --check` shows what it finds and the path to give Orca.

It needs macOS, Node 24+ as `node` on Orca's PATH, `vp install` in this checkout, and any of the agent CLIs it routes to, signed in: `claude`, `codex`, `agy`. Plans whose CLI is missing are skipped, and `pools` in `~/.config/orcarouter/config.json` can leave out more. The real `copilot`, signed in on a plan with Copilot Fusion, picks the models; without it, Claude Haiku rates the tasks. `orca` gives it Orca's active Claude account.

## Running it

| Command                                   | What it does                                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `_orcarouter.ts --acp [--yolo]`           | What Orca runs: serves the chat over ACP (`--yolo`: chats start with Allow All)                                                      |
| `_orcarouter.ts --check`                  | Lists the agents it finds, their limits and Copilot Fusion, and the Command for Orca                                                 |
| `_orcarouter.ts --dry <task>`             | Shows where a task would go, with the limits table, and starts nothing                                                               |
| `_orcarouter.ts` with any other arguments | Runs the real `copilot` with them: Orca's `--version` check, terminal mode, `login`. Without Copilot, `--version` gives the router's |
| `_orcarouter.ts --fusion-hook`            | Internal: Copilot's hook inside a Fusion probe                                                                                       |
| `_orcarouter.ts --permission-hook`        | Internal: Claude Code's permission hook, answered in Orca                                                                            |

## The site

`worker.ts` serves orcarouter.leonsilicon.ai:

| Path               | What                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `/`                | The setup page, [`www/ai/leonsilicon/orcarouter/index.html`](../../www/ai/leonsilicon/orcarouter/index.html) |
| `/orcarouter.mjs`  | The router as one file that needs only Node, built by [`bundle.vite.config.ts`](bundle.vite.config.ts)       |
| `/orcarouter.json` | That file's version, size, SHA-256 and build time                                                            |
| `/healthz`         | Up while the file is there to download, with the same fields                                                 |

The Deploy workflow deploys it on a push to `trunk` that changes the router or the site (`vpr -w deploy:orcarouter`), so the download always matches `trunk`. Tests: `node --test apps/orcarouter/__tests__/*.test.ts` (part of `vpr -w test`).

## Logs

`~/Library/Logs/orcarouter.log` has every decision, with both Fusion plans, and every agent the router starts. Create `~/Library/Logs/orcarouter.log.debug` (or set `ORCAROUTER_DEBUG=1`) to log the ACP traffic too.

## Undo

Clear the GitHub Copilot Command in Orca's settings.
