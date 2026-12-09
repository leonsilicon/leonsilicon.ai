import { createServer, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { isRecord, readBoundedJson } from "@-/ai.leonsilicon.services.beeper-contracts";

const maxFakeBodyBytes = 64 * 1024 * 1024;
export type FakeHandler = (request: Request) => Response | Promise<Response>;
export type RequestMatch = (request: Request) => boolean;
export type FakeFault = (request: Request, response?: Response) => Response | Promise<Response>;

interface QueuedFault {
  match: RequestMatch;
  fault: FakeFault;
  remaining: number;
  phase: "before" | "after";
}

/** Deliberately loses the reply. After a handler, its committed fake side effect still happened. */
export function dropReply(): never {
  throw new TypeError("injected connection loss");
}

export function rateLimit(retryAfter: string): FakeFault {
  return () =>
    Response.json(
      { error: "rate limited" },
      {
        status: 429,
        headers: { "retry-after": retryAfter },
      },
    );
}

export function waitForAbort(request: Request): Promise<never> {
  if (request.signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
  return new Promise((_, reject) => {
    request.signal.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });
}

export function chunkedResponse(
  chunks: readonly (string | Uint8Array)[],
  options: { truncate?: boolean } = {},
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = chunks[index++];
        if (part !== undefined)
          controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
        else if (options.truncate) controller.error(new TypeError("injected truncated response"));
        else controller.close();
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

export class Faults {
  readonly #faults: QueuedFault[] = [];

  inject(
    match: RequestMatch,
    fault: FakeFault,
    options: { times?: number; phase?: "before" | "after" } = {},
  ): void {
    const remaining = options.times ?? 1;
    if (!Number.isSafeInteger(remaining) || remaining < 1)
      throw new RangeError("invalid fault count");
    this.#faults.push({ match, fault, remaining, phase: options.phase ?? "before" });
  }

  #take(request: Request, phase: QueuedFault["phase"]): FakeFault | undefined {
    const index = this.#faults.findIndex((item) => item.phase === phase && item.match(request));
    const found = this.#faults[index];
    if (!found) return undefined;
    if (--found.remaining === 0) this.#faults.splice(index, 1);
    return found.fault;
  }

  async dispatch(request: Request, handler: FakeHandler): Promise<Response> {
    const before = this.#take(request, "before");
    if (before) return before(request);
    const response = await handler(request);
    const after = this.#take(request, "after");
    if (!after) return response;
    try {
      const altered = await after(request, response);
      if (altered === response) return response;
      await response.body?.cancel();
      return altered;
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  }
}

/** In-process transport for fake origins, or a real fetch restricted to explicit loopback origins. */
export function offlineFetch(
  handlers: ReadonlyMap<string, FakeHandler>,
  options: { loopbackOrigins?: readonly string[]; transport?: typeof fetch } = {},
): typeof fetch {
  const loopback = new Set(
    options.loopbackOrigins?.map((origin) => {
      const url = new URL(origin);
      if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !url.port ||
        url.origin !== origin
      ) {
        throw new TypeError("fake upstream must use an explicit IPv4 loopback origin");
      }
      return origin;
    }),
  );
  const transport = options.transport ?? fetch;
  return async (input, init) => {
    const request = new Request(input, { ...init, redirect: "error" });
    const url = new URL(request.url);
    const handler = handlers.get(url.origin);
    if (handler) return handler(request);
    if (loopback.has(url.origin)) return transport(request);
    throw new TypeError("network denied by offline test transport");
  };
}

export async function readFakeObject(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    const text = await request.text();
    return Object.fromEntries(new URLSearchParams(text));
  }
  const body = await readBoundedJson(request, maxFakeBodyBytes);
  if (!isRecord(body)) throw new TypeError("expected a JSON object");
  return body;
}

function toWebRequest(req: IncomingMessage, origin: string, signal: AbortSignal): Request {
  const path = req.url;
  if (!path?.startsWith("/") || path.startsWith("//"))
    throw new TypeError("invalid local request path");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, signal };
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks = req[Symbol.asyncIterator]();
    init.body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const read = await chunks.next();
        if (read.done) {
          controller.close();
          return;
        }
        const chunk: unknown = read.value;
        if (!Buffer.isBuffer(chunk)) throw new TypeError("expected request bytes");
        controller.enqueue(chunk);
      },
      cancel() {
        req.destroy();
      },
    });
    init.duplex = "half";
  }
  return new Request(origin + path, init);
}

export interface LocalHttpServer {
  origin: string;
  close(): Promise<void>;
}

/** Turns in-process fakes into real loopback endpoints for the Workers under test. */
export async function listenLocal(handler: FakeHandler): Promise<LocalHttpServer> {
  let origin = "";
  const server = createServer((req, res) => {
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    async function respond(): Promise<void> {
      const response = await handler(toWebRequest(req, origin, abort.signal));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      const body = response.body;
      if (!body) {
        res.end();
        return;
      }
      await pipeline(async function* () {
        const reader = body.getReader();
        try {
          for (;;) {
            const read = await reader.read();
            if (read.done) return;
            yield read.value;
          }
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
      }, res);
    }
    void respond().catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("no loopback address for fake server");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
