# Beeper serverless cutover and rollback

Run from the repository root in Bash 4+ with Node 24+, Vite+, and this checkout's dependencies. Use the same tools and revision on the old host, or run the exporter against a coherent offline snapshot copied from that host. Keep the device, Slack app and producer inventory in an approved private directory. Set `PRIVATE_RUN` to a new directory outside the checkout on an encrypted volume. Use `umask 077`, mode 0700 on directories and 0600 on files. Set `GO_HOME` to the old daemon's existing data directory, `BEEPERD_BIN` to its installed binary, and record `WORKER_DEVICE` and `OLD_DEVICE` from authenticated device inventories. Export `BEEPER_INBOX_URL` and its scoped admin bearer privately.

## Offline rehearsal

```sh
vp install
vp check
vp test
vpr -w test:beeperd
vpr -w vet:beeperd
node --test apps/beeper-inbox/__tests__/review-safety.mjs apps/beeper-inbox/__tests__/assembly.test.ts
node --test packages/ai/leonsilicon/services/beeper-migration/__tests__/*.test.ts
node --test --test-name-pattern='profiles real account directory' packages/ai/leonsilicon/services/beeper-account/__tests__/workerd.test.ts
node --test apps/beeper-to-slack/__tests__/workerd.test.ts apps/slack22grokbot/__tests__/workerd.test.ts
```

The fixtures use local Wrangler, fake Matrix, Slack, Grok and Linear, and temporary SQLite, Queue and R2 stores. Rehearse the clean-account bootstrap graph, signed events, deadlines, promotion and reverse comparison before the release. Check [the plan's live-only list](SERVERLESS.md#live-only-observations-ordered-by-risk) for operations requiring authorization and account-side readback.

## Bootstrap before connecting any Workers

1. Verify the exact account and zone, intended Custom Domains, script names, API permissions, script/route owners and the last working `linear-slack-sync` production version. Record its source commit, routes and trigger configuration. Confirm `slack-as-leon`, `grok-bot-roster`, and `linear-slack-sync` exist in this account. Keep the GitHub repository variable `BEEPER_CONNECTED_RELEASE` absent. The planner holds the three new scripts and `slack22linear` on ordinary pushes and recovery dispatches. The old `linear-slack-sync` version keeps serving during the hold.
2. After release authorization, provision the private bucket, both queues, and lifecycle rules. Check that public access and public R2 custom domains are disabled. Verify the actual queue names and the rules with the account's resource readback.

   ```sh
   wrangler=node_modules/.bin/wrangler
   "$wrangler" r2 bucket create beeper-attachments
   "$wrangler" queues create beeper-journal-wake
   "$wrangler" queues create beeper-journal-wake-dlq
   "$wrangler" r2 bucket lifecycle add beeper-attachments staged inbox/staged/ --expire-days 1
   "$wrangler" r2 bucket lifecycle add beeper-attachments verified inbox/verified/ --expire-days 7
   "$wrangler" r2 bucket lifecycle add beeper-attachments abandon-multipart inbox/ --abort-multipart-days 1
   "$wrangler" r2 bucket lifecycle list beeper-attachments
   "$wrangler" queues list
   ```

3. Upload the three inert profiles below in order. They register the exact connected scripts, entrypoint exports and migration tags. Their first uploads need no credentials besides the Wrangler account credentials. For any authorized first upload whose profile requires Worker secrets, pass `--secrets-file "$APP_SECRETS"` with the complete intended secret set in an owner-only JSON or env file. Remove the file after the upload. Inert profiles have no HTTP routes, assets, cron, queues, or service bindings.

   ```bash
   set -euo pipefail
   wrangler=node_modules/.bin/wrangler
   for app in beeper-inbox beeper-to-slack slack22grokbot; do
     "$wrangler" deploy --config "apps/$app/wrangler.bootstrap.jsonc"
     "$wrangler" deployments list --config "apps/$app/wrangler.bootstrap.jsonc"
   done
   ```

4. On a separate authorized release, verify all three inert versions are active. Publish the reviewed scoped HTTP endpoints on the existing `slack-as-leon` and `grok-bot-roster` scripts before enabling their new credentials. Verify the narrow RPC and HTTP capabilities, exact secret filters, bucket and queues, domains and trigger ownership. Set `BEEPER_CONNECTED_RELEASE=enabled` in the GitHub repository variables and dispatch Deploy on `main` with `beeper-inbox,beeper-to-slack,slack22grokbot,slack22linear`. This explicit dispatch also picks up changes that were held during successful CI runs. All required peer script names and entrypoints now exist before any connected upload. Inspect the four version IDs and confirm normal Slack/Linear traffic while the Beeper account is off. Use the repository deployment tasks for ongoing vars and secrets. The tasks use Varlock's `--secrets-file` upload.
5. Leave the optional `SLACK_RELAY_TEAM_ID` in `/linear-slack-sync` unset through bootstrap and shadow. It enables Beeper callbacks on the existing Slack Events receiver. Once the credential-scoped Slack Puppet routes are published and verified, provision the separate `BEEPER_SLACK_TEAM_ID` on the inbox and Slack Puppet during bootstrap. It scopes private Codex reads and new Grok relay requests authenticated with their dedicated bearer. Check a legacy Go mirror retry while the setting is present. Give the new Grok Worker only `SLACK_PUPPET_GROK_RELAY_TOKEN` and `GROK_ROSTER_RELAY_TOKEN` once their scoped server routes are deployed and verified. Provision separate inbox admin, agent, Codex route, wrap and pusher keys, and separate Grok MCP, mode, repair and heartbeat credentials. Keep the xapp token and broad legacy daemon bearers in the legacy tag, and preserve the old Slack manifest and install. Keep box enrollment disabled until the broker and Tailscale scopes are verified.
6. If the connected release fails before a device is created, clear the repository variable first. Restore `linear-slack-sync` from the recorded pre-Beeper source commit and config using that checkout's `vpr -w deploy:slack22linear`. Verify its prior trigger and two new bindings' removal. Redeploy the new Workers' inert profiles with the original migration tags and confirm routes, crons and queue consumers are removed in the account. Keep the bucket and queue resources private.

## Sign in, observe shadow and verify retention

1. Before requesting an email, run the authenticated local configuration check. It verifies the session wrap key, the pinned Matrix origin, the public origin, separate configured secrets and the R2 and Queue bindings without contacting Beeper. Require an empty Worker device status and record the existing Matrix device inventory privately.

   ```bash
   node --input-type=module -e '
   const url = new URL("/admin/setup/preflight", process.env.BEEPER_INBOX_URL);
   const response = await fetch(url, {
     redirect: "error",
     headers: { authorization: "Bearer " + process.env.BEEPER_INBOX_ADMIN_TOKEN },
   });
   if (!response.ok || (await response.json()).ready !== true) process.exit(1);
   '
   vpx _beeper-inbox status
   ```

2. **Leon in person** authorizes the email request and creating a production Matrix device. Enter the code at the hidden prompt. Verify the returned device identity against the inventory. **Leon in person** authorizes cross-signing and enters the recovery key at the separate hidden verification prompt.

   ```sh
   vpx _beeper-inbox login start --email "$BEEPER_LOGIN_EMAIL"
   vpx _beeper-inbox login finish
   vpx _beeper-inbox verify
   vpx _beeper-inbox status
   ```

   If device creation lost its reply, stop at the CLI's `creating` checkpoint. Compare the before/after Beeper device inventories with Leon and retire the exact stray device if confirmed. Archive or remove the owner-only checkpoint only after that reconciliation. A `handover` checkpoint can retry `login finish` for the exact saved device. First read back Worker status and reconcile any identity mismatch or lost keys acknowledgement. The file can contain a session token. Keep it out of transcripts and backups. If abandoning at either stage, revoke only the new device after reconciling its identity. The old daemon stays the sole writer.

3. Use the mode helper below throughout the rehearsal. It reads a fresh generation, checks the response before printing the new generation, and fails closed if a requested fence is ambiguous. Invoke each transition with an explicit failure exit.

   ```bash
   # Checked mode commands
   set -euo pipefail
   inbox() { vpx _beeper-inbox "$@"; }
   mode_generation() {
     node -e '
       const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
       if (!Number.isSafeInteger(s.generation) || s.generation < 0 ||
           (process.argv[1] && s.mode !== process.argv[1]) ||
           (process.argv[1] === "off" &&
             (s.fenced !== true || !Array.isArray(s.ambiguousOperations) || s.ambiguousOperations.length))) {
         process.exit(1);
       }
       console.log(s.generation);
     ' "${1:-}"
   }
   change_mode() {
     local target=$1 current response generation
     shift
     current=$(inbox status | mode_generation) || return
     response=$(inbox mode "$target" --generation "$current" "$@") || return
     generation=$(printf '%s\n' "$response" | mode_generation "$target") || return
     if [ "$generation" -lt "$current" ]; then return 1; fi
     printf '%s\n' "$generation"
   }
   export_go() {
     local bundle=$1 generation=$2
     shift 2
     if [ -n "${CODEX_DBS:-}" ]; then set -- "$@" --codex "$CODEX_DBS"; fi
     if [ -n "${REPAIR_DIR:-}" ]; then set -- "$@" --repair "$REPAIR_DIR"; fi
     inbox migration export-go --source "$GO_HOME" --output "$PRIVATE_RUN/$bundle" --generation "$generation" "$@"
   }
   ```

   ```sh
   SHADOW_GEN=$(change_mode shadow) || exit 1
   inbox pusher on
   inbox sweep
   inbox refresh-directory
   inbox status
   ```

4. Observe seven days of pushed, sweep-only, muted and own traffic while the existing writer runs. Before enabling any consumer, confirm the shadow journal contains readable content from a bridge-managed member and from the owner typing in the native app. Both must have directly delivered bridge keys. Compare the exact Matrix IDs, outer senders, and the owner's `is_me` flag with the old reader. Compare streamed edits and redactions, delayed keys, the nearest gap and p50/p95/p99 latency. Verify that an inaccessible reference leaves a visible coverage warning and healthy rooms advance. Resolve unexplained gaps ahead of the fence. Make an old-side snapshot in shadow with the same export command used below for `final-go`, using `--generation "$SHADOW_GEN"` and the fresh `old-shadow` destination. Go's SQLite export must use a consistent SQLite snapshot with its associated consumer state files.

   ```sh
   export_go old-shadow "$SHADOW_GEN"
   inbox migration export-worker --output "$PRIVATE_RUN/shadow"
   inbox migration audit --source "$PRIVATE_RUN/shadow" --baseline "$PRIVATE_RUN/old-shadow" --device "$WORKER_DEVICE"
   ```

5. Verify the seven-day active journal and private R2 limits, including lifecycle for incomplete multipart uploads. Migration reads pin a complete Worker snapshot for up to one hour. Staging expires after 24 hours from its first manifest. Successful promotion drops translated staging payloads and keeps replay receipts. An unresolved Grok import can retain its source payload until its staging deadline, and the hold survives expiry. Reconcile from the original private export. Verify expiry and logical deletion for incomplete exports and staging in both running and off states. Keep retention cron active while a signed-in object still holds data. Before removing that cron, verify the authorized purge or expiry of all copies. Physical deletion from Cloudflare recovery history follows its separate recovery window and access controls. Audit recovery grants, data residency and log exports with the account owners.
6. Keep deliberate operator copies encrypted, with access limited to the named cutover operators. Record who produced each copy, its purpose and deletion deadline. Remove routine shadow exports after comparison and keep the final cutover and reconciliation bundles only through Leon's approved rollback window. Verify removal of staging copies, backups and credentials at the end of that window.

## Transfer the writer

1. **Leon in person** authorizes installing the fence-aware daemon and transferring writer ownership. From the reviewed clean commit, the coordinator builds the Linux/amd64 release and records its SHA-256 and source revision.

   ```sh
   vpr -w build:beeperd
   shasum -a 256 dist/beeperd.tgz
   git rev-parse HEAD
   ```

   Securely transfer the archive to the approved old host. Set `BEEPERD_RELEASE` to its absolute path and `BEEPERD_RELEASE_SHA256` to the recorded digest. Inventory every output producer and supervisor, including both MCP watchdogs, Paperclip and Hermes gateways, Socket Mode, and direct CLI callers. Quiesce them and settle known in-flight effects. Keep the Worker in shadow. On the old host set `OLD_SOCKET` to the old daemon's resolved socket. With its existing binary stop it and confirm the process is gone before installing. Preserve the same `GO_HOME`, session, crypto database and pickle key. The release installer retains the previous binary as `bin/beeperd.prev`.

   ```sh
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" stop
   test ! -S "$OLD_SOCKET" || exit 1
   printf '%s  %s\n' "$BEEPERD_RELEASE_SHA256" "$BEEPERD_RELEASE" | sha256sum -c - || exit 1
   mkdir -p "$GO_HOME/releases"
   OLD_INSTALL=$(mktemp -d "$GO_HOME/releases/fenced.XXXXXXXX")
   tar -xzf "$BEEPERD_RELEASE" -C "$OLD_INSTALL"
   BEEPERD_HOME="$GO_HOME" sh "$OLD_INSTALL/beeperd/install.sh"
   BEEPERD_BIN="$GO_HOME/bin/beeperd"
   "$BEEPERD_BIN" version
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence engage
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" start
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" status
   ```

   Compare `writer_fence.id`, `deviceId`, `userId` and `fencedAt` from engage and status. Verify the host clock is synchronized and confirm the recovered inbox is receiving. Update each watchdog to use this exact binary and home. Exercise its restart path and check that the fence survives, the extensions stay disabled, and the approved old-device text, file, reaction and account-data probes refuse before any PUT. The old export must contain this exact fence record. A stopped daemon or a handwritten timestamp cannot authorize Worker live mode.

2. Keep the Worker in shadow until the final receive round commits. Check `receiveRounds.sync` and `receiveRounds.directory` in authenticated status. The importer accepts an uncommitted capture only when it can discard it without losing completed work. A partially applied round, pending event verification or unresolved gap requires continued shadow. Keep the old fence, resume shadow, wait for the work to finish and fence the Worker again. Capture its new generation before restaging.
3. Run the following after confirming the old fence. Export on the old host or against its securely copied data. Set `CODEX_DBS` to the comma-separated old Codex DB paths and `REPAIR_DIR` to the old Grok repair directory when those inputs exist. Transfer the entire owner-only bundle to the operator's `$PRIVATE_RUN/final-go`. Run audit, staging and promotion only after reviewing unknown Matrix and Slack receipts, comparing the old journal tail and confirming each consumer's import preflight.

   ```bash
   IMPORT_GEN=$(change_mode off) || exit 1
   export_go final-go "$IMPORT_GEN"
   inbox migration audit --source "$PRIVATE_RUN/final-go" --baseline "$PRIVATE_RUN/shadow" --device "$WORKER_DEVICE"
   inbox migration stage --source "$PRIVATE_RUN/final-go"
   inbox migration promote --source "$PRIVATE_RUN/final-go" --generation "$IMPORT_GEN"
   inbox status
   ```

   Compare the generation, exact journal head, `writerTransfer.fence`, and `migrationProgress.sinks` to the expected dataset. After an ambiguous response, keep both writers fenced and retry the identical bundle within its staging lifetime. If the import remains active after a deterministic rejection, obtain `PARTIAL_DATASET` and `IMPORT_GEN` from status and run the command below. Abort restores the owned feed, Codex and Grok state and leaves the pre-promotion account journal intact. After a completed promotion, use the reverse export and rollback procedure.

   ```sh
   inbox migration abort --dataset "$PARTIAL_DATASET" --generation "$IMPORT_GEN"
   inbox status
   ```

4. **Leon in person** authorizes switching the Grok app from Socket Mode to HTTPS interactivity. Keep the previous manifest. Verify Paperclip's effective saved `beeperRemoteMcp` and env file, then restart its gateway with the remote tool settings. Verify Hermes's gateway environment and the inherited environment of both existing MCP server processes. Keep their server names and set the `inbox` and `grok` commands to the installed `remote_stdio.py` adapter. Confirm that the new remote URLs, scoped credentials and tool catalogs resolve without starting either old watchdog.
5. **Leon in person** authorizes the first live send and Slack card answer. Verify the promoted generation before opening any output. Enable one approved consumer at a time. Verify the exact Matrix ID and bridge verdict, delivery to a second authorized device, and each matching external receipt. Once both Slack receiver protections and the intended live consumer have been verified, provision `SLACK_RELAY_TEAM_ID` on `linear-slack-sync` and deploy that setting. Confirm signed events produce only the expected new jobs and that legacy Linear processing and Slack ACKs are healthy. Clear the ingress setting and redeploy to reverse that activation. Check the three Linear account-data scopes and a full daily refresh before expanding other consumers.

   ```sh
   LIVE_GEN=$(change_mode live --yes --enable whatsapp2slack) || exit 1
   inbox status
   ```

   Supply `BEEPER_INBOX_BRIDGE_ROOMS` as a JSON map from approved room IDs to the normalized `network`, joined `bridge` user, trusted state `sender`, `stateKey` and `type`. Confirm these values independently. Supply `BEEPER_FEED_SLACK_TEAM` and a destination map in `BEEPER_FEED_SLACK_DESTINATIONS_JSON` with the exact `channel` ID and `private` flag for each enabled feed. The authenticated inbox `POST /admin/feed/deliveries` uses the private feed binding. Use `{"feed":"whatsapp2slack","action":"inspect"}` or `{"feed":"whatsapp2slack","action":"resolve","eventId":"$…","ts":"…"}` while fenced. Use a null timestamp only after confirming no post and draining in-flight effects. Configure the matching marker-only bearer on Slack Puppet and the relay. Keep any ambiguous Slack card answer parked. Pin the reviewed box broker artifact and confirm that the parent room supports verified encryption before enabling its enrollment path.

   For Grok, verify the scoped roster exposes provider action versions and exact card reads before opening approvals. If enabling exact browser assignment approval, provision `SLACK22GROKBOT_BROWSER_APPROVALS` with the approved assignment hashes before enabling Grok. Existing-task follow-ups use the already verified Slack task route.

   Use the Grok admin bearer with `GET /admin/effects` to inspect unresolved posts, interactions, mirrors, retirements and overdue launches. After fencing both the account and relay and draining in-flight work, use `POST /admin/effects` with the relay's `expectedGeneration` and the exact inspected identity. For a `mirror`, include `id`, `proof` and the verified receipt `ts`, or `null` after proving absence. For an `approval-post`, use the card key as `id` and include `revision`, `startedAt` and the verified `ts` or `null`. For an `approval-answer`, include the card key as `id`, `revision`, `interaction` and the confirmed `applied` verdict. For `retire` or `launch`, include `id` and `proof`. Release a retirement only after proving the previous delete ended without effect. Release an overdue launch only after confirming the parent will no longer delegate the old receipt. The relay also checks that the exact named task is absent from the current roster.

## Roll back and retire

1. **Leon in person** authorizes rollback and any Slack app or credential change. Ahead of device handover, reconcile the login checkpoint and device inventory. During shadow, use the fence below and remove the Worker pusher. Verify its exact device and pusher absence before revoking only the new device. The legacy writer can continue if its output approvals and app are unchanged. After the old fence, follow the full writer rollback before restarting any old process.
2. Disable Slack relay ingress and clear `SLACK_RELAY_TEAM_ID` on its deploy. Stop the Grok box heartbeat and revoke the separate broker, enrollment and heartbeat credentials when closing that path. Revoke the Worker transfer using the explicit rollback fence, including when promotion finished but live mode never started. Repeat the checked off transition with a fresh generation after a lost response. If an effect remains ambiguous, keep the Worker off, drain it and repeat the checked transition after exact readback.

   ```bash
   # Checked rollback fence
   ALL_CONSUMERS=discord2slack,instagram2slack,linkedin2slack,reddit2slack,wechat2slack,whatsapp2slack,x2slack,slack22chatgpt,slack22grokbot,linear-issue-metadata
   OFF_GEN=$(change_mode off --rollback-fence --disable "$ALL_CONSUMERS") || exit 1
   inbox drain-account
   inbox pusher off | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.enabled !== false) process.exit(1);
   '
   inbox status
   ```

   Require `fenced: true`, an empty ambiguity list, positive downstream drain/receipt checks and no Worker pusher on the intended Matrix device. Check pending Matrix sends, Linear account-data writes, feed marker receipts, Codex replies, Grok route effects, approvals, and repair actions. An already dispatched request may settle after changing mode. Keep any unresolved consumer paused. If the Matrix token was revoked and pusher removal cannot authenticate, use Leon's verified-device inventory and authorized provider-side removal, and confirm it before restarting the old writer.

   While off and idle, `inbox drain-account` retires local send attempts with no first event PUT and reconciles account-data. For a dispatched send, use `inbox drain-account --txn "$TXN" --event "$MATRIX_EVENT_ID"` to verify the exact event. Omit `--event` to search the latest room page. Check that the transaction disappears from `effects.sends`. Unmatched or inaccessible receipts stay parked.

3. If promotion has begun, compare the last completed per-consumer receipts and the fenced pre-promotion state. Quiesce every daemon relauncher and stop the receive-only Go daemon **before** exporting the final reverse baseline or releasing its fence. Set `GO_FENCE_ID` to the exact fence recorded during engagement. Preserve the stopped home's matching inbox and crypto cursor checkpoint, and keep its daemon and relaunchers stopped until the reconciled restore is installed. If the Worker never went live, run only the stop and fence checks below. For a reverse export, pass the same Codex and repair paths as for `final-go`.

   ```bash
   # Stopped Go rollback checkpoint
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" stop | node -e '
     const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (result.stopped !== true) process.exit(1);
   ' || exit 1
   test ! -S "$OLD_SOCKET" || exit 1
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence checkpoint | node -e '
     const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (!process.argv[1] || result.writer_fence?.id !== process.argv[1]) process.exit(1);
   ' "${GO_FENCE_ID:?}" || exit 1
   export_go reverse-baseline "$OFF_GEN"
   ```

   Export the Worker snapshot, preview rollback and materialize a fresh private Go-compatible directory.

   ```sh
   inbox migration export-worker --output "$PRIVATE_RUN/reverse"
   inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore" --dry-run
   inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore"
   ```

4. With the old daemon and both clients still quiesced, take a coherent private backup, compare exact paths and install the reconciled inbox and consumer files. Preserve the old session, crypto and key files from the same stopped checkpoint as the reverse baseline. Restore the original Slack manifest and Socket Mode as authorized. If the old Grok environment needs regeneration, run the command below on the approved setup host and securely install the resulting owner-only file in the old Grok state directory.

   ```sh
   umask 077
   vpx _env-file slack22grokbot-legacy > "$PRIVATE_RUN/slack22grokbot.env"
   ```

5. Set Paperclip's effective saved `beeperRemoteMcp` to false and clear the remote setting in its env files. Set `BEEPER_REMOTE_MCP=0` in both agent gateways and verify Hermes's two subprocesses inherit it. Require the Worker off with its transfer revoked, empty `effects.downstream`, and resolved receipts before releasing the old fence. With the old daemon and clients still quiesced, release its fence using the same installed binary and home.

   ```sh
   test ! -S "$OLD_SOCKET" || exit 1
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence release
   test ! -e "$GO_HOME/state/writer-fence.json" || exit 1
   BEEPERD_HOME="$GO_HOME" BEEPERD_SERVICES=none "$BEEPERD_BIN" start
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" status
   ```

   Re-enable just the reconciled old outputs and confirm a single writer with exact provider receipts. **Leon in person** authorizes retiring either device when the agreed rollback period has ended. Confirm the surviving device, cleanup of private exports, and expiry or removal of Worker copies and retired credentials.
