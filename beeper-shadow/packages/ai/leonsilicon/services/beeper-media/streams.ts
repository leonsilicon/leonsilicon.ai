import { createHash } from "node:crypto";

export const maxUploadBytes = 50 * 1024 * 1024;
export const maxDownloadBytes = 64 * 1024 * 1024;
export const roundTripBytes = 16 * 1024 * 1024;
const chunkBytes = 256 * 1024;

export class MediaError extends Error {
  readonly code: "bad_argument" | "too_large" | "not_found" | "unavailable";

  constructor(code: "bad_argument" | "too_large" | "not_found" | "unavailable", message: string) {
    super(message);
    this.code = code;
  }
}

export interface StreamDigest {
  bytes: number;
  sha256: string;
}

export interface MediaCipher {
  update(chunk: Uint8Array): Uint8Array;
  final(): Uint8Array;
}

/** Pull-based processing. Limit both the wire stream and individual cipher updates. */
export function digestStream(
  source: ReadableStream<Uint8Array>,
  limit: number,
  inputCipher?: MediaCipher,
  outputCipher?: MediaCipher,
) {
  const inputHash = createHash("sha256");
  const outputHash = createHash("sha256");
  const reader = source.getReader();
  let input: Uint8Array | undefined;
  let offset = 0;
  let bytes = 0;
  let result: (StreamDigest & { inputSha256: string }) | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (!input || offset >= input.byteLength) {
            const next = await reader.read();
            if (next.done) {
              inputCipher?.final();
              outputCipher?.final();
              result = {
                bytes,
                sha256: outputHash.digest("hex"),
                inputSha256: inputHash.digest("hex"),
              };
              reader.releaseLock();
              controller.close();
              return;
            }
            input = next.value;
            offset = 0;
            bytes += input.byteLength;
            if (bytes > limit)
              throw new MediaError("too_large", "attachment exceeds the byte limit");
          }
          const chunk = input.subarray(offset, offset + chunkBytes);
          offset += chunk.byteLength;
          inputHash.update(chunk);
          const plain = inputCipher?.update(chunk) ?? chunk;
          const out = outputCipher?.update(plain) ?? plain;
          outputHash.update(out);
          controller.enqueue(out);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason: unknown) {
        await reader.cancel(reason);
        reader.releaseLock();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    result: () => {
      if (!result)
        throw new MediaError("unavailable", "attachment stream ended before verification");
      return result;
    },
  };
}
