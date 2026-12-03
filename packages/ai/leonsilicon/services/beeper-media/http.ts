import { BeeperMedia, MediaError } from "#media";

const downloadRoute = /^\/media\/downloads\/([a-f0-9-]{36})$/;

/** Mount only on the two media routes. Authorization returns a nonsecret principal ID. */
export function createMediaHandler(
  media: BeeperMedia,
  authorize: (request: Request) => Promise<string | null>,
) {
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const download = downloadRoute.exec(path);
    if (path !== "/media/uploads" && !download) return new Response(null, { status: 404 });
    const capability = await authorize(request);
    if (!capability)
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    const method = download ? "GET" : "POST";
    if (request.method !== method)
      return new Response(null, { status: 405, headers: { allow: method } });
    try {
      if (download) {
        return await media.download(
          download[1],
          capability,
          request.headers.get("x-beeper-download-grant") ?? "",
        );
      }
      const size = request.headers.get("content-length");
      if (!request.body || !size || !/^\d{1,12}$/.test(size))
        throw new MediaError("bad_argument", "a binary upload with Content-Length is required");
      let filename: string;
      try {
        filename = decodeURIComponent(request.headers.get("x-beeper-filename") ?? "");
      } catch {
        throw new MediaError("bad_argument", "invalid upload filename");
      }
      const receipt = await media.stageUpload({
        body: request.body,
        bytes: Number(size),
        filename,
        capability,
        contentType: request.headers.get("content-type") ?? undefined,
      });
      return Response.json(receipt, { status: 201, headers: { "cache-control": "no-store" } });
    } catch (error) {
      const code = error instanceof MediaError ? error.code : "unavailable";
      const status = { bad_argument: 400, too_large: 413, not_found: 404, unavailable: 502 }[code];
      return Response.json(
        {
          error: {
            code,
            message: error instanceof MediaError ? error.message : "media transfer failed",
          },
        },
        { status, headers: { "cache-control": "no-store" } },
      );
    }
  };
}
