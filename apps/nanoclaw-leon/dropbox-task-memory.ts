import { dropboxTaskMemory } from "@-/ai.leonsilicon.configs.leon-policies";
import type { LeonPluginConfig } from "#config";

const MAX_BYTES = 512 * 1024;
const VERSIONS_HELP = "https://www.dropbox.com/home/Agents/Memory";

function dropboxHeaderJson(value: unknown): string {
  // Dropbox requires HTTP-header-safe ASCII JSON (escape non-ASCII as \uXXXX)
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => {
    return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
  });
}

export class DropboxTaskMemoryService {
  private readonly config: LeonPluginConfig;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private accessToken = "";
  private accessTokenExpiresAt = 0;

  constructor(opts: {
    config: LeonPluginConfig;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.config = opts.config;
    this.log = opts.log;
  }

  available(): boolean {
    return Boolean(this.config.dropboxRefreshToken && this.config.dropboxAppKey);
  }

  /** A token Dropbox no longer takes is not used again, whatever its hour of validity says. */
  private refused(status: number): void {
    if (status === 401) this.accessToken = "";
  }

  private async getToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - 60_000) {
      return this.accessToken;
    }
    if (!this.available()) {
      throw new Error(
        "dropbox-task-memory is not configured (set DROPBOX_TASK_MEMORY_REFRESH_TOKEN and DROPBOX_TASK_MEMORY_APP_KEY).",
      );
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.config.dropboxRefreshToken,
      client_id: this.config.dropboxAppKey,
    });
    const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(`Dropbox token refresh failed: ${data.error_description ?? res.status}`);
    }
    this.accessToken = data.access_token;
    this.accessTokenExpiresAt = Date.now() + (data.expires_in ?? 14_400) * 1000;
    return this.accessToken;
  }

  private host() {
    return {
      download: async (filePath: string) => {
        try {
          const token = await this.getToken();
          const res = await fetch("https://content.dropboxapi.com/2/files/download", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Dropbox-API-Arg": dropboxHeaderJson({ path: filePath }),
            },
            signal: AbortSignal.timeout(20_000),
          });
          if (res.status === 409) {
            const err = (await res.json().catch(() => ({}))) as { error_summary?: string };
            if (err.error_summary?.includes("not_found")) return {};
            return { error: err.error_summary ?? "Dropbox download conflict", status: 409 };
          }
          if (!res.ok) {
            this.refused(res.status);
            return { error: `Dropbox download failed (${res.status})`, status: res.status };
          }
          const rawMeta = res.headers.get("dropbox-api-result") ?? "{}";
          const meta = JSON.parse(rawMeta) as Record<string, unknown>;
          const content = await res.text();
          return { value: [meta, content] as [Record<string, unknown>, string] };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },

      upload: async (
        filePath: string,
        text: string,
        mode: "add" | { ".tag": "update"; update?: string },
      ) => {
        try {
          const token = await this.getToken();
          const res = await fetch("https://content.dropboxapi.com/2/files/upload", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/octet-stream",
              "Dropbox-API-Arg": dropboxHeaderJson({
                path: filePath,
                mode,
                autorename: false,
                strict_conflict: true,
              }),
            },
            body: text,
            signal: AbortSignal.timeout(20_000),
          });
          const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (!res.ok) {
            this.refused(res.status);
            return {
              error: String(data.error_summary ?? `Dropbox upload failed (${res.status})`),
              summary: typeof data.error_summary === "string" ? data.error_summary : undefined,
              status: res.status,
            };
          }
          return { value: data };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },

      metadata: async (filePath: string) => {
        try {
          const token = await this.getToken();
          const res = await fetch("https://api.dropboxapi.com/2/files/get_metadata", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ path: filePath }),
            signal: AbortSignal.timeout(15_000),
          });
          const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status === 409 && String(data.error_summary ?? "").includes("not_found")) {
            return {};
          }
          if (!res.ok) {
            this.refused(res.status);
            return {
              error: String(data.error_summary ?? `Dropbox metadata failed (${res.status})`),
              status: res.status,
            };
          }
          return { value: data };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },

      list: async (cursor?: string) => {
        try {
          const token = await this.getToken();
          const endpoint = cursor
            ? "https://api.dropboxapi.com/2/files/list_folder/continue"
            : "https://api.dropboxapi.com/2/files/list_folder";
          const res = await fetch(endpoint, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(cursor ? { cursor } : { path: "/Agents/Memory" }),
            signal: AbortSignal.timeout(15_000),
          });
          const data = (await res.json().catch(() => ({}))) as {
            entries?: Record<string, unknown>[];
            has_more?: boolean;
            cursor?: string;
            error_summary?: string;
          };
          if (!res.ok) {
            this.refused(res.status);
            return {
              error: data.error_summary ?? `Dropbox list failed (${res.status})`,
              summary: data.error_summary,
              status: res.status,
            };
          }
          return { value: data };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },

      move: async (source: string, destination: string) => {
        try {
          const token = await this.getToken();
          const res = await fetch("https://api.dropboxapi.com/2/files/move_v2", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from_path: source,
              to_path: destination,
              autorename: false,
            }),
            signal: AbortSignal.timeout(15_000),
          });
          const data = (await res.json().catch(() => ({}))) as {
            metadata?: Record<string, unknown>;
            error_summary?: string;
          };
          if (!res.ok) {
            this.refused(res.status);
            return {
              error: data.error_summary ?? `Dropbox move failed (${res.status})`,
              status: res.status,
            };
          }
          return { value: data };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },

      logWrite: (mode: string, meta: { path_display?: string; rev?: string }) => {
        this.log(
          "info",
          `dropbox-task-memory: ${mode} ${meta.path_display ?? ""} (rev=${meta.rev ?? ""})`,
        );
      },

      logMove: (source: { path_display?: string }, moved: { path_display?: string }) => {
        this.log(
          "info",
          `dropbox-task-memory: moved ${source.path_display ?? ""} -> ${moved.path_display ?? ""}`,
        );
      },

      byteLength: (text: string) => Buffer.byteLength(text, "utf8"),
    };
  }

  async list(): Promise<unknown> {
    return dropboxTaskMemory.list(this.host());
  }

  async read(slug: string): Promise<unknown> {
    return dropboxTaskMemory.read(this.host(), slug);
  }

  async write(params: {
    slug: string;
    content: string;
    mode: string;
    rev?: string;
  }): Promise<unknown> {
    return dropboxTaskMemory.write(
      this.host(),
      params.slug,
      params.mode,
      params.content,
      params.rev ?? "",
      MAX_BYTES,
      VERSIONS_HELP,
    );
  }

  async move(params: { source_path: string; slug: string }): Promise<unknown> {
    return dropboxTaskMemory.move(this.host(), params.source_path, params.slug);
  }
}
