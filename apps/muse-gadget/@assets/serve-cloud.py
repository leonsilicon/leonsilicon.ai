"""Run Meta's Gadget registration and private muse-mcp on the same machine."""
from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
import signal
import socket
import sys
import threading

# Where this launcher is installed: /paperclip/muse-gadget on the Paperclip host (its unit sets
# MUSE_GADGET_HOME), /opt/data/muse-gadget on Hermes Cloud.
ROOT = Path(
    os.environ.get("MUSE_GADGET_HOME")
    or os.environ.get("HERMES_MUSE_GADGET_DIR")
    or Path(__file__).resolve().parent
)
STATE = ROOT / "state"
HOST, PORT = "127.0.0.1", 7899
# How long a stopping launcher lets the link finish its step. A token refresh takes 15 s at most.
LINK_STOP_S = 20
# How long the server may take to close its connections. An agent's open stream never closes by
# itself, and the process must be gone before whoever stops it loses patience (25 s on Paperclip).
SERVER_STOP_S = 2
# How long a link that was cut off may take to end.
CUT_OFF_S = 2
# Set by a signal that asks the process to end, whenever it comes.
stop_asked = threading.Event()
log = logging.getLogger("serve-cloud")


def _approval_chat(approval):
    if not isinstance(approval, dict):
        return None
    scope = approval.get("scope") if isinstance(approval.get("scope"), dict) else {}
    trace = approval.get("runtime_request_trace")
    scope_trace = scope.get("runtime_request_trace")
    thread = scope.get("thread")
    session = scope.get("session")
    candidates = (
        trace.get("thread_id") if isinstance(trace, dict) else None,
        trace.get("session_id") if isinstance(trace, dict) else None,
        scope_trace.get("thread_id") if isinstance(scope_trace, dict) else None,
        scope_trace.get("session_id") if isinstance(scope_trace, dict) else None,
        approval.get("thread_id"),
        approval.get("session_id"),
        scope.get("thread_id"),
        scope.get("session_id"),
        thread.get("id") if isinstance(thread, dict) else None,
        session.get("id") if isinstance(session, dict) else None,
    )
    for value in candidates:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _event_matches_chat(payload, chat_id):
    if payload.get("is_thread") is False:
        return False
    for key in ("thread_id", "session_id"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip() and value.strip() != chat_id:
            return False
    return True


def _scoped_live_from_events(events, chat_id):
    """Filter Muse's account-wide approvals.snapshot and status events to chat_id."""
    agent_code = agent_text = task_status = subagents = pending = None
    snapshot_received = False
    for ev in events:
        name = ev.get("event")
        payload = ev.get("payload")
        if not isinstance(payload, dict):
            continue
        if name == "agent.status" and _event_matches_chat(payload, chat_id):
            snapshot_received = True
            agent_code = payload.get("activity_code")
            agent_text = payload.get("activity_text")
        elif name == "task.status" and _event_matches_chat(payload, chat_id):
            snapshot_received = True
            task_status = payload.get("status")
            subagents = payload.get("active_subagent_count")
        elif name == "approvals.snapshot":
            snapshot_received = True
            approvals = payload.get("pending_approvals")
            if approvals is None:
                approvals = payload.get("pending")
            if isinstance(approvals, list):
                pending = sum(
                    1
                    for item in approvals
                    if isinstance(item, dict)
                    and (item.get("status") or "pending") == "pending"
                    and _approval_chat(item) == chat_id
                )
            else:
                pending = None
    return {
        "agent_activity_code": agent_code,
        "agent_activity_text": agent_text,
        "task_status": task_status,
        "active_subagent_count": subagents,
        "pending_approval_count": pending,
        "pending_approvals_scoped": True,
        "snapshot_received": snapshot_received,
    }


def configure_muse_mcp(muse_mcp):
    # hermes22muse sends Muse the user's own words, so this private server leaves out muse-mcp's
    # provenance stamp ("⟦via muse-mcp · from …⟧ ") on everything it sends.
    muse_mcp._stamped = lambda caller, text: text
    # Muse's approvals.snapshot lists pending approvals for every chat in the account; count only
    # the approvals that belong to the requested chat so another side chat never blocks it.
    muse_mcp._live_from_events = _scoped_live_from_events


def take_port(host: str = HOST, port: int = PORT) -> socket.socket:
    """Binds the server's port, or ends the process before anything else has started.

    The Gadget link refreshes its tokens as it starts, and the Muse replaces the saved pair as it
    answers. On 2026-12-07 the last process still held the port: uvicorn found out after the link
    had asked, exited, and the answer was thrown away. The Muse then refused the old tokens and the
    pairing was gone. So the port is taken first, and a start that cannot take it asks nothing.
    """
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        listener.bind((host, port))
    except OSError as error:
        listener.close()
        raise SystemExit(f"{host}:{port} is taken ({error}); nothing was started") from None
    return listener


async def serve(
    gadget,
    server,
    listener: socket.socket | None,
    stop_s: float = LINK_STOP_S,
    asked: threading.Event = stop_asked,
    give_up=os._exit,
) -> None:
    """Runs the Gadget link beside the server and ends them together.

    The link is not cut off in the middle of a step, however the server ended: a token refresh
    whose answer is thrown away loses the pairing (see `take_port`). It is asked to stop and given
    `stop_s` to finish what it is doing.

    It is asked as soon as the process is: the server can take long to close its connections, and
    whoever stops the process waits only so long before it ends it by force. A process asked to end
    while it was still starting starts no link at all.
    """
    if asked.is_set():
        if listener is not None:
            listener.close()
        return
    link = asyncio.ensure_future(gadget.run())
    # A link that ends by itself, such as on a bad device description, takes the server with it.
    link.add_done_callback(lambda _: setattr(server, "should_exit", True))

    async def stop_together() -> None:
        while not (asked.is_set() or server.should_exit or link.done()):
            await asyncio.sleep(0.1)
        server.should_exit = True
        gadget.stop()

    watcher = asyncio.ensure_future(stop_together())
    try:
        await server.serve(sockets=[listener])
    finally:
        watcher.cancel()
        gadget.stop()
        await asyncio.wait({link}, timeout=stop_s)
        if not link.done():
            link.cancel()
            await asyncio.wait({link}, timeout=CUT_OFF_S)
        if not link.done():
            # It ignores being cut off, and leaving the loop would wait for it for ever.
            give_up(1)
    if link.done() and not link.cancelled() and link.exception() is not None:
        raise link.exception()


def keep_running_after_signals() -> None:
    """Makes SIGTERM, SIGINT and SIGHUP end the process through `serve`, not at once.

    Python's own handlers end the process on the spot, in the middle of the link's last step. These
    only note that it was asked: `serve` sees the note, whether it came before the server started,
    while it ran (uvicorn handles SIGTERM and SIGINT itself then, and sends them on to these once it
    has shut down) or as a signal uvicorn does not handle.
    """
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda *_: stop_asked.set())


class NoHostCommands:
    def specs(self, **kwargs):
        return {}

    def run(self, name, params, timeout_ms=None):
        return {"ok": False, "error": "unsupported command"}


async def main():
    listener = take_port()
    keep_running_after_signals()
    os.environ["MUSEGADGET_STATE_DIR"] = str(STATE)
    os.environ["SIDECHAT_DIRECTORY_FILE"] = str(ROOT / "directory.json")
    os.environ["SIDECHAT_AUDIT_LOG"] = str(ROOT / "mcp-audit.log")
    os.environ["BIND_HOST"] = "127.0.0.1"
    sys.path.insert(0, str(ROOT / "muse-mcp"))

    import server as muse_mcp
    import uvicorn
    from musegadget import config, identity
    from musegadget.service import Service

    configure_muse_mcp(muse_mcp)
    logging.basicConfig(level=logging.INFO)
    logging.getLogger("websockets").setLevel(logging.WARNING)
    pairing = config.load_json(config.PAIRING_FILE)
    if config.pairing_problem(pairing):
        # The link looks for a pairing every 30 seconds and takes it up once one is saved, so the
        # start goes on. It used to end here, and where systemd starts the launcher again that
        # became a start every 7 seconds for as long as nobody paired (2026-12-08).
        log.warning("The Gadget needs a saved Muse pairing; the link waits for one")
    sdk_token = config.sdk_token()
    if not sdk_token:
        raise SystemExit("The Gadget SDK token is missing")
    secret = (STATE / "origin-secret").read_text().strip()
    if len(secret) < 32:
        raise SystemExit("The MCP origin secret is missing or invalid")

    gadget = Service(
        identity=identity.load_or_create(),
        executor=NoHostCommands(),
        sdk_token=sdk_token,
        display_name="Hermes Cloud",
        guide=None,
    )
    app = muse_mcp._OriginSecretGuard(muse_mcp.mcp.streamable_http_app(
        transport_security=muse_mcp.TRANSPORT_SECURITY,
        host="127.0.0.1",
    ), secret)
    mcp = uvicorn.Server(
        uvicorn.Config(
            app,
            host=HOST,
            port=PORT,
            access_log=False,
            timeout_graceful_shutdown=SERVER_STOP_S,
        )
    )
    await serve(gadget, mcp, listener)


if __name__ == "__main__":
    asyncio.run(main())
