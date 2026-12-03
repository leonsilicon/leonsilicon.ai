import type { MatrixSession } from "@-/ai.leonsilicon.services.beeper-contracts";
import { CliError } from "#cli-error";

const api = "https://api.beeper.com";
const homeserver = "https://matrix.beeper.com";
const deviceName = "Beeper Inbox (Cloudflare)";
// Beeper's bot client name from the reference daemon. Omitting it produces old-client-login-disabled.
const appType = "pickle";
const beeperHeaders = { authorization: "Bearer BEEPER-PRIVATE-API-PLEASE-DONT-USE" };

export function createBeeperLogin(fetch: typeof globalThis.fetch) {
  async function post(
    url: string,
    body: Record<string, unknown>,
    step: string,
    next: string,
    headers?: Record<string, string>,
  ) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "beeper-inbox", ...headers },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new CliError(`Could not reach Beeper to ${step}. ${next}`);
    }
    if (!response.ok)
      throw new CliError(`Beeper could not ${step} (HTTP ${response.status}). ${next}`);
    return response;
  }

  async function readFields<Fields extends string>(
    response: Response,
    fields: Fields[],
    next: string,
  ) {
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const output = {} as Record<Fields, string>;
    for (const field of fields) {
      const value = body?.[field];
      if (typeof value !== "string" || !value) {
        throw new CliError(`Beeper returned an incomplete sign-in response. ${next}`);
      }
      output[field] = value;
    }
    return output;
  }

  const startAgain = "Run `beeper-inbox login start --email <address>` for a fresh code.";
  return {
    async start(email: string): Promise<string> {
      const start = await post(
        `${api}/user/login`,
        {},
        "open sign-in",
        "Check your connection and retry.",
        beeperHeaders,
      );
      const { request } = await readFields(start, ["request"], startAgain);
      await post(
        `${api}/user/login/email`,
        { request, email, onlyExistingAccounts: true, appType },
        "send an email code",
        "Check the address and run `beeper-inbox login start` again.",
        beeperHeaders,
      );
      return request;
    },

    async exchangeCode(request: string, code: string): Promise<string> {
      const answer = await post(
        `${api}/user/login/response`,
        { request, response: code, onlyExistingAccounts: true, appType },
        "accept the email code",
        `Check the code and retry. ${startAgain}`,
        beeperHeaders,
      );
      return (await readFields(answer, ["token"], startAgain)).token;
    },

    async createDevice(token: string): Promise<MatrixSession> {
      const response = await post(
        `${homeserver}/_matrix/client/v3/login`,
        { type: "org.matrix.login.jwt", token, initial_device_display_name: deviceName },
        "create the Matrix device",
        startAgain,
      );
      const device = await readFields(
        response,
        ["user_id", "device_id", "access_token"],
        startAgain,
      );
      return {
        homeserver,
        userId: device.user_id,
        deviceId: device.device_id,
        accessToken: device.access_token,
      };
    },
  };
}
