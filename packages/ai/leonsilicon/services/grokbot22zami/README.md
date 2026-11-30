# @-/ai.leonsilicon.services.grokbot22zami

Brings Leon's Grok Bot 1Password requests to Zami, his phone's Matrix client, so he can approve them without the Grok Bot app. Leon asked for it on 2026-11-30: 1Password requests belong to this service, and Grok Bot's other approvals to [slack22grokbot](../../../../../apps/beeperd/internal/grokrelay/README.md#approvals-in-slack). It runs as a Cloudflare Worker at `grokbot22zami.leonsilicon.ai`; deployment is in [`apps/grokbot22zami`](../../../../../apps/grokbot22zami/README.md).

A Grok bot that needs one of Leon's logins asks 1Password for it with an access request. Only 1Password can approve one: in the 1Password app, which an `onepassword://grant-brokered-access?…` link opens, or on 1Password's web page. A request lasts 10 minutes.

```text
Grok Bot ◀─ grokbot-admin (/cards) ◀─ grokbot22zami ─▶ Expo push ─▶ Zami ─▶ the 1Password app
                                          ▲
                Leon plugin in Zami ──────┘ (Matrix OpenID)
```

## What happens

1. **Watching.** A Durable Object reads Grok Bot's cards through [grokbot-admin](../grok-bot-roster/README.md#cards), which holds Leon's Grok Bot sign-in: every 5 seconds while a bot works or a request waits, every 30 seconds otherwise. A card with an `onepassword` part is a 1Password request.
2. **Notifying.** Each new request goes to every Zami device the Leon plugin registered, as a push through Expo: "A Grok task bot asks 1Password for a login", with what the bot is doing and the site. The push carries only the request's key. A request first seen more than 12 hours after it was made notifies no one.
3. **Showing it.** The [Leon plugin](https://github.com/leonsilicon/zami-plugin-leon) asks for the waiting requests when Zami opens or comes back to the front, and shows each with **Approve in 1Password**, which opens the 1Password app, and **Approve in a browser**, which opens Grok Bot's page for it.
4. **Hearing back.** 1Password tells Grok Bot nothing by itself; the Grok Bot app asks Grok Bot to check a request again when its window comes back. When Zami comes back to the front with a request on screen, the plugin asks for a recheck here, and this asks grokbot-admin, at most once every 3 seconds per request. The request then ends as approved, denied or expired, and the plugin shows how.

## Who may ask

Every `/zami/*` request carries a Matrix OpenID token of the account Zami is signed in to, which any Matrix client can get from its homeserver. This service checks it with Beeper (`/_matrix/federation/v1/openid/userinfo`) and lets in only `GROKBOT22ZAMI_MATRIX_USER`, Leon's Beeper account. A good token is trusted for 10 minutes. Nothing secret is kept in Zami or the plugin.

Only `onepassword://grant-brokered-access?` links are handed out, which 1Password shows to Leon before it shares anything. The logs have request keys and counts, never a push token.

## API

| Request                                                 | Does                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                          | Open. When Grok Bot was last read, how many requests wait and devices are registered, and the last push |
| `POST /zami/requests`                                   | The waiting requests, and those that ended in the last 10 minutes with how                              |
| `POST /zami/recheck {key}`                              | Asks Grok Bot to check the request again, then answers as `/zami/requests`                              |
| `POST /zami/devices {devices: [{token, app_id, name}]}` | Zami's Expo push tokens (from its Matrix pushers); a device not registered for 60 days is forgotten     |

A request is `{ key, bot, title, logins: [{ website, reason }], app_link, web_link, asked_at, expires_at, state, outcome }`. The `/zami/*` routes allow any origin (Zami's web app runs at `zami://localhost` or `https://localhost`) and need `Authorization: Bearer <OpenID token>`.

Exports: `Watcher`, `httpAdmin`, `createHandler`, `MatrixVerifier`, `sendPush`, `isExpoPushToken`, `onePasswordRequest`, `isAccessRequestLink`, `webApprovalLink`, `notification`, `loadConfig`.

## Test

```sh
node --test packages/ai/leonsilicon/services/grokbot22zami/__tests__/*.test.ts
```

Offline: which cards are 1Password requests and which links are safe, notifying each new request once, how requests end, rechecks and their limit, devices and dead tokens, the OpenID check, the API with CORS, and what Expo is sent.
