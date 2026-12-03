# Beeper Stage 1 shadow runbook

Use the reviewed `leonsilicon/beeper-stage1-shadow` revision. Keep the Go daemon and its output services running. Keep both GitHub release variables `BEEPER_CONNECTED_RELEASE` and `BEEPER_SLACK_INGRESS_RELEASE` absent. Stage 1 adds a standalone workspace. The root deploy workflow continues to use the existing root workspace, so Stage 1's new scripts are uploaded explicitly.

Run the commands below from `beeper-shadow/` with Bash 4+, Node 24+ and Vite+. Keep `PRIVATE_RUN` on an approved encrypted volume outside the checkout, with `umask 077`. Set `GO_HOME` to the old daemon's data or a coherent offline copy of its SQLite and producer state. Record the old and new device IDs and new device user in the private release record. Follow [the plan's live-only authorization gates](SERVERLESS.md#live-only-observations-ordered-by-risk).

## Verify and provision Stage 1

1. Run `vp install`, `vp check`, `vp test`, and dry-run the six profiles in the three app directories using separate temporary output directories. Run `node verify-deploy-targets.mjs main`. Verify the production deploy planner selects zero Workers and the same planner selects the three new scripts within the standalone workspace. Compare each existing Wrangler bundle and its site assets with `main` from independent checkouts.
2. Verify the account and zone, script names, authorized deploy identity and `beeper-inbox.leonsilicon.ai` ownership. Record current production deployment IDs and routes. Get authorization before any Cloudflare upload. Register the new scripts and their SQLite classes using their inert profiles.

   ```bash
   set -euo pipefail
   wrangler=node_modules/.bin/wrangler
   for app in beeper-inbox beeper-to-slack slack22grokbot; do
     "$wrangler" deploy --config "apps/$app/wrangler.bootstrap.jsonc"
     "$wrangler" deployments list --config "apps/$app/wrangler.bootstrap.jsonc"
   done
   ```

   Verify the three profiles have empty cron lists, disabled Workers.dev and previews, and no routes or service, queue, storage-bucket or asset bindings. Record their version IDs. Verify the migration tags and namespace class names are identical to the Stage 2 configs.

3. With separate release authorization, upload the inbox's shadow profile. Supply a complete owner-only `BEEPER_SHADOW_SECRETS` file containing three distinct values for `BEEPER_INBOX_ADMIN_TOKEN`, `BEEPER_INBOX_SESSION_WRAP_KEY`, and `BEEPER_INBOX_PUSH_KEY`. Use a fresh 32-byte base64 wrap key. Remove the temporary upload file per the approved secret handling procedure.

   ```bash
   "$wrangler" deploy --config apps/beeper-inbox/wrangler.jsonc --secrets-file "${BEEPER_SHADOW_SECRETS:?}"
   "$wrangler" deployments list --config apps/beeper-inbox/wrangler.jsonc
   ```

   Verify the inbox's sole Custom Domain, minute retention watchdog, distinct admin and pusher credentials and empty account. Load the admin token through approved secret handling and export the URL and token in the shell that will run the CLI. Confirm the feed and Grok scripts remain inert. Record that the inbox has no service, queue, R2 or asset binding and accepts only setup, receiving, export and retirement requests. Verify existing production version IDs are unchanged.

## Sign in, observe shadow and verify retention

1. Before requesting an email, record the approved 30-day SQLite point-in-time recovery window, the principals allowed to restore, and the expiry check in the private release record. Leon's decision is recorded in the [plan](SERVERLESS.md#leons-decisions-on-2026-12-02-and-2026-12-03). Run the credential-free CLI help and the authenticated local configuration check. Require an empty Worker device status and record the existing Matrix device inventory privately. The check does not contact Beeper.

   Create a fresh owner-only XDG configuration directory under the absolute `PRIVATE_RUN` path. Put it on the approved encrypted volume and exclude it from backups. Reuse this exact directory when resuming the same attempt.

   ```bash
   set -euo pipefail
   umask 077
   case "$PRIVATE_RUN" in /*) ;; *) exit 1 ;; esac
   export XDG_CONFIG_HOME="$PRIVATE_RUN/config"
   mkdir -m 700 "$XDG_CONFIG_HOME"
   export BEEPER_INBOX_URL=https://beeper-inbox.leonsilicon.ai
   : "${BEEPER_INBOX_ADMIN_TOKEN:?Load the scoped admin token privately}"
   export BEEPER_INBOX_ADMIN_TOKEN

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
   WORKER_IDENTITY=$(node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts status | node -e '
     const { device } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
     if (device?.state !== "verified" ||
         !/^@[!-~]{1,254}$/.test(device.identity?.userId ?? "") ||
         !/^[!-~]{1,255}$/.test(device.identity?.deviceId ?? "")) process.exit(1);
     console.log(device.identity.userId, device.identity.deviceId);
   ') || exit 1
   read -r WORKER_USER WORKER_DEVICE <<< "$WORKER_IDENTITY" || exit 1
   ```

   Compare `WORKER_USER` and `WORKER_DEVICE` with the verified inventory and record them privately. The checkpoint is `$XDG_CONFIG_HOME/beeper-inbox/pending-login.json` and the lock directory is `$XDG_CONFIG_HOME/beeper-inbox/login.lock`. Clear a leftover lock only after confirming the previous login process has exited. If device creation lost its reply, stop at the CLI's `creating` checkpoint. Compare the before/after Beeper device inventories with Leon and retire the exact stray device if confirmed. Archive or remove the owner-only checkpoint only after that reconciliation. A `handover` checkpoint can retry `login finish` for the exact saved device. First read back Worker status and reconcile any identity mismatch or lost keys acknowledgement. The file can contain a session token. Keep it out of transcripts and backups. If abandoning at either stage, revoke only the new device after reconciling its identity. The old daemon stays the sole writer.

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

4. Observe seven days of pushed, sweep-only, muted and own traffic while the existing writer runs. Before enabling any consumer, confirm the shadow journal contains readable content from a bridge-managed member and from the owner typing in the native app. Both must have directly delivered bridge keys. Compare the exact Matrix IDs, outer senders, and the owner's `is_me` flag with the old reader. Compare streamed edits and redactions, delayed keys, the nearest gap and p50/p95/p99 latency. Verify that an inaccessible reference leaves a visible coverage warning and healthy rooms advance. A repeated verification failure parks after five attempts. Once the source is available, use the authenticated `admin /admin/coverage/retry-event "$RETRY_EVENT"` command with JSON containing the held `roomId` and `eventId`. Verify the exact hold clears in status after readback. Resolve unexplained gaps ahead of the fence. Use the `export_go old-shadow` command below to make the old-side snapshot at the recorded shadow generation. Go's SQLite export must use a consistent SQLite snapshot with its associated consumer state files. The Worker snapshot expires when its earliest included journal row reaches seven days or after one hour, whichever comes first. If it expires during export, retry the Worker export into a fresh private destination and audit that snapshot.

   ```sh
   export_go old-shadow "$SHADOW_GEN"
   inbox migration export-worker --output "$PRIVATE_RUN/shadow"
   inbox migration audit --source "$PRIVATE_RUN/shadow" --baseline "$PRIVATE_RUN/old-shadow" --device "$WORKER_DEVICE"
   ```

5. Verify the [active-store retention boundaries](SERVERLESS.md#active-store-retention) for the journal, room sessions and staged receive data. Inspect both running and off mode. An aged session with no remaining in-window dependency must expire even when it has no usable backup. Verify a recent event on a still-needed session can decrypt and the shared backup remains unchanged during shadow. Keep retention cron active while the object holds data. Stage 2 separately verifies the private R2 and incomplete multipart lifecycle before a consumer uses attachments. Verify the separately approved recovery window, restore access, data residency and downstream log access and redaction with the account owners.
6. Keep deliberate operator copies encrypted, with access limited to the named cutover operators. Record who produced each copy, its purpose and deletion deadline. Remove routine shadow exports after comparison and keep the final cutover and reconciliation bundles only through Leon's approved rollback window. Verify removal of staging copies, backups and credentials at the end of that window.

## Hand off to Stage 2

After the seven-day comparison is reviewed, record its outcome and the current Stage 1 deployment ID. Keep the inbox in shadow. Check `leonsilicon/beeper-stage2-cutover` against the resulting `main` and rehearse its [separate merge-safety gate](https://github.com/leonsilicon/leonsilicon.ai/blob/leonsilicon/beeper-stage2-cutover/apps/beeperd/SERVERLESS-RUNBOOK.md#stage-2-merge-and-connect). Merge Stage 2 only after that check, before enabling any consumer or transferring the writer. If Stage 2 is deferred, continue Stage 1 or retire the shadow device with the procedure below.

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
