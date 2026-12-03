// Incremental JSON reader for Matrix projections. Discarded values still pass the grammar.
export type JsonPath = readonly (number | string)[];
type Start = "{" | "[" | "scalar";
interface Selection {
  expect?: Start;
  open?: () => void | Promise<void>;
  read?: (value: unknown, oversized: boolean, eventId?: string) => void | Promise<void>;
}

export class MatrixJsonError extends Error {
  override name = "MatrixJsonError";

  readonly reason: "invalid_json" | "byte_limit" | "shape" | "depth_limit";

  constructor(reason: MatrixJsonError["reason"]) {
    super("Matrix returned an invalid or oversized JSON stream.");
    this.reason = reason;
  }
}

type Token = {
  kind: "space" | "string" | "scalar" | "{" | "}" | "[" | "]" | ":" | ",";
  raw: string | null;
};

function invalid(): never {
  throw new MatrixJsonError("invalid_json");
}

/** Keep the fragment index small even for one-byte chunks or arrays of tiny values. */
class Fragments {
  private groups: string[] = [];
  private tail: string[] = [];

  append(text: string): void {
    this.tail.push(text);
    if (this.tail.length === 128) {
      this.groups.push(this.tail.join(""));
      this.tail.length = 0;
    }
  }

  join(): string {
    if (!this.groups.length) return this.tail.join("");
    return this.groups.join("") + this.tail.join("");
  }

  clear(): void {
    this.groups.length = 0;
    this.tail.length = 0;
  }
}

class Lexer {
  private mode: "string" | "literal" | "idle" = "idle";
  private readonly fragments = new Fragments();
  private length = 0;
  private escape = 0;
  // oxlint-disable-next-line eslint/no-control-regex -- JSON forbids unescaped control code points.
  private readonly normalString = /[^"\\\u0000-\u001f]+/y;
  private readonly space = /[ \r\n\t]+/y;
  private readonly literal = /[^ \r\n\t,\]}[{:"]+/y;
  private readonly maxChars: number;

  constructor(maxChars: number) {
    this.maxChars = maxChars;
  }

  *tokens(text: string): Generator<Token> {
    for (let i = 0; i < text.length;) {
      const start = i;
      const char = text[i];
      if (this.mode === "string") {
        const escaped = this.escape !== 0;
        if (escaped) {
          if (this.escape === 1) {
            if (!/["\\/bfnrtu]/.test(char)) invalid();
            this.escape = char === "u" ? 5 : 0;
          } else {
            if (!/[0-9a-fA-F]/.test(char)) invalid();
            this.escape = this.escape === 2 ? 0 : this.escape - 1;
          }
          i++;
        } else {
          this.normalString.lastIndex = i;
          if (this.normalString.test(text)) {
            i = this.normalString.lastIndex;
          } else {
            i++;
            if (char === "\\") this.escape = 1;
            else if (char !== '"') invalid();
          }
        }
        this.add(text.slice(start, i));
        if (!escaped && char === '"') yield { kind: "string", raw: this.take() };
      } else if (this.mode === "literal") {
        this.literal.lastIndex = i;
        if (this.literal.test(text)) {
          i = this.literal.lastIndex;
          this.add(text.slice(start, i));
        } else {
          yield this.finishLiteral();
        }
      } else if (char === '"') {
        this.mode = "string";
        this.add(char);
        i++;
      } else if (char === "-" || /[0-9tfn]/.test(char)) {
        this.mode = "literal";
      } else if (
        char === "{" ||
        char === "}" ||
        char === "[" ||
        char === "]" ||
        char === ":" ||
        char === ","
      ) {
        yield { kind: char, raw: char };
        i++;
      } else {
        this.space.lastIndex = i;
        if (!this.space.test(text)) invalid();
        i = this.space.lastIndex;
        yield { kind: "space", raw: text.slice(start, i) };
      }
    }
  }

  finish(): Token | undefined {
    if (this.mode === "string") invalid();
    return this.mode === "literal" ? this.finishLiteral() : undefined;
  }

  private add(fragment: string): void {
    this.length += fragment.length;
    if (this.length <= this.maxChars) this.fragments.append(fragment);
    else this.fragments.clear();
  }

  private take(): string | null {
    const raw = this.length <= this.maxChars ? this.fragments.join() : null;
    this.fragments.clear();
    this.length = 0;
    this.mode = "idle";
    return raw;
  }

  private finishLiteral(): Token {
    const raw = this.take();
    if (!raw || !/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw))
      invalid();
    return { kind: "scalar", raw };
  }
}

type Frame =
  | {
      kind: "{";
      phase: "first" | "key" | "colon" | "value" | "end";
      key: string;
      keys?: Set<string>;
    }
  | { kind: "["; phase: "first" | "value" | "end"; index: number };

const encoder = new TextEncoder();

class Capture {
  private readonly parts = new Fragments();
  private bytes = 0;
  oversized = false;
  eventId?: string;

  readonly depth: number;
  private readonly maxBytes: number;
  private readonly read: NonNullable<Selection["read"]>;

  constructor(depth: number, maxBytes: number, read: NonNullable<Selection["read"]>) {
    this.depth = depth;
    this.maxBytes = maxBytes;
    this.read = read;
  }

  append(raw: string | null): void {
    if (this.oversized) return;
    // ASCII dominates Matrix JSON. Encode only tokens containing non-ASCII characters.
    if (raw !== null) {
      let bytes = raw.length;
      if (/[\u0080-\uFFFF]/.test(raw)) bytes = encoder.encode(raw).byteLength;
      this.bytes += bytes;
      if (this.bytes <= this.maxBytes) {
        this.parts.append(raw);
        return;
      }
    }
    this.oversized = true;
    this.parts.clear();
  }

  finish(): void | Promise<void> {
    const value: unknown = this.oversized ? undefined : JSON.parse(this.parts.join());
    return this.read(value, this.oversized, this.eventId);
  }
}

class Walker {
  private readonly frames: Frame[] = [];
  private readonly path: (string | number)[] = [];
  private capture?: Capture;
  private rootSeen = false;

  private readonly select: (path: JsonPath) => Selection | undefined;
  private readonly maxRecordBytes: number;

  constructor(select: (path: JsonPath) => Selection | undefined, maxRecordBytes: number) {
    this.select = select;
    this.maxRecordBytes = maxRecordBytes;
  }

  push(token: Token): void | Promise<void> {
    this.capture?.append(token.raw);
    if (token.kind === "space") return;

    const parent = this.frames.at(-1);
    if (!parent) {
      if (this.rootSeen) invalid();
      this.rootSeen = true;
      return this.value(token);
    }
    if (parent.kind === "{") {
      if (parent.phase === "first" || parent.phase === "key") {
        if (parent.phase === "first" && token.kind === "}") return this.close();
        if (token.kind !== "string") invalid();
        // Keys on projected containers are routing metadata and must fit and be unambiguous.
        const routeKey = token.raw !== null && token.raw.length <= 2048;
        if (parent.keys && !routeKey) throw new MatrixJsonError("shape");
        parent.key = routeKey ? (JSON.parse(token.raw!) as string) : "";
        if (parent.keys?.has(parent.key)) throw new MatrixJsonError("shape");
        if (!this.capture?.oversized) parent.keys?.add(parent.key);
        parent.phase = "colon";
        return;
      }
      if (parent.phase === "colon") {
        if (token.kind !== ":") invalid();
        parent.phase = "value";
        return;
      }
    }
    if (parent.phase === "end") {
      if (token.kind === (parent.kind === "{" ? "}" : "]")) return this.close();
      if (token.kind !== ",") invalid();
      parent.phase = parent.kind === "{" ? "key" : "value";
      return;
    }
    if (parent.kind === "[" && parent.phase === "first" && token.kind === "]") return this.close();

    this.path.push(parent.kind === "[" ? parent.index++ : parent.key);
    parent.phase = "end";
    return this.value(token);
  }

  finish(): void {
    if (!this.rootSeen || this.frames.length > 0) invalid();
  }

  private value(token: Token): void | Promise<void> {
    if (
      token.kind !== "{" &&
      token.kind !== "[" &&
      token.kind !== "string" &&
      token.kind !== "scalar"
    )
      invalid();

    const depth = this.frames.length;
    const start: Start = token.kind === "{" || token.kind === "[" ? token.kind : "scalar";
    let selection: Selection | undefined;
    if (this.capture) {
      if (
        depth === this.capture.depth + 1 &&
        this.path.at(-1) === "event_id" &&
        token.kind === "string" &&
        token.raw !== null &&
        token.raw.length <= 2048
      ) {
        const id = JSON.parse(token.raw) as string;
        if (id.startsWith("$")) this.capture.eventId = id;
      }
    } else {
      selection = this.select(this.path);
      if (selection?.expect && selection.expect !== start) throw new MatrixJsonError("shape");
      if (selection?.read) {
        this.capture = new Capture(depth, this.maxRecordBytes, selection.read);
        this.capture.append(token.raw);
      }
    }

    if (start === "{" || start === "[") {
      if (depth >= 64) throw new MatrixJsonError("depth_limit");
      this.frames.push(
        start === "{"
          ? { kind: "{", phase: "first", key: "", keys: selection ? new Set() : undefined }
          : { kind: "[", phase: "first", index: 0 },
      );
      return selection?.open?.();
    }
    const done = this.finishCapture();
    if (depth) this.path.pop();
    return done;
  }

  private close(): void | Promise<void> {
    this.frames.pop();
    const done = this.finishCapture();
    if (this.frames.length) this.path.pop();
    return done;
  }

  private finishCapture(): void | Promise<void> {
    if (this.capture?.depth !== this.frames.length) return;
    const capture = this.capture;
    this.capture = undefined;
    return capture.finish();
  }
}

export async function walkJson(
  body: ReadableStream<Uint8Array>,
  limits: { maxBytes: number; maxRecordBytes: number },
  select: (path: JsonPath) => Selection | undefined,
): Promise<number> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const lexer = new Lexer(limits.maxRecordBytes);
  const walker = new Walker(select, limits.maxRecordBytes);
  let bytes = 0;
  let ended = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limits.maxBytes) throw new MatrixJsonError("byte_limit");
      // Even an unusually large network chunk is decoded in bounded windows.
      for (let offset = 0; offset < chunk.value.byteLength; offset += 16_384) {
        let text: string;
        try {
          text = decoder.decode(chunk.value.subarray(offset, offset + 16_384), { stream: true });
        } catch {
          invalid();
        }
        for (const token of lexer.tokens(text)) {
          const pending = walker.push(token);
          if (pending) await pending;
        }
      }
    }
    try {
      decoder.decode();
    } catch {
      invalid();
    }
    const last = lexer.finish();
    if (last) await walker.push(last);
    walker.finish();
    ended = true;
    return bytes;
  } finally {
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
