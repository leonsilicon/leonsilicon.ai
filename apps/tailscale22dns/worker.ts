import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import { sync, type SyncConfig } from "@-/ai.leonsilicon.services.tailscale22dns";

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface Env {
  /** The service page, www/ai/leonsilicon/tailscale22dns. */
  ASSETS: Assets;
  /** Tailscale OAuth client with the `devices:core:read` scope. */
  TAILSCALE_OAUTH_CLIENT_ID: string;
  TAILSCALE_OAUTH_CLIENT_SECRET: string;
  /** Cloudflare API token limited to DNS Write and Zone Read on the zone. */
  TAILNET_DNS_CLOUDFLARE_TOKEN: string;
  /** The zone the machines' names go in: leonsilicon.io. */
  TAILNET_DNS_ZONE: string;
  [key: string]: unknown;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, ...fields }));

const config = (env: Env, dryRun = false): SyncConfig => ({
  tailscaleClientId: env.TAILSCALE_OAUTH_CLIENT_ID,
  tailscaleClientSecret: env.TAILSCALE_OAUTH_CLIENT_SECRET,
  cloudflareToken: env.TAILNET_DNS_CLOUDFLARE_TOKEN,
  zone: env.TAILNET_DNS_ZONE,
  dryRun,
});

export default {
  /** The page to browsers; `/healthz`: a dry run, 200 when both APIs answer. */
  async fetch(request: Request, env: Env): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/healthz")
      return json({ error: "not found" }, 404);
    try {
      const result = await sync(config(env, true));
      const pending = result.created.length + result.updated.length + result.removed.length;
      return json({
        ok: true,
        zone: env.TAILNET_DNS_ZONE,
        machines: result.devices,
        inSync: pending === 0,
        pending: { create: result.created, update: result.updated, remove: result.removed },
        skipped: result.skipped,
      });
    } catch (error) {
      return json({ ok: false, error: String(error) }, 503);
    }
  },

  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      sync(config(env)).then(
        (result) => {
          const changed = result.created.length + result.updated.length + result.removed.length;
          log(changed ? "synced" : "in-sync", { ...result });
        },
        (error) => {
          log("sync-failed", { error: String(error) });
          throw error;
        },
      ),
    );
  },
};
