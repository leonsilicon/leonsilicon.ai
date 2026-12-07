# @-apps/cronometer

Cronometer's food diary over MCP for Leon's agents at `https://cronometer.leonsilicon.ai`: 41 tools that read the diary and add, change and delete entries, custom foods, recipes, notes, biometrics, exercise, fasts and nutrient targets. Paperclip's Chief of staff uses it (connection "Cronometer"), and so can the Grok bots.

```
client ──HTTPS + bearer──▶ cronometer.leonsilicon.ai: Worker "cronometer" (worker.ts)
    ──Workers VPC service "paperclip-cronometer"──▶ Tunnel "paperclip-host" ──▶ Paperclip container:
    cloudflared ──▶ src/serve.py on 127.0.0.1:7901 ──▶ mobile.cronometer.com
```

History: until 2026-11-21 the server ran on the Mac mini behind the gateway ([`configs/cronometer-mcp-http`](../../packages/ai/leonsilicon/configs/cronometer-mcp-http/README.txt)); until 2026-12-01 it ran inside this Worker as a Cloudflare Python Worker. That stopped working: every call that reached Cronometer hung until Cloudflare ended the Worker at its 30 s CPU limit (error 1102, `exceededCpu`), with or without a saved session, while the same code and login answered in under a second from the MacBook and from the Paperclip host. The address and the bearer token never changed, so no client needed anything.

## What runs

[rollecode/cronometer-mcp](https://github.com/rollecode/cronometer-mcp) (MIT) does the work. It talks to `mobile.cronometer.com`, the API Cronometer's Android app uses, over plain HTTPS with JSON. It is unofficial: a Cronometer app update can break it until upstream catches up.

- **Upstream, unchanged**, is in [`src/cronometer_mcp/`](src/cronometer_mcp): the four source files of v1.11.1 at commit `e123a4721093efa55adac665e10a546c105eb117`, byte for byte, with its licence. That commit was reviewed on 2026-11-06: its only network host is `mobile.cronometer.com`.
  - It is a copy and not a dependency because the `cronometer-mcp` name on PyPI is a different project by another author.
  - To update: copy the four files from a reviewed upstream commit, read the diff (search it for new hosts), change the commit above, and deploy the server.
- **[`src/serve.py`](src/serve.py)** is ours: the server on the Paperclip host. It adds the bearer token on every MCP request (401 otherwise), a Host check (`cronometer.leonsilicon.ai`, or `127.0.0.1`/`localhost`, which the VPC binding uses), the login from `/paperclip/cronometer/env`, and a stateless MCP endpoint that answers in JSON. Upstream keeps its session file in `/paperclip/cronometer/cache`, so it signs in only when Cronometer refuses the saved key (Cronometer throttles repeated logins). `GET /healthz` answers without a token.
- **[`worker.ts`](worker.ts)** is the public face: the page in `www/` for a browser, `GET /healthz`, the same bearer check, then the request as it came to the server through the VPC binding. The health check asks the server's own through the binding (at most every 30 seconds) and answers 503 with `server` saying why when the host, the tunnel or the server does not answer; the [outside monitor](../paperclip-watchdog/README.md) calls it. The MCP endpoint answers 502 `{"error":"paperclip_host_unreachable"}` when the tunnel or the server is down.

`POST /` and `POST /mcp` are the MCP endpoint.

## Pieces

| Piece   | Where                                                                                                                                                                                                                            |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker  | `cronometer`, config in [`wrangler.jsonc`](wrangler.jsonc); Custom Domain `cronometer.leonsilicon.ai`, no workers.dev address                                                                                                    |
| VPC     | Workers VPC service `paperclip-cronometer` (`01a233cd-d3f8-76a3-a441-d893cda21e5d`): HTTP to `127.0.0.1:7901` through tunnel `paperclip-host` (`3cae68bd-b634-4b60-953d-3d6196f9735e`), which has no public hostname             |
| Server  | Paperclip container, `/paperclip/cronometer`: `src/`, `.venv` (synced to [`uv.lock`](uv.lock) with `/paperclip/.local/bin/uv`), `env` (mode 600), `cache/`; host systemd unit `cronometer.service`                               |
| Tunnel  | `/paperclip/.local/bin/cloudflared` 2026.11.0 in the container, token in `/paperclip/.config/cloudflared/paperclip-host.token` (mode 600); host systemd unit `paperclip-tunnel.service`                                          |
| Secrets | Root [`.env.schema`](../../.env.schema), values in Infisical under `/cronometer`: `#cronometer` (the Worker: `CRONOMETER_HTTP_TOKEN`), `#cronometer-host` (the server: that token, `CRONOMETER_USERNAME`, `CRONOMETER_PASSWORD`) |
| Page    | [`www/ai/leonsilicon/cronometer/index.html`](../../www/ai/leonsilicon/cronometer/index.html), from the Worker's static assets                                                                                                    |

The host units run their program inside the container with `docker exec`, like the Paperclip host's other daemons. A `docker exec` process outlives its client, so each unit stops its program by the PID it wrote.

## Deploy

- **Worker.** Pushes to `main` deploy it when they change it ([Deploy workflow](../../.github/workflows/deploy.yml)); by hand, `vpr -w deploy:cronometer`. `varlock-wrangler deploy` uploads its secret too. The Workers VPC binding needs the deploy token's Connectivity Directory bind permission.
- **Server.** By hand, from the MacBook:

  ```sh
  PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/cronometer/_deploy-cronometer-host.sh
  ```

  It copies `src/`, syncs the venv to `uv.lock` and restarts the server. `--start` also rewrites the login from Infisical (`vpx _env-file cronometer-host`) and both systemd units; `--tunnel-token-file FILE` installs the tunnel token (the first time, or after rotating it). `PAPERCLIP_SSH_OPTS="-J mini"` helps on a network that blocks SSH.

Check, from anywhere:

```sh
curl -s https://cronometer.leonsilicon.ai/healthz
curl -s -X POST https://cronometer.leonsilicon.ai/mcp \
  -H "authorization: Bearer $CRONOMETER_HTTP_TOKEN" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_daily_nutrition","arguments":{}}}'
```

Locally: `CRONOMETER_HOME=<dir with an env file> uv run src/serve.py` in this directory serves on `127.0.0.1:7901`.

## Operating it

- **Rotate the token.** A new `openssl rand -hex 32` as `CRONOMETER_HTTP_TOKEN` in Infisical, deploy the Worker, run the server deploy with `--start`, then update the token in Paperclip (Tools → Cronometer → Reconnect) and in any Grok bot connector.
- **Change the login.** Update `CRONOMETER_USERNAME` and `CRONOMETER_PASSWORD` in Infisical and run the server deploy with `--start`. Upstream ties the saved session to the username, so a new account signs in afresh.
- **Force a new sign-in.** Delete `/paperclip/cronometer/cache/cronometer-mcp/session.json` in the container. Don't do it often: Cronometer throttles logins and can lock the account for a while.
- **Logs.** `journalctl -u cronometer -u paperclip-tunnel` on the Paperclip host; the Worker's in Cloudflare (`wrangler tail cronometer`).
- **Turn it off.** `systemctl disable --now cronometer paperclip-tunnel` on the host; for good, also `vpx wrangler delete --config apps/cronometer/wrangler.jsonc`, `vpx wrangler vpc service delete 01a233cd-d3f8-76a3-a441-d893cda21e5d` and `vpx wrangler tunnel delete 3cae68bd-b634-4b60-953d-3d6196f9735e`.
- KV namespace `cronometer-session` (`52aae9cdc5ff4f15b1e0b29f67c98d6a`) held the Python Worker's session and is no longer used.
