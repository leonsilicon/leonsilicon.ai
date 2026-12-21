const SLACK_CODE_OR_LINK =
  /```[\s\S]*?(?:```|$)|`[^`\n]+`|<(?:@[UW][A-Z0-9]+|#[CGD][A-Z0-9]+|!(?:here|channel|everyone|subteam\^[A-Z0-9]+|date\^[^<>\n|]+)|(?:https?:\/\/|mailto:)[^<>\s|]+)(?:\|[^<>\n]*)?>/g;

function escapeSlackText(text: string): string {
  return text
    .replace(/&(?!amp;|lt;|gt;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Agent replies can mix Markdown with Slack mentions, links, and single-marker formatting. */
/**
 * The start of a text, `max` UTF-16 units at most, that does not end in half a character: Codex
 * cannot read a request with a lone half in it, and never answers one.
 */
export function cutWhole(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

export function markdownToSlack(markdown: string): string {
  const saved: string[] = [];
  const hold = (text: string) => `\uE000${saved.push(text) - 1}\uE001`;
  const restore = (text: string) =>
    text.replace(/\uE000(\d+)\uE001/g, (token, index: string) => saved[Number(index)] ?? token);
  const prose = markdown
    .replace(/\r\n/g, "\n")
    .replace(SLACK_CODE_OR_LINK, (token) =>
      hold(token.startsWith("`") ? escapeSlackText(token) : token),
    )
    .replace(
      /!?\[([^\]\n]*)\]\(((?:https?:\/\/|mailto:)(?:[^()\s<>]|\([^()\s<>]*\))+)(?:[ \t]+"[^"\n]*")?\)/g,
      (_, label: string, url: string) =>
        hold(
          `<${escapeSlackText(url).replaceAll("|", "%7C")}|${escapeSlackText(restore(label || url))}>`,
        ),
    )
    .replace(/^>+/gm, hold);
  const formatted = escapeSlackText(prose)
    .replace(/^([ \t]*)[-*+] +/gm, "$1• ")
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, "*$1$2*")
    .replace(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm, (_, heading: string) =>
      /^\*[^*]+\*$/.test(heading) ? heading : `*${heading}*`,
    )
    .replace(/~~([^~\n]+)~~/g, "~$1~");
  return restore(formatted);
}

export function splitSlackMrkdwn(text: string, maxChars = 3500): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n", maxChars);
    if (cut < maxChars * 0.4) cut = rest.lastIndexOf(" ", maxChars);
    if (cut < maxChars * 0.2) cut = maxChars;
    for (const token of rest.matchAll(SLACK_CODE_OR_LINK)) {
      if (token.index >= cut) break;
      const end = token.index + token[0].length;
      if (end <= cut) continue;
      if (token[0].length <= maxChars) cut = token.index || end;
      break;
    }
    // Keep Unicode surrogate pairs together when the text has no word boundary.
    if (cut > 1 && /[\uD800-\uDBFF]/u.test(rest.charAt(cut - 1))) cut -= 1;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * What is left of a message's text when everything Slack writes its own way is taken out, to
 * compare a text as it was posted with the same text read back. Slack returns an emoji by its
 * name, puts a link it finds between angle brackets, with a label when the text was an address
 * or a domain, adds a channel's name to a mention of it, and escapes `&`, `<` and `>`. Letters
 * and digits come back as they went. Empty for a text that has none.
 */
export function comparableText(text: string): string {
  return (
    text
      // A link with a label reads as its label, as it does to the reader.
      .replace(/<(?:https?:\/\/|mailto:)[^<>|]*\|([^<>]*)>/g, "$1")
      .replace(/<mailto:([^<>|]*)>/g, "$1")
      // A mention of a channel, a user or a group, without the name Slack adds.
      .replace(/<([@#!][^<>|]*)\|[^<>]*>/g, "$1")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
      // An emoji's name, which stands where the emoji was posted, and the emoji themselves: a
      // few of them count as a letter or hold a digit.
      .replace(/:[a-z0-9_+'-]+:/g, "")
      .replace(/[0-9#*]️?⃣/g, "")
      .replace(/\p{Extended_Pictographic}/gu, "")
      .replace(/[^\p{L}\p{N}]+/gu, "")
  );
}

/** How many pages of 200 messages are read through for a text this bot posted. */
const OWN_POST_PAGES = 10;

/**
 * Slack's answers to a read that say this bot cannot read the place at all. Asking again would
 * bring the same answer, so nothing is to be found there.
 */
const UNREADABLE_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "thread_not_found",
  "missing_scope",
]);

/** Whether the same call may work a little later: Slack was busy or out of reach. */
export function passing(res: SlackApiResponse): boolean {
  return (
    Boolean(res.requestFailed) ||
    [
      "ratelimited",
      "internal_error",
      "fatal_error",
      "service_unavailable",
      "request_timeout",
    ].includes(res.error ?? "")
  );
}

/**
 * Whether Slack may have done what a call asked although it did not say so: the request got no
 * answer, or Slack answered with an error after which, by its own account, part of the operation
 * may have succeeded.
 */
export function mayHaveTaken(res: SlackApiResponse): boolean {
  return (
    res.requestFailed === true || res.error === "internal_error" || res.error === "fatal_error"
  );
}

export interface SlackApiResponse {
  ok: boolean;
  error?: string;
  warning?: string;
  retryAfter?: string;
  requestFailed?: boolean;
  [key: string]: unknown;
}

export interface SlackFileShare {
  file_id: string;
  filename: string;
  channel: string;
  thread_ts: string;
}

export class SlackFileShareUnconfirmedError extends Error {}

function fileUploadError(step: string, response: SlackApiResponse): Error {
  const reason =
    response.error === "missing_scope"
      ? "the Paperclip Slack bot needs the files:write scope"
      : (response.error ?? "invalid Slack response");
  return new Error(`Slack ${step} failed: ${reason}`);
}

export interface SlackIdentity {
  userId: string;
  botId: string;
  teamId: string;
  user?: string;
}

const GET_METHODS = new Set([
  "conversations.info",
  "conversations.list",
  "conversations.history",
  "conversations.replies",
  "conversations.members",
  "files.info",
  "users.conversations",
  "users.info",
  "users.list",
]);

const IMAGE_EXTENSIONS = new Map([
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

interface SlackFile {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  is_external?: boolean;
  mode?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
  thumb_1024?: string;
  thumb_960?: string;
  thumb_720?: string;
}

/** A file attached to a Slack message that is not an image, as it is handed to the agent. */
export interface SlackAttachment {
  bytes: Buffer;
  /** The file's own name at Slack. Not safe as a name on disk as it is. */
  name: string;
}

/**
 * A file Slack has that could not be fetched for the agent, with a reason the agent can pass on
 * to the person who sent it.
 */
export class SlackFileUnavailableError extends Error {
  readonly fileName: string;
  constructor(fileName: string, reason: string) {
    super(reason);
    this.name = "SlackFileUnavailableError";
    this.fileName = fileName;
  }
}

/** How a file's size reads in a sentence. */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function slackFilesUrl(value: string | undefined): URL | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    url.origin === "https://files.slack.com" &&
    !url.username &&
    !url.password
    ? url
    : null;
}

/**
 * A lasting record of this bot's posts and whose each one is, by channel and `ts`: a client that
 * starts later then knows them as well.
 */
export interface OwnPostRecord {
  /** Put a post on record as `owner`'s. A post on record keeps the owner it has. */
  add(channel: string, ts: string, owner: string): void;
  /** Whose the post is. Undefined when it is not on record. */
  ownerOf(channel: string, ts: string): string | undefined;
}

/** The owner of a post nobody will look for. */
const NOBODY = "";

/** How long a post stays known in memory, and how many are kept there at most. */
const KNOWN_POST_MS = 2 * 86_400_000;
const KNOWN_POSTS = 5_000;

export class SlackWebClient {
  readonly token: string;
  private identityPromise: Promise<SlackIdentity> | null = null;
  private channelNames = new Map<string, string>();
  private channelInfoAt = new Map<string, number>();
  /**
   * The posts this client knows to be in Slack, by `channel:ts`, each with whose it is and when
   * the client learned of it: those Slack confirmed, and those a search for a post in doubt was
   * answered with. A post that is looked for is none of another owner's, however alike they read.
   */
  private readonly knownPosts = new Map<string, { owner: string; at: number }>();
  private postRecord: OwnPostRecord | null = null;

  constructor(token: string) {
    this.token = token;
  }

  /** Keep whose each post is in a record that outlives this client. */
  recordPostsIn(record: OwnPostRecord): void {
    this.postRecord = record;
  }

  /** Whose a post is. Undefined when this client, and the record, know nothing of it. */
  private postOwner(channel: string, ts: string): string | undefined {
    const known = this.knownPosts.get(`${channel}:${ts}`);
    if (known) return known.owner;
    try {
      return this.postRecord?.ownerOf(channel, ts);
    } catch {
      // The record is closed, as when a worker is stopping.
      return undefined;
    }
  }

  private knowPost(channel: string, ts: string, owner: string): void {
    if (!channel || !ts || this.postOwner(channel, ts) !== undefined) return;
    const now = Date.now();
    if (this.knownPosts.size >= KNOWN_POSTS) {
      // The oldest first: a map keeps the order its entries were added in.
      for (const [key, known] of this.knownPosts) {
        if (now - known.at <= KNOWN_POST_MS && this.knownPosts.size < KNOWN_POSTS) break;
        this.knownPosts.delete(key);
      }
    }
    this.knownPosts.set(`${channel}:${ts}`, { owner, at: now });
    try {
      this.postRecord?.add(channel, ts, owner);
    } catch {
      // The record is closed. The next client finds the post unowned, and a search may take it.
    }
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; formEncoded?: boolean },
  ): Promise<SlackApiResponse> {
    if (!this.token) {
      return { ok: false, error: "missing_slack_token" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 15_000);
    try {
      let url = `https://slack.com/api/${method}`;
      let init: RequestInit;
      if (GET_METHODS.has(method)) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null) continue;
          qs.set(
            k,
            typeof v === "string" || typeof v === "number" || typeof v === "boolean"
              ? String(v)
              : JSON.stringify(v),
          );
        }
        const q = qs.toString();
        if (q) url += `?${q}`;
        init = {
          method: "GET",
          headers: { Authorization: `Bearer ${this.token}` },
          signal: controller.signal,
        };
      } else {
        const body = opts?.formEncoded
          ? new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))
          : JSON.stringify(params);
        init = {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": opts?.formEncoded
              ? "application/x-www-form-urlencoded"
              : "application/json; charset=utf-8",
          },
          body,
          signal: controller.signal,
        };
      }
      const response = await fetch(url, init);
      const retryAfter = response.headers.get("retry-after") ?? undefined;
      if (response.status === 429) {
        return { ok: false, error: "ratelimited", retryAfter };
      }
      const data = (await response.json()) as SlackApiResponse;
      if (retryAfter) data.retryAfter = retryAfter;
      if (response.status >= 500) data.requestFailed = true;
      return data;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        requestFailed: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async uploadThreadFile(
    channel: string,
    threadTs: string,
    file: { filename: string; bytes: Buffer<ArrayBuffer>; comment?: string },
  ): Promise<SlackFileShare> {
    const { bytes } = file;
    if (!bytes.length) throw new Error("Cannot share an empty file in Slack");
    const filename = file.filename.split(/[/\\]/).at(-1)?.trim() || "attachment";
    const ticket = await this.call(
      "files.getUploadURLExternal",
      { filename, length: bytes.length },
      { formEncoded: true },
    );
    if (!ticket.ok) throw fileUploadError("file upload authorization", ticket);
    const fileId = ticket.file_id;
    const uploadUrl = typeof ticket.upload_url === "string" ? ticket.upload_url : "";
    if (typeof fileId !== "string" || !/^F[A-Z0-9]+$/.test(fileId) || !slackFilesUrl(uploadUrl)) {
      throw new Error("Slack returned an invalid file upload ticket");
    }

    const uploaded = await fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {
      throw new Error("Slack file upload request failed");
    });
    await uploaded.body?.cancel().catch(() => {});
    if (uploaded.status !== 200)
      throw new Error(`Slack file upload failed (HTTP ${uploaded.status})`);

    const completed = await this.call(
      "files.completeUploadExternal",
      {
        files: [{ id: fileId, title: filename }],
        channel_id: channel,
        // A file for a channel's top level has no thread.
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...(file.comment ? { initial_comment: file.comment } : {}),
      },
      { timeoutMs: 60_000 },
    );
    if (
      completed.requestFailed ||
      completed.error === "fatal_error" ||
      completed.error === "internal_error" ||
      completed.error === "request_timeout"
    ) {
      throw new SlackFileShareUnconfirmedError(
        `Slack did not confirm sharing the file (${fileId}). Check the original thread before retrying.`,
      );
    }
    if (!completed.ok) throw fileUploadError("file sharing", completed);
    return { file_id: fileId, filename, channel, thread_ts: threadTs };
  }

  /**
   * The `ts` of a text this bot posted in a channel, or in one of its threads, since `since`
   * (seconds), as Slack holds it now. Null when Slack says it is not there, or that this bot
   * cannot read the place at all. Undefined when Slack cannot say now: it did not answer, or more
   * was posted there since than is read through here. The two are not the same to a caller that
   * must not post a text twice.
   *
   * `as` names whose post is looked for, the same name its post was made under (`postMessage`). A
   * post known to be someone else's is never the answer: one Slack confirmed under another name,
   * to this client or to one before it, or one another's search was answered with. So a post that
   * got no answer is not taken for another that reads the same, such as the reply before it. The
   * post that is found is this owner's from then on, and is found again by the same name. A text
   * of emoji and signs alone has no letters to know it by, and is taken for any such post that is
   * not someone else's.
   */
  async findOwnPost(where: {
    channel: string;
    thread?: string;
    since: number;
    text: string;
    as: string;
  }): Promise<string | null | undefined> {
    const wanted = comparableText(where.text);
    try {
      const identity = await this.authTest();
      let cursor = "";
      for (let page = 0; page < OWN_POST_PAGES; page++) {
        const res = await this.call(
          where.thread ? "conversations.replies" : "conversations.history",
          {
            channel: where.channel,
            ...(where.thread && { ts: where.thread }),
            oldest: String(where.since),
            limit: 200,
            ...(cursor && { cursor }),
          },
        );
        if (!res.ok) return UNREADABLE_ERRORS.has(res.error ?? "") ? null : undefined;
        if (!Array.isArray(res.messages)) return undefined;
        const found = (res.messages as (Record<string, unknown> | null)[]).find((message) => {
          if (
            !message ||
            typeof message.ts !== "string" ||
            (message.user !== identity.userId &&
              !(Boolean(identity.botId) && message.bot_id === identity.botId))
          ) {
            return false;
          }
          // A thread's first message comes with every page of it, whenever it was posted.
          if (Number(message.ts) < where.since) return false;
          const text = typeof message.text === "string" ? message.text.trim() : "";
          if (!text || comparableText(text) !== wanted) return false;
          const owner = this.postOwner(where.channel, message.ts);
          return owner === undefined || owner === where.as;
        });
        if (typeof found?.ts === "string") {
          this.knowPost(where.channel, found.ts, where.as);
          return found.ts;
        }
        const next = (res.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
        if (res.has_more !== true || typeof next !== "string" || !next) return null;
        cursor = next;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async authTest(): Promise<SlackIdentity> {
    if (!this.identityPromise) {
      this.identityPromise = (async () => {
        const res = await this.call("auth.test");
        if (!res.ok) {
          this.identityPromise = null;
          throw new Error(`Slack auth.test failed: ${res.error ?? "unknown"}`);
        }
        return {
          userId: String(res.user_id ?? ""),
          botId: String(res.bot_id ?? ""),
          teamId: String(res.team_id ?? ""),
          user: typeof res.user === "string" ? res.user : undefined,
        };
      })();
    }
    return this.identityPromise;
  }

  cacheChannelName(channelId: string, name: string): void {
    if (channelId && name) {
      this.channelNames.set(channelId, name);
      this.channelInfoAt.set(channelId, Date.now());
    }
  }

  async resolveChannelName(channelId: string): Promise<string> {
    const cached = this.channelNames.get(channelId);
    const cachedAt = this.channelInfoAt.get(channelId) ?? 0;
    if (cached && Date.now() - cachedAt < 10 * 60_000) return cached;
    if (channelId.startsWith("D")) return channelId;
    const res = await this.call("conversations.info", { channel: channelId });
    const channel = res.channel as { name?: string } | undefined;
    if (res.ok && typeof channel?.name === "string" && channel.name) {
      this.cacheChannelName(channelId, channel.name);
      return channel.name;
    }
    return cached ?? channelId;
  }

  async downloadImage(
    input: unknown,
    maxBytes: number,
  ): Promise<{
    bytes: Buffer;
    extension: string;
  } | null> {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    let file = input as SlackFile;
    if (file.is_external || file.mode === "external") return null;
    const privateUrl = () =>
      slackFilesUrl(file.url_private_download) ?? slackFilesUrl(file.url_private);
    if (
      (!file.mimetype || !privateUrl()) &&
      typeof file.id === "string" &&
      /^F[A-Z0-9]+$/.test(file.id)
    ) {
      if (file.mimetype && !file.mimetype.startsWith("image/")) return null;
      const info = await this.call("files.info", { file: file.id });
      if (!info.ok || !info.file || typeof info.file !== "object") {
        if (file.mimetype?.startsWith("image/"))
          throw new Error("Slack image metadata unavailable");
        return null;
      }
      file = info.file as SlackFile;
    }
    if (!file.mimetype?.startsWith("image/") || file.is_external || file.mode === "external")
      return null;
    const thumbnail = [file.thumb_1024, file.thumb_960, file.thumb_720]
      .map(slackFilesUrl)
      .find((url) => url !== null);
    const fits = file.size === undefined || file.size <= maxBytes;
    const url = (fits && IMAGE_EXTENSIONS.has(file.mimetype) ? privateUrl() : null) ?? thumbnail;
    if (!url || !this.token) throw new Error("Slack image download unavailable");

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const extension = IMAGE_EXTENSIONS.get(contentType ?? "");
    if (
      !response.ok ||
      !response.body ||
      !extension ||
      Number(response.headers.get("content-length")) > maxBytes
    ) {
      await response.body?.cancel();
      throw new Error("Slack image download failed or exceeded the size limit");
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) throw new Error("Slack image exceeded the size limit");
        chunks.push(value);
      }
      if (!size) throw new Error("Slack image download was empty");
      return { bytes: Buffer.concat(chunks, size), extension };
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  /**
   * Fetch a file attached to a message that is not an image: a document, a text file, an archive.
   * Null for what is no such file: an image (`downloadImage` has those), or a file that is only
   * linked from elsewhere and that Slack does not hold. Throws `SlackFileUnavailableError`, with
   * the file's name, for a file Slack holds that could not be fetched or is larger than
   * `maxBytes`.
   */
  async downloadFile(input: unknown, maxBytes: number): Promise<SlackAttachment | null> {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    let file = input as SlackFile;
    if (file.is_external || file.mode === "external") return null;
    if (file.mimetype?.startsWith("image/")) return null;
    const privateUrl = () =>
      slackFilesUrl(file.url_private_download) ?? slackFilesUrl(file.url_private);
    const nameOf = () => (file.name ?? file.title ?? "").trim() || "attachment";
    if (
      (!file.mimetype || !privateUrl()) &&
      typeof file.id === "string" &&
      /^F[A-Z0-9]+$/.test(file.id)
    ) {
      const info = await this.call("files.info", { file: file.id });
      if (!info.ok || !info.file || typeof info.file !== "object") {
        throw new SlackFileUnavailableError(
          nameOf(),
          `Slack did not say what it is (${info.error ?? "no answer"})`,
        );
      }
      file = info.file as SlackFile;
      if (file.is_external || file.mode === "external") return null;
      if (file.mimetype?.startsWith("image/")) return null;
    }
    const name = nameOf();
    const url = privateUrl();
    // Not a file at all: what a message carries beside its files has no address at Slack's.
    if (!url && !file.id && !file.name) return null;
    if (!url || !this.token)
      throw new SlackFileUnavailableError(name, "Slack gave no address for it");
    if (typeof file.size === "number" && file.size > maxBytes) {
      throw new SlackFileUnavailableError(
        name,
        `it is ${megabytes(file.size)}, more than the ${megabytes(maxBytes)} still loaded for one message`,
      );
    }
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new SlackFileUnavailableError(name, "Slack did not answer the download");
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    // Slack answers a download it does not allow with a page to sign in on, and status 200.
    const signInPage = contentType === "text/html" && file.mimetype !== "text/html";
    if (!response.ok || !response.body || signInPage) {
      await response.body?.cancel().catch(() => {});
      throw new SlackFileUnavailableError(
        name,
        signInPage
          ? "Slack did not let the bot download it"
          : `Slack refused the download (HTTP ${response.status})`,
      );
    }
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new SlackFileUnavailableError(
        name,
        `it is larger than the ${megabytes(maxBytes)} still loaded for one message`,
      );
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          throw new SlackFileUnavailableError(
            name,
            `it is larger than the ${megabytes(maxBytes)} still loaded for one message`,
          );
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof SlackFileUnavailableError) throw err;
      throw new SlackFileUnavailableError(name, "the download broke off");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!size) throw new SlackFileUnavailableError(name, "Slack sent it empty");
    return { bytes: Buffer.concat(chunks, size), name };
  }

  /**
   * Post a message. `as` names whose post it is, for a caller that looks for it again when its
   * answer is lost (`findOwnPost`). A post Slack confirms is on record under that name, or as
   * nobody's, and no search takes it for another's.
   */
  async postMessage(
    params: {
      channel: string;
      text: string;
      thread_ts?: string;
      blocks?: unknown[];
      client_msg_id?: string;
      unfurl_links?: boolean;
      unfurl_media?: boolean;
    },
    opts: { as?: string } = {},
  ): Promise<SlackApiResponse> {
    const res = await this.call("chat.postMessage", {
      unfurl_links: false,
      unfurl_media: false,
      ...params,
    });
    if (res.ok && typeof res.ts === "string") {
      // Slack names a DM opened by user ID by the DM's own ID in its answer.
      const channel = typeof res.channel === "string" ? res.channel : params.channel;
      this.knowPost(channel, res.ts, opts.as ?? NOBODY);
      if (channel !== params.channel) this.knowPost(params.channel, res.ts, opts.as ?? NOBODY);
    }
    return res;
  }

  async updateMessage(params: {
    channel: string;
    ts: string;
    text: string;
    blocks?: unknown[];
  }): Promise<SlackApiResponse> {
    return this.call("chat.update", params);
  }

  async addReaction(channel: string, timestamp: string, name: string): Promise<SlackApiResponse> {
    const res = await this.call("reactions.add", { channel, timestamp, name });
    if (!res.ok && res.error === "already_reacted") return { ok: true };
    return res;
  }

  async removeReaction(
    channel: string,
    timestamp: string,
    name: string,
  ): Promise<SlackApiResponse> {
    const res = await this.call("reactions.remove", { channel, timestamp, name });
    if (!res.ok && res.error === "no_reaction") return { ok: true };
    return res;
  }
}

export interface SocketEnvelope {
  envelope_id?: string;
  type: string;
  payload?: Record<string, unknown>;
  accepts_response_payload?: boolean;
  reason?: string;
}

/** How long one Socket Mode connection is kept before it is replaced by a fresh one. */
const SOCKET_RECYCLE_MS = 10 * 60_000;
/** How long a replaced connection stays open to finish delivering what Slack already sent it. */
const SOCKET_DRAIN_MS = 5_000;

export class SlackSocketModeClient {
  private readonly appClient: SlackWebClient;
  private readonly onEnvelope: (envelope: SocketEnvelope) => Promise<void>;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly onConnected: () => void;
  private readonly recycleMs: number;
  private readonly sockets = new Set<WebSocket>();
  private primary: WebSocket | null = null;
  private stopped = false;
  private connecting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private recycleTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  connected = false;
  /** When the current connection opened, the last envelope arrived, and how often it reconnected. */
  connectedAt = 0;
  lastEnvelopeAt = 0;
  reconnects = 0;
  /** Since when no connection has been open, or 0 while one is. */
  disconnectedSince = 0;

  constructor(opts: {
    appToken: string;
    onEnvelope: (envelope: SocketEnvelope) => Promise<void>;
    log: (level: "info" | "warn" | "error", msg: string) => void;
    /** Called when a connection opens after there was none: at the start and after an outage. */
    onConnected?: () => void;
    recycleMs?: number;
  }) {
    this.appClient = new SlackWebClient(opts.appToken);
    this.onEnvelope = opts.onEnvelope;
    this.onConnected = opts.onConnected ?? (() => {});
    this.log = opts.log;
    this.recycleMs = opts.recycleMs ?? SOCKET_RECYCLE_MS;
  }

  start(): void {
    this.stopped = false;
    this.disconnectedSince = Date.now();
    void this.connect();
    // A connection whose network path died without a close never reports it, and this runtime's
    // WebSocket has no ping. Replacing the connection on a timer bounds how long that can last.
    this.recycleTimer = setInterval(
      () => {
        if (this.primary && Date.now() - this.connectedAt >= this.recycleMs) void this.connect();
      },
      Math.max(1_000, Math.floor(this.recycleMs / 4)),
    );
    this.recycleTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.recycleTimer) {
      clearInterval(this.recycleTimer);
      this.recycleTimer = null;
    }
    for (const ws of this.sockets) this.closeQuietly(ws);
    this.sockets.clear();
    this.primary = null;
  }

  private closeQuietly(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      // ignore close error
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    // The first retry is immediate: Slack drops events while no connection is open.
    const delayMs =
      this.reconnectAttempt === 0
        ? 100
        : Math.min(30_000, 1_500 * 2 ** Math.min(this.reconnectAttempt - 1, 5));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  /**
   * Open a connection and make it the primary one. An older connection keeps receiving until the
   * new one is open, then drains and closes, so a planned replacement loses no events.
   */
  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    try {
      const opened = await this.appClient.call("apps.connections.open", {});
      if (this.stopped) return;
      const url = typeof opened.url === "string" ? opened.url : "";
      if (!opened.ok || !url) {
        this.log(
          "warn",
          `slack-socket: apps.connections.open failed (${opened.error ?? "no url"})`,
        );
        this.scheduleReconnect();
        return;
      }
      const ws = new WebSocket(url);
      this.sockets.add(ws);
      const opening = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) this.closeQuietly(ws);
      }, 20_000);
      ws.addEventListener("open", () => {
        clearTimeout(opening);
        if (this.stopped) {
          this.closeQuietly(ws);
          return;
        }
        const previous = this.primary;
        this.primary = ws;
        this.reconnectAttempt = 0;
        this.connected = true;
        this.connectedAt = Date.now();
        this.disconnectedSince = 0;
        if (previous && previous !== ws) {
          this.reconnects++;
          setTimeout(() => this.closeQuietly(previous), SOCKET_DRAIN_MS).unref?.();
        } else {
          this.log("info", "slack-socket: connected to Slack Socket Mode");
          this.onConnected();
        }
      });
      ws.addEventListener("message", (event) => {
        if (this.stopped || !this.sockets.has(ws)) return;
        void this.handleMessage(ws, String(event.data ?? ""));
      });
      const closed = () => {
        clearTimeout(opening);
        if (!this.sockets.delete(ws)) return;
        if (this.primary !== ws) {
          // A replaced connection, or one that never opened while another still serves.
          if (!this.primary && !this.stopped) this.scheduleReconnect();
          return;
        }
        this.primary = null;
        this.connected = false;
        this.disconnectedSince = Date.now();
        if (!this.stopped) {
          this.log("warn", "slack-socket: disconnected; scheduling reconnect");
          this.scheduleReconnect();
        }
      };
      ws.addEventListener("close", closed);
      ws.addEventListener("error", () => {
        if (this.primary === ws) this.connected = false;
        // Node 22 says no more than this of a connection that never opened.
        else if (ws.readyState === WebSocket.CLOSED) closed();
      });
    } catch (err) {
      this.log(
        "warn",
        `slack-socket: WebSocket init error (${err instanceof Error ? err.message : String(err)})`,
      );
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private async handleMessage(ws: WebSocket, raw: string): Promise<void> {
    let envelope: SocketEnvelope;
    try {
      envelope = JSON.parse(raw) as SocketEnvelope;
    } catch {
      return;
    }
    this.lastEnvelopeAt = Date.now();
    if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    }
    if (envelope.type === "disconnect") {
      // Slack announces a refresh ahead of closing. Open the replacement first.
      if (ws === this.primary) {
        this.log("info", `slack-socket: server requested disconnect (${envelope.reason ?? ""})`);
        void this.connect();
      }
      return;
    }
    if (envelope.type === "hello") return;
    try {
      await this.onEnvelope(envelope);
    } catch (err) {
      this.log(
        "error",
        `slack-socket: handler error (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
}
