import asyncio
import importlib.util
from pathlib import Path
import socket
from types import SimpleNamespace
import unittest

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
        self.assertEqual(fake._stamped("hermes22muse", "hi"), "hi")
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

    def test_a_link_that_fails_takes_the_server_down_and_is_reported(self):
        link, server = FakeLink(step_s=0, fails=ValueError("invalid device description")), FakeServer(after_s=5)
        with self.assertRaises(ValueError):
            asyncio.run(serve_cloud.serve(link, server, None, stop_s=1))
        self.assertTrue(server.should_exit)
