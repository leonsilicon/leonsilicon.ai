import type { MatrixVerifier } from "#matrix";
import type { Device, Watcher } from "#watcher";

export const VERSION = "1.0.0";

// Zami's web app runs at its own origin (zami://localhost on iOS, https://localhost on Android).
// Requests carry a bearer OpenID token and no cookies, so any origin may send one.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
};

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS },
  });

const text = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * The service's HTTP API:
 * - `GET /healthz`: open; counts and when Grok Bot was last read.
 * - `POST /zami/requests`: the 1Password requests waiting for Leon (and those that just ended).
 * - `POST /zami/recheck {key}`: Leon is back in Zami; has Grok Bot check the request, then lists.
 * - `POST /zami/devices {devices: [{token, app_id, name}]}`: Zami's Expo push tokens to notify.
 * The `/zami/*` routes need `Authorization: Bearer <Matrix OpenID token>` of Leon's account.
 */
export function createHandler(
  watcher: Pick<Watcher, "requests" | "recheck" | "register" | "status">,
  verifier: Pick<MatrixVerifier, "allows">,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/healthz" && request.method === "GET")
      return reply(200, {
        service: "grokbot22zami",
        version: VERSION,
        up: true,
        ...(await watcher.status()),
      });
    if (!["/zami/requests", "/zami/recheck", "/zami/devices"].includes(path))
      return reply(404, { error: "not_found" });
    if (request.method !== "POST") return reply(405, { error: "Use POST" });
    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!(await verifier.allows(token))) return reply(401, { error: "unauthorized" });
    const raw = await request.text();
    if (raw.length > 16 * 1024) return reply(413, { error: "request_too_large" });
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        body = parsed as Record<string, unknown>;
    } catch {
      return reply(400, { error: "invalid_json" });
    }
    try {
      if (path === "/zami/requests")
        return reply(200, { ok: true, requests: await watcher.requests() });
      if (path === "/zami/recheck")
        return reply(200, { ok: true, requests: await watcher.recheck(text(body.key)) });
      const devices: Device[] = (Array.isArray(body.devices) ? body.devices : [])
        .slice(0, 10)
        .map((device) => device as Record<string, unknown>)
        .map((device) => ({
          token: text(device.token),
          app_id: text(device.app_id),
          name: text(device.name),
        }));
      return reply(200, { ok: true, devices: await watcher.register(devices) });
    } catch (error) {
      return reply(502, { ok: false, error: String((error as Error).message).slice(0, 300) });
    }
  };
}
