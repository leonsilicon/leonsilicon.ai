/**
 * Who is asking: Zami proves it is signed in as Leon with a Matrix OpenID token, which any Matrix
 * client can request from its homeserver and which that homeserver verifies for a third party
 * (`/_matrix/federation/v1/openid/userinfo`). Nothing secret is kept in Zami or its plugin.
 * Checked against Beeper on 2026-11-30: `@leonsilicon:beeper.com`, tokens valid for an hour.
 */

/** How long a verified token is trusted without asking the homeserver again (tokens last an hour). */
const VERIFIED_MS = 10 * 60_000;
const MAX_CACHED = 50;

export interface MatrixVerifierOptions {
  /** The homeserver's federation base URL, such as `https://matrix.beeper.com`. */
  federation: string;
  /** The only Matrix user let in. */
  user: string;
  fetch?: typeof fetch;
  now?: () => number;
}

async function digest(token: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Verifies OpenID tokens with the homeserver and remembers the good ones for a few minutes. */
export class MatrixVerifier {
  readonly #options: Required<Omit<MatrixVerifierOptions, "fetch">> & { fetch: typeof fetch };
  readonly #verified = new Map<string, number>();

  constructor(options: MatrixVerifierOptions) {
    this.#options = {
      fetch: options.fetch ?? ((input, init) => fetch(input, init)),
      now: options.now ?? Date.now,
      federation: options.federation.replace(/\/+$/, ""),
      user: options.user,
    };
  }

  /** Whether `token` is an OpenID token of the one allowed user. */
  async allows(token: string): Promise<boolean> {
    if (!/^[\x21-\x7e]{8,512}$/.test(token)) return false;
    const { federation, user, now } = this.#options;
    const key = await digest(token);
    const until = this.#verified.get(key);
    if (until !== undefined && until > now()) return true;
    let sub: unknown;
    try {
      const response = await this.#options.fetch(
        `${federation}/_matrix/federation/v1/openid/userinfo?access_token=${encodeURIComponent(token)}`,
        { headers: { accept: "application/json" } },
      );
      if (!response.ok) return false;
      sub = ((await response.json()) as { sub?: unknown }).sub;
    } catch {
      return false;
    }
    if (sub !== user) return false;
    if (this.#verified.size >= MAX_CACHED) this.#verified.clear();
    this.#verified.set(key, now() + VERIFIED_MS);
    return true;
  }
}
