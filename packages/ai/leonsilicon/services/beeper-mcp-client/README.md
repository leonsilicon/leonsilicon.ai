# @-/ai.leonsilicon.services.beeper-mcp-client

The Node client for the Beeper inbox and Grok Workers. Each `RemoteEndpoint` takes its own URL and scoped bearer. `McpClient` negotiates Streamable HTTP, accepts JSON and request-bound SSE, and retries transient reads once. Mutations get one dispatch per invocation. Reconnecting to the same operation requires the same key and payload. The Worker owns the durable operation and receipt.

- `BeeperFiles` stages a local absolute path using the inbox endpoint and turns a verified download receipt into a private local file. Upload sends `Content-Length`, `Content-Type` and URL-percent-encoded UTF-8 `X-Beeper-Filename` to `POST /media/uploads`. Download sends the same inbox bearer plus `X-Beeper-Download-Grant` to `GET /media/downloads/<download_id>`. The client verifies the received byte count and SHA-256 before exposing the path.
- `CodexRoutes` uses a separate route bearer on the inbox origin. `POST /routes/codex` takes the shared `CodexRouteRequest`. `POST /routes/codex/receipt` takes the same fields plus `receipt`. Both return `ToolResult<CodexRoute>`. The Worker verifies the receipt against its own send ledger. The initial inbox tool receives the same key in `idempotency_key` and the `Idempotency-Key` header.
- `GrokRepair` uses its own repair bearer on `POST /repair/request` and `GET /repair/status`. These endpoints return `BoxRepairStatus`.

Hermes ships a Python stdio adapter alongside its Slack hooks. It uses the same wire contracts and keeps the Hermes installation independent of this workspace package.
