"""Give every Slack message Hermes processes the 👀 → ✅/❌ reaction lifecycle.

Hermes's Slack adapter registers a message for reactions only when it is a 1:1 DM or @mentions
the bot (``SlackAdapter._handle_slack_message_impl``: ``if (is_one_to_one_dm or is_mentioned)``).
With ``slack.require_mention: false`` Hermes answers unmentioned channel and thread messages too,
but they never get 👀. This plugin wraps ``_build_message_event`` on the live adapter, which runs
only after every gate (auth, channel, mention, bot) has accepted the message, and registers the
message for the adapter's own reaction lifecycle. The adapter then adds 👀 when processing starts
and swaps it for ✅ or ❌ when processing ends. The gateway acknowledges a successful redirect
with ↪️ on the incoming correction.

An agent's post in a task thread (slack-as-leon's marker with second group ``b075`` for a Grok bot or
``c0de`` for a Codex session; see the ``slack-as-leon-guard`` plugin) skips processing reactions. It is
posted as Leon, and slack22linear reads
Hermes's ✅ on Leon's message in an issue channel as "Hermes answered Leon", which can close the
issue or ping him. Only Leon's own messages should do that.

It lives in ``$HERMES_HOME/plugins`` so it survives Hermes Cloud restarts and image updates, and it
fails closed: if the adapter internals it relies on disappear, it logs a warning and does nothing.
"""

from __future__ import annotations

import functools
import logging
import os

from .._bridge import call


logger = logging.getLogger(__name__)

_PATCHED_ATTR = "_slack_always_react_patched"


def wire(native, adapter) -> None:
    """``register_platform_handler`` factory: patch this adapter instance once."""
    if getattr(adapter, _PATCHED_ATTR, False):
        return
    build = getattr(adapter, "_build_message_event", None)
    track = getattr(adapter, "_track_reacting_message", None)
    enabled = getattr(adapter, "_reactions_enabled", None)
    if not (callable(build) and callable(track) and callable(enabled)):
        logger.warning(
            "slack-always-react: Slack adapter internals changed; 👀 stays limited to DMs and mentions")
        return

    @functools.wraps(build)
    async def build_and_track(event, *args, **kwargs):
        msg_event = await build(event, *args, **kwargs)
        try:
            ts = kwargs.get("ts")
            if call(__file__, "shouldTrack", event or {}, ts, msg_event is not None,
                    bool(ts and msg_event is not None and enabled())):
                track(str(kwargs.get("team_id") or ""), ts)
        except Exception:
            logger.warning("slack-always-react: could not track ts=%s", kwargs.get("ts"), exc_info=True)
        return msg_event

    adapter._build_message_event = build_and_track
    setattr(adapter, _PATCHED_ATTR, True)
    logger.info("slack-always-react: 👀 enabled for every Slack message Hermes processes")


def _install_redirect_ack() -> None:
    """Use a reaction for a successful Slack redirect before the text ack is composed."""
    try:
        from gateway.bot_peer_notices import automatic_notices_allowed
        from gateway.config import Platform
        from gateway.run_busy import GatewayBusySessionMixin
    except ImportError:
        logger.warning("slack-always-react: Hermes's busy acknowledgment handler could not be imported")
        return

    original = getattr(GatewayBusySessionMixin, "_busy_interrupt_and_ack", None)
    if not callable(original):
        logger.warning("slack-always-react: Hermes's busy acknowledgment handler changed")
        return
    if getattr(original, "_leon_redirect_reaction", False):
        return

    @functools.wraps(original)
    async def ack_with_reaction(self, event, session_key, adapter, _busy_state, running_agent, _steer):
        source = event.source
        if source.platform == Platform.SLACK and _steer.redirected and callable(
            getattr(adapter, "_add_reaction", None)
        ):
            # Each correction gets its own receipt, independent of the session's text-ack cooldown.
            if (
                event.message_id
                and not event.internal
                and automatic_notices_allowed(source)
                and os.environ.get("HERMES_GATEWAY_BUSY_ACK_ENABLED", "true").lower() == "true"
                and adapter._reactions_enabled()
                and not adapter._outbound_blocked(source.chat_id, "redirect reaction in")
            ):
                await adapter._add_reaction(
                    source.chat_id, event.message_id, "arrow_right_hook", source.scope_id or ""
                )
            return

        await original(self, event, session_key, adapter, _busy_state, running_agent, _steer)

    ack_with_reaction._leon_redirect_reaction = True
    GatewayBusySessionMixin._busy_interrupt_and_ack = ack_with_reaction


def register(ctx) -> None:
    ctx.register_platform_handler("slack", wire)
    _install_redirect_ack()
