export interface RosterConfig {
  /** Bearer token MCP clients must send (at least 40 characters). */
  token: string;
  relayToken?: string;
  /** The outside monitor's token: it reads the full health answer, and nothing else. */
  healthToken?: string;
  /** The public origin; a browser request from any other Origin is refused. */
  publicOrigin: string;
}

/** Reads the config from the Worker's secrets and vars (or any string map). */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): RosterConfig {
  const token = env.GROK_BOT_ROSTER_MCP_TOKEN ?? "";
  if (token.length < 40)
    throw new Error("GROK_BOT_ROSTER_MCP_TOKEN must be a strong token (40+ characters)");
  return {
    token,
    relayToken:
      env.GROK_ROSTER_RELAY_TOKEN !== token && (env.GROK_ROSTER_RELAY_TOKEN?.length ?? 0) >= 40
        ? env.GROK_ROSTER_RELAY_TOKEN
        : undefined,
    healthToken:
      env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN !== token &&
      (env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN?.length ?? 0) >= 40
        ? env.PAPERCLIP_WATCHDOG_HEALTH_TOKEN
        : undefined,
    publicOrigin: new URL(
      env.GROK_BOT_ROSTER_PUBLIC_ORIGIN ?? "https://grokbot-admin.leonsilicon.ai",
    ).origin,
  };
}
