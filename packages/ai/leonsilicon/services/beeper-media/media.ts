import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Buffer } from "node:buffer";
import {
  beeperDataRetention,
  isJsonObject,
  isRecord,
  systemClock,
  type Clock,
  type JsonObject,
  type MediaInfo,
  type UploadReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { contentTypeFor, refusedUploadReason, safeFilename } from "#names";
import {
  digestStream,
  maxDownloadBytes,
  maxUploadBytes,
  MediaError,
  type StreamDigest,
} from "#streams";

export { MediaError } from "#streams";

interface MediaObject {
  body: ReadableStream<Uint8Array>;
  json(): Promise<unknown>;
}

export interface MediaBucket {
  get(key: string): Promise<MediaObject | null>;
  put(key: string, body: string | Uint8Array): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(key: string): Promise<{
    uploadPart(partNumber: number, body: Uint8Array): Promise<{ partNumber: number; etag: string }>;
    complete(parts: { partNumber: number; etag: string }[]): Promise<unknown>;
    abort(): Promise<void>;
  }>;
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<
    {
      objects: { key: string; uploaded: Date }[];
    } & ({ truncated: true; cursor: string } | { truncated: false })
  >;
}

/** The binding handles authenticated Matrix media routes and must enforce fetch deadlines. */
export interface MediaTransport {
  upload(input: {
    filename: string;
    contentType: string;
    bytes: number;
    body: ReadableStream<Uint8Array>;
  }): Promise<string>;
  download<T>(mxc: string, consume: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T>;
}

export interface MediaSource {
  mxc: string;
  encryptedFile?: JsonObject;
}

export interface VerifiedDownload extends MediaInfo {
  download_id: string;
  download_grant: string;
  grant_expires_at: number;
}

interface StoredMedia extends MediaInfo {
  capability: string;
  expires_at: number;
  grant_hash?: string;
}

const chunkBytes = 5 * 1024 * 1024;
const grantMs = 15 * 60_000;
const handle = /^[a-f0-9-]{36}$/;
const mxcPattern = /^mxc:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?\/[a-z0-9_=-]{1,512}$/i;
const prefixes = {
  uploads: "inbox/staged/uploads/",
  temporary: "inbox/staged/ciphertext/",
  downloads: "inbox/verified/downloads/",
} as const;

function validMxc(mxc: string) {
  if (!mxcPattern.test(mxc)) throw new MediaError("unavailable", "invalid Matrix media URI");
  return mxc;
}

function validatedType(contentType: string | undefined, filename: string) {
  const candidate = contentType?.trim() ?? "";
  return /^[\x20-\x7e]{1,256}$/.test(candidate) && candidate.includes("/")
    ? candidate
    : contentTypeFor(filename);
}

function grantHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function keyBytes(value: unknown, bytes: number) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value) || value.length > 48) {
    throw new MediaError("unavailable", "invalid Matrix attachment descriptor");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength !== bytes)
    throw new MediaError("unavailable", "invalid Matrix attachment descriptor");
  return decoded;
}

function downloadCipher(file: JsonObject) {
  if (
    file.v !== "v2" ||
    !isJsonObject(file.key) ||
    file.key.kty !== "oct" ||
    file.key.alg !== "A256CTR" ||
    !isJsonObject(file.hashes)
  ) {
    throw new MediaError("unavailable", "invalid Matrix attachment descriptor");
  }
  return {
    cipher: createDecipheriv("aes-256-ctr", keyBytes(file.key.k, 32), keyBytes(file.iv, 16)),
    expected: keyBytes(file.hashes.sha256, 32).toString("hex"),
  };
}

/** R2 never receives an unbounded in-memory payload or a stream of unknown length. */
async function writeStream<T>(
  bucket: MediaBucket,
  key: string,
  stream: ReadableStream<Uint8Array>,
  verify: () => T,
): Promise<T> {
  const reader = stream.getReader();
  try {
    const upload = await bucket.createMultipartUpload(key);
    try {
      let part = new Uint8Array(chunkBytes);
      let used = 0;
      const parts: { partNumber: number; etag: string }[] = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        for (let offset = 0; offset < next.value.byteLength;) {
          const count = Math.min(chunkBytes - used, next.value.byteLength - offset);
          part.set(next.value.subarray(offset, offset + count), used);
          used += count;
          offset += count;
          if (used === chunkBytes) {
            parts.push(await upload.uploadPart(parts.length + 1, part));
            part = new Uint8Array(chunkBytes);
            used = 0;
          }
        }
      }
      if (used) parts.push(await upload.uploadPart(parts.length + 1, part.subarray(0, used)));
      const verified = verify();
      if (parts.length) await upload.complete(parts);
      else {
        await upload.abort();
        await bucket.put(key, new Uint8Array());
      }
      return verified;
    } catch (error) {
      await upload.abort().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export class BeeperMedia {
  private readonly bucket: MediaBucket;
  private readonly transport: MediaTransport;
  private readonly clock: Clock;

  constructor(bucket: MediaBucket, transport: MediaTransport, clock: Clock = systemClock) {
    this.bucket = bucket;
    this.transport = transport;
    this.clock = clock;
  }

  private async discard(keys: string[]) {
    // The bucket lifecycle also expires objects whose cleanup was interrupted.
    await this.bucket.delete(keys).catch(() => undefined);
  }

  private async manifest(prefix: string, id: string, capability: string): Promise<StoredMedia> {
    if (!handle.test(id) || !capability)
      throw new MediaError("not_found", "media handle unavailable");
    const object = await this.bucket.get(prefix + id + ".json");
    const row = await object?.json();
    if (
      !isRecord(row) ||
      row.capability !== capability ||
      typeof row.expires_at !== "number" ||
      row.expires_at <= this.clock.now() ||
      typeof row.filename !== "string" ||
      typeof row.content_type !== "string" ||
      typeof row.bytes !== "number" ||
      typeof row.sha256 !== "string"
    ) {
      throw new MediaError("not_found", "media handle unavailable");
    }
    const { filename, content_type, bytes, sha256, expires_at } = row;
    return {
      filename,
      content_type,
      bytes,
      sha256,
      expires_at,
      capability,
      ...(typeof row.grant_hash === "string" ? { grant_hash: row.grant_hash } : {}),
    };
  }

  async stageUpload(input: {
    body: ReadableStream<Uint8Array>;
    bytes: number;
    filename: string;
    contentType?: string;
    capability: string;
  }): Promise<UploadReceipt> {
    if (!input.capability || !Number.isSafeInteger(input.bytes) || input.bytes <= 0) {
      await input.body.cancel().catch(() => undefined);
      throw new MediaError(
        "bad_argument",
        "declare a positive upload size and use a scoped capability",
      );
    }
    if (input.bytes > maxUploadBytes) {
      await input.body.cancel().catch(() => undefined);
      throw new MediaError("too_large", "the upload limit is 50 MiB");
    }
    const filename = safeFilename(input.filename, "file");
    const refusal = refusedUploadReason("/" + (input.filename.split(/[\\/]/).at(-1) ?? ""), "");
    if (refusal) {
      await input.body.cancel().catch(() => undefined);
      throw new MediaError("bad_argument", refusal);
    }
    const content_type = validatedType(input.contentType, filename);
    const upload_id = crypto.randomUUID();
    const key = prefixes.uploads + upload_id;
    const digested = digestStream(input.body, input.bytes);
    try {
      const { bytes, sha256 } = await writeStream(this.bucket, key, digested.stream, () => {
        const result = digested.result();
        if (result.bytes !== input.bytes)
          throw new MediaError("bad_argument", "declared upload size does not match");
        return result;
      });
      const result = {
        upload_id,
        filename,
        content_type,
        bytes,
        sha256,
        expires_at: this.clock.now() + beeperDataRetention.stagedAttachmentsMs,
      };
      await this.bucket.put(
        key + ".json",
        JSON.stringify({ ...result, capability: input.capability }),
      );
      return result;
    } catch (error) {
      await this.discard([key, key + ".json"]);
      throw error;
    }
  }

  async uploadInfo(upload_id: string, capability: string): Promise<UploadReceipt> {
    const { filename, content_type, bytes, sha256, expires_at } = await this.manifest(
      prefixes.uploads,
      upload_id,
      capability,
    );
    return { upload_id, filename, content_type, bytes, sha256, expires_at };
  }

  async uploadToMatrix(
    info: UploadReceipt,
    capability: string,
    encrypted: boolean,
  ): Promise<JsonObject> {
    await this.manifest(prefixes.uploads, info.upload_id, capability);
    const object = await this.bucket.get(prefixes.uploads + info.upload_id);
    if (!object) throw new MediaError("not_found", "staged upload unavailable");
    if (!encrypted) {
      const url = validMxc(
        await this.transport.upload({
          filename: info.filename,
          contentType: info.content_type,
          bytes: info.bytes,
          body: object.body,
        }),
      );
      return { url };
    }
    const key = randomBytes(32);
    // Matrix v2 starts its 64-bit counter at zero.
    const iv = Buffer.alloc(16);
    iv.set(randomBytes(8));
    const encryptedStream = digestStream(
      object.body,
      info.bytes,
      undefined,
      createCipheriv("aes-256-ctr", key, iv),
    );
    const temporary = prefixes.temporary + crypto.randomUUID();
    try {
      const { bytes, sha256 } = await writeStream(
        this.bucket,
        temporary,
        encryptedStream.stream,
        () => {
          const result = encryptedStream.result();
          if (result.bytes !== info.bytes || info.sha256 !== result.inputSha256)
            throw new MediaError("unavailable", "staged upload failed verification");
          return result;
        },
      );
      const ciphertext = await this.bucket.get(temporary);
      if (!ciphertext) throw new MediaError("unavailable", "staged ciphertext unavailable");
      const url = validMxc(
        await this.transport.upload({
          filename: info.filename,
          contentType: "application/octet-stream",
          bytes,
          body: ciphertext.body,
        }),
      );
      return {
        file: {
          url,
          v: "v2",
          iv: iv.toString("base64").replace(/=+$/, ""),
          key: {
            kty: "oct",
            alg: "A256CTR",
            ext: true,
            key_ops: ["encrypt", "decrypt"],
            k: key.toString("base64url"),
          },
          hashes: { sha256: Buffer.from(sha256, "hex").toString("base64").replace(/=+$/, "") },
        },
      };
    } finally {
      await this.discard([temporary]);
    }
  }

  private async readMatrix(
    source: MediaSource,
    consume: (
      stream: ReadableStream<Uint8Array>,
      verify: () => StreamDigest,
    ) => Promise<StreamDigest>,
  ) {
    const parsed = source.encryptedFile ? downloadCipher(source.encryptedFile) : undefined;
    return this.transport.download(validMxc(source.mxc), async (body) => {
      const { stream, result } = digestStream(body, maxDownloadBytes, parsed?.cipher);
      return consume(stream, () => {
        const { bytes, sha256, inputSha256 } = result();
        if (parsed && inputSha256 !== parsed.expected)
          throw new MediaError("unavailable", "Matrix attachment digest did not match");
        return { bytes, sha256 };
      });
    });
  }

  verifyRoundTrip(source: MediaSource) {
    return this.readMatrix(source, async (stream, verify) => {
      await stream.pipeTo(new WritableStream());
      return verify();
    });
  }

  async stageDownload(
    input: MediaSource & {
      filename: string;
      contentType?: string;
      capability: string;
    },
  ): Promise<VerifiedDownload> {
    if (!input.capability) throw new MediaError("bad_argument", "a scoped capability is required");
    const filename = safeFilename(input.filename, "attachment");
    const content_type = validatedType(input.contentType, filename);
    const download_id = crypto.randomUUID();
    const key = prefixes.downloads + download_id;
    try {
      const info = {
        filename,
        content_type,
        ...(await this.readMatrix(input, (stream, verify) =>
          writeStream(this.bucket, key, stream, verify),
        )),
      };
      const download_grant = randomBytes(32).toString("base64url");
      const now = this.clock.now();
      const row: StoredMedia = {
        ...info,
        grant_hash: grantHash(download_grant),
        capability: input.capability,
        expires_at: now + beeperDataRetention.verifiedAttachmentsMs,
      };
      await this.bucket.put(key + ".json", JSON.stringify(row));
      return { ...info, download_id, download_grant, grant_expires_at: now + grantMs };
    } catch (error) {
      await this.discard([key, key + ".json"]);
      throw error;
    }
  }

  async download(id: string, capability: string, grant: string): Promise<Response> {
    const row = await this.manifest(prefixes.downloads, id, capability);
    const issued = row.expires_at - beeperDataRetention.verifiedAttachmentsMs;
    if (
      !row.grant_hash ||
      !/^[\w-]{43}$/.test(grant) ||
      this.clock.now() >= issued + grantMs ||
      !timingSafeEqual(Buffer.from(row.grant_hash), Buffer.from(grantHash(grant)))
    ) {
      throw new MediaError("not_found", "media handle unavailable");
    }
    const object = await this.bucket.get(prefixes.downloads + id);
    if (!object) throw new MediaError("not_found", "media handle unavailable");
    return new Response(object.body, {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(row.filename),
        "content-type": row.content_type,
        "content-length": String(row.bytes),
        "x-content-type-options": "nosniff",
        "x-content-sha256": row.sha256,
      },
    });
  }

  /** Run bounded pages from the account's retention job. Keep the cursor in that job. */
  async prune(kind: keyof typeof prefixes, cursor?: string): Promise<string | null> {
    const page = await this.bucket.list({
      prefix: prefixes[kind],
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const age =
      kind === "downloads"
        ? beeperDataRetention.verifiedAttachmentsMs
        : beeperDataRetention.stagedAttachmentsMs;
    const cutoff = this.clock.now() - age;
    const keys = page.objects
      .filter((object) => object.uploaded.getTime() <= cutoff)
      .map((object) => object.key);
    if (keys.length) await this.bucket.delete(keys);
    return page.truncated ? page.cursor : null;
  }
}
