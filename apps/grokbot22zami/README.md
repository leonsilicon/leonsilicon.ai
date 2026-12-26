# @-apps/grokbot22zami

Runs [grokbot22zami](../../packages/ai/leonsilicon/services/grokbot22zami/README.md), which brings Leon's Grok Bot 1Password requests to Zami, as a Cloudflare Worker at `https://grokbot22zami.leonsilicon.ai` (since 2026-11-30).

| Setting        | Where                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Vars/secrets   | `#grokbot22zami` in the root `.env.schema`: grokbot-admin's token and origin, Leon's Matrix user ID (Infisical `/grokbot22zami`) |
| State          | Durable Object `WatcherObject` (`WATCHER`, one instance `main`): the requests it follows and Zami's push tokens                  |
| Alarm and cron | The object's alarm reads Grok Bot every 5 or 30 seconds; the cron (`*/5 * * * *`) re-arms the alarm if it stopped                |

## Deploy

Automatic on push to `trunk`; by hand `vpr -w deploy:grokbot22zami` (typecheck, build, then `_varlock-cf deploy`, which uploads the `#grokbot22zami` items with cf).

## Health

`GET /healthz` answers `{ polled_at, waiting, devices, last_push }`, where `last_push` is when the last notification went out, how many devices Expo took it for, how many tokens were dead, and Expo's error codes. `polled_at` older than a minute means the alarm stopped: the next cron re-arms it, and Workers observability has `poll_failed` lines when grokbot-admin didn't answer. `devices` is 0 until the Leon plugin in Zami has registered once.
