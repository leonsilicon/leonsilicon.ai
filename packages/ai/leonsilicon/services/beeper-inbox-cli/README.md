# @-/ai.leonsilicon.services.beeper-inbox-cli

The `beeper-inbox` and `_beeper-inbox` commands administer the Worker with its dedicated admin bearer. Use Node 24+. Set `BEEPER_INBOX_URL` and `BEEPER_INBOX_ADMIN_TOKEN`, or put `url` and `adminToken` in an owner-only `config.json` under `${XDG_CONFIG_HOME:-$HOME/.config}/beeper-inbox`. If the workspace bin links have not been installed, invoke `node packages/ai/leonsilicon/services/beeper-inbox-cli/_beeper-inbox.ts`.

```sh
beeper-inbox status
beeper-inbox login start --email owner@example.test
beeper-inbox login finish
beeper-inbox verify
beeper-inbox mode shadow --generation 0
beeper-inbox pusher on
beeper-inbox sweep
beeper-inbox refresh-directory
beeper-inbox pusher off
beeper-inbox mode off --generation 1
```

Use the current generation from `status`. After cutover authorization, a live change takes `mode live --generation <n> --enable <feed-or-relay> --yes`. The mode result reports whether the fence finished and the IDs of any ambiguous operations. Schedule reservations return job IDs and due times.

Use `mode off --rollback-fence --generation <n>` to revoke a writer transfer before restoring Go, including a transfer promoted before its first live change. While off and idle, `drain-account` retires attempts with no first event PUT and reconciles pending account-data. Use `drain-account --txn <id> --event <event-id>` for authenticated exact-wire readback of a dispatched send on the originating device. Omitting the event ID searches the latest room page.

Enter the Beeper email code and recovery key at their respective prompts. Terminal input is hidden and both commands can read one line from piped stdin. Recovery-key checks, secret-storage decryption and device signing run locally. The Worker receives only the new Matrix session, the signature for its exact device and the matching versioned backup key.

The local config directory is mode 0700. An interrupted handover keeps the new device and setup ID in a mode 0600 checkpoint. Repeat `login finish` to submit the same session. A checkpoint in the `creating` phase means the Matrix login may already have created a device. Resolve that device in Beeper before removing the checkpoint and starting again. After successful handover the CLI deletes the checkpoint. An interrupted process can leave a `login.lock` directory. Remove it after confirming no command is using it.

The CLI emits JSON. Status output includes an allowlist of operational fields. Errors carry static explanations and HTTP status codes. Use `migration --help` for state transfers and the [migration guide](../beeper-migration/README.md) for the cutover protocol.

## Provenance

`beeper-login.ts`, the hidden readline input and owner-only login configuration patterns, the admin HTTP client pattern, `verification.ts`, and the independent recovery and cross-signing vectors are adapted from `leonsilicon/jaws` commit `f9a25fc`, under `packages/com/leonsilicon/jaws/cli`. The source tree at that commit contains no license file. The crypto routines retain the Matrix base58, secret-storage, canonical JSON, Ed25519 and X25519 behavior. Tests use synthetic keys and a deny-by-default offline transport.
