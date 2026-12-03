const contentTypes: Record<string, string> = {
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
const reserved = new Set('<>:"|?*');

export function safeFilename(name: string, fallback: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const cleaned = Array.from(base, (char) => (char < " " || reserved.has(char) ? "_" : char))
    .join("")
    .replace(/_+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const tail = cleaned.slice(-120);
  return tail.replace(/^[\uDC00-\uDFFF]/, "") || fallback;
}

export function contentTypeFor(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return Object.hasOwn(contentTypes, ext) ? contentTypes[ext] : "application/octet-stream";
}

export function mediaKind(contentType: string, sendAs: string): string {
  if (sendAs === "file") return "file";
  const prefix = contentType.split("/")[0];
  return ["image", "audio", "video"].includes(prefix) ? prefix : "file";
}

const credentialName =
  /token|secret|credential|password|passwd|private[-_]?key|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$|config\.ya?ml|auth\.json|\.env/i;

/** Run on canonical local paths in the agent client before opening a file. */
export function refusedUploadReason(realPath: string, stateDir: string): string | null {
  if (stateDir && (realPath === stateDir || realPath.startsWith(stateDir + "/"))) {
    return "it is inside beeper-inbox's private state";
  }
  const segments = realPath.split("/").filter(Boolean);
  if (segments.some((segment) => segment.startsWith("."))) {
    return "hidden files and folders (such as .env or .ssh) can't be sent";
  }
  if (credentialName.test(segments.at(-1) ?? "")) {
    return "the filename looks like a credential or configuration file";
  }
  if (segments.includes("mcp-tokens")) return "it is inside Hermes's MCP token store";
  return null;
}
