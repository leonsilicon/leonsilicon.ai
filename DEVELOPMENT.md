# Development

This workspace follows the [Flatcap convention](https://github.com/leonsilicon/flatcap), with ImproveLabs/Haniverse's package layout and Vite+ for every task.

## Workspace layout

| Location                                         | Purpose                                                                                                                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `www/<hostname, labels reversed>/`               | Website application packages, each entered through its `index.html`                                                                                                                      |
| `apps/<name>/`                                   | Deployable entrypoints (Workers and what runs on Hermes Cloud), deploy commands and `@assets/`                                                                                           |
| `packages/ai/leonsilicon/configs/cloudflare/`    | Serves the built pages from Workers, plus the script and styles the pages share                                                                                                          |
| `packages/ai/leonsilicon/services/<name>/`       | The services behind `*.leonsilicon.ai` and on Hermes Cloud                                                                                                                               |
| `packages/ai/leonsilicon/configs/<name>/`        | Cronometer as it ran on the Mac mini until 2026-11-21 (kept for reference), the env-file renderer, Unsnooze patching, Silicon Dot's agents-vault, and the Todoist Automations' manifests |
| `packages/com/leonsilicon/hermes/skills/<name>/` | Agent Skills folders installable with the Hermes skills CLI                                                                                                                              |
| `apps/hermes-plugin-<name>/`                     | Hermes plugins, installed to `$HERMES_HOME/plugins/<name>/` on Hermes Cloud: `leon`, with every feature in a folder of its own, and `autodeploy`                                         |
| `packages/com/npmjs/`                            | Wrappers for upstream runtime dependencies                                                                                                                                               |
| `patches.gen/`                                   | Committed versioned diffs generated from codemods                                                                                                                                        |

Worker and CLI applications use `@-apps/<folder>`. Sites use `@-apps/<reverse hostname>`, such as `@-apps/ai.leonsilicon.cronometer`. Native Hermes plugins keep their `@-/com.leonsilicon.hermes.plugins.<name>` package names where present. Importable package names mirror their path beneath `packages/`, joined with dots. For example, `packages/ai/leonsilicon/configs/cloudflare` is `@-/ai.leonsilicon.configs.cloudflare`. Upstream npm packages are wrapped in `packages/com/npmjs/<name>`.

## Sites

Each site is a private workspace application with an empty `exports` map. Its `index.html` is a Vite entrypoint. The service pages import `@-/ai.leonsilicon.configs.cloudflare/client` for the shared scripts and styles. `vp build` writes `dist/www`, keeping the reverse-hostname paths and putting shared files in `dist/www/assets/`.

A service Worker serves its hostname's pages by uploading `dist/www` as its assets and calling `serveSite` from [`@-/ai.leonsilicon.configs.cloudflare`](packages/ai/leonsilicon/configs/cloudflare/README.md) before its own handler. Browsers (GET with `Accept: text/html`) get the page; every other request, MCP included, goes to the handler.

The apex site at `www/ai/leonsilicon/index.html` deploys as an assets-only Worker. Its deploy task builds the apex page and its assets into `dist/landing`.

To add a site, create `www/<reversed host>/index.html` and its `package.json`. If the site serves a new Custom Domain on a Worker, add the route to that Worker's `wrangler.jsonc`. Tests check that every Custom Domain has a page and that the site packages have no exports or dependents.

`vp dev` serves the pages at `http://localhost:5173/<reversed host>/`. A page's own requests to its service, such as the status check against `/healthz`, only work when the Worker serves it.

## Package conventions

- Read the owning package's README before editing it, and update its API documentation when behavior changes.
- Keep implementation files beside `package.json`. Use `@assets/` for owned data and `__tests__/` for tests. A normal child directory is another package.
- Export named public APIs through `+.ts`, `+server.ts` or `+<subpath>.ts`. Those entrypoints contain only re-exports through local `#` imports.
- Define local `#` aliases in `package.json#imports`; import other packages by their public workspace name. Use `workspace:*` for workspace dependencies and the root catalog for external dependencies.
- Register executable `_command` files in `package.json#bin`, include a shebang, and make them executable.
- Keep root task definitions in `vite.config.ts`. Flatcap's published Oxlint preset validates layout, manifests, imports and package boundaries through `vp check`.

## Commands

Use Node 24+ for runtime and tests, Bun 1.4.4 for the lockfile, and Vite+ 1.5.0 for development tasks.

```sh
vp install
vpr -w test
vpr -w typecheck
vp check
vp build
```

Tests need no credentials. Runtime dependencies belong to the consuming package, so a production install (`bun install --production`) doesn't need root development tooling.

## Secrets and config

This repository is public, so nothing private is committed: not secrets, and not identifiers either, such as Slack user and channel IDs, tailnet hosts and IPs, usernames or private paths. They live in Infisical, and [varlock](https://varlock.dev) loads them through the root [`.env.schema`](.env.schema). Cloudflare resource IDs (KV namespaces) do stay in the Wrangler configs: they grant nothing without the account's credentials.

- **Infisical.** The project whose ID is in `.env.schema`, environment `prod` (override with `INFISICAL_ENVIRONMENT`), one folder per app (`/slack-as-leon`, `/linear-slack-sync`, `/autolinear`, `/dailylinear`, `/gmail-feed`, `/orca-bridge`, `/hermes`, `/agents-vault`, `/todoist-automations`, `/cronometer`, `/grok-bot-roster`, `/paperclip-watchdog`) and `/shared` for values several apps use, such as Leon's Slack session. The schema says which keys each folder needs.
- **Access.** A Machine Identity (Universal Auth) in the project: `leonsilicon.com-repo` (named before the move to leonsilicon.ai), role Member, so it can write values as well as read them. Its `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET` go in `.env` at the root (gitignored); add a client secret on the identity's Universal Auth page for another machine. `vpx varlock load --filter '#gmail2slack'` checks one app's values, with secrets redacted.
- **Tags.** Every schema item is tagged with the app that uses it, and an app loads only its own tag. A filtered load resolves nothing else, so one app's deploy never fetches, or uploads, another's secrets.
- **Workers.** `vpr -w deploy:slack-as-leon`, `vpr -w deploy:slack22linear`, `vpr -w deploy:autolinear`, `vpr -w deploy:dailylinear`, `vpr -w deploy:gmail2slack`, `vpr -w deploy:cronometer` and `vpr -w deploy:grok-bot-roster` run `varlock-wrangler deploy` in the app's directory, whose `package.json` sets `varlock.filter`. Sensitive values become Worker secrets and the rest vars, replacing everything the Worker had, so change values in Infisical rather than with `wrangler secret put`. It also uploads `__VARLOCK_ENV`, the same values as one secret, which the Worker doesn't read.
- **Env files.** [`_env-file`](packages/ai/leonsilicon/configs/env-file/README.md) renders an app's items as a `KEY='value'` file. The retired Mac mini Orca bridge read it from `~/.config/orca-bridge/env`, written over SSH by its `--start` deploy script.
- **Hermes Cloud and agents-vault.** The `#hermes` items are set in Hermes's own env (its dashboard's Keys page) by hand, and the agents-vault installer takes `#agents-vault` through `vpx varlock run --filter '#agents-vault' --`.
- **Adding a value.** Add the item to `.env.schema` with its app's tag: a literal for anything public, `infisical(leonsilicon, "<KEY>", "/<app>")` and `@sensitive` for anything private. Then add the value to Infisical.

CI deploys the Cloudflare Workers (see Deploying). Its credentials are in the GitHub environment `production`, which only `main` can use: `CLOUDFLARE_API_TOKEN`, `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET` as secrets, and `CLOUDFLARE_ACCOUNT_ID` as a variable. Pull requests and the checks get none of them.

## Deploying

**The Workers deploy themselves.** A push to `main` runs CI's checks and then [Deploy](.github/workflows/deploy.yml), which deploys every Worker the push changed since the last successful run. The changed set is worked out by [deploy-targets](packages/ai/leonsilicon/configs/deploy-targets/README.md) from the workspace dependency graph: a Worker's app, every package it reaches, and the shared inputs (`www/`, the lockfile, root config, `.env.schema`). Docs and tests don't trigger it. A failed deploy is retried by the next push. The same workflow publishes the [Todoist Automations](packages/ai/leonsilicon/configs/todoist-automations/README.md) on every run, since the repo is their source of truth.

**Ship by pushing.** A finished, tested change to anything the workflow deploys is committed and pushed to `main`; that is the deploy (Leon's rule, 2026-11-23). Don't deploy it by hand: production then drifts from `main`, and the next push deploys `main` over it. The commands below, and Actions → Deploy with `all` or a list of Workers, are for recovering when a push can't deploy. Hermes plugins ship the same way, through their [mirrors](#hermes-plugin-mirrors). Everything else in the table is still deployed by hand, and its changes are committed and pushed too, so `main` matches what runs.

| What                          | Command                                                                                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leonsilicon.ai` landing page | Automatic on push to `main`; by hand `vpr -w deploy:landing`                                                                                             |
| `slack-as-leon` Worker        | Automatic on push to `main`; by hand `vpr -w deploy:slack-as-leon`                                                                                       |
| `slack22linear` Worker        | Automatic on push to `main`; by hand `vpr -w deploy:slack22linear`                                                                                       |
| `autolinear` Worker           | Automatic on push to `main`; by hand `vpr -w deploy:autolinear` (after `slack22linear` when `/adopt` changes)                                            |
| `dailylinear` Worker          | Automatic on push to `main`; by hand `vpr -w deploy:dailylinear` (with `slack22linear` when day projects change)                                         |
| `gmail2slack` Worker          | Automatic on push to `main`; by hand `vpr -w deploy:gmail2slack`                                                                                         |
| `cronometer` Worker           | Automatic on push to `main`; by hand `vpr -w deploy:cronometer`                                                                                          |
| Paperclip plugin              | By hand: `apps/paperclip-plugin-leon/_deploy-paperclip-plugin.sh`, never by copying files; see [its README](apps/paperclip-plugin-leon/README.md#deploy) |
| Paperclip watchdog (host)     | By hand: `apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh`; see [its README](apps/paperclip-watchdog/README.md#deploy)                             |
| `paperclip-watchdog` Worker   | Automatic on push to `main`; by hand `vpr -w deploy:paperclip-watchdog`. The outside monitor the host's watchdog reports to                              |
| Cronometer server (Paperclip) | By hand: `apps/cronometer/_deploy-cronometer-host.sh`; see [its README](apps/cronometer/README.md#deploy)                                                |
| `kvm-pilot` Worker            | Automatic on push to `main`; by hand `vpr -w deploy:kvm-pilot`                                                                                           |
| kvm-pilot server (Paperclip)  | By hand: `apps/kvm-pilot/_deploy-kvm-pilot-host.sh`; see [its README](apps/kvm-pilot/README.md#deploy)                                                   |
| `grok-bot-roster` Worker      | Automatic on push to `main`; by hand `vpr -w deploy:grok-bot-roster`. Its sign-in lives in KV; see [its README](apps/grok-bot-roster/README.md)          |
| Hermes skills                 | Install a skill from its repository path. See [Hermes skills](#hermes-skills).                                                                           |
| Hermes plugins                | Automatic on push to `main`: the mirrors publish, then CI has [autodeploy](apps/hermes-plugin-autodeploy/README.md) install them on Hermes Cloud         |
| Beeper inbox (Hermes Cloud)   | `vpr -w build:beeperd`, then upload and install; see [its README](apps/beeperd/README.md#build-and-deploy)                                               |
| Beeper inbox extensions       | Part of the Beeper inbox release above                                                                                                                   |
| Todoist Automations           | Automatic on every Deploy run; by hand `vpx _todoist-automations push --yes`                                                                             |

The service Worker tasks build `www/` before deploying and need Infisical access for their configuration. The landing page deploy needs Cloudflare credentials. The retired Mac mini Orca bridge keeps its deploy script for reference.

### Hermes skills

Put each Hermes skill under `packages/com/leonsilicon/hermes/skills/<name>/`. The directory name matches the `name` field in its `SKILL.md`. Use the standard `name` and `description` frontmatter and add supporting files when the skill needs them. [Agent Skills specification](https://agentskills.io/specification)

Install an individual skill from its GitHub directory into the intended Hermes profile. Hermes runs its normal skill scan and tracks its source. Use `hermes skills list --source hub` to confirm the installation. [Hermes skills documentation](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills/)

```sh
hermes skills install leonsilicon/leonsilicon.ai/packages/com/leonsilicon/hermes/skills/orcahermes
```

### Hermes plugin mirrors

There are two plugins: [leon](apps/hermes-plugin-leon/README.md), with every feature of Leon's Hermes setup in a folder of its own, and [autodeploy](apps/hermes-plugin-autodeploy/README.md), which deploys both. Until 2026-11-26 each feature was a plugin with its own mirror. A new feature is a new folder in `apps/hermes-plugin-leon`, added to `FEATURES` in its `__init__.py`; it needs no mirror or install of its own. The feature folders are Python subpackages, not workspace packages.

Each `apps/hermes-plugin-<name>/` directory maps to the root of `leonsiliconAI/hermes-plugin-<name>`. Hermes takes its installed name from `plugin.yaml` and installs it under `$HERMES_HOME/plugins/<name>/`. The [mirror workflow](.github/workflows/sync-hermes-plugins.yml) runs after successful CI on `main`. It links each mirror commit to its source and advances the mirror by fast-forward when the plugin files change, so Hermes can pull an update into an existing checkout. For an unchanged mirror it runs a dry-run push, which fails when the token can't push to that repository.

Each plugin is a Vite+ project. The shared config builds each `policy.ts` beside Python that calls it, at the plugin's root or in a leon feature's folder, into its own `policy.cjs`, which the bridge finds next to its caller. Run `vp -C apps/hermes-plugin-<name> pack` to rebuild a plugin's bundles, or run `vpr -w build:hermes-plugins` to rebuild all bundles and the worker they run in. Commit the generated `policy.cjs` with its source, and `bridge.cjs` with `bridge.ts`. The shared Vite+ build puts the bridge, `_bridge.py` and `bridge.cjs`, beside each bundle. Build the plugins before running their Python tests from the monorepo. The mirror workflow includes the bridge, Vite+ config, and any shared Slack helpers in each standalone repository. Put workflow decisions and prompts in the TypeScript policy. Python handles Hermes registration, native clients, and storage.

**The bridge.** [`_bridge.py`](packages/ai/leonsilicon/configs/hermes-mirrors/_bridge.py) runs every plugin's `policy.cjs` in one Node process beside each Hermes process. The worker is [`bridge.ts`](packages/ai/leonsilicon/configs/hermes-mirrors/bridge.ts), bundled into `bridge.cjs`. The two talk JSON-RPC over the worker's stdin and stdout: [pygls](https://github.com/openlawlibrary/pygls) in Python and [vscode-jsonrpc](https://www.npmjs.com/package/vscode-jsonrpc) in Node. The policies ran inside Hermes before, on PythonMonkey, where JavaScript and its garbage collector held Python's interpreter lock. On 2026-11-26 one collection held it for four hours, and no thread of Hermes ran, its own watchdogs included. No JavaScript runs in Hermes's process now. What a plugin can count on:

- **Values cross as JSON copies.** A policy function gets a snapshot of its arguments and returns a new value. Changing an argument in JavaScript changes nothing in Python, so return what should change. `None` arrives as `undefined`, and `undefined` and `null` come back as `None`. A whole number comes back as an `int`, and an `int` too large for a JavaScript number arrives as a `BigInt`. Any value that isn't JSON or a callable arrives as an empty object, with a warning in the log.
- **A Python callable anywhere in the arguments becomes a JavaScript function** that works until the call finishes. A plain function answers before the policy's next line runs, over a second pair of pipes, and runs on the bridge's own thread, so keep it quick. A coroutine function, including what `blocking`, `on_host` and `acall_with_host` make, gives the policy a Promise.
- **Use `acall` for an `async` policy function on an event loop.** `call` waits on the calling thread, which is fine for a plain function, and for an `async` one on a worker thread. On an event loop, an `async` one holds the loop until it finishes, and for good if it needs a callback on that loop. The bridge logs a warning when it sees that.
- **A worker that stops is replaced.** The bridge pings the worker. When its JavaScript hasn't answered for `HERMES_POLICY_STALL_SECONDS` (default 15), the bridge ends the process, the calls in it raise `WorkerError`, and the next call starts another. Hermes keeps running throughout. A call that used no Python callback did nothing outside JavaScript, so it is sent once more. Each end is a line in `$HERMES_HOME/logs/policy-worker.log`, which autodeploy posts to `AUTODEPLOY_SLACK_CHANNEL`. A plain Python function that keeps JavaScript waiting for `HERMES_POLICY_SYNC_SECONDS` (default 120) ends the worker the same way.
- **Keep policy functions quick anyway.** One worker serves every plugin, on one thread, so a policy that takes seconds delays the others, and one that takes 15 fails with them.

The worker needs `node` on Hermes's `PATH`, or its path in `HERMES_POLICY_NODE`. Hermes ships one. It holds at most 256 MB of JavaScript heap, and it ends when its Hermes does.

Run the bridge's tests with the plugins' tests: `packages/ai/leonsilicon/configs/hermes-mirrors/__tests__`.

Hermes reads the exact pygls version from each plugin's `pyproject.toml`. The install commands use `--yes-deps` to approve dependency installation. If Hermes offers to install the plugin's Node dependencies, skip that prompt. The Vite+ dependencies are for development, and the worker has vscode-jsonrpc inside it. Existing installs need an interactive `hermes plugins update <name>`, or autodeploy's `--yes-deps` install, the first time they acquire a Python dependency. Restart the gateway to load the new bundle and environment.

**Deploying is automatic.** After the mirror sync, the same workflow ([Deploy Hermes plugins](.github/workflows/sync-hermes-plugins.yml)) asks the [autodeploy](apps/hermes-plugin-autodeploy/README.md) plugin on Hermes Cloud's dashboard to install each mirror's `main`, with the `HERMES_DEPLOY_TOKEN` secret and the `HERMES_URL` variable, and follows the deploy to its end. Autodeploy reinstalls each plugin that moved, pinned to that commit (`hermes plugins install <mirror> --force --ref <commit> --yes-deps`, keeping its enabled state), then sends the gateway SIGUSR1, Hermes's restart when idle, which interrupts nothing. The run fails when an install fails. Until 2026-11-26 autodeploy polled the mirrors from inside the gateway, because no Hermes credential was to be in GitHub; Leon then allowed one. Don't run `hermes plugins update` or Hermes's own auto-update: the installs are pinned, so both refuse them. Never restart Hermes with `--interrupt` (the dashboard's Restart button) while it is busy: a turn killed that way is never resumed, and its session pauses until someone discards it.

**Installing a new plugin**, which a new feature doesn't need, is the one manual step: install it once from its mirror, pinned, with `hermes plugins install leonsiliconAI/hermes-plugin-<name> --ref <mirror commit> --yes-deps --enable`, and restart the gateway when idle. From then on each push deploys it. Autodeploy only moves installs whose recorded source is a `leonsiliconAI` mirror. A manually copied plugin has no source, so replace it: back up its directory outside `$HERMES_HOME/plugins`, compare its files with the mirror, and reinstall from Git with `--force` the same way. Use `--enable` or `--no-enable` to keep its current enabled state. GitHub redirects former mirror URLs, so installs recorded with an old URL keep working.

The workflow uses a fine-grained GitHub token from the `HERMES_MIRROR_TOKEN` Actions secret in this repository. Scope it to `leonsiliconAI` and the plugin mirrors with Contents read and write. Create a corresponding mirror repository and add it to the token's scope when adding a plugin. `hermes-plugin-leon` is the former `hermes-plugin-slack-always-react`, renamed on 2026-11-26 so that it kept its place in the token's scope. The workflow no longer publishes the other nine old mirrors, and Hermes no longer installs from them. The `leonsiliconAI` organization approves changes to a token's access: an owner approves them under the organization's Settings → Personal access tokens → Pending requests, and the token keeps its old access until then.

Hermes 0.23.2 through 0.23.4 reports Git subdirectory installs as `provenance drift` because those installs omit `.git`. Install from a mirror's repository root instead. [Hermes updater source](https://github.com/NousResearch/hermes-agent/blob/v0.23.4/hermes_cli/plugins_provenance.py)

## Patching

Codemods and `patch.json` metadata are the source. Generated diffs in `patches.gen/` are reviewed, committed artifacts. Regeneration runs offline against a pristine package directory and leaves that directory unchanged:

```sh
vpr -w patches:generate -- unsnooze /path/to/pristine/unsnooze
```

The generator validates the package identity, rejects upstream source drift, and writes `patches.gen/unsnooze@<installed-version>.patch`. Don't regenerate from an already patched installation. To add a target, give it its own Flatcap codemod package with metadata, before/after fixtures and regression coverage, then register its definition in the generator.

Unsnooze is a global tool rather than this workspace's runtime dependency. Apply its codemod explicitly:

```sh
vpr -w patch:unsnooze
vpr -w patch:unsnooze -- /path/to/node_modules/unsnooze
```

The default target is `~/.bun/install/global/node_modules/unsnooze`. Application is idempotent, validates transformations before writing, saves originals under `~/.local/share/leonsilicon-ai/patch-backups/`, and runs the installed monitor's integration suite (`vpr -w test:unsnooze-patch` runs it on its own). Global package updates can overwrite the fix, so reapply after updating. Existing watchdogs must reload to use the changed code; new sessions load it automatically.
