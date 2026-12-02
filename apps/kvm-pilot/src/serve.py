"""kvm-pilot's MCP server on the Paperclip host, behind the kvm-pilot.leonsilicon.ai Worker.

kvm-pilot (https://github.com/DustinTrap/kvm-pilot, pinned in pyproject.toml) drives Leon's GL.iNet
Comet, the KVM wired to the Mac mini: screenshots, keyboard, mouse, power, virtual media. Its own
server speaks MCP over stdio only; this file serves the same tools over HTTP for Paperclip and adds:
- the bearer token on every MCP request (the Worker checks it too);
- a TCP forwarder to the Comet's HTTPS port. The Paperclip container reaches the tailnet only through
  the Orca device's userspace tailscaled, which has no proxy, so each connection to
  127.0.0.1:<KVM_PILOT_FORWARD_PORT> is piped through `tailscale nc <Comet> 443`;
- Leon's chosen posture (2026-12-01, "full power"): every control gate open and no per-call approval
  prompt, which a stateless HTTP server could not show anyway.

Run on the Paperclip host by systemd (see the README): .venv/bin/python src/serve.py
"""

import asyncio
import hmac
import json
import os
import threading
from pathlib import Path

HOME = Path(os.environ.get("KVM_PILOT_HOME", "/paperclip/kvm-pilot"))


def _load_env(path: Path) -> None:
    """The lines of `vpx _env-file kvm-pilot-host`: KEY='value', the value literal inside its quotes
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

FORWARD_PORT = int(os.environ.get("KVM_PILOT_FORWARD_PORT", "7443"))
PORT = int(os.environ.get("KVM_PILOT_HTTP_PORT", "7902"))
TOKEN = os.environ.get("KVM_PILOT_HTTP_TOKEN", "")
PUBLIC_HOST = os.environ.get("KVM_PILOT_HTTP_PUBLIC_HOST", "kvm-pilot.leonsilicon.ai")
COMET = os.environ.get("KVM_PILOT_COMET_ADDRESS", "")
TAILSCALE = os.environ.get("KVM_PILOT_TAILSCALE", "/paperclip/orca-device/tailscale/bin/tailscale")
TAILSCALE_SOCKET = os.environ.get(
    "KVM_PILOT_TAILSCALE_SOCKET", "/paperclip/orca-device/tailscale/tailscaled.sock"
)

# kvm-pilot reads its config when imported. The Comet, as seen through the forwarder; its password
# (KVM_PILOT_PASSWD) comes from the env file.
for key, value in {
    "KVM_PILOT_HOST": "127.0.0.1",
    "KVM_PILOT_PORT": str(FORWARD_PORT),
    "KVM_PILOT_SCHEME": "https",
    "KVM_PILOT_DRIVER": "glkvm",
    "KVM_PILOT_USER": "admin",
    "KVM_PILOT_VERIFY_SSL": "false",  # GL ships a self-signed certificate; the tailnet carries it
    "KVM_PILOT_CONFIG": str(HOME / "config.toml"),  # no profiles: everything above is the target
    # Leon, 2026-12-01: full power.
    "KVM_PILOT_MCP_ELICIT": "off",
    "KVM_PILOT_MCP_ALLOW_HID": "1",
    "KVM_PILOT_MCP_ALLOW_POWER": "1",
    "KVM_PILOT_MCP_ALLOW_MEDIA": "1",
    "KVM_PILOT_MCP_ALLOW_SSH": "1",
    "KVM_PILOT_MCP_ALLOW_CONFIG": "1",
    "KVM_PILOT_MCP_ALLOW_APPLIANCE": "1",
}.items():
    os.environ.setdefault(key, value)

import uvicorn  # noqa: E402
from kvm_pilot.mcp import server as kvm  # noqa: E402
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager  # noqa: E402
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except (ConnectionError, OSError):
            pass


async def _forward(client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter) -> None:
    proc = await asyncio.create_subprocess_exec(
        TAILSCALE,
        f"--socket={TAILSCALE_SOCKET}",
        "nc",
        COMET,
        "443",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    upstream = asyncio.create_task(_pipe(client_reader, proc.stdin))
    try:
        await _pipe(proc.stdout, client_writer)
    finally:
        upstream.cancel()
        if proc.returncode is None:
            proc.kill()
        await proc.wait()


def _run_forwarder() -> None:
    """Its own thread and event loop: kvm-pilot's tools block while they wait on the Comet, and that
    traffic comes through here."""

    async def main() -> None:
        server = await asyncio.start_server(_forward, "127.0.0.1", FORWARD_PORT)
        async with server:
            await server.serve_forever()

    asyncio.run(main())


manager = StreamableHTTPSessionManager(
    app=kvm.mcp._mcp_server,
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
        raise SystemExit(f"KVM_PILOT_HTTP_TOKEN is missing or short; see {HOME / 'env'}")
    if not COMET:
        raise SystemExit(f"KVM_PILOT_COMET_ADDRESS is missing; see {HOME / 'env'}")
    # systemd starts this through `docker exec`, whose process outlives the client: the unit stops it
    # by this PID.
    (HOME / "serve.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")
    threading.Thread(target=_run_forwarder, name="comet-forwarder", daemon=True).start()
    # Loopback only: the only way in from outside is the tunnel the Worker's VPC binding uses.
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="info")
