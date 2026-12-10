# @-/ai.leonsilicon.configs.deploy-targets

Decides which Cloudflare Workers a push needs to redeploy for the [Deploy workflow](../../../../../.github/workflows/deploy.yml). Each Worker app has a `deploy:<app>` task in the root `vite.config.ts` and a `cloudflare.config.ts`, deployed with cf. The auto-discovered apps include `beeper-inbox`, `beeper-to-slack`, and `slack22grokbot`. The [Beeper runbook](../../../../../apps/beeperd/SERVERLESS-RUNBOOK.md) records the startup order for their service bindings.

A changed file affects a Worker when it is in the Worker's app or in a library the app reaches through `workspace:*` dependencies, including development dependencies. The shared site inputs in `www/`, the lockfile, root config, `.env.schema` and the deploy workflow affect every Worker. The graph is read from the `package.json` files each time, so new dependencies are picked up automatically. The planner holds the three connected Beeper Workers until `BEEPER_CONNECTED_RELEASE=enabled`. The gate applies to `--all`, fallback plans and explicit targets. `slack22linear` is not held (since 2026-12-10): its `cloudflare.config.ts` leaves out its bindings to the relay's Workers until both `BEEPER_CONNECTED_RELEASE` and `BEEPER_SLACK_INGRESS_RELEASE` are `enabled`, so it deploys like every other Worker and runs without the relay. Dispatch the three new Workers after bootstrap, then set the second variable and dispatch `slack22linear` to activate its relay. Set both as repository variables: the plan job runs outside the `production` environment and would not see a variable set there.

```sh
node packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts --base <sha> [--head <sha>] [--github-output]
node packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts --only gmail2slack,slack-as-leon   # or --all
```

It prints a JSON array of app names. When `--base` is missing or isn't in the history (first deploy, force-push), every Worker is deployed. `--github-output` also writes `workers=<json>` to `$GITHUB_OUTPUT`.

Public API: `readWorkspace(root)`, `affectedWorkers(workspace, changedFiles)`, `ROOT_INPUTS`.
