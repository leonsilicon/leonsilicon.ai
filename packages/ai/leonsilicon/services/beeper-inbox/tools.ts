import {
  isJsonObject,
  isRecord,
  systemClock,
  type Clock,
  type CodexRouteRequest,
  type GrokSender,
  type InboxTool,
  type InboxCallOptions,
  type JsonObject,
  type MatrixIdentity,
  type SendReceipt,
  type ToolInput,
  type ToolOutput,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  contentTypeFor,
  maxDownloadBytes,
  maxUploadBytes,
  mediaKind,
  MediaError,
  roundTripBytes,
  safeFilename,
  type BeeperMedia,
} from "@-/ai.leonsilicon.services.beeper-media";
import { eventIdOf, InboxToolError, isoTime, num, roomIdOf, str } from "#args";
import { inboxCatalog } from "#catalog";
import { codexHandoff } from "#handoff";
import { InboxHistory } from "#history";
import { payloadHash, SendLedger } from "#ledger";
import { attachmentRefs, formatMessage } from "#message";
import type { CodexFollowUp, InboxAccount, InboxCrypto, InboxDatabase, InboxMatrix } from "#ports";
import { InboxSend, type SendPurpose } from "#send";

type CallScope = InboxCallOptions & { expectedGeneration?: number; requireEncryption?: boolean };
type TextInput = ToolInput["send_message"];
type HistoryInput = ToolInput["list_messages"];
type AttachmentInput = ToolInput["download_attachment"];
type FileInput = ToolInput["send_file"];
type ReactionInput = ToolInput["send_reaction"];
type TextReceipt = ToolOutput["send_message"];

export interface InboxOptions {
  database: InboxDatabase;
  account: InboxAccount;
  matrix: InboxMatrix;
  crypto: InboxCrypto;
  identity: MatrixIdentity;
  media: BeeperMedia;
  clock?: Clock;
  redactText?: (text: string) => string;
  /** Use the account's shared serial executor for crypto and sync. */
  withCrypto: <T>(run: () => Promise<T>) => Promise<T>;
  /** Only the authenticated Codex route integration can authorize this provenance. */
  authorizeCodex?: (input: {
    roomId: string;
    channel: string;
    root: string;
    idempotencyKey: string;
    followUp: boolean;
    team?: string;
  }) => Promise<{ team: string } | null>;
  recordCodexReceipt?: (input: {
    roomId: string;
    channel: string;
    root: string;
    idempotencyKey: string;
    team: string;
    receipt: TextReceipt;
  }) => Promise<void>;
}

export class BeeperInbox implements GrokSender {
  readonly ledger: SendLedger;
  private readonly history: InboxHistory;
  private readonly send: InboxSend;
  private readonly options: InboxOptions;
  private readonly handlers: {
    [N in InboxTool]: (args: ToolInput[N], scope: CallScope) => Promise<ToolOutput[N]>;
  };

  constructor(options: InboxOptions) {
    this.options = options;
    const {
      account,
      database,
      matrix,
      crypto,
      identity,
      withCrypto,
      clock = systemClock,
    } = options;
    this.ledger = new SendLedger(database);
    this.history = new InboxHistory(
      matrix,
      crypto,
      account,
      identity.userId,
      withCrypto,
      options.redactText,
    );
    this.send = new InboxSend(
      matrix,
      crypto,
      account,
      this.ledger,
      this.history,
      clock,
      withCrypto,
    );
    this.handlers = {
      list_conversations: (args) => this.listConversations(args),
      get_conversation: ({ room_id }) => this.getConversation(roomIdOf(room_id)),
      list_messages: (args) => this.listMessages(args),
      get_message: (args) => this.getMessage(args),
      download_attachment: (args, scope) => this.downloadAttachment(args, scope.mediaCapability),
      send_message: (args, scope) => this.sendText(args, "inbox", scope),
      send_file: (args, scope) => this.sendFile(args, scope),
      send_reaction: (args, scope) => this.sendReaction(args, scope),
      inbox_status: () => this.status(),
    };
  }

  async callInbox<N extends InboxTool>(
    name: N,
    args: ToolInput[N],
    scope: CallScope = {},
  ): Promise<ToolResult<ToolOutput[N]>> {
    try {
      const tool = inboxCatalog.tools.find((entry) => entry.name === name);
      if (!tool) throw new InboxToolError("unknown_tool", "unknown tool " + name);
      const normalized = args ?? {};
      if (!isRecord(normalized))
        throw new InboxToolError("bad_argument", "arguments must be an object");
      const unknown = Object.keys(normalized)
        .filter((key) => !Object.hasOwn(tool.inputSchema.properties, key))
        .sort();
      if (unknown.length) {
        throw new InboxToolError(
          "bad_argument",
          "unknown argument(s) for " + name + ": " + unknown.join(", "),
        );
      }
      return { ok: true, value: await this.handlers[name](normalized, scope) };
    } catch (error) {
      if (error instanceof InboxToolError)
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        };
      if (error instanceof MediaError)
        return { ok: false, error: { code: error.code, message: error.message } };
      return {
        ok: false,
        error: { code: "unavailable", message: "the inbox request could not be completed" },
      };
    }
  }

  sendGrok(input: {
    roomId: string;
    text: string;
    idempotencyKey: string;
    expectedGeneration?: number;
    requireEncryption?: boolean;
  }) {
    return this.sendText(
      { room_id: input.roomId, text: input.text, idempotency_key: input.idempotencyKey },
      "grok",
      { expectedGeneration: input.expectedGeneration, requireEncryption: input.requireEncryption },
    );
  }

  async reconcileFencedSend(txnId: string, eventId?: string) {
    const writer = this.options.account.writer("inbox");
    if (writer.mode !== "off" || !writer.deviceId)
      throw new Error("The account must be off to reconcile a Matrix send");
    const choice = this.ledger.unsettled(txnId, writer.deviceId);
    if (choice?.attempt?.first_put_at == null) return;
    const wire = this.ledger.frozen(choice);
    if (!wire) return;
    const receipt = await this.history.findSent(choice.row.room_id, txnId, wire, eventId);
    if (receipt)
      this.ledger.finish(
        choice.row.key,
        "sent",
        (this.options.clock ?? systemClock).now(),
        receipt,
        null,
      );
  }

  /** Task 11 has already formatted the reply and the Go follow-up block. */
  async sendCodexFollowUp(
    input: CodexFollowUp,
  ): Promise<ToolResult<SendReceipt & { slack_identifier: string }>> {
    try {
      const roomId = roomIdOf(input.roomId);
      const handoff = codexHandoff(input.channel, input.root, true);
      const body = str(input.text);
      if (!body.endsWith("\n\n" + handoff.block) || body.length > 20_000) {
        throw new InboxToolError("bad_argument", "invalid Codex follow-up text");
      }
      const authorize = async () => {
        const { team, channel, root, idempotencyKey } = input;
        const authority =
          idempotencyKey &&
          (await this.options.authorizeCodex?.({
            team,
            channel,
            root,
            idempotencyKey,
            roomId,
            followUp: true,
          }));
        if (!authority || authority.team !== team) {
          throw new InboxToolError("refused", "a matching authorized Codex route is required");
        }
      };
      await authorize();
      const writer = this.options.account.writer("codex");
      if (writer.enabled && writer.generation === input.generation) {
        this.ledger.scopedIntent(
          roomId,
          input.idempotencyKey,
          JSON.stringify(["codex", input.team, input.channel, input.root]),
          payloadHash("text", body, ""),
          input.generation,
          (this.options.clock ?? systemClock).now(),
        );
      }
      const delivery = await this.send.run({
        roomId,
        kind: "text",
        purpose: "codex",
        expectedNetwork: "chatgpt",
        explicit: input.idempotencyKey,
        expectedGeneration: input.generation,
        hash: payloadHash("text", body, ""),
        recheck: authorize,
        content: async () => ({ msgtype: "m.text", body }),
      });
      const { result } = await this.send.readback(delivery);
      return { ok: true, value: { ...result, slack_identifier: handoff.identifier } };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof InboxToolError
            ? { code: error.code, message: error.message }
            : { code: "unavailable", message: "the inbox request could not be completed" },
      };
    }
  }

  codexFollowUpReceipt(input: CodexFollowUp) {
    const handoff = codexHandoff(input.channel, input.root, true);
    const result = this.ledger.scopedIntent(
      roomIdOf(input.roomId),
      input.idempotencyKey,
      JSON.stringify(["codex", input.team, input.channel, input.root]),
      payloadHash("text", input.text, ""),
      input.generation,
    );
    return result.state === "sent"
      ? {
          state: "sent" as const,
          receipt: { ...result.receipt, slack_identifier: handoff.identifier },
        }
      : result;
  }

  async grokSendReceipt(input: {
    roomId: string;
    idempotencyKey: string;
    text: string;
    expectedGeneration: number;
  }) {
    const result = this.ledger.scopedIntent(
      roomIdOf(input.roomId),
      input.idempotencyKey,
      "grok",
      payloadHash("text", input.text, ""),
      input.expectedGeneration,
    );
    return result.state === "sent" ? result.receipt : null;
  }

  initialCodexReceipt(input: CodexRouteRequest) {
    const handoff = codexHandoff(input.channel, input.root, false);
    const row = this.ledger.codexReceipt(
      input.roomId,
      input.idempotencyKey,
      input.team,
      handoff.channel,
      handoff.root,
    );
    if (!row?.event_id) return null;
    return {
      status: "sent" as const,
      room_id: row.room_id,
      event_id: row.event_id,
      txn_id: row.txn_id,
      deduplicated: true,
      bridge_status: { status: "not_observed" },
      slack_identifier: handoff.identifier,
      codex_session_title: handoff.title,
    };
  }

  private async listConversations(
    args: ToolInput["list_conversations"],
  ): Promise<ToolOutput["list_conversations"]> {
    const offset = Math.max(0, num(args.offset, 0));
    const limit = Math.max(1, Math.min(100, num(args.limit, 20)));
    const { conversations, total, refreshedAt } = await this.options.account.searchConversations({
      offset,
      limit,
      refresh: args.refresh === true,
      query: str(args.query).trim(),
      network: str(args.network).trim(),
      direct_only: args.direct_only === true,
    });
    return {
      conversations,
      total,
      offset,
      next_offset: offset + conversations.length < total ? offset + conversations.length : null,
      directory_refreshed_at: isoTime(refreshedAt),
      note: "Sorted by last activity. Names come from room state; search matches names, participants and bridge channel names. Use the exact room_id with the other tools.",
    };
  }

  private async getConversation(roomId: string): Promise<ToolOutput["get_conversation"]> {
    const members = await this.history.requireJoined(roomId);
    const saved = await this.options.account.conversation(roomId);
    const currentEncryption = await this.options.matrix
      .encryption(roomId)
      .then(Boolean, () => saved?.encrypted ?? false);
    return {
      room_id: roomId,
      name: null,
      network: "unknown",
      network_display_name: null,
      bridge: null,
      is_direct: false,
      last_activity: null,
      ...saved,
      member_count: members.length,
      encrypted: currentEncryption,
    };
  }

  private listMessages(args: HistoryInput) {
    const roomId = roomIdOf(args.room_id);
    const cursor = str(args.cursor);
    const direction = args.direction === "forward" ? "forward" : "backward";
    if (cursor.length > 8_192) throw new InboxToolError("bad_argument", "invalid history cursor");
    if (direction === "forward" && !cursor) {
      throw new InboxToolError(
        "bad_argument",
        "direction forward needs a cursor from an earlier page",
      );
    }
    return this.history.list({
      roomId,
      cursor,
      direction,
      limit: Math.max(1, Math.min(100, num(args.limit, 30))),
    });
  }

  private async getMessage(args: ToolInput["get_message"]): Promise<ToolOutput["get_message"]> {
    const roomId = roomIdOf(args.room_id);
    const eventId = eventIdOf(args.event_id);
    await this.history.requireJoined(roomId);
    const { raw, message, error } = await this.history.read(roomId, eventId);
    if (message) {
      const names = await this.history.names([message.sender]);
      return {
        ...formatMessage(message, {
          maxText: 20_000,
          includeHtml: true,
          senderName: names[message.sender],
        }),
        decrypted: true,
        raw_type: raw.outerType,
      };
    }
    const encrypted = raw.outerType === "m.room.encrypted";
    const base = {
      room_id: roomId,
      event_id: eventId,
      sender: raw.sender,
      type: raw.outerType,
      timestamp: isoTime(raw.originServerTs),
      decrypted: !encrypted && !error,
    };
    return error
      ? { ...base, error: "could not decrypt: " + error }
      : {
          ...base,
          note: "this event isn't a message (or decrypts to a non-message type)",
          ...(!encrypted ? { content: raw.content } : {}),
        };
  }

  private async downloadAttachment(
    args: AttachmentInput,
    mediaCapability = "",
  ): Promise<ToolOutput["download_attachment"]> {
    const room_id = roomIdOf(args.room_id);
    const event_id = eventIdOf(args.event_id);
    await this.history.requireJoined(room_id);
    const { message, raw, error } = await this.history.read(room_id, event_id);
    if (!message)
      throw new InboxToolError(
        error ? "undecryptable" : "not_found",
        error
          ? "event " +
              event_id +
              " could not be decrypted (" +
              error +
              "), so its attachment keys are unavailable"
          : "event " + event_id + " isn't a message with attachments",
        { raw_type: raw.outerType },
      );
    const index = Math.max(0, num(args.attachment_index, 0));
    const file = message.attachments[index];
    if (!file)
      throw new InboxToolError(
        "not_found",
        "event " +
          event_id +
          " has " +
          message.attachments.length +
          " attachment(s); index " +
          index +
          " doesn't exist",
        { attachments: attachmentRefs(message.attachments).map((entry) => ({ ...entry })) },
      );
    if (file.size !== null && file.size > maxDownloadBytes) {
      throw new InboxToolError(
        "too_large",
        "the attachment is " + file.size + " bytes; the limit is " + maxDownloadBytes,
      );
    }
    if (!file.mxc) throw new InboxToolError("not_found", "the attachment has no media URI");
    const receipt = await this.options.media.stageDownload({
      capability: mediaCapability,
      mxc: file.mxc,
      encryptedFile: file.encryptedFile,
      filename: safeFilename(
        file.filename ?? (message.messageType !== "m.text" ? message.text : ""),
        "attachment-" + index,
      ),
      contentType: file.contentType ?? undefined,
    });
    const warning =
      file.size !== null && file.size !== receipt.bytes
        ? {
            warnings: [
              "the event says " + file.size + " bytes but " + receipt.bytes + " were downloaded",
            ],
          }
        : {};
    return {
      ...receipt,
      room_id,
      event_id,
      encrypted: Boolean(file.encryptedFile),
      mxc: file.mxc,
      sender: message.sender,
      timestamp: isoTime(message.timestamp),
      note: "Download the verified attachment with the authenticated media endpoint.",
      ...warning,
    };
  }

  private key(args: { idempotency_key?: string }, scope: CallScope) {
    const argument = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
    if (
      argument !== undefined &&
      scope.idempotencyKey !== undefined &&
      argument.trim() !== scope.idempotencyKey.trim()
    ) {
      throw new InboxToolError("bad_argument", "conflicting idempotency keys");
    }
    return argument ?? scope.idempotencyKey;
  }

  private async sendText(
    args: TextInput,
    purpose: SendPurpose,
    scope: CallScope = {},
  ): Promise<TextReceipt> {
    const roomId = roomIdOf(args.room_id);
    const given = str(args.text);
    if (!given.trim()) throw new InboxToolError("bad_argument", "text is required");
    const explicit = this.key(args, scope);
    if (purpose === "grok" && !explicit)
      throw new InboxToolError("bad_argument", "a Grok operation key is required");
    const { network } = await this.send.route(roomId, "text", purpose);
    const replyTo =
      args.reply_to == null || args.reply_to === "" ? "" : eventIdOf(args.reply_to, "reply_to");
    const handoff =
      network === "chatgpt" ? codexHandoff(args.slack_channel, args.slack_thread_ts, false) : null;
    if (
      !handoff &&
      (Object.hasOwn(args, "slack_channel") || Object.hasOwn(args, "slack_thread_ts"))
    ) {
      throw new InboxToolError(
        "bad_argument",
        "slack_channel and slack_thread_ts are only for Silicon Dot's chats; for a Grok bot use grok_bot_send",
      );
    }
    const body = handoff ? given.trim() + "\n\n" + handoff.block : given;
    if (body.length > 20_000)
      throw new InboxToolError("bad_argument", "text is over 20000 characters");
    if (handoff && !explicit)
      throw new InboxToolError("bad_argument", "a Codex operation key is required");
    const provenance =
      handoff && explicit
        ? { roomId, channel: handoff.channel, root: handoff.root, idempotencyKey: explicit }
        : null;
    const authorize = async () => {
      if (!provenance) return null;
      const authority = await this.options.authorizeCodex?.({ ...provenance, followUp: false });
      if (!authority?.team)
        throw new InboxToolError("refused", "a matching authorized Codex route is required");
      return authority;
    };
    const authority = await authorize();
    const hash = payloadHash("text", body, replyTo);
    if (purpose === "grok" && explicit && scope.expectedGeneration !== undefined)
      this.ledger.scopedIntent(
        roomId,
        explicit,
        "grok",
        hash,
        scope.expectedGeneration,
        (this.options.clock ?? systemClock).now(),
      );
    if (provenance && authority) {
      this.ledger.rememberCodex(
        roomId,
        provenance.idempotencyKey,
        authority.team,
        provenance.channel,
        provenance.root,
        hash,
        (this.options.clock ?? systemClock).now(),
      );
    }
    const delivery = await this.send.run({
      roomId,
      kind: "text",
      purpose: handoff ? "codex" : purpose,
      expectedNetwork: network,
      expectedGeneration: scope.expectedGeneration,
      requireEncryption: scope.requireEncryption,
      explicit,
      hash,
      target: replyTo,
      recheck: authority
        ? async () => {
            if ((await authorize())?.team !== authority.team)
              throw new InboxToolError("refused", "Codex route workspace changed");
          }
        : undefined,
      content: async (): Promise<JsonObject> =>
        replyTo
          ? { msgtype: "m.text", body, "m.relates_to": { "m.in_reply_to": { event_id: replyTo } } }
          : { msgtype: "m.text", body },
    });
    const { result, message } = await this.send.readback(delivery);
    const receipt: TextReceipt = {
      ...result,
      text_matches: message ? message.text === body : null,
      ...(replyTo
        ? { reply_to: replyTo, reply_linked: message ? message.replyTo === replyTo : null }
        : {}),
      ...(handoff
        ? { slack_identifier: handoff.identifier, codex_session_title: handoff.title }
        : {}),
    };
    if (provenance && authority) {
      await this.options.recordCodexReceipt?.({ ...provenance, team: authority.team, receipt });
    }
    return receipt;
  }

  private async sendFile(args: FileInput, scope: CallScope): Promise<ToolOutput["send_file"]> {
    const roomId = roomIdOf(args.room_id);
    const { network } = await this.send.route(roomId, "file", "inbox");
    if (!str(args.upload_id)) throw new InboxToolError("bad_argument", "upload_id is required");
    const media = this.options.media;
    const capability = scope.mediaCapability ?? "";
    const info = await media.uploadInfo(args.upload_id, capability).catch((error: unknown) => {
      if (!(error instanceof MediaError) || error.code !== "not_found") throw error;
      const remembered = this.ledger.rememberedUpload(args.upload_id, capability);
      if (!remembered) throw error;
      return remembered;
    });
    const filename = safeFilename(
      str(args.filename).trim() ? str(args.filename) : info.filename,
      "file",
    );
    const suppliedType = str(args.content_type).trim();
    const content_type = suppliedType.includes("/")
      ? suppliedType
      : args.filename
        ? contentTypeFor(filename)
        : info.content_type;
    const caption = str(args.caption).trim() ? str(args.caption) : "";
    if (caption.length > 20_000)
      throw new InboxToolError("bad_argument", "caption is over 20000 characters");
    const sendAs = args.send_as === "file" ? "file" : "auto";
    const explicit = this.key(args, scope);
    const hash = payloadHash("file", info.sha256, filename, content_type, caption, sendAs);
    const clock = this.options.clock ?? systemClock;
    if (
      info.expires_at <= clock.now() &&
      !this.ledger.find(roomId, "file", hash, explicit, clock.now())
    ) {
      throw new InboxToolError("not_found", "media handle unavailable");
    }
    this.ledger.rememberUpload(info, capability);
    const delivery = await this.send.run({
      roomId,
      kind: "file",
      purpose: "inbox",
      expectedNetwork: network,
      explicit,
      hash,
      mediaRef: info.upload_id,
      content: async (encrypted) => ({
        msgtype: "m." + mediaKind(content_type, sendAs),
        filename,
        body: caption || filename,
        info: { mimetype: content_type, size: info.bytes },
        ...(await media.uploadToMatrix({ ...info, filename, content_type }, capability, encrypted)),
      }),
    });
    const { result, message } = await this.send.readback(delivery);
    const sent = message?.attachments[0];
    const out: ToolOutput["send_file"] = {
      ...result,
      file: {
        upload_id: info.upload_id,
        filename,
        content_type,
        bytes: info.bytes,
        sha256: info.sha256,
      },
      sent_attachment: sent ? attachmentRefs([sent])[0] : null,
    };
    if (sent?.mxc && info.bytes <= roundTripBytes) {
      try {
        const back = await media.verifyRoundTrip({
          mxc: sent.mxc,
          encryptedFile: sent.encryptedFile,
        });
        out.round_trip = { bytes: back.bytes, sha256_matches: back.sha256 === info.sha256 };
      } catch {
        out.round_trip = { error: "attachment readback failed" };
      }
    }
    return out;
  }

  private async sendReaction(
    args: ReactionInput,
    scope: CallScope,
  ): Promise<ToolOutput["send_reaction"]> {
    const roomId = roomIdOf(args.room_id);
    const target = eventIdOf(args.event_id);
    const key = str(args.key).trim();
    if (!key || key.length > 64)
      throw new InboxToolError(
        "bad_argument",
        "key must be an emoji or short text (up to 64 characters)",
      );
    const { network } = await this.send.route(roomId, "reaction", "inbox");
    const delivery = await this.send.run({
      roomId,
      kind: "reaction",
      purpose: "inbox",
      expectedNetwork: network,
      explicit: this.key(args, scope),
      hash: payloadHash("reaction", target, key),
      target,
      content: async () => ({
        "m.relates_to": { rel_type: "m.annotation", event_id: target, key },
      }),
    });
    return { ...(await this.send.bridge(delivery, true)), reacted_to: target, key };
  }

  private async status(): Promise<ToolOutput["inbox_status"]> {
    const state = await this.options.account.status();
    const { account, crypto, sync } = state;
    return {
      ...state,
      account: isJsonObject(account) ? account : null,
      crypto: isJsonObject(crypto) ? crypto : null,
      sync,
      limits: {
        max_download_bytes: maxDownloadBytes,
        max_upload_bytes: maxUploadBytes,
        max_page: 100,
      },
      recent_sends: this.ledger.recent(10).map((row) => ({
        room_id: row.room_id,
        kind: row.kind,
        status: row.status,
        event_id: row.event_id,
        txn_id: row.txn_id,
        attempts: row.attempts,
        updated_at: isoTime(row.updated_at),
      })),
    };
  }
}
