import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import { readBoxResponse } from "#http";

export interface TailscaleOAuth {
  clientId: string;
  clientSecret: string;
}

interface TailscaleOptions {
  mint?: TailscaleOAuth;
  read?: TailscaleOAuth;
  hostname: string;
  fetch?: typeof fetch;
}

const api = "https://api.tailscale.com";
const tag = "tag:grok-box";

export function tailscale(options: TailscaleOptions) {
  const send = options.fetch ?? fetch;
  async function call(path: string, init: RequestInit, maxBytes = 4096) {
    const response = await send(api + path, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Tailscale request failed");
    }
    return readBoxResponse(response, maxBytes);
  }

  async function access(credentials: TailscaleOAuth) {
    const body = await call("/api/v2/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        grant_type: "client_credentials",
      }),
    });
    if (!isRecord(body) || typeof body.access_token !== "string" || !body.access_token)
      throw new Error("Tailscale OAuth response invalid");
    return "Bearer " + body.access_token;
  }

  return {
    async unregistered() {
      if (!options.read) return false;
      const authorization = await access(options.read);
      const body = await call(
        "/api/v2/tailnet/-/devices?fields=all",
        {
          method: "GET",
          headers: { authorization },
        },
        1_048_576,
      );
      if (!isRecord(body) || !Array.isArray(body.devices) || body.nextCursor || body.nextPageToken)
        return false;
      for (const device of body.devices as unknown[]) {
        if (
          !isRecord(device) ||
          typeof device.hostname !== "string" ||
          typeof device.name !== "string"
        )
          return false;
        if (device.hostname !== options.hostname && device.name.split(".")[0] !== options.hostname)
          continue;
        // The registry says only whether a device is registered. A sleep or old lastSeen does not
        // justify a join key. An unexpected same-name device also requires operator confirmation.
        return false;
      }
      return true;
    },

    async mintJoinKey(check: () => Promise<boolean>) {
      if (!options.mint) throw new Error("Tailscale key creation unavailable");
      const authorization = await access(options.mint);
      if (!(await check())) return undefined;
      const body = await call("/api/v2/tailnet/-/keys", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          description: "grok-box repair",
          expirySeconds: 3600,
          capabilities: {
            devices: {
              create: { reusable: false, ephemeral: false, preauthorized: true, tags: [tag] },
            },
          },
        }),
      });
      if (
        !isRecord(body) ||
        typeof body.key !== "string" ||
        !/^tskey-auth-[A-Za-z0-9-]+$/.test(body.key)
      )
        throw new Error("Tailscale key response invalid");
      return body.key;
    },
  };
}
