# Beeper serverless cutover and rollback

Run commands from the repository root unless a step specifies the old writer host. Keep all exports, credentials and rehearsal reports in a private directory outside the checkout. Use the original device for the daemon and a separate device for the Worker. Resolve every unresolved receipt before moving its consumer.

## Offline rehearsal

```sh
vp install
vp check
vp test
node --test apps/beeper-inbox/__tests__/assembly.test.ts
node --test packages/ai/leonsilicon/services/beeper-migration/__tests__/*.test.ts
node --test --test-name-pattern='profiles real account directory' packages/ai/leonsilicon/services/beeper-account/__tests__/workerd.test.ts
```

The assembled fixture starts local Wrangler with a temporary SQLite, Queue and R2 store. It gives the Worker its own fake Matrix device with a real cross-signature and a matched backup key. The separate migration fixture exercises a dropped import acknowledgement, replayed promotion, a staged shadow edit and an old receive-only tail. Use their transcripts as evidence. Neither exercise starts a production host or resolves Infisical settings.

## Before an authorized release

1. Confirm which daemon, Paperclip and Hermes instances own the seven feeds, the Grok relay and the Codex routes. Collect their state and inspect their destination workspace, consumer cursors and pending receipts. Confirm the intended rooms and approved recipients with Leon. Establish the rollback operator and receipt quarantine scope before an enablement change.
2. Confirm each acceptance item in §7 of [SERVERLESS.md](SERVERLESS.md). The migration carries over ready Codex routes, delivered reply keys and confirmed Grok journal cursors, routes, mirror receipts and approvals. It parks pending Codex replies and ambiguous Grok effects. Keep Grok disabled while its status has a migration hold. Resolve any discrepancies before the writer switch. The importer accepts a canonical common prefix and an ordered, proven shadow tail whose Matrix origin times strictly follow the confirmed old writer fence.
3. Provision the bucket and queues only in the authorized release environment. The named commands below are release steps.

   ```sh
   node_modules/.bin/wrangler r2 bucket create beeper-attachments
   node_modules/.bin/wrangler queues create beeper-journal-wake
   node_modules/.bin/wrangler queues create beeper-journal-wake-dlq
   node_modules/.bin/wrangler r2 bucket lifecycle add beeper-attachments staged inbox/staged/ --expire-days 1
   node_modules/.bin/wrangler r2 bucket lifecycle add beeper-attachments verified inbox/verified/ --expire-days 7
   node_modules/.bin/wrangler r2 bucket lifecycle add beeper-attachments abandon-multipart inbox/ --abort-multipart-days 1
   ```

4. Make the first release an inert bootstrap for just the three scripts. In its release commit, keep their object class names, migrations and storage bindings. Omit their service bindings and Custom Domains and omit the two new bindings on `linear-slack-sync`. Once those scripts exist, restore the checked bindings and routes and use the normal repository shipment path. The inbox and Grok Worker must exist before the feeds and the existing Slack ingress reference them. The backing Worker script names are `slack-as-leon`, `grok-bot-roster` and `linear-slack-sync`. A change to a service binding does not establish a dependency edge in the deploy graph.
5. For a first deployment with required secrets, pass `--secrets-file` with the complete intended secret set. Use an owner-only file populated from the release secret store. Run the static build first. Delete the temporary file after the authorized deployment step.

   ```sh
   vp build
   node_modules/.bin/wrangler deploy --config apps/beeper-inbox/wrangler.jsonc --secrets-file "$BEEPER_BOOTSTRAP_SECRETS"
   ```

   Repeat the same command with the bootstrap config and its own secrets file for `beeper-to-slack` and `slack22grokbot`. After bootstrap, the repository deploy tasks and Infisical tags own the vars and secrets. The `#slack22grokbot-legacy` tag holds the old Socket Mode credential. Preserve the old daemon env, manifest and app installation for rollback.

## Sign in and shadow

1. Set `BEEPER_INBOX_URL` and the scoped `BEEPER_INBOX_ADMIN_TOKEN` in the operator's private environment. Check the API before requesting an email.

   ```sh
   vpx _beeper-inbox status
   vpx _beeper-inbox login start --email "$BEEPER_LOGIN_EMAIL"
   ```

2. **Leon in person** enters the emailed code at the hidden prompt. **Leon in person** separately enters the recovery key at the hidden verification prompt. Confirm the verified new identity before shadow.

   ```sh
   vpx _beeper-inbox login finish
   vpx _beeper-inbox verify
   vpx _beeper-inbox status
   ```

3. Record `GEN` from the displayed status. Run the Worker in shadow while the old writer continues. Keep all feeds, Grok, Codex and Linear publication disabled. Confirm the new pusher with the old one present.

   ```sh
   vpx _beeper-inbox mode shadow --generation "$GEN"
   vpx _beeper-inbox pusher on
   vpx _beeper-inbox sweep
   vpx _beeper-inbox refresh-directory
   vpx _beeper-inbox status
   ```

4. Collect seven days of real shadow coverage under authorization. Compare canonical payload and relation differences by Matrix ID, not by revision assignment. Track delayed keys, muted and own messages, edit/redaction results, nearest known gap and p50/p95/p99 push and sweep detection. Compare these against the directory, feed and relay status. Keep comparison bundles private.

   ```sh
   vpx _beeper-inbox migration export-worker --output "$PRIVATE_RUN/shadow"
   vpx _beeper-inbox migration audit --source "$PRIVATE_RUN/shadow" --baseline "$PRIVATE_RUN/old-shadow" --device "$WORKER_DEVICE"
   ```

## Transfer the writer

1. **Leon in person** authorizes the cutover. Keep the Worker in shadow while quiescing every old extension and both old client producers. Stop old Socket Mode and drain approved actions and unknown receipts. Keep the old credentials and device intact. Build the fence-aware binary with `vpr -w build:beeperd` and install it by hand on the old writer host before the switch. Update each watchdog and agent entrypoint to use that same binary and state directory. The fence disables extensions when they restart. Verify that the old device still receives and that each former producer receives a writer-fenced refusal when calling its Matrix write tools.

   Once the old clients have been quiesced, run these commands on the old writer host. Set `BEEPERD_BIN` to its current binary and `GO_HOME` to its existing device state directory.

   ```sh
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" stop
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence engage
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" start
   BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" status
   ```

2. Check that `status` reports the same fence ID and old device as `writer-fence engage`. The old host's clock must be synchronized. Keep `state/writer-fence.json` with the private snapshot. The Go export includes the matching device fence, and promotion records it with the imported generation. Leave the Worker in shadow long enough to complete the last sync. Turn it off and record the target generation `IMPORT_GEN` from its status. Export the final Go SQLite and consumer state from the old host or a secure snapshot copy while the old delivery writers remain fenced. Pass explicit Codex and repair paths if present and use the authorized bundle transfer.

   ```sh
   vpx _beeper-inbox status
   vpx _beeper-inbox mode off --generation "$GEN"
   vpx _beeper-inbox status
   vpx _beeper-inbox migration export-go --source "$GO_HOME" --output "$PRIVATE_RUN/final-go" --generation "$IMPORT_GEN"
   vpx _beeper-inbox migration audit --source "$PRIVATE_RUN/final-go" --baseline "$PRIVATE_RUN/shadow" --device "$WORKER_DEVICE"
   vpx _beeper-inbox migration stage --source "$PRIVATE_RUN/final-go"
   vpx _beeper-inbox migration promote --source "$PRIVATE_RUN/final-go" --generation "$IMPORT_GEN"
   vpx _beeper-inbox status
   ```

   Resolve any quarantined Matrix or Slack effects from the same old device or exact provider readback. A tail operation at or before the recorded fence requires reconciliation in the old snapshot. Read back each existing destination and root, including private channels. A successful promotion advances the generation. Verify the imported journal head, consumer cursors and `writerTransfer` status before opening writes.

3. **Leon in person** switches the Grok Slack app from Socket Mode to HTTP interactivity at `https://slack22grokbot.leonsilicon.ai/slack/interactivity`. Confirm delivery to the separate signed Slack Events API on `linear-slack.leonsilicon.ai`. Preserve the former configuration. Configure both agent gateways with the documented remote MCP settings and separate scoped route and repair credentials. Set `BEEPER_REMOTE_MCP=1` in both gateways and the two Hermes MCP subprocesses. Keep the existing MCP server names and use these commands with the installed adapter path.

   ```sh
   python3 "$HERMES_HOME/plugins/leon/agent_threads/remote_stdio.py" inbox
   python3 "$HERMES_HOME/plugins/leon/agent_threads/remote_stdio.py" grok
   ```

4. Configure `BEEPER_INBOX_BRIDGE_ROOMS` as a JSON object keyed by approved Matrix room ID. Each value binds the normalized `network`, joined `bridge` user ID, authorized state event `sender`, `stateKey` and `type`. Confirm these coordinates independently with Leon before entering them. The Worker requires a device signature under the owner's enrolled self-signing key before sharing with a second owner device.

   **Leon in person** approves the first live send and the first Slack card answer. Enable only the first authorized feed and the verified account writer. Repeat the mode command with the current generation and an explicit `--enable` list after validating each consumer. A missing setting or unreconciled import blocks that consumer.

   ```sh
   vpx _beeper-inbox mode live --generation "$PROMOTED_GEN" --yes --enable whatsapp2slack
   vpx _beeper-inbox status
   ```

   Confirm the exact Matrix event ID and bridge verdict, read the text and attachment from a second authorized device, check the destination Slack thread and check the three Linear account-data scopes when their publisher is enabled. Observe a full daily refresh and the oldest route before adding further consumers.

### Verify consumer-specific receipts

- Set `BEEPER_FEED_SLACK_TEAM` to the verified team ID and `BEEPER_FEED_SLACK_DESTINATIONS_JSON` to the per-feed map of `{"channel":"C…","private":true}` entries before enabling feeds. Provision any missing destination explicitly and verify every migrated thread root with its actual feed bot. Check Slack history access with bot credentials as well as scoped reader access.
- With a separately scoped `BEEPER_FEED_ADMIN_TOKEN`, POST to the feed Worker's `/admin/deliveries` with `{"feed":"whatsapp2slack","action":"inspect"}`. Fence the feed and verify the destination, writer, thread, delivery key and exact timestamp before resolving. POST the same feed with `{"action":"resolve","eventId":"$…","ts":"…"}` for a confirmed receipt. Use `"ts":null` only after confirming absence and settling any in-flight post. An unresolved or incomplete Slack read keeps the delivery parked.
- Set the same separate `SLACK_PUPPET_GROK_MARKER_TOKEN` on Slack Puppet and the Grok relay. Confirm that each marker query authenticates to the intended workspace. Revalidate the current roster and exact task-room route before forwarding. Use `SLACK22GROKBOT_BROWSER_APPROVALS` when requiring explicit launch approval. Each entry is the lowercase SHA-256 of the UTF-8 JSON array containing the exact Slack team, normalized channel ID, root timestamp and task text. An empty configured list holds all first launches. Verify that a new launch reports acceptance separately from a verified task bot.
- Have the operator compare the rendered approval with the roster in a live card drill. Pending cards imported from the daemon must refresh before accepting their buttons. An ambiguous answer remains fenced, and typed fields must be re-entered if the system proves that their write never started.
- Keep the same operation when retrying a root opening in Paperclip or Hermes. For a still-unresolved opening, pause the affected gateway and use its private SQLite database with `python3 <installed-plugin>/agent_threads/reconcile_open.py /private/agent-threads/remote-opens.db <reservation>`. Inspect it first. After exact top-level marker and writer verification, pass `--confirmed-root <ts>`. Use `--confirmed-absent` only after complete provider history and a verified fence over the in-flight write.
- Pin the release containing the heartbeat installation and sample-time support before enabling box repair. Keep the enrollment grant in the private repair bootstrap. Confirm that a fresh broker sample from the replacement install arrives and that an old install or a duplicate sample cannot satisfy a new repair.

## Roll back

1. **Leon in person** authorizes the rollback and any Slack app change. Fence all Worker outputs before re-enabling the old clients. Poll authenticated status until `effects.inFlight` is zero. Run `drain-account` while off to read back scopes with a pending account-data PUT. Exports include unresolved metadata scopes as holds. A rollback preview refuses any remaining hold, so keep the old writer fenced until those receipts have been resolved. Keep unresolved external consumers paused. Export Worker progress and another old receive-only snapshot while old outputs remain fenced.

   ```sh
   vpx _beeper-inbox mode off --generation "$LIVE_GEN"
   vpx _beeper-inbox status
   vpx _beeper-inbox drain-account
   vpx _beeper-inbox migration export-worker --output "$PRIVATE_RUN/reverse"
   vpx _beeper-inbox migration export-go --source "$GO_HOME" --output "$PRIVATE_RUN/reverse-baseline" --generation "$OFF_GEN"
   ```

2. Run the rollback preview, then materialize a fresh private Go-compatible state directory if its differences are reconciled.

   ```sh
   vpx _beeper-inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore" --dry-run
   vpx _beeper-inbox migration prepare-rollback --source "$PRIVATE_RUN/reverse" --baseline "$PRIVATE_RUN/reverse-baseline" --cutover "$PRIVATE_RUN/final-go" --device "$OLD_DEVICE" --output "$PRIVATE_RUN/restore"
   ```

3. Review provider receipts and compare the staged database to the old writer's exact path. On the old host, with its daemon and clients quiesced, back up its data directory with its existing permissions. Install the reconciled `state/inbox.db` and consumer state files from `$PRIVATE_RUN/restore`. Preserve the old `session.json`, crypto database and pickle key. Restore the old Grok manifest and Socket Mode and set `BEEPER_REMOTE_MCP=0` in both agent runtimes before restarting them. With the Worker still off, stop the old receive-only daemon and run `BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" writer-fence release`. Start with the old inbox and re-enable only reconciled consumers. Confirm one writer and no repeated sink receipt.
4. **Leon in person** retires the old Matrix device only after the agreed retention and rollback window. Retire temporary exports and credentials per the agreed retention policy after confirming the replacement reader and writer are healthy.
