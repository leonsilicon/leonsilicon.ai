# @-/ai.leonsilicon.services.beeper-media

Private R2 staging and Matrix attachment transfer for the inbox. `BeeperMedia` accepts the R2 bucket and `createMatrixMediaTransport(matrix)`. Enable `uploadById` only when the Matrix server supports the create and upload-by-ID routes. Use `nodejs_compat` for incremental SHA-256 and AES-256-CTR.

Mount `createMediaHandler(media, authorize)` on the two media endpoints. The bearer authorizer returns the same stable, nonsecret principal ID the MCP adapter passes to `callInbox`.

- `POST /media/uploads` takes a binary body with `Content-Length`, `Content-Type` and a URL-encoded `X-Beeper-Filename`. It returns the opaque `upload_id`, filename, type, byte count, SHA-256 and expiry. The client resolves symlinks and runs `refusedUploadReason` on the canonical local path before opening the file.
- `GET /media/downloads/<id>` takes the bearer and `X-Beeper-Download-Grant` issued by `download_attachment`. The grant is scoped to the same principal and expires after 15 minutes. Stream the verified response to an owner-only path at the client. The response includes `Content-Length` and `X-Content-SHA256`.

Uploads accept up to 50 MiB. Encrypted file media uses Matrix v2 AES-256-CTR and a ciphertext SHA-256, with a ciphertext upload type of `application/octet-stream`. Download verification independently caps the stream at 64 MiB and checks the ciphertext digest before making decrypted bytes available. Upload round-trip checks run for files up to 16 MiB. R2 multipart parts are 5 MiB and cipher updates run in chunks of at most 256 KiB.

Configure private bucket lifecycle expiry on `inbox/staged/` after one day and on `inbox/verified/downloads/` after seven days. Abort incomplete multipart uploads after one day. The account's retention alarm calls `prune("uploads" | "temporary" | "downloads", cursor)` and stores its next cursor. An expired upload handle cannot be used to start a fresh transfer. An in-progress transfer already reading the R2 object keeps its stream. A send that reached the event PUT can replay the frozen Matrix payload independent of R2 source bytes.
