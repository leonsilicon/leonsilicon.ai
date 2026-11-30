import {
  createHandler,
  httpAdmin,
  loadConfig,
  MatrixVerifier,
  sendPush,
  Watcher,
} from "@-/ai.leonsilicon.services.grokbot22zami";
import { serveSite, type Assets } from "@-/ai.leonsilicon.configs.cloudflare";

// Just the Durable Object surface used here. Cloudflare's full type packages redefine globals such
// as Response, which conflicts with the Node types this workspace compiles everything else against.
interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}
interface DurableObjectState {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
  };
}

interface Env {
  /** The Vite build of www/ (dist/www): this Worker's page is www/ai/leonsilicon/grokbot22zami/index.html. */
  ASSETS: Assets;
  WATCHER: DurableObjectNamespace;
  GROK_BOT_ROSTER_MCP_TOKEN: string;
  GROK_BOT_ROSTER_PUBLIC_ORIGIN?: string;
  GROKBOT22ZAMI_MATRIX_USER: string;
  GROKBOT22ZAMI_MATRIX_FEDERATION?: string;
}

/** How often Grok Bot is read: every few seconds while a bot works or a request waits. */
const HOT_MS = 5000;
const IDLE_MS = 30_000;
/** After a failed read, wait this long before the next. */
const RETRY_MS = 60_000;

const watcher = (env: Env) => {
  const { ASSETS: _assets, WATCHER: _watcher, ...vars } = env;
  return loadConfig(vars);
};

/**
 * The one place grokbot22zami's state lives: the 1Password requests it follows and the Zami devices
 * to notify. An alarm reads Grok Bot (through grokbot-admin) on its own schedule; a cron every five
 * minutes re-arms it if it ever stops.
 */
export class WatcherObject {
  readonly #state: DurableObjectState;
  readonly #watcher: Watcher;
  readonly #handler: (request: Request) => Promise<Response>;

  constructor(state: DurableObjectState, env: Env) {
    this.#state = state;
    const config = watcher(env);
    this.#watcher = new Watcher(state.storage, httpAdmin(config.adminOrigin, config.adminToken), {
      push: (tokens, message) => sendPush(tokens, message),
    });
    this.#handler = createHandler(
      this.#watcher,
      new MatrixVerifier({ federation: config.matrixFederation, user: config.matrixUser }),
    );
  }

  async fetch(request: Request): Promise<Response> {
    if ((await this.#state.storage.getAlarm()) === null)
      await this.#state.storage.setAlarm(Date.now() + 1000);
    if (new URL(request.url).pathname === "/internal/arm") return new Response("armed");
    return this.#handler(request);
  }

  async alarm(): Promise<void> {
    let next = IDLE_MS;
    try {
      next = (await this.#watcher.poll()).hot ? HOT_MS : IDLE_MS;
    } catch (error) {
      next = RETRY_MS;
      console.log(
        JSON.stringify({
          event: "poll_failed",
          error: String((error as Error).message).slice(0, 300),
        }),
      );
    }
    await this.#state.storage.setAlarm(Date.now() + next);
  }
}

const stub = (env: Env) => env.WATCHER.get(env.WATCHER.idFromName("main"));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const page = await serveSite(request, env.ASSETS);
    if (page) return page;
    if (new URL(request.url).pathname === "/internal/arm")
      return new Response("not_found", { status: 404 });
    return stub(env).fetch(request);
  },

  /** Every few minutes: makes sure the watcher's alarm is set (a deploy or an eviction can drop it). */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await stub(env).fetch(new Request("https://grokbot22zami.internal/internal/arm"));
  },
};
