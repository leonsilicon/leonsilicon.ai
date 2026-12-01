"""Cronometer's MCP server on the Paperclip host, behind the cronometer.leonsilicon.ai Worker.

rollecode/cronometer-mcp (src/cronometer_mcp, unchanged) does the work: its tools call
mobile.cronometer.com, the API Cronometer's Android app uses, with a blocking httpx client. Until
2026-12-01 it ran inside the Worker, but there every call that reached Cronometer hung until Cloudflare
stopped it at its 30 s CPU limit, while the same code answers in under a second from a server.

This file adds what the Worker did:
- the bearer token on every MCP request (the Worker checks it too);
- the Cronometer login, from /paperclip/cronometer/env into the environment variables upstream reads;
- a stateless MCP endpoint that answers in JSON (no event stream).
Upstream keeps its own session file, which lasts here, so it signs in only when the key is refused.

Run on the Paperclip host by systemd (see the README): .venv/bin/python src/serve.py
"""

import hmac
import json
import os
from pathlib import Path

HOME = Path(os.environ.get("CRONOMETER_HOME", "/paperclip/cronometer"))


def _load_env(path: Path) -> None:
    """The lines of `vpx _env-file cronometer-host`: KEY='value', the value literal inside its quotes
    (', ` or "). The process environment wins."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'`":
            value = value[1:-1]
        os.environ.setdefault(key.strip(), value)


_load_env(HOME / "env")
# Upstream keeps its session at $XDG_CACHE_HOME/cronometer-mcp/session.json, and decides that path when
# it is imported.
os.environ.setdefault("XDG_CACHE_HOME", str(HOME / "cache"))

import uvicorn  # noqa: E402
from cronometer_mcp import server as upstream  # noqa: E402
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager  # noqa: E402
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402

TOKEN = os.environ.get("CRONOMETER_HTTP_TOKEN", "")
PUBLIC_HOST = os.environ.get("CRONOMETER_HTTP_PUBLIC_HOST", "cronometer.leonsilicon.ai")
PORT = int(os.environ.get("CRONOMETER_PORT", "7901"))

manager = StreamableHTTPSessionManager(
    app=upstream.mcp._mcp_server,
    json_response=True,
    stateless=True,
    security_settings=TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        # The Worker's VPC binding asks for 127.0.0.1:<port>; a client on the host may use either name.
        allowed_hosts=[PUBLIC_HOST, f"{PUBLIC_HOST}:*", "127.0.0.1:*", "localhost:*"],
        allowed_origins=[],
    ),
)


async def _json(send, status: int, body: dict, headers: list | None = None) -> None:
    data = json.dumps(body).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"cache-control", b"no-store"),
                (b"content-length", str(len(data)).encode()),
                *(headers or []),
            ],
        }
    )
    await send({"type": "http.response.body", "body": data})


def _authorized(scope) -> bool:
    header = dict(scope.get("headers") or []).get(b"authorization", b"").decode("latin-1")
    scheme, _, presented = header.partition(" ")
    return (
        len(TOKEN) >= 32
        and scheme.lower() == "bearer"
        and hmac.compare_digest(presented.strip().encode(), TOKEN.encode())
    )


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        # The session manager runs once, for the life of the process.
        await receive()
        async with manager.run():
            await send({"type": "lifespan.startup.complete"})
            await receive()
        await send({"type": "lifespan.shutdown.complete"})
        return
    if scope["type"] != "http":
        return
    path = scope["path"]
    if path == "/healthz":
        await _json(send, 200, {"ok": True})
    elif path not in ("/", "/mcp"):
        await _json(send, 404, {"error": "not_found"})
    elif not _authorized(scope):
        print(f"401 {scope['method']} {path}", flush=True)
        await _json(send, 401, {"error": "unauthorized"}, [(b"www-authenticate", b"Bearer")])
    else:
        await manager.handle_request(scope, receive, send)


if __name__ == "__main__":
    if len(TOKEN) < 32:
        raise SystemExit(f"CRONOMETER_HTTP_TOKEN is missing or short; see {HOME / 'env'}")
    # systemd starts this through `docker exec`, whose process outlives the client: the unit stops it
    # by this PID.
    (HOME / "serve.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")
    # Loopback only: the only way in from outside is the tunnel the Worker's VPC binding uses.
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="info")
