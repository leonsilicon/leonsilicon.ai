import {
  isJsonObject,
  type AttachmentRef,
  type FormattedMessage,
  type JsonObject,
  type MatrixEnvelope,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { isoTime, str } from "#args";

export interface Attachment {
  kind: string;
  filename: string | null;
  contentType: string | null;
  size: number | null;
  mxc: string | null;
  encryptedFile?: JsonObject;
}

export interface Message {
  eventId: string;
  roomId: string;
  sender: string;
  isMe: boolean;
  timestamp: number;
  messageType: string;
  text: string;
  html: string;
  replacement: string;
  replyTo: string;
  threadRoot: string;
  edited: boolean;
  encrypted: boolean;
  attachments: Attachment[];
}

const mediaTypes = new Set(["m.image", "m.video", "m.audio", "m.file"]);

export function related(content: JsonObject) {
  const relation = content["m.relates_to"];
  return isJsonObject(relation) ? relation : {};
}

export function isRedacted(raw: MatrixEnvelope) {
  const evidence = raw.unsigned?.redacted_because;
  return (
    (isJsonObject(evidence) &&
      evidence.type === "m.room.redaction" &&
      (evidence.room_id === undefined || evidence.room_id === raw.roomId) &&
      (evidence.redacts === undefined || evidence.redacts === raw.eventId) &&
      (!isJsonObject(evidence.content) ||
        evidence.content.redacts === undefined ||
        evidence.content.redacts === raw.eventId)) ||
    ((raw.outerType === "m.room.encrypted" || raw.outerType === "m.room.message") &&
      Object.keys(raw.content).length === 0)
  );
}

export function decodeMessage(
  raw: MatrixEnvelope,
  content: JsonObject,
  ownUser: string,
): Message | null {
  if (raw.stateKey !== undefined || isRedacted(raw)) return null;
  if (raw.outerType !== "m.room.message" && raw.outerType !== "m.room.encrypted") return null;
  const relation = related(content);
  const replacement = relation.rel_type === "m.replace" ? str(relation.event_id) : "";
  const candidate = content["m.new_content"];
  const body = replacement && isJsonObject(candidate) ? candidate : content;
  if (replacement && (body === content || !replacement.startsWith("$"))) return null;
  const links = related(body);
  const reply = links["m.in_reply_to"];
  const replyId = isJsonObject(reply) ? str(reply.event_id) : "";
  let text = str(body.body);
  let html = str(body.formatted_body);
  if (replyId) {
    html = html.replace(/^<mx-reply>[\s\S]*?<\/mx-reply>/, "");
    if (text.startsWith("> <") || text.startsWith("> * <")) {
      const lines = text.split("\n");
      const firstBody = lines.findIndex((entry) => !entry.startsWith("> "));
      text = firstBody < 0 ? "" : lines.slice(firstBody).join("\n").replace(/^\n/, "");
    }
  }
  const messageType = str(body.msgtype);
  const attachments: Attachment[] = [];
  if (mediaTypes.has(messageType)) {
    const file = isJsonObject(body.file) ? body.file : undefined;
    const info = isJsonObject(body.info) ? body.info : {};
    attachments.push({
      kind: messageType.slice(2),
      filename: str(body.filename) || str(body.body) || null,
      contentType: str(info.mimetype) || null,
      size: typeof info.size === "number" && info.size > 0 ? info.size : null,
      mxc: (file ? str(file.url) : str(body.url)) || null,
      ...(file ? { encryptedFile: file } : {}),
    });
  }
  const bundle = raw.unsigned?.["m.relations"];
  return {
    eventId: replacement || raw.eventId,
    roomId: raw.roomId,
    sender: raw.sender,
    isMe: raw.sender === ownUser,
    timestamp: raw.originServerTs,
    text,
    html,
    messageType,
    replacement,
    replyTo: links.is_falling_back === true ? "" : replyId,
    threadRoot: links.rel_type === "m.thread" ? str(links.event_id) : "",
    edited: Boolean(replacement || (isJsonObject(bundle) && isJsonObject(bundle["m.replace"]))),
    encrypted: raw.outerType === "m.room.encrypted",
    attachments,
  };
}

function prefix(text: string, maxText: number) {
  return text.slice(0, maxText).replace(/[\uD800-\uDBFF]$/, "");
}

export function attachmentRefs(files: Attachment[]): AttachmentRef[] {
  return files.map((file, index) => ({
    index,
    kind: file.kind,
    filename: file.filename,
    content_type: file.contentType,
    size: file.size,
    encrypted: Boolean(file.encryptedFile),
    mxc: file.mxc,
  }));
}

export function formatMessage(
  message: Message,
  options: {
    maxText: number;
    senderName?: string;
    includeHtml?: boolean;
  },
): FormattedMessage {
  const { maxText, senderName, includeHtml } = options;
  const truncated = message.text.length > maxText;
  return {
    event_id: message.eventId,
    room_id: message.roomId,
    sender: message.sender,
    is_me: message.isMe,
    timestamp: isoTime(message.timestamp),
    ts: message.timestamp || null,
    type: message.messageType,
    text: truncated ? prefix(message.text, maxText) + "…" : message.text,
    edited: message.edited,
    encrypted: message.encrypted,
    attachments: attachmentRefs(message.attachments),
    ...(senderName ? { sender_name: senderName } : {}),
    ...(truncated ? { text_truncated: true } : {}),
    ...(includeHtml && message.html ? { html: prefix(message.html, maxText) } : {}),
    ...(message.replyTo ? { reply_to: message.replyTo } : {}),
    ...(message.threadRoot ? { thread_root: message.threadRoot } : {}),
  };
}
