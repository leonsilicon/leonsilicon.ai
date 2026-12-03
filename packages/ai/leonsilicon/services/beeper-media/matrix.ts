import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { MatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";
import type { MediaTransport } from "#media";
import { maxDownloadBytes, MediaError } from "#streams";

export function createMatrixMediaTransport(
  matrix: Pick<MatrixClient, "createMedia" | "uploadMedia" | "downloadMedia">,
  options: { uploadById?: boolean } = {},
): MediaTransport {
  return {
    async upload({ filename, contentType, bytes, body }) {
      // Enable upload-by-ID once the homeserver's support is confirmed.
      const mxc = options.uploadById ? await matrix.createMedia() : undefined;
      return matrix.uploadMedia({ filename, contentType, size: bytes, body }, mxc);
    },
    async download(mxc, consume) {
      return matrix
        .downloadMedia(mxc, ({ body }) => consume(body), { maxBytes: maxDownloadBytes })
        .catch((error: unknown) => {
          if (isRecord(error) && (error.status === 413 || error.reason === "byte_limit"))
            throw new MediaError("too_large", "Matrix media exceeds the byte limit");
          throw error;
        });
    },
  };
}
