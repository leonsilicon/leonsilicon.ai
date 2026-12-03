# Beeper serverless cutover and rollback

Run from the repository root in Bash 4+ with Node 24+, Vite+, and this checkout's dependencies. Use the same tools and revision on the old host, or run the exporter against a coherent offline snapshot copied from that host. Keep the device, Slack app and producer inventory in an approved private directory. Set `PRIVATE_RUN` to a new directory outside the checkout on an encrypted volume. Use `umask 077`, mode 0700 on directories and 0600 on files. Set `GO_HOME` to the old daemon's existing data directory, `BEEPERD_BIN` to its installed binary, and record `WORKER_USER`, `WORKER_DEVICE` and `OLD_DEVICE` from authenticated device inventories. Export `BEEPER_INBOX_URL` and its scoped admin bearer privately.

## Offline rehearsal

```sh
vp install
vp check
node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts --help
vp test
vpr -w test:beeperd
vpr -w vet:beeperd
node --test apps/beeper-inbox/__tests__/review-safety.mjs apps/beeper-inbox/__tests__/assembly.test.ts apps/beeper-inbox/__tests__/legacy-workers.test.ts
node --test packages/ai/leonsilicon/services/beeper-migration/__tests__/*.test.ts
node --test --test-name-pattern='profiles real account directory' packages/ai/leonsilicon/services/beeper-account/__tests__/workerd.test.ts
node --test apps/beeper-to-slack/__tests__/workerd.test.ts apps/slack22grokbot/__tests__/workerd.test.ts
```

The fixtures use local Wrangler, fake Matrix, Slack, Grok and Linear, and temporary SQLite, Queue and R2 stores. Rehearse the clean-account bootstrap graph, signed events, deadlines, promotion and reverse comparison before the release. Check [the plan's live-only list](SERVERLESS.md#live-only-observations-ordered-by-risk) for operations requiring authorization and account-side readback.

## Bootstrap before connecting any Workers

1. Verify the exact account and zone, intended Custom Domains, script names and owners. Record last working deployment IDs, source revisions, routes and triggers for `linear-slack-sync`, `slack-as-leon` and `grok-bot-roster`. Separately verify the **GitHub production** `CLOUDFLARE_API_TOKEN` has account Queues Edit, including read and write, and can look up both queues and register each Worker consumer. The operator's provisioning token has its own grants for R2 and Queues. Keep the GitHub repository variables `BEEPER_CONNECTED_RELEASE` and `BEEPER_SLACK_INGRESS_RELEASE` absent. The planner holds the three new scripts and `slack22linear` on ordinary pushes and recovery dispatches.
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

4. On a separate authorized release, verify all three inert versions are active. Publish the reviewed scoped HTTP endpoints on the existing `slack-as-leon` and `grok-bot-roster` scripts before enabling their new credentials. Verify the narrow RPC and HTTP capabilities, exact secret filters, bucket and queues, domains and trigger ownership. Set `BEEPER_CONNECTED_RELEASE=enabled` in the GitHub repository variables and dispatch Deploy on `main` with `beeper-inbox,beeper-to-slack,slack22grokbot`. This explicit dispatch also picks up changes that were held during successful CI runs. All required peer script names and entrypoints now exist before any connected upload. Inspect the three version IDs and confirm the existing Slack/Linear version still serves normal traffic. Keep `BEEPER_SLACK_INGRESS_RELEASE` absent through shadow so ordinary pushes and manual releases keep the current receiver deployed. Use the repository deployment tasks for ongoing vars and secrets. The tasks use Varlock's `--secrets-file` upload.
5. Leave `SLACK_RELAY_TEAM_ID` in `/linear-slack-sync` unset through bootstrap and shadow. It enables Beeper callbacks on the existing Slack Events receiver. The inbox and Slack Puppet use `BEEPER_SLACK_TEAM_ID` for Codex reads independently of Grok. Provision the inbox admin, wrap and pusher credentials for device setup. The connected release also resolves the existing read-only `LINEAR_ISSUE_METADATA_TOKEN` for the inbox and Grok Workers when it is present in Infisical. The Linear publisher and Grok relay keep that credential idle until their respective consumers are enabled. Defer the agent bearer and all externally usable Slack, Decisions, Grok and box output credentials until their specific trial is authorized. Use separate credentials per capability. The Grok Worker uses `SLACK22GROKBOT_WORKER_BOT_TOKEN` for approvals. The xapp token, legacy Slack bot token and broad daemon bearers stay in the legacy filter. Preserve the old Slack manifest and install.
6. If connected release fails before a device is created, clear `BEEPER_CONNECTED_RELEASE` first. In Actions cancel any queued or running Deploy jobs for the three new Workers, including reusable Deploy jobs under CI. Wait for them to become terminal and verify no upload is in progress. Until restoration is complete, suspend releases that could redeploy the supporting Workers. Restore `slack-as-leon` and `grok-bot-roster` if they changed during the release, using their recorded source/config and the matching deployment tasks. Read back their approved versions, secret filters and prior attachments. Verify the recorded `linear-slack-sync` version is still active. Redeploy the three inert profiles from step 3. They publish empty cron lists and preserve the registered migration tags. In Workers & Pages → Settings → Domains & Routes, explicitly detach `beeper-inbox.leonsilicon.ai` and `slack22grokbot.leonsilicon.ai` if either is still attached to its new script. In Queues, read the current consumer of each queue and run the corresponding command only if that exact consumer exists.

   ```bash
   "$wrangler" queues consumer remove beeper-journal-wake beeper-inbox
   "$wrangler" queues consumer remove beeper-journal-wake-dlq beeper-inbox
   ```

   Read back both queues, both domains, all three schedules, and Workers.dev and preview settings before lifting the release hold. Keep bucket and queues private. If a device holds data, use the fenced shadow retirement procedure first and keep the inbox retention cron until that procedure is verified.

## Sign in, observe shadow and verify retention

1. Before requesting an email, record the approved 30-day SQLite point-in-time recovery window, the principals allowed to restore, and the expiry check in the private release record. Leon's decision is recorded in the [plan](SERVERLESS.md#leons-decisions-on-2026-12-02-and-2026-12-03). Run the credential-free CLI help and the authenticated local configuration check. Require an empty Worker device status and record the existing Matrix device inventory privately. The check does not contact Beeper.

   ```bash
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts --help
   node --input-type=module -e '
   const url = new URL("/admin/setup/preflight", process.env.BEEPER_INBOX_URL);
   const response = await fetch(url, {
     redirect: "error",
     headers: { authorization: "Bearer " + process.env.BEEPER_INBOX_ADMIN_TOKEN },
   });
   if (!response.ok || (await response.json()).ready !== true) process.exit(1);
   '
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts status
   ```

2. **Leon in person** authorizes the email request and creating a production Matrix device. Enter the code at the hidden prompt. Verify the returned device identity against the inventory. **Leon in person** authorizes cross-signing and enters the recovery key at the separate hidden verification prompt.

   ```sh
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts login start --email "$BEEPER_LOGIN_EMAIL"
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts login finish
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts verify
   node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts status
   ```

   If device creation lost its reply, stop at the CLI's `creating` checkpoint. Compare the before/after Beeper device inventories with Leon and retire the exact stray device if confirmed. Archive or remove the owner-only checkpoint only after that reconciliation. A `handover` checkpoint can retry `login finish` for the exact saved device. First read back Worker status and reconcile any identity mismatch or lost keys acknowledgement. The file can contain a session token. Keep it out of transcripts and backups. If abandoning at either stage, revoke only the new device after reconciling its identity. The old daemon stays the sole writer.

3. Use the mode helper below throughout the rehearsal. It reads a fresh generation, checks the response before printing the new generation, and fails closed if a requested fence is ambiguous. Invoke each transition with an explicit failure exit.

   ```bash
   # Checked mode commands
   set -euo pipefail
   inbox() { node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts "$@"; }
   admin() {
     node --input-type=module -e '
       const [path, body] = process.argv.slice(1);
       const response = await fetch(new URL(path, process.env.BEEPER_INBOX_URL), {
         redirect: "error", method: body ? "POST" : "GET",
         headers: { authorization: "Bearer " + process.env.BEEPER_INBOX_ADMIN_TOKEN,
                    "content-type": "application/json" }, body,
       });
       if (!response.ok) process.exit(1);
       console.log(JSON.stringify(await response.json()));
     ' "$@"
   }
   mode_generation() {
     node -e '
       const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
       if (!Number.isSafeInteger(s.generation) || s.generation < 0 ||
           (process.argv[1] && s.mode !== process.argv[1]) ||
           (process.argv[1] === "off" && s.fenced !== true) ||
           (["off", "live"].includes(process.argv[1]) &&
             (!Array.isArray(s.ambiguousOperations) || s.ambiguousOperations.length))) {
         process.exit(1);
       }
       console.log(s.generation);
     ' "${1:-}"
   }
   stop_checked() {
     BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" stop | node -e '
       const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
       if (result.stopped !== true) process.exit(1);
     ' && test ! -S "$OLD_SOCKET"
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

4. Observe seven days of pushed, sweep-only, muted and own traffic while the existing writer runs. Before enabling any consumer, confirm the shadow journal contains readable content from a bridge-managed member and from the owner typing in the native app. Both must have directly delivered bridge keys. Compare the exact Matrix IDs, outer senders, and the owner's `is_me` flag with the old reader. Compare streamed edits and redactions, delayed keys, the nearest gap and p50/p95/p99 latency. Verify that an inaccessible reference leaves a visible coverage warning and healthy rooms advance. A repeated verification failure parks after five attempts. Once the source is available, use the authenticated `admin /admin/coverage/retry-event "$RETRY_EVENT"` command with JSON containing the held `roomId` and `eventId`. Verify the exact hold clears in status after readback. Resolve unexplained gaps ahead of the fence. Make an old-side snapshot in shadow with the same export command used below for `final-go`, using `--generation "$SHADOW_GEN"` and the fresh `old-shadow` destination. Go's SQLite export must use a consistent SQLite snapshot with its associated consumer state files.

   ```sh
   export_go old-shadow "$SHADOW_GEN"
   inbox migration export-worker --output "$PRIVATE_RUN/shadow"
   inbox migration audit --source "$PRIVATE_RUN/shadow" --baseline "$PRIVATE_RUN/old-shadow" --device "$WORKER_DEVICE"
   ```

5. Verify the [active-store retention boundaries](SERVERLESS.md#active-store-retention) for the journal, room sessions, staged data and private R2, including incomplete multipart lifecycle. Inspect both running and off mode. An aged session with no remaining in-window dependency must expire even when it has no usable backup. Verify a recent event on a still-needed session can decrypt and the shared backup remains unchanged during shadow. Keep retention cron active while the object holds data. The application deletes expired R2 objects in bounded pages, and lifecycle provides a separate cleanup path. Verify the separately approved recovery window, restore access, data residency and downstream log access and redaction with the account owners.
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
   stop_checked || exit 1
   sha256sum "$BEEPERD_BIN" > "$PRIVATE_RUN/preinstall-beeperd.sha256"
   printf '%s  %s\n' "$BEEPERD_RELEASE_SHA256" "$BEEPERD_RELEASE" | sha256sum -c - || exit 1
   mkdir -p "$GO_HOME/releases"
   OLD_INSTALL=$(mktemp -d "$GO_HOME/releases/fenced.XXXXXXXX")
   tar -xzf "$BEEPERD_RELEASE" -C "$OLD_INSTALL"
   BEEPERD_HOME="$GO_HOME" sh "$OLD_INSTALL/beeperd/install.sh"
   BEEPERD_BIN="$GO_HOME/bin/beeperd"
   "$BEEPERD_BIN" version
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence engage > "$PRIVATE_RUN/old-writer-fence.json"
   GO_FENCE_ID=$(node -e '
     const fence = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).writer_fence;
     if (!fence?.id || fence.deviceId !== process.argv[2]) process.exit(1);
     console.log(fence.id);
   ' "$PRIVATE_RUN/old-writer-fence.json" "$OLD_DEVICE") || exit 1
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" start
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" status
   ```

   Compare `writer_fence.id`, `deviceId`, `userId` and `fencedAt` from engage and status. Verify the host clock is synchronized and confirm the recovered inbox is receiving. Update each watchdog to use this exact binary and home. Exercise its restart path and check that the fence survives, the extensions stay disabled, and the approved old-device text, file, reaction and account-data probes refuse before any PUT. The old export must contain this exact fence record. A stopped daemon or a handwritten timestamp cannot authorize Worker live mode.

   If installation fails before a fence exists, keep the Worker in shadow and all old producers quiesced. Use `stop_checked` again if either binary has started. Compare `bin/beeperd.prev` with the preinstall digest and restore it through a sibling temporary file and rename. If a fence already exists, retain the fence-aware binary until the rollback procedure releases the fence. Confirm the restored binary and the exact old home before restarting an old producer.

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

4. Keep both gateways quiesced and `BEEPER_INBOX_AGENT_WRITES` unset for the first feed trial. Keep the Grok app and its Socket Mode manifest until the separate Grok release. Install only the chosen feed's bot and Decisions credentials under its entry in `BEEPER_FEED_OVERRIDES_JSON` in `/beeper-to-slack`. Restrict the credentials to the intended Slack destination and Decisions project. Supply the exact scoped Slack marker capability if needed. Verify that neither legacy daemon watchdog can start an output producer before enabling the feed.
5. **Leon in person** authorizes the first live feed. Verify the promoted generation before opening output. Confirm receipt readback and delivery at the approved destination. If an acknowledgement is lost and the fresh status matches the selected live feed and expected generation, reconcile the exact receipts before proceeding. Read authenticated `/admin/status` for `firstLiveActivation`. If it is present, use the dedicated recovery fence shown below. It retains only the pending first-activation admission. Retry the feed with the recovered generation after the fence and all exact receipt checks pass. For a full rollback, use the ordinary off transition to revoke the retained admission.

   ```sh
   LIVE_GEN=$(change_mode live --yes --enable whatsapp2slack) || exit 1
   admin /admin/status | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.mode !== "live" || s.generation !== Number(process.argv[1]) || s.firstLiveActivation ||
         s.consumers?.whatsapp2slack?.enabled !== true || s.effects?.downstream?.length !== 0) {
       process.exit(1);
     }
   ' "$LIVE_GEN"
   ```

   ```bash
   FAILED_GEN=$(inbox status | mode_generation) || exit 1
   RECOVERED_GEN=$(admin /admin/mode/recover-first-live "{\"expectedGeneration\":$FAILED_GEN}" | mode_generation off) || exit 1
   ```

   Supply `BEEPER_INBOX_BRIDGE_ROOMS` as a JSON map from approved room IDs to the normalized `network`, joined `bridge` user, trusted state `sender`, `stateKey` and `type`. Confirm these values independently. Supply `BEEPER_FEED_SLACK_TEAM` and a destination map in `BEEPER_FEED_SLACK_DESTINATIONS_JSON` with the exact `channel` ID and `private` flag for each enabled feed. The authenticated inbox `POST /admin/feed/deliveries` uses the private feed binding. Use `{"feed":"whatsapp2slack","action":"inspect"}` or `{"feed":"whatsapp2slack","action":"resolve","eventId":"$…","ts":"…"}` while fenced. Use a null timestamp only after confirming no post and draining in-flight effects. Configure the matching marker-only bearer on Slack Puppet and the relay. Keep any ambiguous Slack card answer parked. Pin the reviewed box broker artifact and confirm that the parent room supports verified encryption before enabling its enrollment path.

6. **Leon in person** authorizes ordinary agent writes and the first real send separately. Set `BEEPER_INBOX_AGENT_WRITES=1` and add the agent bearer in an authorized deployment. Configure Paperclip's effective saved `beeperRemoteMcp` and its env file. Verify both inherited Hermes subprocess environments. Keep their `inbox` and `grok` names with the installed `remote_stdio.py` adapter. After the first send, check the exact Matrix ID, bridge verdict and second-device delivery.
7. **Leon in person** authorizes switching the Grok app from Socket Mode to HTTPS interactivity and the first card answer. Provision the separately revocable Worker bot token for the intended app and verify its signing key, team, app and owner. Configure the dedicated relay, roster and receipt credentials, `SLACK_PUPPET_RELAY_TEAM`, exact `SLACK_PUPPET_GROK_THREAD_PINS`, approved Grok bridge room pins and the independent account limit in `BEEPER_GROK_RESERVATIONS_PER_HOUR`. Pin additional routes independently before authorizing their use. Keep box enrollment disabled until its broker and Tailscale scopes are verified. After validating the receiver and intended consumer, set `SLACK_RELAY_TEAM_ID` in the release environment. Set `BEEPER_SLACK_INGRESS_RELEASE=enabled` and dispatch Deploy on `main` for `slack22linear`. This upload activates the relay at the same time as the connected receiver code. Confirm signed events, legacy Linear processing and Slack ACKs. Set `SLACK_RELAY_ALLOW_RETIREMENT=true` only when the authoritative Grok retirement read is authorized. Verify the three Linear account-data scopes and a full daily refresh before expanding.

   For Grok, verify the scoped roster exposes provider action versions and exact card reads before opening approvals. If enabling exact browser assignment approval, provision `SLACK22GROKBOT_BROWSER_APPROVALS` with the approved assignment hashes before enabling Grok. Existing-task follow-ups use the already verified Slack task route.

   For Linear, inspect `GET /admin/linear/effects` with the inbox admin bearer. After fencing and draining both writers and confirming the exact digest is absent, post its `type`, optional `roomId`, `signature` and current `expectedGeneration` to the same path. Inspect the result and the next status. An imported reservation with no phase is treated as ambiguous.

   Use the Grok admin bearer with `GET /admin/effects` to inspect unresolved posts, interactions, mirrors, retirements and overdue launches. After fencing both the account and relay and draining in-flight work, use `POST /admin/effects` with the relay's `expectedGeneration` and the exact inspected identity. For a `mirror`, include `id`, `proof` and the verified receipt `ts`, or `null` after proving absence. For an `approval-post`, use the card key as `id` and include `revision`, `startedAt` and the verified `ts` or `null`. For an `approval-answer`, include the card key as `id`, `revision`, `interaction` and the confirmed `applied` verdict. For `retire` or `launch`, include `id` and `proof`. Release a retirement only after proving the previous delete ended without effect. Release an overdue launch only after confirming the parent will no longer delegate the old receipt. The relay also checks that the exact named task is absent from the current roster.

## Abort a shadow-only attempt

Use this procedure when the Go writer was never fenced and the Worker never started an import, promotion or output trial. Keep the Go daemon, its Grok box broker and supervisor, the live Slack receiver and all production producers running. Keep their credentials, app settings and deployments in place.

1. Reconcile any login checkpoint and record the exact new device ID, its push app ID and its current or previous configured push key privately. If the Worker is empty because handover never reached it, verify the new device's inventory and any pushers before revoking that device. Otherwise, use the checked helpers from shadow setup to fence and drain the Worker. Verify the drain is empty before removing its pusher.

   ```bash
   # Checked shadow-only fence and drain
   OFF_GEN=$(change_mode off) || exit 1
   inbox drain-account | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.inFlight !== 0 || ["sends", "accountData", "downstream"].some(
       key => !Array.isArray(s[key]) || s[key].length)) process.exit(1);
   ' || exit 1
   ```

   With a usable shadow token, require the following command to list, remove and read back only the configured app ID and its current or previous key.

   ```bash
   # Checked shadow pusher removal
   inbox pusher off | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.enabled !== false) process.exit(1);
   ' || exit 1
   ```

   If the shadow token was already revoked, use this branch instead. Confirm the exact shadow device's revocation and the absence of its pusher using Leon's surviving session. Verify that the old device and its pushers are still present. The command below clears local callbacks and allows a failed provider lookup on the revoked token. Require the inactive flag and the confirmed provider inventory before continuing to retirement.

   ```bash
   # Check inactive callbacks after verified provider revocation
   if ! inbox pusher off; then
     printf '%s\n' 'Checking the inactive Worker flag against the verified provider inventory.' >&2
   fi
   inbox status | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.mode !== "off" || s.pusherEnabled !== false ||
         s.device?.identity?.deviceId !== process.argv[1] ||
         s.device?.identity?.userId !== process.argv[2]) process.exit(1);
   ' "${WORKER_DEVICE:?}" "${WORKER_USER:?}" || exit 1
   ```

2. **Leon in person** revokes the exact shadow device if it is still registered and verifies its absence and the old device's continued presence. After reading back the provider state, retire the exact Worker account. The endpoint closes the crypto machine and clears the active object. It refuses a promoted account.

   ```bash
   RETIRE_BODY=$(node -e 'console.log(JSON.stringify({userId:process.argv[1], deviceId:process.argv[2], confirmedProviderRetired:true}))' "${WORKER_USER:?}" "${WORKER_DEVICE:?}") || exit 1
   admin /admin/device/retire "$RETIRE_BODY" | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.state !== "empty") process.exit(1);
   ' || exit 1
   inbox status | node -e '
     const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (s.device?.state !== "empty" || s.pusherEnabled !== false || s.mode !== "off") process.exit(1);
   ' || exit 1
   ```

3. Verify empty device status again after the object reopens. Apply the approved handling for any operator exports and recovery copies. The shadow-only procedure ends here.

## Roll back and retire

Use this procedure after the old writer was fenced, an import started or an output was switched. For a shadow-only attempt, follow [Abort a shadow-only attempt](#abort-a-shadow-only-attempt).

1. **Leon in person** authorizes rollback and Slack app or credential changes. Reconcile the login checkpoint and device inventory. Read authenticated `/admin/status` and select the checkpoint before running the off transition.

   - **Old fence, no promotion started.** Use the checked off transition, reconcile receipts and remove the Worker pusher. Continue with the original Go databases and release the old fence in step 5. No Worker materialization is needed.
   - **Partial import.** Keep both writers fenced. Read `migrationProgress` and use `inbox migration abort --dataset "$PARTIAL_DATASET" --generation "$IMPORT_GEN"` with the exact active dataset and generation. Require `restored: true` and verify inactive status before the checked off transition. Continue with the original Go databases after confirming the consumer abort receipts.
   - **Completed promotion, no live send.** Use the ordinary checked off transition to revoke the imported writer admission, then run the reverse export and compare it to the final Go bundle. Preserve post-fence receives using the materialized image when the audit includes any applicable changes.
   - **Live or uncertain activation.** Keep both writers fenced until the checked off transition, exact provider receipt checks and reverse export finish. Reconcile every uncertain effect or retain its quarantine before starting old outputs.

2. If Slack relay ingress was activated, clear `SLACK_RELAY_TEAM_ID` and `SLACK_RELAY_ALLOW_RETIREMENT` and deploy the receiver with the relay off. If the Worker box rollout was activated, stop its broker and restart supervisor before revoking the scoped broker, enrollment and heartbeat credentials. Confirm the Worker broker remains stopped and that traffic shows no heartbeat for at least two normal heartbeat intervals. If that broker is unreachable, revoke its scoped access and keep the box rollout unresolved until shutdown is confirmed. Fence the Worker using an explicit consumer disable list. Repeat the same checked off transition with a fresh generation after a lost response, and include every previously enabled consumer again. If the command reports an ambiguous account-data write, leave the Worker off, use `inbox drain-account` and check exact readback before retrying the fence.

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

   Require `fenced: true`, an empty ambiguity list, positive downstream drain/receipt checks and no Worker pusher on the intended Matrix device. Check pending Matrix sends, Linear account-data writes, feed marker receipts, Codex replies, Grok route effects, approvals, and repair actions. An already dispatched request may settle after changing mode. Keep unresolved consumers paused. If a Grok Matrix operation payload expired, inspect its exact room, key and digest through `GET /admin/effects`. Reconcile the corresponding inbox transaction first. Then post `kind: "matrix"`, the inspected `id` and `proof`, the relay's `expectedGeneration`, and the verified `eventId` or `null` after proving absence. For an expired Codex reply, reconcile the Matrix ledger, then post the exact `team`, `channel`, `root`, `ts` and inbox `expectedGeneration` to `/admin/codex/resolve-expired`. These operations settle holds without replaying expired text. If the Matrix token was revoked, confirm provider-side pusher removal through Leon's verified device.

   While off and idle, `inbox drain-account` retires local send attempts with no first event PUT and reconciles account-data. For a dispatched send, use `inbox drain-account --txn "$TXN" --event "$MATRIX_EVENT_ID"` to verify the exact event. Omit `--event` to search the latest room page. Check that the transaction disappears from `effects.sends`. Unmatched or inaccessible receipts stay parked.

3. After completed promotion, export both sides while old outputs remain fenced. Take the Go export after stopping its receive-only daemon with `stop_checked`, or against a coherent stopped copy. Pass the same explicit Codex and repair paths as for `final-go`. If the old host differs from the operator host, transfer the complete `reverse-baseline` directory to the operator's `$PRIVATE_RUN`, compare checksums for every file before materializing, and transfer the complete audited `restore` directory back before installing. Keep the old daemon and producer processes quiesced from the final Go snapshot through installation. Run rollback preview before materializing a fresh private Go-compatible directory.

   ```bash
   # Stopped Go rollback checkpoint
   stop_checked || exit 1
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence checkpoint | node -e '
     const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (!process.argv[1] || result.writer_fence?.id !== process.argv[1]) process.exit(1);
   ' "${GO_FENCE_ID:?}" || exit 1
   ( flock -n 9 && export_go reverse-baseline "$OFF_GEN" ) 9>> "$GO_HOME/state/owner.lock"
   ```

   After verifying the transferred reverse baseline, continue on the operator host.

   ```sh
   inbox migration export-worker --output "$PRIVATE_RUN/reverse"
   inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore" --dry-run
   inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore"
   ```

4. Install the audited image on the old host with the old daemon and both gateways quiesced. Set `ROLLBACK_CODEX_DB` to the actual absolute database path of the one approved Codex owner. Include all old paths in `CODEX_DBS`, including paths of retired producers. The merged Codex image is installed once. The other producer databases and their sidecars go into the private backup and those producers stay stopped. Set `REPAIR_DIR` to the same external path used at export, if any. Set `ROLLBACK_BACKUP` to a new directory below the encrypted private run directory. The installer consumes the removal list and backs up all affected files and sidecars before any replacement. If interrupted, keep all processes quiesced and complete the same audited image with a fresh backup directory, preserving the original backup. Restore the previous Slack manifest and Socket Mode as authorized.

   ```bash
   # Checked rollback installation
   stop_checked || exit 1
   flock -n "$GO_HOME/state/owner.lock" node --input-type=module - "$PRIVATE_RUN/restore" "$GO_HOME" "$ROLLBACK_BACKUP" \
       "$ROLLBACK_CODEX_DB" "$CODEX_DBS" "${REPAIR_DIR:-}" <<'NODE'
   import assert from "node:assert/strict";
   import { constants, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync,
     readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
   import { dirname, isAbsolute, join, resolve } from "node:path";
   import { randomUUID } from "node:crypto";
   import { DatabaseSync } from "node:sqlite";
   const [image, home, backup, codex, producerList, repair] = process.argv.slice(2);
   const producers = [...new Set(producerList.split(",").filter(Boolean))];
   assert(producers.includes(codex));
   assert([image, home, backup, ...producers, ...(repair ? [repair] : [])].every(isAbsolute));
   const names = [...["discord", "instagram", "linkedin", "reddit", "wechat", "whatsapp", "x"]
     .map((network) => `${network}2slack/state.json`),
     "slack22grokbot/slack22grokbot.json", ...["outbox", "budget", "hermes-sent", "approvals",
       "grok-box", "repair-request", "repair-status"].map((name) => `slack22grokbot/state/${name}.json`)];
   const removedPath = join(image, "removed-state.json");
   const removed = existsSync(removedPath) ? JSON.parse(readFileSync(removedPath, "utf8")) : [];
   assert(Array.isArray(removed) && removed.every((name) => names.includes(name)));
   const entries = [
     { source: join(image, "state/inbox.db"), target: join(home, "state/inbox.db"), db: true },
     ...producers.map((target) => ({ source: target === codex ? join(image, "agent-threads/codex.db") : undefined, target, db: true })),
   ];
   for (const name of names) {
     const source = join(image, name);
     const exists = existsSync(source);
     assert(!(exists && removed.includes(name)));
     if (!exists && !removed.includes(name)) continue;
     const target = repair && /\/repair-(request|status)\.json$/.test(name)
       ? join(repair, name.split("/").at(-1)) : join(home, name);
     entries.push({ source: exists ? source : undefined, target, db: false });
   }
   const sidecars = (entry) => entry.db ? ["-wal", "-shm", "-journal"].map((suffix) => entry.target + suffix) : [];
   const paths = entries.flatMap((entry) => [entry.target, ...sidecars(entry)]);
   assert.equal(new Set(paths.map((path) => resolve(path))).size, paths.length);
   const protectedFiles = ["session.json", "pickle-key", "crypto.db", "crypto.db-wal", "crypto.db-shm",
     "crypto.db-journal", "writer-fence.json", "owner.lock"].map((name) => resolve(home, "state", name));
   assert(paths.every((path) => !protectedFiles.includes(resolve(path))));
   for (const { source, db } of entries) if (source) {
     assert(lstatSync(source).isFile());
     if (db) {
       const sqlite = new DatabaseSync(source, { readOnly: true });
       try { assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok"); }
       finally { sqlite.close(); }
     }
   }
   mkdirSync(backup, { mode: 0o700 });
   for (const [index, path] of paths.entries()) if (existsSync(path)) {
     assert(lstatSync(path).isFile());
     const saved = join(backup, String(index));
     copyFileSync(path, saved, constants.COPYFILE_EXCL);
     chmodSync(saved, 0o600);
   }
   writeFileSync(join(backup, "paths.json"), JSON.stringify(paths), { mode: 0o600, flag: "wx" });
   for (const entry of entries) {
     for (const file of sidecars(entry)) rmSync(file, { force: true });
     if (!entry.source) {
       rmSync(entry.target, { force: true });
       continue;
     }
     mkdirSync(dirname(entry.target), { recursive: true, mode: 0o700 });
     const temporary = `${entry.target}.restore-${randomUUID()}`;
     copyFileSync(entry.source, temporary, constants.COPYFILE_EXCL);
     chmodSync(temporary, 0o600);
     renameSync(temporary, entry.target);
   }
   NODE
   ```

   If the old Grok environment needs regeneration, run the command below on the approved setup host and securely install the resulting owner-only file in the old Grok state directory.

   ```sh
   umask 077
   vpx _env-file slack22grokbot-legacy > "$PRIVATE_RUN/slack22grokbot.env"
   ```

5. Set Paperclip's effective saved `beeperRemoteMcp` to false and clear the remote setting in its env files. Set `BEEPER_REMOTE_MCP=0` in both agent gateways and verify Hermes's two subprocesses inherit it. Require the Worker off with its transfer revoked, empty `effects.downstream`, and resolved receipts before releasing the old fence. With the old daemon and clients still quiesced, release its fence using the same installed binary and home.

   ```sh
   stop_checked || exit 1
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence release
   test ! -e "$GO_HOME/state/writer-fence.json" || exit 1
   BEEPERD_HOME="$GO_HOME" BEEPERD_SERVICES=none "$BEEPERD_BIN" start
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" status
   ```

   Re-enable just the reconciled old outputs and confirm a single writer with exact provider receipts. **Leon in person** authorizes retiring either device when the agreed rollback period has ended. Confirm the surviving device, cleanup of private exports, and expiry or removal of Worker copies and retired credentials.
