// orcarouter.leonsilicon.ai: the setup page, and the router as one file to download.

import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";

interface Env {
  /** The Vite build of www/ (dist/www): the page, with orcarouter.mjs and orcarouter.json beside it. */
  ASSETS: Assets;
}

/** This site's directory in the assets. */
export const SITE = "/ai/leonsilicon/orcarouter/";

/** Served by name at the root, to scripts as well as browsers. */
export const DOWNLOADS: Readonly<Record<string, string>> = {
  "/orcarouter.mjs": "text/javascript; charset=utf-8",
  "/orcarouter.json": "application/json; charset=utf-8",
};

function asset(env: Env, request: Request, name: string, method = "GET"): Promise<Response> {
  return env.ASSETS.fetch(new Request(new URL(`${SITE}${name}`, request.url), { method }));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const type = DOWNLOADS[pathname];
    if (type) {
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      const found = await asset(env, request, pathname.slice(1), request.method);
      if (!found.ok) return new Response("Not built yet.\n", { status: 503 });
      const headers = new Headers({ "content-type": type, "cache-control": "no-cache" });
      const etag = found.headers.get("etag");
      if (etag) headers.set("etag", etag);
      return new Response(found.body, { headers });
    }
    // Up when the router's build is there to download; it says which version.
    if (pathname === "/healthz") {
      const manifest = await asset(env, request, "orcarouter.json");
      if (!manifest.ok)
        return Response.json(
          { ok: false, error: "the router's build is missing" },
          { status: 503 },
        );
      const build = (await manifest.json()) as Record<string, unknown>;
      return Response.json({ ok: true, ...build }, { headers: { "cache-control": "no-store" } });
    }
    return (await serveSite(request, env.ASSETS)) ?? new Response("Not found.\n", { status: 404 });
  },
};
