import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { serveSite } from "@-/ai.leonsilicon.configs.cloudflare";

const root = fileURLToPath(new URL("../../..", import.meta.url));

function diskAssets(directory: string) {
  return {
    async fetch(request: Request) {
      try {
        return new Response(await readFile(join(directory, new URL(request.url).pathname)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return new Response(null, { status: 404 });
      }
    },
  };
}

void test("new site scripts can be served by connected profiles only", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "beeper-site-assets-"));
  t.after(() => rm(scratch, { force: true, recursive: true }));
  const legacy = join(scratch, "legacy");
  const connected = join(scratch, "connected");
  execFileSync("vp", ["build", "--outDir", legacy], { cwd: root });
  execFileSync("vp", ["build", "--config", "beeper-sites.vite.config.mjs", "--outDir", connected], {
    cwd: root,
  });
  for (const app of ["beeper-inbox", "slack22grokbot"]) {
    const origin = `https://${app}.leonsilicon.ai`;
    const request = new Request(origin, { headers: { accept: "text/html" } });
    const page = await serveSite(request, diskAssets(connected));
    assert.equal(page?.status, 200);
    const html = await page?.text();
    const script = html?.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(script);
    const scriptRequest = new Request(new URL(script, origin));
    assert.equal((await serveSite(scriptRequest, diskAssets(connected)))?.status, 200);
    assert.equal(await serveSite(scriptRequest, diskAssets(legacy)), null);
    assert.equal(await serveSite(request, diskAssets(legacy)), null);
  }
});
