import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  GmailClient,
  GmailError,
  gmailLink,
  parseEmail,
  pendingParts,
  type Email,
  type GmailPart,
} from "@-/ai.leonsilicon.services.gmail2slack";
import type { ToolRunContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import type { LeonPluginConfig } from "#config";

const BODY_PAGE_SIZE = 32_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
type GmailConfig = Pick<
  LeonPluginConfig,
  "companyId" | "agentId" | "disabledFeatures" | "dataDir" | "gmail"
>;

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function boundedInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function attachmentParts(payload?: GmailPart): GmailPart[] {
  if (!payload) return [];
  if (payload.parts?.length) return payload.parts.flatMap(attachmentParts);
  if (payload.filename || payload.mimeType === "text/calendar") return [payload];
  const disposition = payload.headers?.find(
    (header) => header.name.toLowerCase() === "content-disposition",
  );
  return /^\s*attachment\b/i.test(disposition?.value ?? "") ? [payload] : [];
}

function attachmentInfo(part: GmailPart, index: number) {
  return {
    attachment_number: index + 1,
    filename: part.filename || (part.mimeType === "text/calendar" ? "invite.ics" : "attachment"),
    mime_type: part.mimeType || "application/octet-stream",
    size: part.body?.size,
  };
}

function summary(email: Email, mailbox: string, includePreview = false) {
  return {
    message_id: email.id,
    thread_id: email.threadId,
    subject: email.subject,
    from: email.from,
    ...(includePreview ? { to: email.to } : {}),
    received_at: new Date(email.receivedAt).toISOString(),
    labels: email.labelIds,
    ...(includePreview && email.text ? { snippet: email.text } : {}),
    gmail_url: gmailLink(email, mailbox),
  };
}

export class GmailTools {
  readonly #config: GmailConfig;
  readonly #client?: GmailClient;
  #mailbox: string | undefined;

  constructor(config: GmailConfig) {
    this.#config = config;
    if (config.gmail && !config.disabledFeatures.has("gmail")) {
      this.#client = new GmailClient(config.gmail);
    }
  }

  available(): boolean {
    return Boolean(this.#client);
  }

  #authorizedClient(run: ToolRunContext): GmailClient {
    if (
      !this.#config.companyId ||
      !this.#config.agentId ||
      run.companyId !== this.#config.companyId ||
      run.agentId !== this.#config.agentId
    ) {
      throw new Error("Gmail access is restricted to the configured Paperclip company and agent");
    }
    if (!this.#client)
      throw new Error(
        "Paperclip's read-only Gmail access is unavailable. Check the Leon plugin configuration.",
      );
    return this.#client;
  }

  async search(params: Record<string, unknown>, run: ToolRunContext) {
    const client = this.#authorizedClient(run);
    const query = requiredString(params.query, "query");
    const pageSize = boundedInteger(params.page_size ?? 10, "page_size", 1, 20);
    const cursor = params.cursor ?? params.page_token;
    const page = await client.searchMessages(
      query,
      pageSize,
      cursor === undefined ? undefined : requiredString(cursor, "cursor"),
      params.include_spam_trash === true,
    );
    // Paperclip's Tool Gateway masks fields named *token in tool results.
    const nextCursor = page.nextPageToken ?? null;
    if (!page.messages.length) return { messages: [], next_cursor: nextCursor };
    this.#mailbox ??= (await client.profile()).emailAddress;
    const mailbox = this.#mailbox;
    const messages = await Promise.all(
      page.messages.map(async (item) => {
        try {
          const message = await client.message(item.id, "metadata");
          return { message: summary(parseEmail(message), mailbox, true) };
        } catch (err) {
          // A message can disappear between the search and the metadata read.
          if (err instanceof GmailError && err.status === 404) return { missing: item.id };
          throw err;
        }
      }),
    );
    const unavailable = messages.flatMap(({ missing }) => (missing ? [missing] : []));
    return {
      messages: messages.flatMap(({ message }) => (message ? [message] : [])),
      next_cursor: nextCursor,
      ...(unavailable.length ? { unavailable_message_ids: unavailable } : {}),
    };
  }

  async getThread(params: Record<string, unknown>, run: ToolRunContext) {
    const client = this.#authorizedClient(run);
    const threadId = requiredString(params.thread_id, "thread_id");
    const thread = await client.thread(threadId, "metadata");
    this.#mailbox ??= (await client.profile()).emailAddress;
    const mailbox = this.#mailbox;
    const messages = (thread.messages ?? []).map((message) =>
      summary(parseEmail(message), mailbox, true),
    );
    return {
      thread_id: thread.id,
      gmail_url: `https://mail.google.com/mail/u/0/?authuser=${encodeURIComponent(mailbox)}#all/${encodeURIComponent(thread.id)}`,
      messages,
    };
  }

  async getMessage(params: Record<string, unknown>, run: ToolRunContext) {
    const client = this.#authorizedClient(run);
    const offset = boundedInteger(
      params.body_offset ?? 0,
      "body_offset",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const message = await client.message(requiredString(params.message_id, "message_id"));
    const fetched = new Map<string, string>();
    for (const part of pendingParts(message).slice(0, 5)) {
      fetched.set(part.partId, await client.attachment(message.id, part.attachmentId));
    }
    const email = parseEmail(message, fetched);
    this.#mailbox ??= (await client.profile()).emailAddress;
    const end = offset + BODY_PAGE_SIZE;
    return {
      ...summary(email, this.#mailbox),
      to: email.to,
      cc: email.cc,
      body: email.text.slice(offset, end),
      next_body_offset: end < email.text.length ? end : undefined,
      attachments: attachmentParts(message.payload).map(attachmentInfo),
    };
  }

  attachmentRequest(params: Record<string, unknown>, run: ToolRunContext) {
    const client = this.#authorizedClient(run);
    const id = requiredString(params.message_id, "message_id");
    const number = boundedInteger(
      params.attachment_number,
      "attachment_number",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    return {
      key: JSON.stringify([id, number]),
      read: () => this.#readAttachment(client, id, number),
    };
  }

  async #readAttachment(client: GmailClient, id: string, number: number) {
    const message = await client.message(id);
    const part = attachmentParts(message.payload)[number - 1];
    if (!part?.body) throw new Error("There is no attachment at that number");
    const attachment = attachmentInfo(part, number - 1);
    if ((attachment.size ?? 0) > MAX_ATTACHMENT_BYTES)
      throw new Error("This attachment exceeds 25 MiB");
    if (part.body.data === undefined && !part.body.attachmentId && attachment.size !== 0) {
      throw new Error("Gmail did not return attachment data");
    }
    const encoded =
      part.body.data ??
      (part.body.attachmentId ? await client.attachment(message.id, part.body.attachmentId) : "");
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error("This attachment exceeds 25 MiB");
    if (attachment.size !== undefined && bytes.length !== attachment.size) {
      throw new Error("Gmail returned incomplete attachment data");
    }
    return { ...attachment, size: bytes.length, bytes };
  }

  async downloadAttachment(params: Record<string, unknown>, run: ToolRunContext) {
    const { bytes, ...attachment } = await this.attachmentRequest(params, run).read();
    const parent = path.join(this.#config.dataDir, "gmail-downloads");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(path.join(parent, "message-"));
    const extension = path.extname(attachment.filename);
    const file = path.join(
      dir,
      "attachment" + (/^\.[a-z0-9]{1,12}$/i.test(extension) ? extension : ""),
    );
    try {
      await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    return { ...attachment, path: file };
  }
}
