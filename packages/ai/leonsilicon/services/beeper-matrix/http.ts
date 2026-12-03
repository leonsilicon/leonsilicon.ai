import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import { MatrixJsonError } from "#json-stream";

export interface MatrixClientOptions {
  fetch?: typeof fetch;
  userAgent?: string;
  requestTimeoutMs?: number;
  mediaTimeoutMs?: number;
}

export class MatrixError extends Error {
  override name = "MatrixError";
  readonly status?: number;
  readonly errcode?: string;
  readonly retryAfterMs?: number;
  readonly retryAfter?: string;

  constructor(
    message: string,
    status?: number,
    errcode?: string,
    retryAfterMs?: number,
    retryAfter?: string,
  ) {
    super(message);
    this.status = status;
    this.errcode = errcode;
    this.retryAfterMs = retryAfterMs;
    this.retryAfter = retryAfter;
  }
}

export class MatrixUnknownTokenError extends MatrixError {
  override name = "MatrixUnknownTokenError";

  constructor(status: number) {
    super("The Matrix device was signed out.", status, "M_UNKNOWN_TOKEN");
  }
}

export class MatrixTimeoutError extends MatrixError {
  override name = "MatrixTimeoutError";

  constructor() {
    super("The Matrix request timed out.");
  }
}

export class MatrixAbortError extends MatrixError {
  override name = "MatrixAbortError";

  constructor() {
    super("The Matrix request was cancelled.");
  }
}

class Deadline {
  private readonly timeout = new AbortController();
  readonly signal: AbortSignal;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(ms: number, signal?: AbortSignal) {
    this.signal = signal ? AbortSignal.any([signal, this.timeout.signal]) : this.timeout.signal;
    this.timer = setTimeout(() => this.timeout.abort(), ms);
  }

  ensureActive(): void {
    if (this.signal.aborted) throw this.interruption();
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.ensureActive();
    let stopWaiting = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      stopWaiting = () => reject(this.interruption());
      this.signal.addEventListener("abort", stopWaiting, { once: true });
    });
    try {
      return await Promise.race([operation(), cancelled]);
    } catch (error) {
      this.ensureActive();
      if (error instanceof MatrixError) throw error;
      throw new MatrixError("The Matrix transport failed.");
    } finally {
      this.signal.removeEventListener("abort", stopWaiting);
    }
  }

  private interruption(): MatrixError {
    return this.timeout.signal.aborted ? new MatrixTimeoutError() : new MatrixAbortError();
  }

  close(): void {
    clearTimeout(this.timer);
    this.timeout.abort();
  }
}

function limitDeadline(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new RangeError("Invalid Matrix request timeout.");
  return value;
}

function declaredLength(headers: Headers, max: number): number | undefined {
  const length = headers.get("content-length");
  if (length === null) return undefined;
  if (!/^\d+$/.test(length)) throw new MatrixJsonError("shape");
  const bytes = Number(length);
  if (!Number.isSafeInteger(bytes) || bytes > max) throw new MatrixJsonError("byte_limit");
  return bytes;
}

function responseBody(
  body: ReadableStream<Uint8Array>,
  deadline: Deadline,
  max: number,
  length?: number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes = 0;
  function cancel(): void {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
      reader = undefined;
    } else if (!body.locked) {
      void body.cancel().catch(() => {});
    }
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          reader ??= body.getReader();
          const result = await deadline.run(() => reader!.read());
          if (result.done) {
            if (length !== undefined && bytes !== length) throw new MatrixJsonError("shape");
            reader.releaseLock();
            reader = undefined;
            controller.close();
            return;
          }
          bytes += result.value.byteLength;
          if (bytes > max) throw new MatrixJsonError("byte_limit");
          controller.enqueue(result.value);
        } catch (error) {
          cancel();
          controller.error(error);
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
}

export async function readJson(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = body.getReader();
  let text = "";
  let complete = false;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      try {
        text += decoder.decode(result.value, { stream: true });
      } catch {
        throw new MatrixJsonError("invalid_json");
      }
    }
    complete = true;
    try {
      const value: unknown = JSON.parse(text + decoder.decode());
      return value;
    } catch {
      throw new MatrixJsonError("invalid_json");
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function httpError(response: Response, payload: unknown, token: string): MatrixError {
  const body = isRecord(payload) ? payload : {};
  const code = body.errcode;
  if (code === "M_UNKNOWN_TOKEN") return new MatrixUnknownTokenError(response.status);
  const errcode =
    typeof code === "string" && /^M_[A-Z0-9_]{1,60}$/.test(code) && !code.includes(token)
      ? code
      : undefined;
  const delay = body.retry_after_ms;
  const header = response.headers.get("retry-after") ?? "";
  const retryAfter =
    /^\d{1,20}$|^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)
      ? header
      : undefined;
  const retryAfterMs =
    typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0
      ? Math.min(delay, 300_000)
      : undefined;
  return new MatrixError(
    "Matrix returned HTTP " + response.status + ".",
    response.status,
    errcode,
    retryAfterMs,
    retryAfter,
  );
}

type MatrixRequestInit = RequestInit & { duplex?: "half" };
type BodyReader<T> = (body: ReadableStream<Uint8Array>, headers: Headers) => Promise<T>;

export function matrixHttp(homeserver: string, token: string, options: MatrixClientOptions) {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const requestTimeout = limitDeadline(options.requestTimeoutMs, 15_000, 120_000);
  const mediaTimeout = limitDeadline(options.mediaTimeoutMs, 120_000, 300_000);
  let base: URL;
  try {
    base = new URL(homeserver);
  } catch {
    throw new MatrixError("Invalid Matrix homeserver URL.");
  }
  if (
    !["https:", "http:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !token
  )
    throw new MatrixError("Invalid Matrix session.");
  base.pathname = base.pathname.replace(/\/?$/, "/");

  async function stream<T>(
    path: string,
    init: MatrixRequestInit | ((signal: AbortSignal) => MatrixRequestInit),
    maxBytes: number,
    read: BodyReader<T>,
    signal?: AbortSignal,
    media = false,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    if (!path.startsWith("/_matrix/") || /[\\#\r\n\t]/.test(path))
      throw new MatrixError("Matrix requests require a homeserver-relative path.");
    const url = new URL(path.slice(1), base);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + "_matrix/"))
      throw new MatrixError("Invalid Matrix request destination.");

    const deadline = new Deadline(
      limitDeadline(timeoutOverrideMs, media ? mediaTimeout : requestTimeout, 120_000),
      signal,
    );
    let response: Response | undefined;
    let body: ReadableStream<Uint8Array> | undefined;
    try {
      deadline.ensureActive();
      const request = typeof init === "function" ? init(deadline.signal) : init;
      const headers = new Headers(request.headers);
      headers.set("authorization", "Bearer " + token);
      if (!headers.has("accept")) headers.set("accept", "application/json");
      if (options.userAgent) headers.set("user-agent", options.userAgent);
      response = await deadline.run(() =>
        fetcher(url, {
          ...request,
          headers,
          signal: deadline.signal,
          redirect: "manual",
        }),
      );
      const limit = response.ok ? maxBytes : 32 * 1024;
      // Fetch can supply decoded bytes while preserving the compressed Content-Length.
      const length = response.headers.has("content-encoding")
        ? undefined
        : response.ok
          ? declaredLength(response.headers, limit)
          : undefined;
      if (response.body) body = responseBody(response.body, deadline, limit, length);
      if (!response.ok) {
        const payload = body
          ? await readJson(body).catch((error: unknown) => {
              deadline.ensureActive();
              if (error instanceof MatrixError) throw error;
              return undefined;
            })
          : undefined;
        throw httpError(response, payload, token);
      }
      if (!body) throw new MatrixJsonError("shape");
      const result = await read(body, response.headers);
      deadline.ensureActive();
      return result;
    } finally {
      if (body && !body.locked) void body.cancel().catch(() => {});
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
      deadline.close();
    }
  }

  return {
    stream,
    json(path: string, init: MatrixRequestInit, maxBytes: number, signal?: AbortSignal) {
      return stream(path, init, maxBytes, readJson, signal);
    },
  };
}
