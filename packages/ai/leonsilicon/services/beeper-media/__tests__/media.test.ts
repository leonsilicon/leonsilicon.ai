import assert from "node:assert/strict";
import { test } from "node:test";
import { beeperDataRetention } from "@-/ai.leonsilicon.services.beeper-contracts";
import { ManualClock } from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  BeeperMedia,
  contentTypeFor,
  createMediaHandler,
  mediaKind,
  refusedUploadReason,
  safeFilename,
  type MediaBucket,
} from "../+.ts";

test("Go upload guards, safe filename truncation and content type mappings", () => {
  const state = "/opt/data/beeper-inbox/state";
  const guarded = [
    "/opt/data/.env",
    "/opt/data/.ssh/id_ed25519",
    state,
    state + "/pickle.db",
    "/opt/data/google_token.json",
    "/opt/data/config.yaml",
    "/opt/data/auth.json",
    "/opt/data/My-Private_Key.txt",
    "/opt/data/mcp-tokens/a.txt",
    "/opt/data/server.PEM",
  ];
  for (const path of guarded) assert.ok(refusedUploadReason(path, state));
  for (const path of ["/opt/data/artifacts/report.pdf", "/tmp/photo.jpg", state + "2/x.txt"]) {
    assert.equal(refusedUploadReason(path, state), null);
  }
  assert.equal(safeFilename("..hidden", "x"), "hidden");
  assert.equal(safeFilename('re<po>rt: "final"|?*.pdf', "x"), "re_po_rt_ _final_.pdf");
  assert.equal(safeFilename("👍".repeat(61) + "x.png", "x"), "👍".repeat(57) + "x.png");
  assert.equal(
    contentTypeFor("a.b.Docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(contentTypeFor("PHOTO.JPG"), "image/jpeg");
  assert.equal(contentTypeFor("archive.tar.gz"), "application/octet-stream");
  assert.equal(mediaKind("audio/ogg", "auto"), "audio");
  assert.equal(mediaKind("image/png", "file"), "file");
});

function memoryBucket(clock: ManualClock) {
  const objects = new Map<string, { parts: Uint8Array[]; uploaded: Date }>();
  const bucket: MediaBucket = {
    async get(id) {
      const object = objects.get(id);
      if (!object) return null;
      const blob = new Blob(object.parts.map((part) => new Uint8Array(part)));
      return {
        body: blob.stream(),
        json: async (): Promise<unknown> => JSON.parse(await blob.text()),
      };
    },
    async put(id, body) {
      const value = typeof body === "string" ? new TextEncoder().encode(body) : body.slice();
      objects.set(id, { parts: [value], uploaded: new Date(clock.now()) });
    },
    async delete(keys) {
      for (const id of Array.isArray(keys) ? keys : [keys]) objects.delete(id);
    },
    async createMultipartUpload(id) {
      const parts: Uint8Array[] = [];
      return {
        async uploadPart(partNumber, body) {
          parts.push(body.slice());
          return { partNumber, etag: String(partNumber) };
        },
        async abort() {
          parts.length = 0;
        },
        async complete() {
          objects.set(id, { parts, uploaded: new Date(clock.now()) });
        },
      };
    },
    async list({ prefix }) {
      return {
        objects: [...objects]
          .filter(([id]) => id.startsWith(prefix))
          .map(([key, obj]) => ({ key, uploaded: obj.uploaded })),
        truncated: false,
      };
    },
  };
  return { bucket, objects };
}

test("media bearer, principal and grant expiry constrain R2 reads, and scheduled pruning removes both retained classes", async () => {
  const clock = new ManualClock();
  const { bucket, objects } = memoryBucket(clock);
  const media = new BeeperMedia(
    bucket,
    {
      async upload() {
        throw new Error("unexpected Matrix upload");
      },
      download: (_mxc, consume) => consume(new Blob(["test"]).stream()),
    },
    clock,
  );
  const transfer = createMediaHandler(media, async (request) =>
    request.headers.get("authorization"),
  );
  const uploadRequest = (size: number) =>
    new Request("https://fixture.example.test/media/uploads", {
      method: "POST",
      body: "test",
      headers: {
        authorization: "principal-1",
        "content-length": String(size),
        "x-beeper-filename": "report.pdf",
      },
    });
  assert.equal((await transfer(uploadRequest(5))).status, 400);
  assert.equal(objects.size, 0);
  const sent = await transfer(uploadRequest(4));
  assert.equal(sent.status, 201);
  const staged = (await sent.json()) as { upload_id: string; expires_at: number; filename: string };
  assert.equal(staged.expires_at - clock.now(), beeperDataRetention.stagedAttachmentsMs);
  assert.equal(staged.filename, "report.pdf");
  await assert.rejects(media.uploadInfo(staged.upload_id, "principal-2"), { code: "not_found" });
  const downloaded = await media.stageDownload({
    capability: "principal-1",
    mxc: "mxc://test/file",
    filename: "report.pdf",
  });
  const request = (capability: string, grant: string) =>
    transfer(
      new Request("https://fixture.example.test/media/downloads/" + downloaded.download_id, {
        headers: { authorization: capability, "x-beeper-download-grant": grant },
      }),
    );
  assert.equal((await request("principal-2", downloaded.download_grant)).status, 404);
  assert.equal((await request("principal-1", "other")).status, 404);
  assert.equal(await (await request("principal-1", downloaded.download_grant)).text(), "test");
  clock.advance(downloaded.grant_expires_at - clock.now());
  assert.equal((await request("principal-1", downloaded.download_grant)).status, 404);
  clock.advance(staged.expires_at - clock.now());
  await assert.rejects(media.uploadInfo(staged.upload_id, "principal-1"), { code: "not_found" });
  await media.prune("uploads");
  assert.equal(objects.size, 2);
  clock.advance(
    beeperDataRetention.verifiedAttachmentsMs - beeperDataRetention.stagedAttachmentsMs,
  );
  await media.prune("downloads");
  assert.equal(objects.size, 0);
});
