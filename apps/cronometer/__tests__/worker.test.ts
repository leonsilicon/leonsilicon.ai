import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker from "../worker.ts";

const ORIGIN = "https://cronometer.leonsilicon.ai";
const TOKEN = "t".repeat(64);
const SERVER = "http://127.0.0.1:7901";
// The Worker keeps the server's answer for 30 s, so each test starts a minute after the last.
let now = 1_796_680_000_000;

function setup(server: (request: Request) => Promise<Response> | Response) {
  const asked: string[] = [];
  const env = {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    PAPERCLIP: {
      fetch: async (request: Request) => {
        asked.push(`${request.method} ${request.url}`);
        return server(request);
      },
    },
    CRONOMETER_HTTP_TOKEN: TOKEN,
  };
  const health = async () => {
    const response = await worker.fetch(new Request(`${ORIGIN}/healthz`), env);
    return { status: response.status, body: (await response.json()) as unknown };
  };
  return { env, asked, health };
}

beforeEach(() => {
  now += 60_000;
  mock.timers.enable({ apis: ["Date"], now });
});
afterEach(() => {
  mock.timers.reset();
});

test("the health check passes only when the server on the Paperclip host answers its own", async () => {
  const { asked, health } = setup(() => Response.json({ ok: true }));
  assert.deepEqual(await health(), { status: 200, body: { ok: true, server: "ok" } });
  assert.deepEqual(asked, [`GET ${SERVER}/healthz`]);
});

test("a server that answers anything else fails the health check", async () => {
  const { health } = setup(() => new Response("bad gateway", { status: 502 }));
  assert.deepEqual(await health(), { status: 503, body: { ok: false, server: "HTTP 502" } });
});

test("a tunnel or a host that is down fails the health check", async () => {
  const { health } = setup(() => {
    throw new Error("connection refused");
  });
  assert.deepEqual(await health(), {
    status: 503,
    body: { ok: false, server: "the Paperclip host is unreachable" },
  });
});

test("a server that hangs fails the health check", async () => {
  const { health } = setup(() => {
    throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
  });
  assert.deepEqual(await health(), {
    status: 503,
    body: { ok: false, server: "no answer in 8 s" },
  });
});

test("the server is asked at most every 30 s, however often the open health check is called", async () => {
  let up = true;
  const { asked, health } = setup(() =>
    up ? Response.json({ ok: true }) : new Response(null, { status: 500 }),
  );
  assert.equal((await health()).status, 200);
  up = false;
  assert.equal((await health()).status, 200);
  assert.equal(asked.length, 1);
  mock.timers.tick(31_000);
  assert.deepEqual(await health(), { status: 503, body: { ok: false, server: "HTTP 500" } });
  assert.equal(asked.length, 2);
});

test("the MCP endpoint still needs the bearer token, and nothing reaches the server without it", async () => {
  const { env, asked } = setup(() => Response.json({ jsonrpc: "2.0", id: 1, result: {} }));
  const call = (token?: string) =>
    worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
    );
  assert.equal((await call()).status, 401);
  assert.equal((await call("wrong")).status, 401);
  assert.deepEqual(asked, []);
  assert.equal((await call(TOKEN)).status, 200);
  assert.deepEqual(asked, [`POST ${SERVER}/mcp`]);
});
