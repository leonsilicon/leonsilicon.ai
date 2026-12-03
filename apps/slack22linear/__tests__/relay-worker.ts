import worker, { SyncObject } from "#worker";
import type { SlackThreadWake } from "@-/ai.leonsilicon.services.slack22linear";

type Env = Parameters<typeof worker.fetch>[1] & { RELAY_TEST_UPSTREAM: string };

const binding = (env: Env, relay: "codex" | "grok") => ({
  async canReceiveSlack() {
    return true;
  },
  async slackThreadChanged(wake: SlackThreadWake): Promise<"accepted"> {
    const upstream = new URL(env.RELAY_TEST_UPSTREAM);
    if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1" || !upstream.port)
      throw new Error("Fixture requires a loopback origin");
    const response = await fetch(new URL(`/${relay}`, upstream), {
      method: "POST",
      body: JSON.stringify(wake),
      signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("relay test transport failed");
    return "accepted";
  },
});

function enabled(env: Env): Env {
  return {
    ...env,
    SLACK22GROKBOT: binding(env, "grok"),
    BEEPER_SLACK_EVENTS: binding(env, "codex"),
  };
}

export class TestSync extends SyncObject {
  readonly #state: ConstructorParameters<typeof SyncObject>[0];

  constructor(state: ConstructorParameters<typeof SyncObject>[0], env: Env) {
    super(state, enabled(env));
    this.#state = state;
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/fixture/relay-backlog") return super.fetch(request);
    const now = Date.now();
    for (let index = 0; index < 35; index++) {
      const id = "backlog-" + index;
      this.#state.storage.sql.exec(
        "INSERT INTO queue(id,kind,payload,attempts,created_at,not_before) VALUES (?,?,?,0,?,?)",
        id,
        "relay-grok",
        JSON.stringify({
          eventId: id,
          thread: { team: "TLOCAL", channel: "G00000010", root: "1800000000.123456" },
          ts: "1800000001.123456",
        }),
        now - 10,
        now,
      );
    }
    this.#state.storage.sql.exec(
      "INSERT INTO queue(id,kind,payload,attempts,created_at,not_before) VALUES ('legacy-behind-relay','linear','{}',0,?,?)",
      now,
      now,
    );
    await this.#state.storage.setAlarm(now);
    return new Response(null, { status: 204 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response("ready");
    if (path === "/fixture/relay-backlog")
      return env.SYNC.get(env.SYNC.idFromName("sync")).fetch(request);
    if (path === "/legacy" || path === "/relays-off" || path === "/relay-unavailable") {
      const actions: { path: string; body: unknown }[] = [];
      const legacyEnv = {
        ...env,
        SYNC: {
          idFromName: (name: string) => name,
          get: () => ({
            async fetch(req: Request) {
              actions.push({ path: new URL(req.url).pathname, body: await req.json() });
              return Response.json({ queued: true });
            },
          }),
        },
      };
      const response = await worker.fetch(
        new Request(new URL("/slack/events", request.url), request),
        path === "/legacy"
          ? { ...legacyEnv, SLACK_RELAY_TEAM_ID: undefined }
          : {
              ...legacyEnv,
              SLACK22GROKBOT: {
                ...binding(env, "grok"),
                async canReceiveSlack() {
                  if (path === "/relay-unavailable") throw new Error("Offline relay gate");
                  return false;
                },
              },
              BEEPER_SLACK_EVENTS: {
                ...binding(env, "codex"),
                async canReceiveSlack() {
                  return false;
                },
              },
            },
      );
      return Response.json({ status: response.status, actions });
    }
    return worker.fetch(request, enabled(env));
  },
};
