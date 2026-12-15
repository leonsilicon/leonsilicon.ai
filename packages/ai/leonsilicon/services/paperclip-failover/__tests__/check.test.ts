// One check as the timer runs it, with Paperclip and Slack replaced by a fake that answers like
// the real API and records what was asked of it.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Json } from "#decide";
import { paperclipFailover } from "#paperclip-failover";
import type { Paperclip } from "#paperclip";
import { BACK, CLAUDE, CODEX_AGENT, KEY, NOW, PRIMARY, USED_UP } from "#__tests__/fixtures";

interface Fake {
  agents: Json[];
  connections: Json[];
  usage: unknown;
  /** PATCHes that fail, by agent ID. */
  refuse: Set<string>;
  calls: string[];
  told: string[];
}

function fake(overrides: Partial<Fake> = {}): Fake {
  return {
    agents: [structuredClone(CODEX_AGENT)],
    connections: [{ ...PRIMARY, isDefault: true }, KEY, CLAUDE],
    usage: USED_UP,
    refuse: new Set(),
    calls: [],
    told: [],
    ...overrides,
  };
}

function paperclipOf(world: Fake): () => Paperclip {
  return () => ({
    companyId: () => "company",
    async notify(text) {
      world.told.push(text);
      return true;
    },
    api(method, path, body) {
      world.calls.push(`${method} ${path.split("?")[0]}`);
      if (method === "GET" && path.endsWith("/ai-connections")) {
        return { status: 200, body: { connections: world.connections } };
      }
      if (method === "GET" && path.endsWith("/agents")) return { status: 200, body: world.agents };
      if (method === "GET" && path.includes("/usage")) return { status: 200, body: world.usage };
      if (method === "PUT" && path.endsWith("/ai-connections/default")) {
        for (const c of world.connections) c.isDefault = c.grantId === (body as Json).grantId;
        return { status: 200, body: {} };
      }
      if (method === "PATCH") {
        const id = decodeURIComponent(path.split("/").at(-1)!);
        if (world.refuse.has(id)) return { status: 500, body: {} };
        const agent = world.agents.find((a) => a.id === id)!;
        Object.assign(agent, structuredClone(body as Json));
        return { status: 200, body: agent };
      }
      if (method === "POST" && path.endsWith("/heartbeat/invoke")) return { status: 202, body: {} };
      return { status: 404, body: null };
    },
  });
}

function setup(state: Json = {}, config: Json = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paperclip-failover-"));
  const stateFile = join(dir, "failover.json");
  writeFileSync(stateFile, JSON.stringify(state));
  const configFile = join(dir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      failoverStateFile: stateFile,
      pauseFile: join(dir, "paused"),
      tokenFile: join(dir, "token"),
      ...config,
    }),
  );
  return {
    dir,
    configFile,
    read: () => JSON.parse(readFileSync(stateFile, "utf8")) as Json,
    async check(world: Fake, at = NOW) {
      return paperclipFailover({ config: configFile, status: false }, paperclipOf(world), at);
    },
  };
}

test("two checks of a used-up allowance move the agent to Claude, wake it and record it", async () => {
  const world = fake();
  const host = setup();
  await host.check(world);
  assert.equal(world.agents[0]!.adapterType, "codex_local");
  await host.check(world, NOW + 120);
  assert.equal(world.agents[0]!.adapterType, "claude_local");
  assert.equal((world.agents[0]!.adapterConfig as Json).model, "claude-sonnet-5-5");
  assert.ok(world.calls.includes(`POST /api/agents/${String(CODEX_AGENT.id)}/heartbeat/invoke`));
  assert.equal(world.told.length, 1);
  assert.match(world.told[0]!, /not on API credits/);
  const state = host.read();
  assert.equal(state.active, "backup");
  assert.ok(String(CODEX_AGENT.id) in (state.moved as Json));
});

test("the allowance back puts the agent on Codex exactly as it was", async () => {
  const world = fake();
  const host = setup();
  await host.check(world);
  await host.check(world, NOW + 120);
  world.usage = BACK;
  await host.check(world, NOW + 240);
  await host.check(world, NOW + 360);
  assert.deepEqual(world.agents[0], CODEX_AGENT);
  assert.deepEqual(host.read().moved, {});
  assert.equal(host.read().active, "primary");
  assert.match(world.told.at(-1)!, /runs Codex again/);
});

test("a refused move is tried again and told only once it is done", async () => {
  const world = fake({ refuse: new Set([String(CODEX_AGENT.id)]) });
  const host = setup();
  await host.check(world);
  await host.check(world, NOW + 120);
  assert.equal(world.agents[0]!.adapterType, "codex_local");
  assert.deepEqual(world.told, []);
  assert.equal(host.read().active, "primary");
  world.refuse.clear();
  await host.check(world, NOW + 240);
  assert.equal(world.agents[0]!.adapterType, "claude_local");
  assert.equal(world.told.length, 1);
});

test("with two agents, one whose move failed is moved by a later check", async () => {
  const other = { ...structuredClone(CODEX_AGENT), id: "other", name: "Other" };
  const world = fake({
    agents: [structuredClone(CODEX_AGENT), other],
    refuse: new Set(["other"]),
  });
  const host = setup();
  await host.check(world);
  await host.check(world, NOW + 120);
  assert.deepEqual(
    world.agents.map((a) => a.adapterType),
    ["claude_local", "codex_local"],
  );
  world.refuse.clear();
  await host.check(world, NOW + 240);
  await host.check(world, NOW + 360);
  assert.deepEqual(
    world.agents.map((a) => a.adapterType),
    ["claude_local", "claude_local"],
  );
});

test("an API key made the default is undone at the next check", async () => {
  const world = fake({
    connections: [{ ...PRIMARY }, { ...KEY, isDefault: true }, CLAUDE],
    usage: BACK,
  });
  const host = setup();
  await host.check(world);
  assert.ok(world.calls.includes("PUT /api/companies/company/ai-connections/default"));
  assert.equal(world.connections.find((c) => c.method === "api_key")!.isDefault, false);
  assert.match(world.told[0]!, /bills every run per token/);
});

test("a default Paperclip won't change back is told once, loudly, and tried again", async () => {
  const world = fake({
    connections: [{ ...PRIMARY }, { ...KEY, isDefault: true }, CLAUDE],
    usage: BACK,
  });
  const api = paperclipOf(world);
  const refusing = () => {
    const paperclip = api();
    return {
      ...paperclip,
      api: (method: string, path: string, body?: unknown) =>
        method === "PUT" ? { status: 500, body: null } : paperclip.api(method, path, body),
    };
  };
  const host = setup();
  for (const at of [NOW, NOW + 120]) {
    await paperclipFailover({ config: host.configFile, status: false }, refusing, at);
  }
  assert.equal(world.told.length, 1);
  assert.match(world.told[0]!, /refused to make the ChatGPT subscription the default/);
});

test("a move half done says it once, and the agent left behind moves without another message", async () => {
  const other = { ...structuredClone(CODEX_AGENT), id: "other", name: "Other" };
  const world = fake({ agents: [structuredClone(CODEX_AGENT), other], refuse: new Set(["other"]) });
  const host = setup();
  for (const at of [NOW, NOW + 120]) await host.check(world, at);
  world.refuse.clear();
  for (const at of [NOW + 240, NOW + 360]) await host.check(world, at);
  assert.equal(world.told.filter((t) => /now runs Claude Code/.test(t)).length, 1);
});

test("the old cost record is dropped", async () => {
  const host = setup({ cost: { spentUsd: 9.5, capUsd: 50, at: NOW } });
  await host.check(fake({ usage: BACK }));
  assert.ok(!("cost" in host.read()));
});

test("off or paused, nothing is asked or changed", async () => {
  for (const [config, pausedFile] of [
    [{ failover: "off" }, false],
    [{}, true],
  ] as const) {
    const world = fake();
    const host = setup({ want: "backup", wantCount: 1 }, config);
    if (pausedFile) writeFileSync(join(host.dir, "paused"), "");
    await host.check(world);
    assert.deepEqual(world.calls, []);
    assert.deepEqual(host.read(), { want: "backup", wantCount: 1 });
  }
});
