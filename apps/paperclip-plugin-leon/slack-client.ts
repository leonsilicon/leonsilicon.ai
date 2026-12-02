const SLACK_CODE_OR_LINK =
  /```[\s\S]*?(?:```|$)|`[^`\n]+`|<(?:@[UW][A-Z0-9]+|#[CGD][A-Z0-9]+|!(?:here|channel|everyone|subteam\^[A-Z0-9]+|date\^[^<>\n|]+)|(?:https?:\/\/|mailto:)[^<>\s|]+)(?:\|[^<>\n]*)?>/g;

function escapeSlackText(text: string): string {
  return text
    .replace(/&(?!amp;|lt;|gt;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Agent replies can mix Markdown with Slack mentions, links, and single-marker formatting. */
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

export interface SlackApiResponse {
  ok: boolean;
  error?: string;
  warning?: string;
  retryAfter?: string;
  [key: string]: unknown;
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
  "users.conversations",
  "users.info",
  "users.list",
]);

export class SlackWebClient {
  readonly token: string;
  private identityPromise: Promise<SlackIdentity> | null = null;
  private channelNames = new Map<string, string>();
  private channelInfoAt = new Map<string, number>();

  constructor(token: string) {
    this.token = token;
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    opts?: { timeoutMs?: number },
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
        init = {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify(params),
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
      return data;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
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

  async postMessage(params: {
    channel: string;
    text: string;
    thread_ts?: string;
    blocks?: unknown[];
    client_msg_id?: string;
    unfurl_links?: boolean;
    unfurl_media?: boolean;
  }): Promise<SlackApiResponse> {
    return this.call("chat.postMessage", {
      unfurl_links: false,
      unfurl_media: false,
      ...params,
    });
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

export class SlackSocketModeClient {
  private readonly appClient: SlackWebClient;
  private readonly onEnvelope: (envelope: SocketEnvelope) => Promise<void>;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  connected = false;

  constructor(opts: {
    appToken: string;
    onEnvelope: (envelope: SocketEnvelope) => Promise<void>;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.appClient = new SlackWebClient(opts.appToken);
    this.onEnvelope = opts.onEnvelope;
    this.log = opts.log;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 1_500 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const opened = await this.appClient.call("apps.connections.open", {});
    if (this.stopped) return;
    const url = typeof opened.url === "string" ? opened.url : "";
    if (!opened.ok || !url) {
      this.log("warn", `slack-socket: apps.connections.open failed (${opened.error ?? "no url"})`);
      this.scheduleReconnect();
      return;
    }
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.addEventListener("open", () => {
        if (this.stopped || this.ws !== ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        this.reconnectAttempt = 0;
        this.connected = true;
        this.log("info", "slack-socket: connected to Slack Socket Mode");
      });
      ws.addEventListener("message", (event) => {
        if (this.stopped || this.ws !== ws) return;
        void this.handleMessage(ws, String(event.data ?? ""));
      });
      ws.addEventListener("close", () => {
        this.connected = false;
        if (this.ws === ws) this.ws = null;
        if (!this.stopped) {
          this.log("warn", "slack-socket: disconnected; scheduling reconnect");
          this.scheduleReconnect();
        }
      });
      ws.addEventListener("error", () => {
        this.connected = false;
      });
    } catch (err) {
      this.log(
        "warn",
        `slack-socket: WebSocket init error (${err instanceof Error ? err.message : String(err)})`,
      );
      this.scheduleReconnect();
    }
  }

  private async handleMessage(ws: WebSocket, raw: string): Promise<void> {
    let envelope: SocketEnvelope;
    try {
      envelope = JSON.parse(raw) as SocketEnvelope;
    } catch {
      return;
    }
    if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    }
    if (envelope.type === "disconnect") {
      this.log("info", `slack-socket: server requested disconnect (${envelope.reason ?? ""})`);
      try {
        ws.close();
      } catch {
        // ignore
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
