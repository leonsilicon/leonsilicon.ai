import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assets } from "@-/ai.leonsilicon.configs.cloudflare";
import worker, { SITE } from "../worker.ts";

const BUILD = { version: "2.1.0", file: "orcarouter.mjs", bytes: 12, sha256: "ab" };

function assets(files: Record<string, string>): Assets {
  return {
    fetch: async (request) => {
      const body = files[new URL(request.url).pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(request.method === "HEAD" ? null : body, {
        headers: { etag: '"v1"' },
      });
    },
  };
}

const built = assets({
  [`${SITE}index.html`]: "the page",
  [`${SITE}orcarouter.mjs`]: "#!/usr/bin/env node\n",
  [`${SITE}orcarouter.json`]: JSON.stringify(BUILD),
});
const env = { ASSETS: built };
const host = "https://orcarouter.leonsilicon.ai";

test("the router downloads from the root, to curl as well as browsers", async () => {
  const response = await worker.fetch(new Request(`${host}/orcarouter.mjs`), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-cache");
  assert.equal(response.headers.get("etag"), '"v1"');
  assert.equal(await response.text(), "#!/usr/bin/env node\n");

  const manifest = await worker.fetch(new Request(`${host}/orcarouter.json`), env);
  assert.deepEqual(await manifest.json(), BUILD);

  const head = await worker.fetch(new Request(`${host}/orcarouter.mjs`, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  const post = await worker.fetch(new Request(`${host}/orcarouter.mjs`, { method: "POST" }), env);
  assert.equal(post.status, 405);
});

test("a browser gets the setup page", async () => {
  const response = await worker.fetch(
    new Request(`${host}/`, { headers: { Accept: "text/html" } }),
    env,
  );
  assert.equal(await response.text(), "the page");
  const missing = await worker.fetch(new Request(`${host}/nothing`), env);
  assert.equal(missing.status, 404);
});

test("the health check is up only with a build to download, and names its version", async () => {
  const up = await worker.fetch(new Request(`${host}/healthz`), env);
  assert.equal(up.status, 200);
  assert.deepEqual(await up.json(), { ok: true, ...BUILD });

  const empty = { ASSETS: assets({}) };
  const down = await worker.fetch(new Request(`${host}/healthz`), empty);
  assert.equal(down.status, 503);
  const download = await worker.fetch(new Request(`${host}/orcarouter.mjs`), empty);
  assert.equal(download.status, 503);
});
