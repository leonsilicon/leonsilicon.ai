import { matrixLimits } from "@-/ai.leonsilicon.services.beeper-matrix";
import { invalidParameter, matrixError, notFound } from "#protocol";

export class FakeMedia {
  private nextId = 0;
  private readonly allocated = new Set<string>();
  private readonly items = new Map<
    string,
    { bytes: ArrayBuffer; contentType: string; filename?: string }
  >();

  private readonly serverName: string;

  constructor(serverName: string) {
    this.serverName = serverName;
  }

  create(): Response {
    const mediaId = this.allocate();
    return Response.json({ content_uri: this.mxc(mediaId) });
  }

  private mxc(mediaId: string): string {
    return "mxc://" + this.serverName + "/" + mediaId;
  }

  private allocate(): string {
    const mediaId = "fake-media-" + ++this.nextId;
    this.allocated.add(mediaId);
    return mediaId;
  }

  async upload(
    request: Request,
    query: URLSearchParams,
    server?: string,
    id?: string,
  ): Promise<Response> {
    if (id === undefined && request.method !== "POST") return invalidParameter();
    if (id !== undefined) {
      if (request.method !== "PUT" || server !== this.serverName || !this.allocated.has(id))
        return notFound();
      if (this.items.has(id))
        return matrixError(409, "M_CANNOT_OVERWRITE_MEDIA", "Media already uploaded.");
    }
    const length = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 0 || length > matrixLimits.uploadBytes)
      return matrixError(413, "M_TOO_LARGE", "Media too large.");
    const reader = request.body?.getReader();
    const bytes = new Uint8Array(length);
    let offset = 0;
    try {
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > bytes.length - offset) return invalidParameter();
          bytes.set(value, offset);
          offset += value.byteLength;
        }
      }
    } finally {
      if (reader) {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (offset !== length) return invalidParameter();
    const mediaId = id ?? this.allocate();
    if (this.items.has(mediaId))
      return matrixError(409, "M_CANNOT_OVERWRITE_MEDIA", "Media already uploaded.");
    this.items.set(mediaId, {
      bytes: bytes.buffer,
      contentType: request.headers.get("content-type") ?? "application/octet-stream",
      filename: query.get("filename") ?? undefined,
    });
    return Response.json({ content_uri: this.mxc(mediaId) });
  }

  download(server: string, id: string): Response {
    const item = server === this.serverName ? this.items.get(id) : undefined;
    if (!item) return notFound();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= item.bytes.byteLength) {
          controller.close();
          return;
        }
        const size = Math.min(16_384, item.bytes.byteLength - offset);
        controller.enqueue(new Uint8Array(item.bytes.slice(offset, offset + size)));
        offset += size;
      },
    });
    return new Response(body, {
      headers: {
        "content-type": item.contentType,
        "content-length": String(item.bytes.byteLength),
        ...(item.filename !== undefined && {
          "content-disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(item.filename),
        }),
      },
    });
  }
}
