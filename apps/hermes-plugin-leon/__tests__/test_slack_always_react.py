"""Run against a Hermes checkout: ``HERMES_AGENT=~/.hermes/hermes-agent _test`` (see README)."""

from __future__ import annotations

import importlib.util
import sys
import pathlib
from unittest.mock import AsyncMock, MagicMock, call

import pytest

from gateway.config import Platform, PlatformConfig
from gateway.platforms.base import MessageEvent, SessionSource
from gateway.platforms.event import MessageType, ProcessingOutcome
from plugins.platforms.slack.adapter import SlackAdapter

_ROOT = pathlib.Path(__file__).resolve().parents[1]


def _feature(folder: str, name: str | None = None):
    """A fresh copy of one of the leon plugin's features, imported under ``leon`` as Hermes does."""
    if "leon" not in sys.modules:
        root = importlib.util.spec_from_file_location("leon", _ROOT / "__init__.py")
        sys.modules["leon"] = importlib.util.module_from_spec(root)
        root.loader.exec_module(sys.modules["leon"])
    spec = importlib.util.spec_from_file_location(f"leon.{name or folder}", _ROOT / folder / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


plugin = _feature("slack_always_react")


@pytest.fixture()
def adapter(monkeypatch):
    monkeypatch.setenv("SLACK_REQUIRE_MENTION", "false")
    a = SlackAdapter(PlatformConfig(enabled=True, token="***"))
    a._app = MagicMock()
    a._app.client = AsyncMock()
    a._app.client.users_info = AsyncMock(
        return_value={"user": {"is_bot": False, "profile": {"display_name": "Leon"}}})
    a._app.client.reactions_add = AsyncMock()
    a._app.client.reactions_remove = AsyncMock()
    a._bot_user_id = "U_BOT"
    a._running = True
    a.handle_message = AsyncMock()
    return a


def _event(ts: str, **extra) -> dict:
    return {"text": "download the lecture notes", "user": "U_USER", "channel": "C_UNI",
            "channel_type": "channel", "ts": ts, **extra}


def _msg_event(ts: str) -> MessageEvent:
    source = SessionSource(platform=Platform.SLACK, chat_id="C_UNI", chat_type="group", user_id="U_USER")
    return MessageEvent(text="x", message_type=MessageType.TEXT, source=source, message_id=ts)


@pytest.fixture()
def busy_runner(monkeypatch, adapter):
    from gateway.run import GatewayRunner
    from gateway.run_busy import GatewayBusySessionMixin

    monkeypatch.setattr(
        GatewayBusySessionMixin, "_busy_interrupt_and_ack", GatewayBusySessionMixin._busy_interrupt_and_ack
    )
    plugin.register(MagicMock())
    monkeypatch.setenv("HERMES_GATEWAY_BUSY_ACK_ENABLED", "true")
    monkeypatch.setenv("SLACK_REACTIONS", "true")
    runner = GatewayRunner.__new__(GatewayRunner)
    runner._delivery_adapter_for = lambda _source: adapter
    runner._effective_busy_input_mode = lambda _source: "interrupt"
    runner._effective_busy_text_mode = lambda _source: "interrupt"
    runner._steer_text_with_origin = lambda text, _event: text
    return runner


@pytest.mark.asyncio
async def test_busy_slack_redirects_react_to_each_correction(adapter, busy_runner):
    opener = _msg_event("1700000000.000010")
    opener.source.thread_id = opener.message_id
    opener.source.scope_id = "T_UNI"
    corrections = ["1700000000.000011", "1700000000.000012"]
    turn = busy_runner._session_state("slack-thread").turn
    turn.event = opener
    turn.agent = MagicMock(_supports_active_turn_redirect=True)
    turn.agent.redirect.return_value = True
    adapter._get_client = MagicMock(wraps=adapter._get_client)

    for ts in corrections:
        event = MessageEvent(text="Use the newer notes", source=opener.source, message_id=ts)
        assert await busy_runner._hm_busy_preempt(event, event.source, "slack-thread")
        assert opener.reply_anchor_override == ts

    assert turn.agent.redirect.call_count == len(corrections)
    assert adapter._app.client.reactions_add.await_args_list == [
        call(channel="C_UNI", timestamp=ts, name="arrow_right_hook") for ts in corrections
    ]
    assert adapter._get_client.call_args_list == [call("C_UNI", team_id="T_UNI")] * len(corrections)
    adapter._app.client.chat_postMessage.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("setting", ["SLACK_REACTIONS", "HERMES_GATEWAY_BUSY_ACK_ENABLED"])
async def test_busy_redirect_respects_ack_settings(adapter, busy_runner, monkeypatch, setting):
    monkeypatch.setenv(setting, "false")
    event = _msg_event("1700000000.000013")
    state = busy_runner._session_state("slack-thread")
    outcome = busy_runner._BusySteerOutcome("interrupt", False, False, False, True)

    await busy_runner._busy_interrupt_and_ack(event, "slack-thread", adapter, state, None, outcome)

    adapter._app.client.reactions_add.assert_not_awaited()
    adapter._app.client.chat_postMessage.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(("platform", "mode", "redirected"), [
    (Platform.SLACK, "queue", False),
    (Platform.SLACK, "interrupt", False),
    (Platform.TELEGRAM, "interrupt", True),
])
async def test_other_busy_acks_still_send_text(adapter, busy_runner, platform, mode, redirected):
    event = _msg_event("1700000000.000014")
    event.source.platform = platform
    state = busy_runner._session_state("busy")
    outcome = busy_runner._BusySteerOutcome(mode, False, False, False, redirected)
    busy_runner._compose_busy_ack_message = MagicMock(return_value="busy acknowledgment")
    busy_runner._send_busy_ack_reply = AsyncMock()

    await busy_runner._busy_interrupt_and_ack(event, "busy", adapter, state, None, outcome)

    busy_runner._send_busy_ack_reply.assert_awaited_once_with(event, adapter, "busy acknowledgment")
    adapter._app.client.reactions_add.assert_not_awaited()


@pytest.mark.asyncio
async def test_stock_adapter_skips_unmentioned_channel_message(adapter):
    """Documents the upstream behavior this plugin changes."""
    await adapter._handle_slack_message(_event("1700000000.000001"))
    adapter.handle_message.assert_awaited_once()
    assert not adapter._reacting_message_ids


@pytest.mark.asyncio
async def test_unmentioned_channel_message_gets_eyes_then_check(adapter):
    plugin.wire(None, adapter)
    ts = "1700000000.000002"
    await adapter._handle_slack_message(_event(ts))
    adapter.handle_message.assert_awaited_once()

    await adapter.on_processing_start(_msg_event(ts))
    await adapter.on_processing_complete(_msg_event(ts), ProcessingOutcome.SUCCESS)

    added = [c.kwargs["name"] for c in adapter._app.client.reactions_add.call_args_list]
    removed = [c.kwargs["name"] for c in adapter._app.client.reactions_remove.call_args_list]
    assert added == ["eyes", "white_check_mark"]
    assert removed == ["eyes"]
    assert not adapter._reacting_message_ids


@pytest.mark.asyncio
async def test_unmentioned_thread_reply_is_tracked(adapter):
    plugin.wire(None, adapter)
    ts = "1700000000.000004"
    await adapter._handle_slack_message(_event(ts, thread_ts="1700000000.000003"))
    assert any(ts in marker for marker in map(str, adapter._reacting_message_ids))


@pytest.mark.asyncio
async def test_gated_message_is_not_tracked(adapter, monkeypatch):
    monkeypatch.setenv("SLACK_REQUIRE_MENTION", "true")
    plugin.wire(None, adapter)
    await adapter._handle_slack_message(_event("1700000000.000005"))
    adapter.handle_message.assert_not_awaited()
    assert not adapter._reacting_message_ids


@pytest.mark.asyncio
async def test_reactions_disabled_is_respected(adapter, monkeypatch):
    monkeypatch.setenv("SLACK_REACTIONS", "false")
    plugin.wire(None, adapter)
    await adapter._handle_slack_message(_event("1700000000.000006"))
    assert not adapter._reacting_message_ids


def test_wire_is_idempotent(adapter):
    plugin.wire(None, adapter)
    patched = adapter._build_message_event
    plugin.wire(None, adapter)
    assert adapter._build_message_event is patched


def test_missing_internals_fail_closed(caplog):
    class Bare:
        pass

    bare = Bare()
    plugin.wire(None, bare)
    assert not hasattr(bare, "_build_message_event")
    assert "internals changed" in caplog.text


@pytest.mark.asyncio
async def test_grok_bot_post_is_answered_without_reactions(adapter):
    """A Grok bot's post (slack-as-leon marker, group b075) is Leon's only in name: no 👀/✅."""
    plugin.wire(None, adapter)
    ts = "1700000000.000030"
    await adapter._handle_slack_message(_event(
        ts, thread_ts="1700000000.000003", client_msg_id="de1e6a7e-b075-45d1-94bb-f80359112347"))
    adapter.handle_message.assert_awaited_once()
    assert not any(ts in marker for marker in map(str, adapter._reacting_message_ids))


@pytest.mark.asyncio
async def test_codex_post_is_answered_without_reactions(adapter):
    plugin.wire(None, adapter)
    ts = "1700000000.000031"
    await adapter._handle_slack_message(_event(
        ts, thread_ts="1700000000.000003", client_msg_id="de1e6a7e-c0de-45d1-94bb-f80359112347"))
    adapter.handle_message.assert_awaited_once()
    assert not any(ts in marker for marker in map(str, adapter._reacting_message_ids))
