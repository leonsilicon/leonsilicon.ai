import { MatrixError } from "#http";

export interface MediaUpload {
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
  size: number;
  contentType: string;
  filename?: string;
  signal?: AbortSignal;
}

export interface MediaDownload {
  body: ReadableStream<Uint8Array>;
  contentType: string | null;
  contentLength: number | null;
}

export function parseMxc(uri: string): { serverName: string; mediaId: string } {
  const match =
    /^mxc:\/\/((?:[a-zA-Z0-9][a-zA-Z0-9.-]*|\[[\da-fA-F:.]+\])(?::\d{1,5})?)\/([a-zA-Z0-9_-]+)$/.exec(
      uri,
    );
  if (!match || uri.length > 2048) throw new MatrixError("Invalid Matrix content URI.");
  return { serverName: match[1], mediaId: match[2] };
}

function counted(source: ReadableStream<Uint8Array>, size: number) {
  let bytes = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > size) throw new MatrixError("Matrix upload exceeded its declared size.");
        controller.enqueue(chunk);
      },
      flush() {
        if (bytes !== size) throw new MatrixError("Matrix upload did not match its declared size.");
      },
    }),
  );
}

type FixedLength = new (size: number) => {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
};

export function uploadBody(upload: MediaUpload, signal: AbortSignal) {
  if (upload.body instanceof Uint8Array) {
    if (upload.body.byteLength !== upload.size)
      throw new MatrixError("Matrix upload did not match its declared size.");
    return { body: upload.body, complete: undefined };
  }
  const fixedLength = (globalThis as typeof globalThis & { FixedLengthStream?: FixedLength })
    .FixedLengthStream;
  if (!fixedLength) return { body: counted(upload.body, upload.size), complete: undefined };
  const destination = new fixedLength(upload.size);
  const complete = upload.body.pipeTo(destination.writable, { signal });
  void complete.catch(() => {});
  return { body: destination.readable, complete };
}
