# @-apps/beeper-inbox

Hosts one independently signed-in Matrix device and the Codex and Linear controllers in named SQLite Durable Objects. The health page reports process availability. Authenticated status reports device, journal and consumer state.

| Boundary                                                       | Capability                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `POST /_matrix/push/v1/notify`                                 | Beeper app ID and active pushkey. Authenticates a hint before the account schedules sync.                                 |
| `/mcp`, `/media/uploads`, `/media/downloads/<id>`              | Scoped inbox bearer and, for download, the per-object grant.                                                              |
| `/admin/*`                                                     | Separate account administration bearer. Provisioning sends the Matrix session to the account object, where it is wrapped. |
| `POST /routes/codex`, `POST /routes/codex/receipt`             | Separate route bearer. A ready result requires the matching initial Matrix receipt.                                       |
| `InboxService`, `GrokInbox`, `GrokSender`, `BeeperSlackEvents` | Private service entrypoints. Only `GrokSender` permits a Grok room send.                                                  |

Authenticated `GET /admin/setup/preflight` checks the configuration needed before creating a device. `PUT /admin/pusher` can disable and verify removal of the configured pushers while the account is off.

The account starts off. A signed-in device can enter shadow and a verified device can enter live. Each consumer additionally requires its account gate and its own settings or switch. The journal queue carries generation and revision watermarks. Its consumer coalesces a batch and retries when any bound target fails. The dead-letter consumer records the unresolved watermark in authenticated status. `POST /admin/journal/redrive` resends the current committed head.

Follow the [offline rehearsal and operations runbook](../beeperd/SERVERLESS-RUNBOOK.md) and the [migration plan](../beeperd/SERVERLESS.md). The checked bindings are the connected topology. Bootstrap the scripts and storage before adding the cross-Worker bindings.
