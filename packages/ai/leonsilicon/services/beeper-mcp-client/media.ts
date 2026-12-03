import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { inboxMediaHttp, isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import { jsonResponse, RemoteEndpoint, RemoteError } from "#client";

const maxUpload = 50 * 1024 * 1024;
const maxDownload = 64 * 1024 * 1024;
const credentialName =
  /token|secret|credential|password|passwd|private[-_]?key|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$|config\.ya?ml|auth\.json|\.env/i;
const types: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function safeFilename(name: string, fallback: string): string {
  const segment = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
  let replaced = "";
  for (const char of segment) {
    replaced += char.charCodeAt(0) < 32 || '<>:"|?*'.includes(char) ? "_" : char;
  }
  const cleaned = replaced.replace(/_{2,}/g, "_").replace(/^\.+/, "").trim();
  let suffix = cleaned.slice(-120);
  if (/^[\uDC00-\uDFFF]/u.test(suffix)) suffix = suffix.slice(1);
  return suffix || fallback;
}

export function uploadRefusal(realPath: string, stateDir: string): string {
  if (realPath === stateDir || realPath.startsWith(stateDir + path.sep)) {
    return "it is inside beeper-inbox's private state";
  }
  const segments = realPath.split(path.sep);
  if (segments.some((segment) => segment.startsWith("."))) {
    return "hidden files and folders (such as .env or .ssh) can't be sent";
  }
  if (credentialName.test(segments.at(-1) ?? "")) {
    return "the filename looks like a credential or configuration file";
  }
  return segments.includes("mcp-tokens") ? "it is inside Hermes's MCP token store" : "";
}

export class BeeperFiles {
  private readonly endpoint: RemoteEndpoint;
  private readonly storage: { downloads: string; stateDir: string; credentials?: string };

  constructor(
    endpoint: RemoteEndpoint,
    storage: { downloads: string; stateDir: string; credentials?: string },
  ) {
    this.endpoint = endpoint;
    this.storage = storage;
  }

  async upload(args: Record<string, unknown>): Promise<{
    args: Record<string, unknown>;
    path: string;
  }> {
    const input = typeof args.path === "string" ? args.path.trim() : "";
    if (!path.isAbsolute(input)) {
      throw new RemoteError("path must be an absolute path to a local file", "bad_argument");
    }
    const local = await realpath(input).catch(() => {
      throw new RemoteError("The local attachment no longer exists.", "not_found");
    });
    const state = await realpath(this.storage.stateDir).catch(() =>
      path.resolve(this.storage.stateDir),
    );
    const credentials = this.storage.credentials;
    const credentialPath =
      credentials && (await realpath(credentials).catch(() => path.resolve(credentials)));
    const reason =
      uploadRefusal(local, state) ||
      (local === credentialPath ? "it is the plugin's credentials file" : "");
    if (reason) throw new RemoteError("Attachment refused because " + reason + ".", "refused");

    const original = await lstat(local).catch(() => null);
    if (!original?.isFile())
      throw new RemoteError("The attachment must be a regular file.", "bad_argument");
    const file = await open(
      local,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => {
      throw new RemoteError("The local attachment could not be opened.", "not_found");
    });
    try {
      const info = await file.stat();
      if (info.dev !== original.dev || info.ino !== original.ino || !info.isFile()) {
        throw new RemoteError("The attachment changed while opening it.", "refused");
      }
      if (info.size === 0) throw new RemoteError("The attachment is empty.", "bad_argument");
      if (info.size > maxUpload)
        throw new RemoteError("The attachment exceeds 50 MiB.", "too_large");
      const filename = safeFilename(
        typeof args.filename === "string" && args.filename.trim()
          ? args.filename
          : path.basename(local),
        "file",
      );
      const explicitType = typeof args.content_type === "string" ? args.content_type.trim() : "";
      const inferredType = types[filename.toLowerCase().split(".").at(-1) ?? ""];
      const contentType = explicitType.includes("/")
        ? explicitType
        : (inferredType ?? "application/octet-stream");
      if (/[\r\n]/.test(contentType))
        throw new RemoteError("Invalid content_type.", "bad_argument");

      const hash = createHash("sha256");
      const stream = file
        .createReadStream({ end: info.size - 1, autoClose: false })
        .on("data", (chunk) => {
          hash.update(chunk);
        });
      try {
        const init = {
          method: "POST",
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(info.size),
            [inboxMediaHttp.uploadFilenameHeader]: encodeURIComponent(filename),
          },
          body: Readable.toWeb(stream),
          duplex: "half",
        };
        const receipt = await jsonResponse(
          await this.endpoint.request(inboxMediaHttp.upload, init as RequestInit, 90_000),
        );
        if (
          typeof receipt.upload_id !== "string" ||
          !receipt.upload_id ||
          receipt.bytes !== info.size ||
          receipt.sha256 !== hash.digest("hex")
        )
          throw new RemoteError("Remote Beeper did not verify the uploaded attachment.");
        const { path: _path, ...remote } = args;
        return {
          args: { ...remote, upload_id: receipt.upload_id, filename, content_type: contentType },
          path: local,
        };
      } finally {
        stream.destroy();
      }
    } finally {
      await file.close();
    }
  }

  async download(
    receipt: Record<string, unknown>,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const {
      download_id: id,
      download_grant: grant,
      grant_expires_at: expires,
      filename,
      bytes,
      sha256,
      note: _note,
      ...metadata
    } = receipt;
    if (
      typeof id !== "string" ||
      !/^[\w-]{1,256}$/.test(id) ||
      typeof grant !== "string" ||
      !grant ||
      /[\r\n]/.test(grant) ||
      typeof expires !== "number" ||
      !Number.isSafeInteger(expires) ||
      expires <= Date.now() ||
      typeof filename !== "string" ||
      !Number.isSafeInteger(bytes) ||
      typeof bytes !== "number" ||
      bytes < 0 ||
      bytes > maxDownload ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      metadata.room_id !== args.room_id ||
      metadata.event_id !== args.event_id
    )
      throw new RemoteError("Invalid or expired Beeper download receipt.");
    let name = safeFilename(filename, "attachment");
    while (Buffer.byteLength(name) > 240)
      name = name.slice((name.codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
    if (name === "." || name === "..") name = "attachment";
    const response = await this.endpoint.request(
      inboxMediaHttp.downloadPrefix + id,
      {
        method: "GET",
        headers: { [inboxMediaHttp.downloadGrantHeader]: grant },
      },
      90_000,
    );
    const reader = response.body?.getReader();
    if (!reader) throw new RemoteError("Remote Beeper returned an empty attachment response.");
    let dir: string | undefined;
    try {
      const declared = response.headers.get("Content-Length");
      if (declared !== null && declared !== String(bytes)) {
        throw new RemoteError("Attachment length does not match the receipt.");
      }
      await mkdir(this.storage.downloads, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(path.join(this.storage.downloads, "attachment-"));
      const partial = path.join(dir, ".partial");
      const destination = path.join(dir, name);
      const file = await open(partial, "wx", 0o600);
      const hash = createHash("sha256");
      let offset = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          const chunk = next.value;
          if (offset + chunk.length > bytes)
            throw new RemoteError("Attachment exceeded its verified size.");
          hash.update(chunk);
          let written = 0;
          while (written < chunk.length) {
            const result = await file.write(
              chunk,
              written,
              chunk.length - written,
              offset + written,
            );
            if (!result.bytesWritten)
              throw new RemoteError("Could not save the Beeper attachment.");
            written += result.bytesWritten;
          }
          offset += written;
        }
        if (offset !== bytes || hash.digest("hex") !== sha256) {
          throw new RemoteError("Attachment failed SHA-256 or length verification.");
        }
      } finally {
        await file.close();
      }
      await rename(partial, destination);
      return {
        ...metadata,
        filename: name,
        bytes,
        sha256,
        path: destination,
        note: "Saved to a private local file.",
      };
    } catch (error) {
      if (dir) await rm(dir, { recursive: true, force: true });
      throw error;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

/** Preserve the local path in the old send_file result and keep opaque handles private. */
export function localFileResult(body: Record<string, unknown>, localPath: string) {
  if (!isRecord(body.file)) return body;
  const { upload_id: _id, ...file } = body.file;
  return { ...body, file: { ...file, path: localPath } };
}
