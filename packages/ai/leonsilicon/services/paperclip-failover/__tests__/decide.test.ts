import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  agentSide,
  claudeSettings,
  codexSettings,
  decide,
  isoTime,
  type Json,
  type Kept,
  pickConnections,
  providerOut,
  type State,
  type View,
} from "#decide";

import { BACK, CLAUDE, CODEX_AGENT, KEY, NOW, PRIMARY, USED_UP } from "#__tests__/fixtures";

const RESET = USED_UP.limits[0]!.resetsAt;
const LIMIT = providerOut(USED_UP, NOW);
const FINE = providerOut(BACK, NOW);
const OPTIONS = { model: "", effort: "high" };

function view(overrides: Partial<View> = {}): View {
  return {
    primary: PRIMARY,
    claude: CLAUDE,
    keyIsDefault: false,
    onCodex: 1,
    onClaude: 0,
    blocked: [],
    out: null,
    ...overrides,
  };
}

/** Runs `decide` over views as consecutive checks, applying each move it makes. */
function checks(views: View[], start: State = {}) {
  let state = start;
  const results: { did: string[]; messages: string[]; says: string[] }[] = [];
  views.forEach((v, index) => {
    const decided = decide(v, state, NOW + 120 * index);
    state = decided.state;
    results.push({
      did: decided.actions.map((a) => a.do),
      says: decided.actions.map((a) => a.say),
      messages: decided.messages,
    });
    const following = views[index + 1];
    if (!following) return;
    for (const action of decided.actions) {
      if (action.do === "to_claude")
        views[index + 1] = {
          ...following,
          onClaude: following.onCodex,
          onCodex: 0,
        };
      if (action.do === "to_codex")
        views[index + 1] = {
          ...following,
          onCodex: following.onClaude,
          onClaude: 0,
        };
      if (action.do === "subscription_default")
        views[index + 1] = { ...views[index + 1]!, keyIsDefault: false };
    }
  });
  return { results, state };
}

describe("providerOut", () => {
  test("a used-up allowance with its reset", () => {
    assert.deepEqual(providerOut(USED_UP, NOW), {
      why: "limit",
      resetsAt: isoTime(RESET),
    });
  });
  test("allowance left, or credits to go on with", () => {
    assert.deepEqual(providerOut(BACK, NOW), { why: "fine" });
    assert.deepEqual(providerOut({ ...USED_UP, overage: { available: true } }, NOW), {
      why: "fine",
    });
  });
  test("a reading that says it has reset already is no answer", () => {
    assert.equal(providerOut(USED_UP, isoTime(RESET)! + 60), null);
  });
  test("a used-up allowance without a reset time", () => {
    assert.deepEqual(
      providerOut({ status: "ok", limits: [{ limitReached: true, resetsAt: null }] }, NOW),
      {
        why: "limit",
        resetsAt: null,
      },
    );
  });
  test("signed out", () => {
    assert.equal(
      providerOut({ status: "unavailable", message: "Reconnect" }, NOW)?.why,
      "signed_out",
    );
  });
  test("no answer", () => {
    for (const usage of [null, [], { status: "error" }, { status: "unsupported", limits: [] }]) {
      assert.equal(providerOut(usage, NOW), null);
    }
  });
});

describe("pickConnections", () => {
  test("finds both subscriptions and an API key that is the default", () => {
    const found = pickConnections([
      { ...PRIMARY, isDefault: false },
      { ...KEY, isDefault: true },
      CLAUDE,
    ]);
    assert.equal(found.primary?.grantId, "primary-grant");
    assert.equal(found.claude?.grantId, "claude-grant");
    assert.equal(found.keyIsDefault, true);
  });
  test("an Anthropic API key is never the Claude connection", () => {
    assert.equal(pickConnections([PRIMARY, { ...CLAUDE, method: "api_key" }]).claude, null);
  });
  test("a revoked connection does not count", () => {
    assert.equal(
      pickConnections([PRIMARY, CLAUDE, { ...CLAUDE, grantId: "old", status: "revoked" }]).claude
        ?.grantId,
      "claude-grant",
    );
  });
  test("two Claude subscriptions and no setting is none", () => {
    const connections = [PRIMARY, CLAUDE, { ...CLAUDE, grantId: "other" }];
    assert.equal(pickConnections(connections).claude, null);
    assert.equal(pickConnections(connections, "", "other").claude?.grantId, "other");
  });
});

describe("the agent's settings", () => {
  test("Codex on Leon's default is managed; a Claude agent only when this check moved it", () => {
    assert.equal(agentSide(CODEX_AGENT, {}), "codex");
    const onClaude = {
      ...CODEX_AGENT,
      ...claudeSettings(CODEX_AGENT, CLAUDE, OPTIONS).body,
    };
    assert.equal(agentSide(onClaude, {}), null);
    assert.equal(agentSide(onClaude, { [String(CODEX_AGENT.id)]: {} }), "claude");
  });
  test("other agents are left alone", () => {
    const pinned = {
      ...CODEX_AGENT,
      runtimeConfig: {
        aiConnection: { mode: "delegated", provider: "openai" },
      },
    };
    assert.equal(agentSide(pinned, {}), null);
    assert.equal(agentSide({ ...CODEX_AGENT, status: "terminated" }, {}), null);
  });
  test("moving to Claude uses the Claude subscription, without Codex's settings", () => {
    const { body } = claudeSettings(CODEX_AGENT, CLAUDE, OPTIONS);
    assert.equal(body.adapterType, "claude_local");
    const runtime = body.runtimeConfig as Json;
    assert.deepEqual(runtime.aiConnection, {
      mode: "shared",
      provider: "anthropic",
      method: "subscription",
      connectionId: CLAUDE.id,
      grantId: "claude-grant",
    });
    const adapter = body.adapterConfig as Json;
    for (const key of ["search", "fastMode", "dangerouslyBypassApprovalsAndSandbox", "model"]) {
      assert.ok(!(key in adapter), key);
    }
    assert.equal(adapter.dangerouslySkipPermissions, true);
    assert.equal(adapter.effort, "high");
    const original = CODEX_AGENT.adapterConfig as Json;
    assert.deepEqual((adapter.env as Json).IS_SANDBOX, {
      type: "plain",
      value: "1",
    });
    assert.deepEqual((adapter.env as Json).PATH, (original.env as Json).PATH);
    assert.equal(adapter.instructionsFilePath, original.instructionsFilePath);
    assert.deepEqual(adapter.paperclipSkillSync, original.paperclipSkillSync);
    assert.deepEqual(runtime.heartbeat, (CODEX_AGENT.runtimeConfig as Json).heartbeat);
    // The agent as Paperclip listed it is not changed.
    assert.ok("search" in original);
  });
  test("max effort is never asked for", () => {
    const adapter = claudeSettings(CODEX_AGENT, CLAUDE, {
      model: "",
      effort: "max",
    }).body.adapterConfig as Json;
    assert.ok(!("effort" in adapter));
  });
  test("an env that is null is no env", () => {
    const agent = {
      ...CODEX_AGENT,
      adapterConfig: { ...(CODEX_AGENT.adapterConfig as Json), env: null },
    };
    const { body, keep } = claudeSettings(agent, CLAUDE, OPTIONS);
    assert.deepEqual((body.adapterConfig as Json).env, {
      IS_SANDBOX: { type: "plain", value: "1" },
    });
    assert.equal(keep.hadSandboxEnv, false);
  });
  test("back to Codex is the agent as it was", () => {
    const { body, keep } = claudeSettings(CODEX_AGENT, CLAUDE, {
      model: "claude-opus-5-5",
      effort: "high",
    });
    const kept = JSON.parse(JSON.stringify(keep)) as Kept; // as the state file keeps it
    const back = codexSettings({ ...CODEX_AGENT, ...body }, kept);
    assert.equal(back.adapterType, "codex_local");
    assert.deepEqual(back.adapterConfig, CODEX_AGENT.adapterConfig);
    assert.deepEqual(back.runtimeConfig, CODEX_AGENT.runtimeConfig);
  });
});

describe("decide", () => {
  test("moves to Claude on the second check and says so", () => {
    const { results, state } = checks([
      view({ out: LIMIT }),
      view({ out: LIMIT }),
      view({ out: LIMIT }),
    ]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], ["to_claude"], []],
    );
    assert.match(results[1]!.says[0]!, /used up until it resets <!date\^/);
    assert.match(results[1]!.says[0]!, /Claude subscription, not on API credits/);
    assert.equal(state.active, "backup");
  });
  test("one odd answer changes nothing", () => {
    const { results, state } = checks([
      view({ out: LIMIT }),
      view({ out: null }),
      view({ out: LIMIT }),
      view({ out: FINE }),
    ]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], [], [], []],
    );
    assert.equal(state.want, undefined);
  });
  test("comes back to Codex once the allowance is back", () => {
    const back = view({ onCodex: 0, onClaude: 1, out: FINE });
    const { results } = checks([back, back], {
      active: "backup",
      since: NOW - 3600,
    });
    assert.deepEqual(
      results.map((r) => r.did),
      [[], ["to_codex"]],
    );
    assert.match(results[1]!.says[0]!, /runs Codex again/);
  });
  test("stays on Claude while Paperclip does not answer about usage", () => {
    const quiet = view({ onCodex: 0, onClaude: 1, out: null });
    assert.deepEqual(
      checks([quiet, quiet, quiet]).results.map((r) => r.did),
      [[], [], []],
    );
  });
  test("an agent a half-failed move left on Codex is moved by the next checks", () => {
    const half = view({ onCodex: 1, onClaude: 1, out: LIMIT });
    const { results } = checks([half, half], { active: "backup" });
    assert.deepEqual(
      results.map((r) => r.did),
      [[], ["to_claude"]],
    );
  });
  test("an API key as the default is undone at once, whatever else happens", () => {
    const { results } = checks([
      view({ keyIsDefault: true, out: FINE }),
      view({ keyIsDefault: true, out: FINE }),
    ]);
    assert.deepEqual(
      results.map((r) => r.did),
      [["subscription_default"], []],
    );
    assert.match(results[0]!.says[0]!, /bills every run per token/);
  });
  test("the API key is never the way out of a used-up allowance", () => {
    const broken = view({
      out: LIMIT,
      claude: { ...CLAUDE, status: "needs_reauth" },
    });
    const { results } = checks([broken, broken, broken]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], [], []],
    );
    assert.equal(results[0]!.messages.length, 1);
    assert.match(results[0]!.messages[0]!, /can't move to Claude/);
    assert.match(results[0]!.messages[0]!, /never moves to an API key/);
    assert.deepEqual([...results[1]!.messages, ...results[2]!.messages], []);
  });
  test("a broken Claude connection sends the agent back to Codex to wait", () => {
    const broken = view({
      onCodex: 0,
      onClaude: 1,
      out: LIMIT,
      claude: { ...CLAUDE, status: "needs_reauth" },
    });
    const { results } = checks([broken, broken, broken]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], ["to_codex"], []],
    );
    assert.match(results[1]!.says[0]!, /back on Codex and waits/);
  });
  test("signed-out subscription moves to Claude", () => {
    const out = { why: "signed_out" as const, detail: "expired" };
    const { results } = checks([view({ out }), view({ out })]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], ["to_claude"]],
    );
    assert.match(results[1]!.says[0]!, /signed out/);
  });
  test("no single ChatGPT subscription: the agent stays, and Leon hears it once", () => {
    const lost = view({
      primary: null,
      onCodex: 0,
      onClaude: 1,
      keyIsDefault: true,
    });
    const { results } = checks([lost, lost]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], []],
    );
    assert.equal(results[0]!.messages.length, 1);
    assert.match(results[0]!.messages[0]!, /API key that bills every run per token/);
    assert.deepEqual(results[1]!.messages, []);
  });
  test("an agent whose env names an Anthropic key is not moved, and Leon hears why", () => {
    const blocked = view({ out: LIMIT, blocked: ["Chief of staff"] });
    const { results } = checks([blocked, blocked, blocked]);
    assert.deepEqual(
      results.map((r) => r.did),
      [[], [], []],
    );
    assert.match(results[0]!.messages[0]!, /ANTHROPIC_API_KEY/);
  });
  test("leaves agents set up some other way alone", () => {
    const none = view({ onCodex: 0, out: LIMIT });
    assert.deepEqual(
      checks([none, none, none]).results.map((r) => r.did),
      [[], [], []],
    );
  });
  test("no answer about the allowance and no usable Claude: never a move to Claude", () => {
    for (const claude of [null, { ...CLAUDE, status: "needs_reauth" }]) {
      const half = view({ onCodex: 1, onClaude: 1, out: null, claude });
      const { results } = checks([half, half], { active: "backup" });
      assert.ok(results.every((r) => !r.did.includes("to_claude")));
      assert.deepEqual(results.at(-1)!.did, ["to_codex"]);
    }
  });
  test("notices a move made by hand", () => {
    const { state } = checks([view({ out: FINE })], {
      active: "backup",
      since: NOW - 60,
    });
    assert.equal(state.active, "primary");
    assert.equal(state.since, NOW);
  });
});
