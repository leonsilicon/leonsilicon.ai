export interface SyncWire {
  chunkSize?: number;
  seed?: number;
  roomsFirst?: boolean;
  omitEmpty?: boolean;
}

function chunkLengths(max: number, seed?: number): () => number {
  if (!Number.isSafeInteger(max) || max < 1 || max > 65_536)
    throw new RangeError("Invalid fake chunk size.");
  if (seed === undefined) return () => max;
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return 1 + ((state >>> 0) % max);
  };
}

const encoder = new TextEncoder();

/** Lazily encode individual fragments and cut raw UTF-8 bytes, including inside code points. */
export function jsonStream(
  parts: Iterable<string>,
  { chunkSize = 16_384, seed }: SyncWire = {},
): Response {
  const fragments = parts[Symbol.iterator]();
  const length = chunkLengths(chunkSize, seed);
  let bytes = new Uint8Array();
  let offset = 0;
  let ended = false;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const buffer = new Uint8Array(length());
          let filled = 0;
          while (filled < buffer.length && !ended) {
            if (offset === bytes.length) {
              const part = fragments.next();
              if (part.done) {
                ended = true;
                break;
              }
              bytes = encoder.encode(part.value);
              offset = 0;
            }
            const count = Math.min(bytes.length - offset, buffer.length - filled);
            buffer.set(bytes.subarray(offset, offset + count), filled);
            filled += count;
            offset += count;
          }
          if (filled) controller.enqueue(buffer.subarray(0, filled));
          if (ended) controller.close();
        },
        cancel() {
          fragments.return?.();
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { "content-type": "application/json" } },
  );
}

export function streamedFault(
  response: Response,
  kind: "truncate" | "stream_error" | "stall_body",
  afterBytes: number,
): Response {
  const upstream = response.body?.getReader();
  if (!upstream) return response;
  let sent = 0;
  let release: (() => void) | undefined;
  function stop() {
    void upstream?.cancel().catch(() => {});
    upstream?.releaseLock();
    release?.();
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (sent >= afterBytes) {
            if (kind === "stall_body") {
              await new Promise<void>((resolve) => {
                release = resolve;
              });
              return;
            }
            stop();
            if (kind === "truncate") controller.close();
            else controller.error(new TypeError("Injected response stream failure."));
            return;
          }
          const read = await upstream.read();
          if (read.done) {
            upstream.releaseLock();
            controller.close();
            return;
          }
          const data = read.value.subarray(0, afterBytes - sent);
          sent += data.length;
          controller.enqueue(data);
        },
        cancel: stop,
      },
      { highWaterMark: 0 },
    ),
    { status: response.status, headers },
  );
}
