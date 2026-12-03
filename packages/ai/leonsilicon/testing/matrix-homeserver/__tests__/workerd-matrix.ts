import { createMatrixClient, matrixLimits } from "@-/ai.leonsilicon.services.beeper-matrix";

export default {
  async fetch(request: Request, env: { MATRIX_TEST_ORIGIN: string }): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response(null, { status: 204 });
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(env.MATRIX_TEST_ORIGIN))
      return new Response(null, { status: 403 });
    const client = createMatrixClient(
      {
        homeserver: env.MATRIX_TEST_ORIGIN,
        userId: "@test:example.test",
        deviceId: "TRANSPORT",
        accessToken: "matrix-transport-fixture",
      },
      {
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== env.MATRIX_TEST_ORIGIN)
            throw new TypeError("Not a loopback test target.");
          return fetch(input, init);
        },
      },
    );

    if (path === "/sync") {
      let rooms = 0;
      let bridgeState = 0;
      let timeline = 0;
      let staged = 0;
      try {
        const result = await client.sync({}, (record) => {
          staged++;
          if (record.kind === "room") rooms++;
          if (record.kind === "state" && record.event.outerType === "m.bridge") bridgeState++;
          if (record.kind === "timeline") timeline++;
        });
        return Response.json({ bytes: result.bytes, rooms, bridgeState, timeline, complete: true });
      } catch {
        return Response.json({ staged, complete: false }, { status: 502 });
      }
    }
    if (path === "/media" && request.method === "POST") {
      const size = matrixLimits.uploadBytes;
      let remain = size;
      const pattern = new Uint8Array(256 * 1024).fill(239);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!remain) controller.close();
          else {
            controller.enqueue(pattern);
            remain -= pattern.length;
          }
        },
      });
      const mxc = await client.uploadMedia({ body, size, contentType: "application/octet-stream" });
      return client.downloadMedia(mxc, async (download) => {
        const reader = download.body.getReader();
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.length;
            if (chunk.value.some((byte) => byte !== 239)) throw new Error("Corrupted test bytes.");
          }
        } finally {
          reader.releaseLock();
        }
        return Response.json({ bytes, contentLength: download.contentLength });
      });
    }
    return new Response(null, { status: 404 });
  },
};
