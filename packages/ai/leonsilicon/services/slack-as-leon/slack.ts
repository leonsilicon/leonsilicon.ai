/** Leon's Slack web session: the `xoxc-` token from app.slack.com and its `d` cookie. */
export interface SlackSession {
  token: string;
  cookie: string;
}

export type SlackParams = Record<string, string | number | boolean | undefined>;

export interface SlackResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** One Slack Web API call; throws `SlackError` when Slack answers `ok: false`. */
export type SlackCall = (method: string, params?: SlackParams) => Promise<SlackResponse>;

export class SlackError extends Error {
  readonly method: string;
  readonly code: string;

  constructor(method: string, code: string) {
    super(`Slack ${method} failed: ${code}`);
    this.name = "SlackError";
    this.method = method;
    this.code = code;
  }
}

const MAX_RETRY_AFTER_SECONDS = 10;

/**
 * Calls Slack's Web API as Leon's browser session does: the token in the form body and the `d`
 * cookie in the Cookie header. Posts made this way carry no `bot_id` or `app_id`, unlike posts
 * made with any app's user token (`xoxp-`). One retry after a short 429.
 */
export function sessionClient(session: SlackSession, fetchImpl: typeof fetch = fetch): SlackCall {
  return slackClient({ Cookie: `d=${session.cookie}` }, session.token, fetchImpl);
}

/** Relay reads return transient failures to the durable caller for alarm-based retry. */
export function privateSessionClient(
  session: SlackSession,
  fetchImpl: typeof fetch = fetch,
): SlackCall {
  return slackClient({ Cookie: `d=${session.cookie}` }, session.token, fetchImpl, true);
}

async function boundedSlackJson(response: Response): Promise<SlackResponse> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Slack response is missing");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode()) as SlackResponse;
      size += value.byteLength;
      if (size > 1_048_576) throw new Error("Slack response is too large");
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Slack's Web API with a bot token. */
export function botClient(token: string, fetchImpl: typeof fetch = fetch): SlackCall {
  return slackClient({ Authorization: `Bearer ${token}` }, undefined, fetchImpl);
}

function slackClient(
  headers: Record<string, string>,
  token: string | undefined,
  fetchImpl: typeof fetch,
  privateRead = false,
): SlackCall {
  const call = async (method: string, params: SlackParams = {}, retried = false) => {
    const body = new URLSearchParams(token === undefined ? undefined : { token });
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) body.set(key, String(value));
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        ),
      privateRead ? 3500 : 20_000,
    );
    let retryAfter: number | undefined;
    try {
      const response = await fetchImpl(`https://slack.com/api/${method}`, {
        method: "POST",
        body,
        headers,
        signal: controller.signal,
      });
      if (response.status === 429) {
        if (privateRead) await response.body?.cancel();
        const wait = Number(response.headers.get("retry-after") ?? "1");
        if (!privateRead && !retried && wait <= MAX_RETRY_AFTER_SECONDS) {
          retryAfter = wait;
        } else {
          throw new SlackError(method, "ratelimited");
        }
      } else {
        let data: SlackResponse;
        try {
          data = privateRead
            ? await boundedSlackJson(response)
            : ((await response.json()) as SlackResponse);
        } catch {
          throw new SlackError(method, `http_${response.status}`);
        }
        if (!data.ok) throw new SlackError(method, data.error ?? `http_${response.status}`);
        return data;
      }
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, retryAfter! * 1000));
    return call(method, params, true);
  };
  return (method, params) => call(method, params);
}
