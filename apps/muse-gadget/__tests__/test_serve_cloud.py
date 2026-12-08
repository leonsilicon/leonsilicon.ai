import asyncio
import importlib.util
import logging
import os
from pathlib import Path
import shutil
import signal
import socket
import sys
import tempfile
import threading
from types import ModuleType, SimpleNamespace
import unittest
from unittest import mock

path = Path(__file__).resolve().parents[1] / "@assets" / "serve-cloud.py"
spec = importlib.util.spec_from_file_location("muse_gadget_serve_cloud", path)
serve_cloud = importlib.util.module_from_spec(spec)
spec.loader.exec_module(serve_cloud)

CHAT = "chat-this"
OTHER = "chat-other"


class ServeCloudTests(unittest.TestCase):
    def test_approvals_snapshot_counts_only_pending_approvals_for_this_chat(self):
        events = [
            {"event": "agent.status", "payload": {"session_id": CHAT, "activity_code": "working"}},
            {"event": "task.status", "payload": {"session_id": CHAT, "status": "running", "active_subagent_count": 1}},
            {"event": "task.status", "payload": {"thread_id": OTHER, "status": "pending_user_confirmation"}},
            {"event": "task.status", "payload": {"is_thread": False, "status": "pending_user_confirmation"}},
            {"event": "approvals.snapshot", "payload": {"pending_approvals": [
                {"approval_id": "other-trace", "status": "pending",
                 "runtime_request_trace": {"thread_id": OTHER}},
                {"approval_id": "other-scope", "status": "pending",
                 "scope": {"thread_id": OTHER}},
                {"approval_id": "main-chat", "status": "pending",
                 "scope": {"requester_source": "runtime"}},
                {"approval_id": "schedule", "status": "pending",
                 "scope": {"scope_type": "schedule", "schedule_id": "morning"}},
                {"approval_id": "already-allowed", "status": "allowed",
                 "runtime_request_trace": {"thread_id": CHAT}},
            ]}},
        ]
        live = serve_cloud._scoped_live_from_events(events, CHAT)
        self.assertEqual(live["pending_approval_count"], 0)
        self.assertTrue(live["pending_approvals_scoped"])
        self.assertEqual(live["agent_activity_code"], "working")
        self.assertEqual(live["task_status"], "running")

    def test_approvals_snapshot_counts_matching_side_chat_approvals_across_formats(self):
        events = [
            {"event": "approvals.snapshot", "payload": {"pending": [
                {"approval_id": "a1", "status": "pending",
                 "runtime_request_trace": {"thread_id": CHAT}},
                {"approval_id": "a2", "status": "pending",
                 "scope": {"thread_id": f" {CHAT} "}},
                {"approval_id": "a3", "status": "pending",
                 "scope": {"runtime_request_trace": {"thread_id": CHAT}}},
                {"approval_id": "a4", "status": "pending", "thread_id": CHAT},
                {"approval_id": "other", "status": "pending", "thread_id": OTHER},
            ]}},
        ]
        live = serve_cloud._scoped_live_from_events(events, CHAT)
        self.assertEqual(live["pending_approval_count"], 4)
        self.assertTrue(live["pending_approvals_scoped"])
        self.assertTrue(live["snapshot_received"])

    def test_configure_muse_mcp_patches_stamp_and_live_snapshot(self):
        fake = SimpleNamespace(_stamped=lambda caller, text: f"stamp:{text}", _live_from_events=None)
        serve_cloud.configure_muse_mcp(fake)
        self.assertEqual(fake._stamped("paperclip22muse", "hi"), "hi")
        self.assertIs(fake._live_from_events, serve_cloud._scoped_live_from_events)


class FakeLink:
    """A Gadget link in the middle of a step that must not be cut off: a token refresh."""

    def __init__(self, step_s=0.2, fails=None):
        self.step_s = step_s
        self.fails = fails
        self.stopped = False
        self.saved = False
        self.started = False

    async def run(self):
        self.started = True
        await asyncio.sleep(self.step_s)  # the Muse answers with the new tokens
        self.saved = True
        if self.fails:
            raise self.fails
        while not self.stopped:
            await asyncio.sleep(0.01)

    def stop(self):
        self.stopped = True


class FakeServer:
    def __init__(self, ends=None, after_s=0.0):
        self.ends = ends
        self.after_s = after_s
        self.should_exit = False
        self.sockets = None

    async def serve(self, sockets=None):
        self.sockets = sockets
        waited = 0.0
        while waited < self.after_s and not self.should_exit:
            await asyncio.sleep(0.01)
            waited += 0.01
        if self.ends:
            raise self.ends


class StartAndStopTests(unittest.TestCase):
    def test_a_taken_port_ends_the_start_before_anything_else(self):
        holder = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.addCleanup(holder.close)
        holder.bind(("127.0.0.1", 0))
        holder.listen(1)
        port = holder.getsockname()[1]
        with self.assertRaises(SystemExit) as refused:
            serve_cloud.take_port("127.0.0.1", port)
        self.assertIn("nothing was started", str(refused.exception))

    def test_a_free_port_is_handed_to_the_server_bound(self):
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        listener = serve_cloud.take_port("127.0.0.1", port)
        self.addCleanup(listener.close)
        self.assertEqual(listener.getsockname(), ("127.0.0.1", port))
        link, server = FakeLink(step_s=0), FakeServer()
        asyncio.run(serve_cloud.serve(link, server, listener, stop_s=2))
        self.assertEqual(server.sockets, [listener])

    def test_a_server_that_stops_lets_the_link_finish_its_step(self):
        link, server = FakeLink(step_s=0.2), FakeServer()
        asyncio.run(serve_cloud.serve(link, server, None, stop_s=5))
        self.assertTrue(link.stopped)
        self.assertTrue(link.saved, "the refresh in flight was saved before the process ended")

    def test_a_server_that_exits_at_startup_still_lets_the_link_finish_its_step(self):
        # uvicorn ends a failed startup with sys.exit: the link's answer was thrown away with it.
        link, server = FakeLink(step_s=0.2), FakeServer(ends=SystemExit(3))
        with self.assertRaises(SystemExit):
            asyncio.run(serve_cloud.serve(link, server, None, stop_s=5))
        self.assertTrue(link.saved)

    def test_a_link_that_does_not_stop_in_time_is_cut_off(self):
        link, server = FakeLink(step_s=30), FakeServer()
        asyncio.run(serve_cloud.serve(link, server, None, stop_s=0.1))
        self.assertFalse(link.saved)

    def test_a_process_asked_to_end_while_it_started_starts_no_link(self):
        # A signal that came before the server took over signals used to be thrown away: the link
        # then started, asked the Muse for new tokens, and was ended by force seconds later.
        asked = threading.Event()
        asked.set()
        link, server = FakeLink(step_s=0), FakeServer()
        holder = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        asyncio.run(serve_cloud.serve(link, server, holder, stop_s=1, asked=asked))
        self.assertFalse(link.started)
        self.assertIsNone(server.sockets)
        self.assertEqual(holder.fileno(), -1, "the port is given back")

    def test_a_process_asked_to_end_stops_the_link_at_once_and_does_not_wait_for_the_server(self):
        # The server would take 30 s to close its connections. The link is asked when the process is.
        asked = threading.Event()
        link, server = FakeLink(step_s=0.2), FakeServer(after_s=30)

        async def run():
            asyncio.get_running_loop().call_later(0.05, asked.set)
            started = asyncio.get_running_loop().time()
            await serve_cloud.serve(link, server, None, stop_s=5, asked=asked)
            return asyncio.get_running_loop().time() - started

        took = asyncio.run(run())
        self.assertTrue(link.saved, "the refresh in flight was saved")
        self.assertTrue(link.stopped)
        self.assertTrue(server.should_exit)
        self.assertLess(took, 5)

    def test_the_signals_that_end_a_process_only_note_that_it_was_asked(self):
        before = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
        self.addCleanup(lambda: [signal.signal(sig, handler) for sig, handler in before.items()])
        self.addCleanup(serve_cloud.stop_asked.clear)
        serve_cloud.keep_running_after_signals()
        for sig in before:
            serve_cloud.stop_asked.clear()
            signal.raise_signal(sig)
            self.assertTrue(serve_cloud.stop_asked.is_set(), sig)

    def test_a_link_that_ignores_being_cut_off_does_not_keep_the_process(self):
        class Stubborn(FakeLink):
            async def run(self):
                try:
                    await asyncio.sleep(30)
                except asyncio.CancelledError:
                    pass
                await asyncio.sleep(30)

        gave_up = []
        link, server = Stubborn(), FakeServer()
        original = serve_cloud.CUT_OFF_S
        serve_cloud.CUT_OFF_S = 0.1
        self.addCleanup(setattr, serve_cloud, "CUT_OFF_S", original)

        async def run():
            await serve_cloud.serve(link, server, None, stop_s=0.1, asked=threading.Event(), give_up=gave_up.append)
            # The real `give_up` ends the process. Here the link is left over and ended by hand.
            left = asyncio.all_tasks() - {asyncio.current_task()}
            for task in left:
                task.cancel()
            await asyncio.gather(*left, return_exceptions=True)

        asyncio.run(run())
        self.assertEqual(gave_up, [1])

    def test_a_link_that_fails_takes_the_server_down_and_is_reported(self):
        link, server = FakeLink(step_s=0, fails=ValueError("invalid device description")), FakeServer(after_s=5)
        with self.assertRaises(ValueError):
            asyncio.run(serve_cloud.serve(link, server, None, stop_s=1))
        self.assertTrue(server.should_exit)


class Said(logging.Handler):
    def __init__(self):
        super().__init__()
        self.lines = []

    def emit(self, record):
        self.lines.append(record.getMessage())


class StartTests(unittest.TestCase):
    """`main` with the Gadget SDK, muse-mcp and uvicorn replaced: what a start decides."""

    def start(self, pairing, sdk_token="sdk-token", secret="s" * 40):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, True)
        (root / "state").mkdir()
        (root / "state" / "origin-secret").write_text(secret)

        musegadget = ModuleType("musegadget")
        musegadget.config = SimpleNamespace(
            PAIRING_FILE="pairing.json",
            load_json=lambda name: pairing,
            pairing_problem=lambda saved: (
                None if isinstance(saved, dict) and saved.get("access_token") else "Saved pairing lacks device tokens."
            ),
            sdk_token=lambda: sdk_token,
        )
        musegadget.identity = SimpleNamespace(load_or_create=lambda: "identity")
        service = ModuleType("musegadget.service")
        service.Service = lambda **given: SimpleNamespace(**given)
        muse_mcp = ModuleType("server")
        muse_mcp._OriginSecretGuard = lambda app, secret: (app, secret)
        muse_mcp.mcp = SimpleNamespace(streamable_http_app=lambda **given: "app")
        muse_mcp.TRANSPORT_SECURITY = None
        uvicorn = ModuleType("uvicorn")
        uvicorn.Config = lambda app, **given: SimpleNamespace(app=app, **given)
        uvicorn.Server = lambda config: SimpleNamespace(config=config)

        served = []

        async def serve(gadget, server, listener):
            served.append((gadget, server, listener))

        said = Said()
        serve_cloud.log.addHandler(said)
        self.addCleanup(serve_cloud.log.removeHandler, said)
        path_before = list(sys.path)
        self.addCleanup(lambda: sys.path.__setitem__(slice(None), path_before))
        replaced = {
            "musegadget": musegadget,
            "musegadget.service": service,
            "server": muse_mcp,
            "uvicorn": uvicorn,
        }
        with mock.patch.dict(sys.modules, replaced), mock.patch.dict(os.environ), mock.patch.object(
            serve_cloud, "ROOT", root
        ), mock.patch.object(serve_cloud, "STATE", root / "state"), mock.patch.object(
            serve_cloud, "take_port", lambda: "listener"
        ), mock.patch.object(serve_cloud, "keep_running_after_signals", lambda: None), mock.patch.object(
            serve_cloud, "serve", serve
        ), mock.patch.object(serve_cloud.logging, "basicConfig", lambda **given: None):
            asyncio.run(serve_cloud.main())
        return served, said.lines

    def test_a_start_without_a_pairing_goes_on_and_says_that_it_waits_for_one(self):
        # 2026-12-08: it ended instead, and systemd started it again every 7 seconds, for good.
        for pairing in (None, {}, {"refresh_token": "r"}):
            served, said = self.start(pairing)
            self.assertEqual(len(served), 1, pairing)
            gadget, server, listener = served[0]
            self.assertEqual(listener, "listener")
            self.assertEqual(gadget.sdk_token, "sdk-token")
            # The words the watchdog reads as a lost pairing, so the daemon is told as that.
            self.assertEqual([line for line in said if "needs a saved Muse pairing" in line], said)
            self.assertEqual(len(said), 1, pairing)

    def test_a_start_with_a_pairing_says_nothing_of_it(self):
        served, said = self.start({"access_token": "a", "refresh_token": "r"})
        self.assertEqual(len(served), 1)
        self.assertEqual(said, [])

    def test_a_start_without_what_only_a_new_set_up_brings_back_still_ends(self):
        # Nothing saves these again while the process waits, so waiting would hide the fault.
        paired = {"access_token": "a", "refresh_token": "r"}
        with self.assertRaises(SystemExit) as ended:
            self.start(paired, sdk_token=None)
        self.assertIn("SDK token is missing", str(ended.exception))
        with self.assertRaises(SystemExit) as ended:
            self.start(None, sdk_token=None)
        self.assertIn("SDK token is missing", str(ended.exception))
        with self.assertRaises(SystemExit) as ended:
            self.start(paired, secret="short")
        self.assertIn("origin secret", str(ended.exception))
