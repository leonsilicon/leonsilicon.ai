type State = {
  storage: {
    sql: { exec(query: string): { one(): { value: number } } };
  };
};

export class SmokeObject {
  readonly #state: State;

  constructor(state: State) {
    this.#state = state;
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS value (value INTEGER)");
  }

  fetch(request: Request): Response {
    const { sql } = this.#state.storage;
    if (request.method === "POST") sql.exec("INSERT INTO value VALUES (1)");
    return Response.json(sql.exec("SELECT count(*) AS value FROM value").one());
  }
}

export default {
  fetch(
    request: Request,
    env: {
      SMOKE: {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(request: Request): Promise<Response> };
      };
    },
  ): Response | Promise<Response> {
    if (new URL(request.url).pathname === "/healthz") return new Response(null, { status: 204 });
    return env.SMOKE.get(env.SMOKE.idFromName("smoke")).fetch(request);
  },
};
