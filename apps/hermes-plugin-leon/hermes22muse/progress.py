"""Open and update the Slack message that hosts an issue's collaboration thread."""

import asyncio
import functools
from html import escape
import json
import logging
import os
import re
import time
import uuid
from weakref import WeakValueDictionary

from .._bridge import call

LOG = logging.getLogger(__name__)


def control_command(line):
    bot = os.environ.get("AUTOLINEAR_BOT_USER_ID", "").strip()
    mention = r"@Autolinear\b"
    if re.fullmatch(r"[UW][A-Z0-9]+", bot):
        mention += rf"|<@{bot}(?:\|[^>]*)?>"
    match = re.fullmatch(rf"\s*(?:{mention})[\s:,]*(\S[^\r\n]*)", line, re.IGNORECASE)
    return match.group(1).strip() if match else None


def split_control_answer(text):
    """Move standalone command lines to the thread, including commands from older prompts."""
    answer, commands = [], []
    fence = None
    for line in text.splitlines(keepends=True):
        delimiter = re.match(r"^\s*(```+|~~~+)", line)
        if delimiter:
            marker = delimiter.group(1)[0]
            fence = marker if fence is None else None if fence == marker else fence
        words = control_command(line) if fence is None else None
        if words is not None:
            commands.append(words)
        else:
            answer.append(line)
    return "".join(answer).strip(), commands


async def _post_note(slack, job, text, key, *, formatted=False):
    if formatted:
        block_text = {"type": "mrkdwn", "text": text, "verbatim": True}
    else:
        block_text = {"type": "plain_text", "text": text}
    blocks = [{"type": "section", "block_id": f"hermes-task-progress-note/{key}", "text": block_text}]
    ts, _ = await slack.post(job, text if formatted else escape(text, quote=False), key, False, None,
                             blocks=blocks)
    return ts


class Progress:
    def __init__(self, connection):
        self.connection = connection
        self._opening = WeakValueDictionary()
        with connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS progress (
                    team TEXT, channel TEXT, root TEXT, version INTEGER NOT NULL DEFAULT 0,
                    published INTEGER NOT NULL DEFAULT 0, due REAL NOT NULL DEFAULT 0,
                    card TEXT, summary TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(team, channel, root)
                );
                CREATE TABLE IF NOT EXISTS progress_reports (
                    team TEXT, channel TEXT, root TEXT, agent TEXT, ts TEXT NOT NULL,
                    revision TEXT NOT NULL, text TEXT NOT NULL,
                    PRIMARY KEY(team, channel, root, agent)
                );
                CREATE TABLE IF NOT EXISTS progress_notes (
                    id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL,
                    team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, text TEXT NOT NULL,
                    due REAL NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS progress_notes_pending
                    ON progress_notes(team, channel, root, id) WHERE published=0;
                -- Leon's later top-level messages in an issue channel. Their turns run in the card's
                -- thread, for its context, but their answers never change the card.
                CREATE TABLE IF NOT EXISTS progress_follow_ups (
                    team TEXT, channel TEXT, ts TEXT, root TEXT NOT NULL,
                    PRIMARY KEY(team, channel, ts)
                );
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(progress)")}
            if "answer" not in columns:
                db.execute("ALTER TABLE progress ADD COLUMN answer TEXT NOT NULL DEFAULT ''")
            if "plan" not in columns:
                db.execute("ALTER TABLE progress ADD COLUMN plan TEXT NOT NULL DEFAULT ''")
            if "request" not in columns:
                # Leon's message that opened the card: the turn that owes him a plan.
                db.execute("ALTER TABLE progress ADD COLUMN request TEXT")
            if "control" not in columns:
                db.execute("ALTER TABLE progress ADD COLUMN control TEXT")
            if "delivery" not in {row["name"] for row in db.execute("PRAGMA table_info(progress_notes)")}:
                db.execute("ALTER TABLE progress_notes ADD COLUMN delivery TEXT NOT NULL DEFAULT 'note'")

    async def open_thread(self, slack, team, channel, request=None, *, lookup=None):
        """Return the issue's thread, posting the top-level progress message on first use.

        Any other top-level ``request`` is a follow-up: it joins the thread's conversation, but its
        answer goes to the channel and leaves the card alone (Leon's rule, 2026-11-26)."""
        async with self._opening.setdefault((team, channel), asyncio.Lock()):
            with self.connection() as db:
                existing = db.execute(
                    "SELECT root, card, request, control FROM progress WHERE team=? AND channel=? "
                    "ORDER BY control IS NOT NULL DESC, COALESCE(root=card, 0) DESC, root DESC LIMIT 1",
                    (team, channel),
                ).fetchone()
            # Existing handoffs keep their threads. An existing Hermes-owned parent can become the
            # Control Thread in place, so its replies and links are preserved.
            if lookup is None or (existing and existing["control"] is not None):
                issue = None
            else:
                issue = (await lookup([channel])).get(channel, {})
            ts = ((issue or {}).get("root") or
                  (existing["root"] if existing and (existing["root"] == existing["card"] or lookup is None) else None))
            if not ts:
                ts = await self._publish(slack, dict(team=team, channel=channel, root=None, card=None,
                                                    summary="", reports=[], answer="", plan="",
                                                    control=issue))
            with self.connection() as db:
                db.execute("INSERT OR IGNORE INTO progress(team, channel, root, card, request, control) "
                           "VALUES (?, ?, ?, ?, ?, ?)",
                           (team, channel, ts, ts, request, json.dumps(issue) if issue is not None else None))
                if existing and request and request != existing["request"]:
                    db.execute("INSERT OR IGNORE INTO progress_follow_ups(team, channel, ts, root) "
                               "VALUES (?, ?, ?, ?)", (team, channel, request, ts))
                if issue is not None and existing and existing["root"] == ts:
                    self._save_control(db, (team, channel, ts), issue)
            if issue is not None and issue.get("root") != ts:
                registered = (await lookup([channel], register={"channel": channel, "root": ts})).get(channel)
                if registered:
                    if registered["root"] != ts:
                        with self.connection() as db:
                            db.execute("UPDATE progress SET control=NULL WHERE team=? AND channel=? AND root=?",
                                       (team, channel, ts))
                            ts = registered["root"]
                            db.execute("INSERT OR IGNORE INTO progress(team, channel, root, card, request) "
                                       "VALUES (?, ?, ?, ?, ?)", (team, channel, ts, ts, request))
                    with self.connection() as db:
                        self._save_control(db, (team, channel, ts), registered)
            return ts

    @staticmethod
    def _save_control(db, route, issue):
        encoded = json.dumps(issue, sort_keys=True)
        db.execute("UPDATE progress SET control=?, version=version+1, due=0 "
                   "WHERE team=? AND channel=? AND root=? AND control IS NOT ?",
                   (encoded, *route, encoded))

    async def refresh_control_threads(self, lookup):
        with self.connection() as db:
            entries = db.execute("SELECT team, channel, root FROM progress "
                                 "WHERE control IS NOT NULL ORDER BY channel, root DESC").fetchall()
        by_channel = {}
        for team, channel, root in entries:
            by_channel.setdefault(channel, []).append((team, channel, root))
        channels = list(by_channel)
        for start in range(0, len(channels), 100):
            records = await lookup(channels[start:start + 100])
            for channel, issue in records.items():
                routes = by_channel[channel]
                if issue.get("root") is None:
                    root = routes[0][2]
                    issue = (await lookup([channel], register={"channel": channel, "root": root})).get(channel)
                if not issue or not issue.get("root"):
                    continue
                for team, _, root in routes:
                    if issue["root"] != root:
                        continue
                    with self.connection() as db:
                        self._save_control(db, (team, channel, root), issue)

    def is_control(self, route):
        with self.connection() as db:
            return db.execute("SELECT 1 FROM progress WHERE team=? AND channel=? AND root=? "
                              "AND control IS NOT NULL", route).fetchone() is not None

    def needs_plan(self, route, request):
        """Whether ``request`` opened this card and Hermes hasn't said yet what it will do."""
        with self.connection() as db:
            return db.execute("SELECT 1 FROM progress WHERE team=? AND channel=? AND root=? AND card=root "
                              "AND request=? AND plan=''", (*route, request)).fetchone() is not None

    def set_plan(self, route, plan):
        with self.connection() as db:
            self._changed(db, route)
            db.execute("UPDATE progress SET plan=? WHERE team=? AND channel=? AND root=?", (plan, *route))

    def is_follow_up(self, team, channel, ts):
        """Whether Leon wrote ``ts`` at the top of the channel after the card opened."""
        with self.connection() as db:
            return db.execute("SELECT 1 FROM progress_follow_ups WHERE team=? AND channel=? AND ts=?",
                              (team, channel, ts)).fetchone() is not None

    def is_thread(self, team, channel, root):
        with self.connection() as db:
            return db.execute("SELECT 1 FROM progress WHERE team=? AND channel=? AND root=? AND card=root",
                              (team, channel, root)).fetchone() is not None

    @staticmethod
    def _changed(db, route):
        db.execute("INSERT OR IGNORE INTO progress(team, channel, root) VALUES (?, ?, ?)", route)
        db.execute("UPDATE progress SET version=version+1 WHERE team=? AND channel=? AND root=? "
                   "AND control IS NULL", route)

    def report(self, db, route, agent, ts, revision, text):
        changed = db.execute("""
            INSERT INTO progress_reports(team, channel, root, agent, ts, revision, text)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(team, channel, root, agent) DO UPDATE
            SET ts=excluded.ts, revision=excluded.revision, text=excluded.text
            WHERE excluded.ts > progress_reports.ts OR
                  (excluded.ts = progress_reports.ts AND excluded.revision > progress_reports.revision)
        """, (*route, agent, ts, revision, text[:4000])).rowcount
        if changed:
            self._changed(db, route)

    def edit_report(self, route, agent, ts, revision, text):
        with self.connection() as db:
            changed = db.execute("UPDATE progress_reports SET revision=?, text=? "
                                 "WHERE team=? AND channel=? AND root=? AND agent=? AND ts=? AND revision<?",
                                 (revision, text[:4000], *route, agent, ts, revision)).rowcount
            if changed:
                self._changed(db, route)

    def update(self, route, summary):
        with self.connection() as db:
            self._set_summary(db, route, summary)

    def _set_summary(self, db, route, summary):
        self._changed(db, route)
        db.execute("UPDATE progress SET summary=?, answer='' WHERE team=? AND channel=? AND root=?",
                   (summary, *route))

    def queue_note(self, route, request, summary, *, thread_only=False, delivery="note"):
        identity = [*route, request, summary]
        if delivery != "note":
            identity.append(delivery)
        key = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(identity)))
        with self.connection() as db:
            added = db.execute("INSERT OR IGNORE INTO progress_notes(key, team, channel, root, text, delivery) "
                               "VALUES (?, ?, ?, ?, ?, ?)", (key, *route, summary, delivery)).rowcount
            if added and delivery == "note" and not thread_only:
                self._set_summary(db, route, summary)
        return bool(added)

    def has_card(self, route):
        with self.connection() as db:
            return db.execute("SELECT 1 FROM progress WHERE team=? AND channel=? AND root=? AND card IS NOT NULL",
                              route).fetchone() is not None

    def finish(self, route, answer):
        with self.connection() as db:
            db.execute("UPDATE progress SET version=version+(control IS NULL), summary='', answer=? "
                       "WHERE team=? AND channel=? AND root=? AND answer!=?", (answer, *route, answer))

    def recent(self, team, channel):
        with self.connection() as db:
            return [dict(row) for row in db.execute(
                "SELECT root, card, summary FROM progress WHERE team=? AND channel=? "
                "ORDER BY root DESC LIMIT 8", (team, channel))]

    def read(self, route):
        with self.connection() as db:
            db.execute("BEGIN")
            card = db.execute("SELECT * FROM progress WHERE team=? AND channel=? AND root=?", route).fetchone()
            if card is None:
                return None
            reports = db.execute("SELECT agent, ts, text FROM progress_reports "
                                 "WHERE team=? AND channel=? AND root=? ORDER BY agent", route)
            return {**dict(card), "reports": [dict(row) for row in reports]}

    async def flush(self, slack):
        with self.connection() as db:
            routes = db.execute("SELECT team, channel, root FROM progress "
                                "WHERE version > published AND due <= ? ORDER BY due LIMIT 8",
                                (time.time(),)).fetchall()
        for route in map(tuple, routes):
            entry = self.read(route)
            try:
                ts = await self._publish(slack, entry)
            except Exception as exc:
                response = getattr(exc, "response", None)
                code = (getattr(response, "data", None) or {}).get("error")
                headers = getattr(response, "headers", {}) or {}
                delay = call(__file__, "retryDelay", 0, str(headers.get("Retry-After", "")))
                with self.connection() as db:
                    db.execute("UPDATE progress SET due=?, card=CASE WHEN ? AND card!=root THEN NULL ELSE card END "
                               "WHERE team=? AND channel=? AND root=?",
                               (time.time() + max(delay, 15), code == "message_not_found", *route))
                LOG.warning("Slack task progress delivery deferred for %s:%s (%s)",
                            entry["channel"], entry["root"], code or type(exc).__name__)
            else:
                with self.connection() as db:
                    db.execute("UPDATE progress SET card=?, published=?, due=0 "
                               "WHERE team=? AND channel=? AND root=?",
                               (ts, entry["version"], *route))
        await self._flush_notes(slack)

    async def _flush_notes(self, slack):
        with self.connection() as db:
            notes = db.execute("""
                SELECT * FROM progress_notes note WHERE published=0 AND due <= ? AND NOT EXISTS (
                    SELECT 1 FROM progress_notes earlier WHERE earlier.published=0 AND earlier.id < note.id
                    AND earlier.team=note.team AND earlier.channel=note.channel AND earlier.root=note.root
                ) ORDER BY id LIMIT 8
            """, (time.time(),)).fetchall()
        for note in notes:
            try:
                if note["delivery"] == "channel":
                    await slack.post({**dict(note), "root": None}, note["text"], note["key"], False, None,
                                     mrkdwn=True)
                elif note["delivery"] == "command":
                    entry = self.read((note["team"], note["channel"], note["root"]))
                    if entry is None or json.loads(entry["control"] or "{}").get("root") != note["root"]:
                        with self.connection() as db:
                            db.execute("UPDATE progress_notes SET due=? WHERE id=?", (time.time() + 15, note["id"]))
                        continue
                    bot = os.environ.get("AUTOLINEAR_BOT_USER_ID", "").strip()
                    mention = f"<@{bot}>" if re.fullmatch(r"[UW][A-Z0-9]+", bot) else "@Autolinear"
                    await slack.post(note, f"{mention} {note['text']}", note["key"], False, None, mrkdwn=True)
                else:
                    await _post_note(slack, note, note["text"], note["key"])
            except Exception as exc:
                headers = getattr(getattr(exc, "response", None), "headers", {}) or {}
                delay = call(__file__, "retryDelay", 0, str(headers.get("Retry-After", "")))
                with self.connection() as db:
                    db.execute("UPDATE progress_notes SET due=? WHERE id=?",
                               (time.time() + max(delay, 15), note["id"]))
                LOG.warning("Slack task note delivery deferred for %s:%s (%s)",
                            note["channel"], note["root"], type(exc).__name__)
            else:
                with self.connection() as db:
                    db.execute("UPDATE progress_notes SET published=1 WHERE id=?", (note["id"],))

    async def _publish(self, slack, entry):
        channel, root = entry["channel"], entry["root"]
        client = slack.client(entry)
        control = entry.get("control")
        if control is not None:
            issue = json.loads(control) if isinstance(control, str) else control
            message = call(__file__, "controlThreadMessage", issue, entry.get("version", 0))
        else:
            thread_link = root if root != entry["card"] else None
            answer = entry["answer"]
            parts = slack.adapter.truncate_message(answer, 2900) if len(answer) > 2900 else [answer]
            message = call(__file__, "progressMessage", channel, thread_link, entry["summary"], entry["reports"],
                           answer, entry["plan"], entry.get("version", 0), parts)
        args = dict(channel=channel, link_names=False, **message)
        if entry["card"]:
            response = await asyncio.wait_for(client.chat_update(ts=entry["card"], **args), 15)
        else:
            key = str(uuid.uuid5(uuid.NAMESPACE_URL, f"slack-task-progress/{entry['team']}/{channel}/{root}"))
            response = await asyncio.wait_for(client.chat_postMessage(
                client_msg_id=key, unfurl_links=False, unfurl_media=False, **args), 15)
        if (not response.get("ok") or response.get("channel") != channel or not response.get("ts")
                or (entry["card"] and response["ts"] != entry["card"])):
            raise RuntimeError("Slack returned no matching progress message")
        return response["ts"]


def wire_progress_delivery(slack, progress, owner=""):
    """Keep working notes in the Control Thread and deliver answers and attachments in the channel."""
    adapter = slack.adapter
    send = getattr(adapter, "send", None)
    draft = getattr(adapter, "send_draft", None)
    final = getattr(adapter, "send_final_ledgered", None)
    if not (callable(send) and callable(final)):
        return lambda: None

    from gateway.platforms.base import SendResult

    active = True

    def card_route(chat_id, metadata):
        if active and metadata and metadata.get("slack_team_id") and metadata.get("thread_id"):
            route = (metadata["slack_team_id"], chat_id, metadata["thread_id"])
            if not adapter._outbound_blocked(chat_id, "Slack task progress") and progress.has_card(route):
                return route
        return None

    def channel_metadata(metadata):
        return {key: value for key, value in metadata.items()
                if key not in ("thread_id", "thread_ts", "reply_to_message_id", "_hermes_task_answer")}

    @functools.wraps(send)
    async def send_to_progress(chat_id, content, reply_to=None, metadata=None):
        if metadata and metadata.get("_hermes_task_ephemeral"):
            return await send(chat_id, content, reply_to=reply_to, metadata=metadata)
        route = card_route(chat_id, metadata)
        if route and progress.is_control(route) and not metadata.get("_interim_send"):
            if metadata.get("expect_edits"):
                return SendResult(success=False, error="Control Thread delivery uses completed replies")
            if metadata.get("notify") or metadata.get("_hermes_task_answer"):
                answer, commands = split_control_answer(content)
                if call(__file__, "publishTaskAnswer", answer):
                    await adapter.stop_typing(chat_id, metadata=metadata)
                    result = await send(chat_id, answer, reply_to=None, metadata=channel_metadata(metadata))
                    if result.success:
                        progress.finish(route, answer)
                else:
                    result = await send(chat_id, answer, reply_to=reply_to, metadata=metadata)
                if commands and result.success:
                    anchor = metadata.get("reply_to_message_id") or reply_to
                    progress.queue_note(route, anchor, commands[-1], delivery="command")
                return result
        if metadata and (metadata.get("_interim_send") or not (
                metadata.get("notify") or metadata.get("expect_edits") or metadata.get("_hermes_task_answer"))):
            route = card_route(chat_id, metadata)
            if route and call(__file__, "publishTaskAnswer", content):
                # The gateway also sends commentary via its status path without an interim flag.
                # Both paths use the same marker as a queued progress note.
                team, channel, root = route
                job = dict(team=team, channel=channel, root=root)
                text = adapter.format_message(content).strip()
                if not text:
                    return SendResult(success=True)
                parts = adapter.truncate_message(text, 2900) if len(text) > 2900 else [text]
                try:
                    ts = None
                    for part in parts:
                        ts = await _post_note(slack, job, part, str(uuid.uuid4()), formatted=True)
                    return SendResult(success=True, message_id=ts)
                except Exception as exc:
                    LOG.warning("Slack task commentary delivery failed for %s:%s (%s)",
                                channel, root, type(exc).__name__)
                    return SendResult(success=False, error=str(exc))
            return await send(chat_id, content, reply_to=reply_to, metadata=metadata)
        if metadata and (metadata.get("expect_edits") or
                         (metadata.get("notify") and (metadata.get("reply_to_message_id") or
                                                      metadata.get("_hermes_task_answer")))):
            route = card_route(chat_id, metadata)
            if route:
                if metadata.get("expect_edits"):
                    # The edit-stream consumer will deliver the completed text at the end of the turn.
                    return SendResult(success=False, error="Task progress uses completed replies")
                if call(__file__, "publishTaskAnswer", content):
                    # The reply anchor is the message being answered, also after a redirected turn.
                    anchor = metadata.get("reply_to_message_id") or reply_to
                    flat = {key: value for key, value in metadata.items()
                            if key not in ("thread_id", "thread_ts", "_hermes_task_answer")}
                    if anchor and progress.is_follow_up(route[0], chat_id, anchor):
                        # Only messages in the card's thread change the card (Leon's rule, 2026-11-26). A
                        # later top-level message is answered at the top of the channel, like any other.
                        return await send(chat_id, content, reply_to=None, metadata=flat)
                    text = adapter.format_message(content).strip()
                    if call(__file__, "pingsOwner", text, owner):
                        # Slack never notifies a mention an edit adds, so an answer that needs Leon goes to
                        # the channel as a new message and the card points to it (Leon's rule, 2026-11-27).
                        result = await send(chat_id, content, reply_to=None, metadata=flat)
                        if result.success:
                            progress.finish(route, call(__file__, "pingedOwnerNote", chat_id, result.message_id))
                        return result
                    progress.finish(route, text)
                    # The durable queue owns delivery. The consumer must never treat the parent as a draft ID.
                    return SendResult(success=True)
        return await send(chat_id, content, reply_to=reply_to, metadata=metadata)

    @functools.wraps(final)
    async def final_to_progress(event, session_key, text_content, metadata, *, reply_to,
                                is_ephemeral_response=False):
        if is_ephemeral_response or event.is_command():
            metadata = {**metadata, "_hermes_task_ephemeral": True}
            return await final(event, session_key, text_content, metadata, reply_to=reply_to,
                               is_ephemeral_response=is_ephemeral_response)
        metadata = {**metadata, "_hermes_task_answer": True}
        route = card_route(event.source.chat_id, metadata)
        commands = []
        visible = False
        anchor = metadata.get("reply_to_message_id") or reply_to
        if route and progress.is_control(route):
            text_content, commands = split_control_answer(text_content)
            visible = call(__file__, "publishTaskAnswer", text_content)
            if visible:
                await adapter.stop_typing(event.source.chat_id, metadata=metadata)
                metadata, reply_to = channel_metadata(metadata), None
        result = await final(event, session_key, text_content, metadata, reply_to=reply_to)
        if result[0].success:
            if visible:
                progress.finish(route, text_content)
            if commands:
                progress.queue_note(route, anchor, commands[-1], delivery="command")
        return result

    attachments = getattr(adapter, "_deliver_attachments", None)
    if callable(attachments):
        @functools.wraps(attachments)
        async def attachments_to_channel(event, extracted, metadata, **kwargs):
            route = card_route(event.source.chat_id, metadata)
            if route and progress.is_control(route):
                metadata = channel_metadata(metadata)
            return await attachments(event, extracted, metadata, **kwargs)

        adapter._deliver_attachments = attachments_to_channel

    post_prompt = getattr(adapter, "_post_interactive_blocks", None)
    if callable(post_prompt):
        @functools.wraps(post_prompt)
        async def prompt_to_channel(chat_id, text, blocks, metadata, *args, **kwargs):
            # An approval or a question waits unseen in Task progress's thread (LEON-586): post it to
            # the channel and mention Leon, so Slack notifies him.
            if card_route(chat_id, metadata):
                metadata = {key: value for key, value in metadata.items() if key not in ("thread_id", "thread_ts")}
                moved = call(__file__, "ownerPrompt", text, blocks, owner)
                text, blocks = moved["text"], moved["blocks"]
                LOG.info("Slack task progress: a button prompt in %s goes to the channel", chat_id)
            return await post_prompt(chat_id, text, blocks, metadata, *args, **kwargs)

        adapter._post_interactive_blocks = prompt_to_channel

    adapter.send = send_to_progress
    adapter.send_final_ledgered = final_to_progress
    if callable(draft):
        @functools.wraps(draft)
        async def buffer_draft(chat_id, draft_id, content, metadata=None):
            if card_route(chat_id, metadata):
                return SendResult(success=True)  # A draft receipt has no message ID.
            return await draft(chat_id, draft_id, content, metadata=metadata)

        adapter.send_draft = buffer_draft

    def unwire():
        nonlocal active
        active = False
        if adapter.send is send_to_progress:
            adapter.send = send
        if adapter.send_final_ledgered is final_to_progress:
            adapter.send_final_ledgered = final
        if callable(draft) and adapter.send_draft is buffer_draft:
            adapter.send_draft = draft
        if callable(post_prompt) and adapter._post_interactive_blocks is prompt_to_channel:
            adapter._post_interactive_blocks = post_prompt
        if callable(attachments) and adapter._deliver_attachments is attachments_to_channel:
            adapter._deliver_attachments = attachments

    return unwire
