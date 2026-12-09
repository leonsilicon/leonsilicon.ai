// JSON-RPC 2.0 over newline-delimited JSON, both ways: ACP with Orca, and with Antigravity.

import { createInterface } from "node:readline";
import { dig, parseJson, text } from "#processes";

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** A request's result, and what to do once the reply is sent. */
export class ReplyThen {
  readonly result: unknown;
  readonly afterReply: () => void;
  constructor(result: unknown, after: () => void) {
    this.result = result;
    this.afterReply = after;
  }
}

export interface JsonRpcHandlers {
  /** Answers a request; a thrown `RpcError` keeps its code, anything else is -32603. */
  request?: (method: string, params: unknown) => unknown;
  notification?: (method: string, params: unknown) => void;
}

export interface JsonRpcPeerOptions {
  input: NodeJS.ReadableStream;
  write: (line: string) => void;
  handlers: JsonRpcHandlers;
  /** Sees every message line, `<-` in and `->` out. */
  trace?: (line: string) => void;
}

export class JsonRpcPeer {
  /** Settles when the input ends. */
  readonly closed: Promise<void>;
  readonly #options: JsonRpcPeerOptions;
  readonly #pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  #nextId = 0;
  #open = true;

  constructor(options: JsonRpcPeerOptions) {
    this.#options = options;
    const lines = createInterface({ input: options.input });
    lines.on("line", (line) => this.#receive(line.trim()));
    this.closed = new Promise((resolve) => {
      lines.on("close", () => {
        this.#open = false;
        for (const waiting of this.#pending.values())
          waiting.reject(new Error("the connection closed"));
        this.#pending.clear();
        resolve();
      });
    });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (!this.#open) return Promise.reject(new Error("the connection is closed"));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#open) this.#send({ method, params });
  }

  #send(message: Record<string, unknown>): void {
    const line = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.#options.trace?.(`-> ${line}`);
    try {
      this.#options.write(line + "\n");
    } catch {
      // the other side is gone; `closed` will settle
    }
  }

  #receive(line: string): void {
    if (!line) return;
    this.#options.trace?.(`<- ${line}`);
    const message = parseJson(line);
    const method = text(dig(message, "method"));
    const id = dig(message, "id");
    if (method === undefined) {
      const waiting = typeof id === "number" ? this.#pending.get(id) : undefined;
      if (!waiting) return;
      this.#pending.delete(id as number);
      const error = dig(message, "error");
      if (error)
        waiting.reject(
          new RpcError(
            Number(dig(error, "code") ?? -32603),
            text(dig(error, "message")) ?? "error",
          ),
        );
      else waiting.resolve(dig(message, "result"));
      return;
    }
    const params = dig(message, "params");
    if (id === undefined) {
      try {
        this.#options.handlers.notification?.(method, params);
      } catch {
        // a notification has no one to tell
      }
      return;
    }
    const handler = this.#options.handlers.request;
    if (!handler) {
      this.#send({ id, error: { code: -32601, message: `${method} isn't supported` } });
      return;
    }
    // Called at once, so a request's handler runs before any message after it (a cancel).
    let answer: unknown;
    try {
      answer = handler(method, params);
    } catch (error) {
      answer = Promise.reject(error);
    }
    Promise.resolve(answer).then(
      (result) => {
        if (result instanceof ReplyThen) {
          this.#send({ id, result: result.result ?? {} });
          result.afterReply();
        } else {
          this.#send({ id, result: result ?? {} });
        }
      },
      (error: unknown) => {
        const code = error instanceof RpcError ? error.code : -32603;
        const reason = error instanceof Error ? error.message : String(error);
        this.#send({ id, error: { code, message: reason } });
      },
    );
  }
}
