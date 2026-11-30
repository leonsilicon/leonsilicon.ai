export interface Grokbot22zamiConfig {
  /** grokbot-admin, which reads and answers Grok Bot's cards with Leon's sign-in. */
  adminOrigin: string;
  adminToken: string;
  /** The only Matrix user let in: Leon's Beeper account, which Zami is signed in to. */
  matrixUser: string;
  /** Where that user's OpenID tokens are verified: the homeserver's federation base URL. */
  matrixFederation: string;
}

/** Reads the config from the Worker's secrets and vars (or any string map). */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): Grokbot22zamiConfig {
  const adminToken = env.GROK_BOT_ROSTER_MCP_TOKEN ?? "";
  if (adminToken.length < 40)
    throw new Error("GROK_BOT_ROSTER_MCP_TOKEN must be grokbot-admin's token");
  const matrixUser = env.GROKBOT22ZAMI_MATRIX_USER ?? "";
  if (!/^@[^:\s]+:[a-z0-9.-]+$/i.test(matrixUser))
    throw new Error("GROKBOT22ZAMI_MATRIX_USER must be a Matrix user ID such as @leon:beeper.com");
  return {
    adminOrigin: new URL(
      env.GROK_BOT_ROSTER_PUBLIC_ORIGIN ?? "https://grokbot-admin.leonsilicon.ai",
    ).origin,
    adminToken,
    matrixUser,
    matrixFederation: new URL(env.GROKBOT22ZAMI_MATRIX_FEDERATION ?? "https://matrix.beeper.com")
      .origin,
  };
}
