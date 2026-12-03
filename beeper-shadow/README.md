# Beeper shadow workspace

Read the [Stage 1 runbook](apps/beeperd/SERVERLESS-RUNBOOK.md) before operating the shadow device. Run dependency installation, checks and Wrangler from this directory. The production root has its own workspace, lockfile and deployment workflow.

This workspace contains the inbox receiver and device CLI, migration snapshot tools and the shared code they compile against. The feed and Grok Worker scripts only reserve their names and Durable Object classes. There is no shared service binding, queue, attachment bucket, asset directory or output credential on the shadow profile. The compatibility library copies under `packages/` and the Go test data under `apps/beeperd/internal/` keep the workspace build and offline tests independent.

To verify the deployment boundary from a committed revision, run `node verify-deploy-targets.mjs main`. It uses the repository's deploy planner for both the production root and the isolated workspace. Stage 2 moves the maintained code into the repository's primary workspace after the separate merge-safety review.
