import { createHash } from "node:crypto";
import { GmailClient, GmailError } from "@-/ai.leonsilicon.services.gmail2slack";
import type { ToolRunContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import type { LeonPluginConfig } from "#config";
import { TOOL_NAMES } from "#constants";

/** Keep the first response inside the Tool Gateway's 10-second limit. */
const SEND_WAIT_MS = 7_000;
/** How long a send is remembered, so a repeated call reports it instead of sending again. */
const REMEMBER_MS = 24 * 60 * 60 * 1000;
/** How long a send that may or may not have gone out blocks the same send. */
const UNSURE_MS = 60 * 60 * 1000;
const MAX_RECIPIENTS = 50;
const MAX_BODY_CHARS = 500_000;
const MAX_SUBJECT_CHARS = 250;

type GmailSendConfig = Pick<
  LeonPluginConfig,
  "companyId" | "agentId" | "disabledFeatures" | "gmail" | "gmailSend"
>;

type Kind = "send" | "draft";

interface Outgoing {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  replyToMessageId?: string;
}

type Result = Record<string, unknown>;

/** A send that broke off, or failed on Gmail's side: it may still have gone out. */
class UnsureSendError extends Error {}

const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

function text(value: unknown, name: string, max: number, required = true): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && !value.trim()))
    throw new Error(`${name} is required`);
  if (value.length > max) throw new Error(`${name} is longer than ${max} characters`);
  return value;
}

/** Header text never carries a line break: that would let it add headers of its own. */
function headerText(value: string, name: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${name} cannot contain a line break`);
  return value.trim();
}

/** RFC 2047 encoded words for non-ASCII header text, each under the 75-character limit. */
export function encodeWords(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (Buffer.byteLength(chunk + char) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

/** One recipient, as `leon@example.com` or `Leon Si <leon@example.com>`. */
export function formatAddress(value: string): string {
  const raw = headerText(value, "recipient");
  const named = /^(.*?)\s*<([^<>]+)>$/.exec(raw);
  const address = (named ? named[2] : raw).trim();
  if (!ADDRESS.test(address) || !/^[\x21-\x7e]+$/.test(address))
    throw new Error(`Not an email address (ASCII only): ${raw}`);
  const name = named?.[1]?.trim().replace(/^"(.*)"$/, "$1");
  if (!name) return address;
  if (!/^[\x20-\x7e]*$/.test(name)) return `${encodeWords(name)} <${address}>`;
  return `"${name.replace(/[\\"]/g, "\\$&")}" <${address}>`;
}

function addresses(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((item) => typeof item !== "string"))
    throw new Error(`${name} must be a list of email addresses`);
  return list.filter((item) => item.trim()).map(formatAddress);
}

function wrap76(base64: string): string {
  return base64.replace(/.{1,76}/g, "$&\r\n");
}

/** Builds the RFC 2822 message Gmail's API takes, base64url-encoded. */
export function buildRawMessage(
  mail: Outgoing,
  reply?: { messageId: string; references: string },
): string {
  const lines = [
    // One recipient per folded line keeps every line under the 998-character limit.
    ...(mail.to.length ? [`To: ${mail.to.join(",\r\n ")}`] : []),
    ...(mail.cc.length ? [`Cc: ${mail.cc.join(",\r\n ")}`] : []),
    ...(mail.bcc.length ? [`Bcc: ${mail.bcc.join(",\r\n ")}`] : []),
    `Subject: ${encodeWords(mail.subject)}`,
    ...(reply
      ? [
          `In-Reply-To: ${reply.messageId}`,
          `References: ${[reply.references, reply.messageId].filter(Boolean).join(" ")}`,
        ]
      : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(mail.body.replace(/\r?\n/g, "\r\n")).toString("base64")),
  ];
  return Buffer.from(lines.join("\r\n")).toString("base64url");
}

function header(message: { payload?: { headers?: Array<{ name: string; value: string }> } }) {
  return (name: string) =>
    message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

export class GmailSender {
  readonly #config: GmailSendConfig;
  readonly #reader?: GmailClient;
  readonly #writer?: GmailClient;
  readonly #ownerRequestActive: (runId: string) => boolean;
  readonly #done = new Map<string, { until: number; result: Promise<Result> }>();
  #mailbox: string | undefined;

  constructor(
    config: GmailSendConfig,
    ownerRequestActive: (runId: string) => boolean,
    writer?: GmailClient,
    reader?: GmailClient,
  ) {
    this.#config = config;
    this.#ownerRequestActive = ownerRequestActive;
    const on = !config.disabledFeatures.has("gmail_send");
    if (on && config.gmailSend) this.#writer = writer ?? new GmailClient(config.gmailSend);
    if (on && config.gmail) this.#reader = reader ?? new GmailClient(config.gmail);
  }

  available(): boolean {
    return Boolean(this.#writer);
  }

  #authorized(run: ToolRunContext): GmailClient {
    if (
      !this.#config.companyId ||
      !this.#config.agentId ||
      run.companyId !== this.#config.companyId ||
      run.agentId !== this.#config.agentId
    ) {
      throw new Error("Gmail access is restricted to the configured Paperclip company and agent");
    }
    if (this.#config.disabledFeatures.has("gmail_send"))
      throw new Error("Sending Gmail is turned off (the gmail_send feature is disabled).");
    if (!this.#writer)
      throw new Error(
        "Sending Gmail is not set up: the plugin has no GMAIL_SEND_GOOGLE_REFRESH_TOKEN (a grant with gmail.compose). Tell Leon; don't send from a browser instead.",
      );
    return this.#writer;
  }

  #parse(params: Record<string, unknown>): Outgoing {
    const mail: Outgoing = {
      to: addresses(params.to, "to"),
      cc: addresses(params.cc, "cc"),
      bcc: addresses(params.bcc, "bcc"),
      subject: headerText(
        text(
          params.subject,
          "subject",
          MAX_SUBJECT_CHARS,
          params.reply_to_message_id === undefined,
        ),
        "subject",
      ),
      body: text(params.body, "body", MAX_BODY_CHARS),
      ...(params.reply_to_message_id !== undefined && {
        replyToMessageId: text(params.reply_to_message_id, "reply_to_message_id", 200),
      }),
    };
    const count = mail.to.length + mail.cc.length + mail.bcc.length;
    if (!mail.to.length) throw new Error("to needs at least one recipient");
    if (count > MAX_RECIPIENTS) throw new Error(`At most ${MAX_RECIPIENTS} recipients`);
    return mail;
  }

  async #compose(kind: Kind, writer: GmailClient, mail: Outgoing): Promise<Result> {
    let reply: { messageId: string; references: string } | undefined;
    let threadId: string | undefined;
    let subject = mail.subject;
    if (mail.replyToMessageId) {
      if (!this.#reader) throw new Error("Replying needs the plugin's Gmail read access");
      const original = await this.#reader.message(mail.replyToMessageId, "metadata", [
        "Message-ID",
        "References",
        "Subject",
      ]);
      const get = header(original);
      const messageId = headerText(get("Message-ID"), "Message-ID");
      if (!messageId) throw new Error("The message being answered has no Message-ID");
      reply = { messageId, references: headerText(get("References"), "References") };
      threadId = original.threadId;
      if (!subject) {
        const was = headerText(get("Subject"), "Subject");
        subject = /^re:/i.test(was) ? was : `Re: ${was}`;
      }
    }
    const raw = buildRawMessage({ ...mail, subject }, reply);
    // Every call reads the profile, which also leaves an access token with over a minute to run:
    // a failure to get one happens here, where it is certain that nothing was sent.
    this.#mailbox = (await writer.profile()).emailAddress;
    const account = encodeURIComponent(this.#mailbox);
    if (kind === "draft") {
      const draft = await writer.createDraft(raw, threadId);
      return {
        status: "draft_saved",
        draft_id: draft.id,
        message_id: draft.message.id,
        thread_id: draft.message.threadId,
        gmail_url: `https://mail.google.com/mail/u/0/?authuser=${account}#drafts?compose=${encodeURIComponent(draft.message.id)}`,
      };
    }
    let sent: Awaited<ReturnType<GmailClient["send"]>>;
    try {
      sent = await writer.send(raw, threadId);
    } catch (err) {
      // Gmail refusing it (a bad address, an expired grant) means nothing went out.
      if (err instanceof GmailError && err.status >= 400 && err.status < 500) throw err;
      throw new UnsureSendError(
        `This send failed in a way that may still have delivered it (${err instanceof Error ? err.message : String(err)}). Search in:sent with ${TOOL_NAMES.gmailSearch} and tell Leon what you find; don't send it again.`,
      );
    }
    return {
      status: "sent",
      from: this.#mailbox,
      message_id: sent.id,
      thread_id: sent.threadId,
      gmail_url: `https://mail.google.com/mail/u/0/?authuser=${account}#sent/${encodeURIComponent(sent.threadId)}`,
    };
  }

  async #run(kind: Kind, params: Record<string, unknown>, run: ToolRunContext): Promise<Result> {
    const writer = this.#authorized(run);
    const mail = this.#parse(params);
    if (kind === "send" && !this.#ownerRequestActive(run.runId))
      throw new Error(
        `Gmail sends only while answering a Slack request from Leon. Use ${TOOL_NAMES.gmailCreateDraft} and tell Leon where the draft is.`,
      );

    const now = Date.now();
    for (const [key, entry] of this.#done) if (entry.until < now) this.#done.delete(key);
    const key = createHash("sha256")
      .update(JSON.stringify([kind, mail]))
      .digest("hex");
    const earlier = this.#done.get(key);
    let result: Promise<Result>;
    if (earlier) {
      result = earlier.result.then((done) => ({
        ...done,
        status: done.status === "sent" ? "already_sent" : done.status,
        note: `This exact ${kind === "send" ? "email was sent" : "draft was saved"} by an earlier call; nothing new happened. To send it again on purpose, Leon must ask, and the body or subject must differ.`,
      }));
    } else {
      result = this.#compose(kind, writer, mail);
      const entry = { until: now + REMEMBER_MS, result };
      this.#done.set(key, entry);
      result.catch((err: unknown) => {
        if (this.#done.get(key) !== entry) return;
        // A failure before or at Gmail's refusal sent nothing, so the same call may try again.
        if (err instanceof UnsureSendError) entry.until = Date.now() + UNSURE_MS;
        else this.#done.delete(key);
      });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<Result>((resolve) => {
          timer = setTimeout(
            () =>
              resolve({
                status: "pending",
                note: `Call ${kind === "send" ? TOOL_NAMES.gmailSend : TOOL_NAMES.gmailCreateDraft} again with exactly the same arguments to get the result. It will not ${kind === "send" ? "send" : "save"} twice.`,
              }),
            SEND_WAIT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  send(params: Record<string, unknown>, run: ToolRunContext) {
    return this.#run("send", params, run);
  }

  createDraft(params: Record<string, unknown>, run: ToolRunContext) {
    return this.#run("draft", params, run);
  }
}
