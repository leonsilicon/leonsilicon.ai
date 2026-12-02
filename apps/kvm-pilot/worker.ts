import { timingSafeEqual } from "node:crypto";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";

/** A Workers VPC binding: requests to it travel through a Cloudflare Tunnel to a private host. */
interface Upstream {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  /** The Vite build of www/ (dist/www): this Worker's page is www/ai/leonsilicon/kvm-pilot/index.html. */
  ASSETS: Assets;
  /** Workers VPC service "paperclip-kvm-pilot": src/serve.py on the Paperclip host, through tunnel paperclip-host. */
  PAPERCLIP: Upstream;
  KVM_PILOT_HTTP_TOKEN: string;
}

/** Where src/serve.py listens on the Paperclip host, as the VPC service sees it. */
const SERVER_ORIGIN = "http://127.0.0.1:7902";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

function authorized(request: Request, token: string): boolean {
  const [scheme, presented = ""] = (request.headers.get("Authorization") ?? "").split(" ", 2);
  if (token.length < 32 || scheme?.toLowerCase() !== "bearer") return false;
  const a = new TextEncoder().encode(presented.trim());
  const b = new TextEncoder().encode(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The public face of kvm-pilot's MCP server for Leon's GL.iNet Comet: the page for a browser, a
 * health check, and the bearer check, then the request as it came (method, headers, body) to the
 * server on the Paperclip host. The response streams back as it arrives.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    if (url.pathname !== "/" && url.pathname !== "/mcp") return json(404, { error: "not_found" });
    if (!authorized(request, env.KVM_PILOT_HTTP_TOKEN)) {
      return json(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    }
    const headers = new Headers(request.headers);
    headers.set("X-Forwarded-Host", url.hostname);
    headers.set("X-Forwarded-Proto", "https");
    const init: RequestInit & { duplex: "half" } = {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
      redirect: "manual",
      duplex: "half",
    };
    try {
      return await env.PAPERCLIP.fetch(
        new Request(`${SERVER_ORIGIN}${url.pathname}${url.search}`, init),
      );
    } catch {
      return json(502, { error: "paperclip_host_unreachable" });
    }
  },
};
