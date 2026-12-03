import {
  InvalidBody,
  isRecord,
  readBoundedJson,
  type ScopedGrokAnswer,
  type ScopedGrokCardRead,
} from "@-/ai.leonsilicon.services.beeper-contracts";

const encoder = new TextEncoder();
const maxForm = 256 * 1024;

async function rawForm(request: Request, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const size = request.headers.get("content-length");
  if (size !== null && !/^\d+$/.test(size)) throw new InvalidBody(400);
  if (size !== null && Number(size) > maxForm) throw new InvalidBody(413);
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody(400);
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  const bytes = new Uint8Array(maxForm);
  let used = 0;
  let complete = false;
  try {
    if (signal.aborted) throw new InvalidBody(400);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.byteLength > maxForm) throw new InvalidBody(413);
      bytes.set(value, used);
      used += value.byteLength;
    }
    complete = true;
    if (signal.aborted) throw new InvalidBody(400);
    return bytes.subarray(0, used);
  } finally {
    signal.removeEventListener("abort", abort);
    if (!complete) abort();
    reader.releaseLock();
  }
}

export async function signedPayload(
  request: Request,
  secret: string,
  now: number,
  signal: AbortSignal,
) {
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
  const signature = request.headers.get("x-slack-signature") ?? "";
  if (
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now - Number(timestamp) * 1_000) > 300_000 ||
    !/^v0=[0-9a-f]{64}$/.test(signature)
  )
    return { status: 401 } as const;
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    return { status: 415 } as const;
  try {
    const raw = await rawForm(request, signal);
    const prefix = encoder.encode(`v0:${timestamp}:`);
    const message = new Uint8Array(prefix.length + raw.length);
    message.set(prefix);
    message.set(raw, prefix.length);
    const mac = Uint8Array.from(signature.slice(3).match(/../g) ?? [], (octet) =>
      parseInt(octet, 16),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (!(await crypto.subtle.verify("HMAC", key, mac, message))) return { status: 401 } as const;
    const params = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    const [payload, ...extra] = params.getAll("payload");
    if (!payload || extra.length) return { status: 400 } as const;
    const value: unknown = JSON.parse(payload);
    return isRecord(value) ? ({ status: 200, value } as const) : ({ status: 400 } as const);
  } catch (error) {
    return { status: error instanceof InvalidBody ? error.status : 400 };
  }
}

export async function digest(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (octet) => octet.toString(16).padStart(2, "0")).join("");
}

export type Transport = (request: Request) => Promise<Response>;
export interface ApprovalUpstream {
  origin: string;
  token: string;
  fetch: Transport;
}

export class HttpStatus extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  constructor(status: number, retryAfter: string | null) {
    super("Approval upstream HTTP error");
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** A deadline for the whole request, including a streamed response or a service binding. */
export async function within<T>(
  milliseconds: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (milliseconds <= 0) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
          controller.abort();
        }, milliseconds);
      }),
      run(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function post(
  upstream: ApprovalUpstream,
  path: string,
  body: object,
  signal: AbortSignal,
  maxBytes: number,
) {
  if (!upstream.token) throw new Error("Approval upstream is unavailable");
  const url = new URL(path, upstream.origin);
  const response = await upstream.fetch(
    new Request(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { authorization: "Bearer " + upstream.token, "content-type": "application/json" },
      redirect: "manual",
      signal,
    }),
  );
  if (!response.ok || signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw new HttpStatus(response.status, response.headers.get("retry-after"));
  }
  const init = { method: "POST", body: response.body, duplex: "half", signal };
  const request = new Request(url, init);
  const value = await readBoundedJson(request, maxBytes);
  if (!isRecord(value)) throw new Error("Invalid approval upstream response");
  return value;
}

/** Unlike the relay's generic roster adapter this preserves a definitive HTTP 200 refusal. */
export function approvalRoster(upstream: ApprovalUpstream) {
  return {
    cards: (track: string[], signal: AbortSignal, exact?: string) =>
      post(
        upstream,
        "/cards",
        { track, ...(exact ? { exact } : {}) } satisfies ScopedGrokCardRead,
        signal,
        2_000_000,
      ),
    answer: (
      input: Omit<ScopedGrokAnswer, "expectedVersion"> &
        Partial<Pick<ScopedGrokAnswer, "expectedVersion">>,
      signal: AbortSignal,
    ) => post(upstream, "/cards/answer", input, signal, 32_768),
  };
}

export function approvalSlack(upstream: ApprovalUpstream) {
  return (method: string, body: object, signal: AbortSignal) =>
    post(upstream, "/api/" + method, body, signal, 32_768);
}
