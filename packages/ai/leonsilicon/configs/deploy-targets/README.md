# @-/ai.leonsilicon.configs.deploy-targets

Decides which Cloudflare Workers a push needs to redeploy for the [Deploy workflow](../../../../../.github/workflows/deploy.yml). Each Worker app has a `wrangler.jsonc` and a `deploy:<app>` task in the root `vite.config.ts`. The auto-discovered apps include `beeper-inbox`, `beeper-to-slack`, and `slack22grokbot`. The [Beeper runbook](../../../../../apps/beeperd/SERVERLESS-RUNBOOK.md) records the startup order for their service bindings.

A changed file affects a Worker when it is in the Worker's app or in a library the app reaches through `workspace:*` dependencies, including development dependencies. The shared site inputs in `www/`, the lockfile, root config, `.env.schema` and the deploy workflow affect every Worker. The graph is read from the `package.json` files each time, so new dependencies are picked up automatically. The planner holds the three connected Beeper Workers and `slack22linear` until the repository variable `BEEPER_CONNECTED_RELEASE` is set to `enabled`. The hold also applies to `--all` and fallback plans. Explicitly requesting a held Worker fails the plan. After the first uploads, the operator dispatches all four together to cover changes already present in a successful held revision.

```sh
node packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts --base <sha> [--head <sha>] [--github-output]
node packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts --only gmail2slack,slack-as-leon   # or --all
```

It prints a JSON array of app names. When `--base` is missing or isn't in the history (first deploy, force-push), every Worker is deployed. `--github-output` also writes `workers=<json>` to `$GITHUB_OUTPUT`.

Public API: `readWorkspace(root)`, `affectedWorkers(workspace, changedFiles)`, `ROOT_INPUTS`.
