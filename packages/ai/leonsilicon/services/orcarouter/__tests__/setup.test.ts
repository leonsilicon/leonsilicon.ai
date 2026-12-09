import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PromptContext } from "#acp";
import { createRouter, unavailableText } from "#orcarouter";
import { availablePools, configFile, readConfig } from "#pools";

process.env.ORCAROUTER_LOG = join(mkdtempSync(join(tmpdir(), "orcarouter-")), "test.log");

/** An environment whose config file, if given, holds `config`. */
function withConfig(config?: string): NodeJS.ProcessEnv {
  const file = join(mkdtempSync(join(tmpdir(), "orcarouter-setup-")), "config.json");
  if (config !== undefined) writeFileSync(file, config);
  return { ORCAROUTER_CONFIG: file };
}

/** The plans available with only these CLIs installed. */
const pools = (clis: readonly string[], config?: string) =>
  availablePools(withConfig(config), (cli) => clis.includes(cli));

test("the config file lives in XDG_CONFIG_HOME or ~/.config unless ORCAROUTER_CONFIG names one", () => {
  assert.equal(configFile({ ORCAROUTER_CONFIG: "/etc/router.json" }), "/etc/router.json");
  assert.equal(configFile({ XDG_CONFIG_HOME: "/x" }), "/x/orcarouter/config.json");
  assert.match(configFile({}), /\/\.config\/orcarouter\/config\.json$/);
});

test("the config file's pools are read, and anything else in it is ignored", () => {
  assert.deepEqual(readConfig(withConfig('{"pools":["codex","nonsense",3]}')), {
    pools: ["codex"],
  });
  assert.deepEqual(readConfig(withConfig('{"pools":"codex"}')), {});
  assert.deepEqual(readConfig(withConfig("not json")), {});
  assert.deepEqual(readConfig(withConfig()), {});
});

test("only plans whose CLI is installed, and the config allows, are used", () => {
  assert.deepEqual(pools(["claude", "codex", "agy"]), [
    "claude",
    "codex",
    "agy-claude",
    "agy-gemini",
  ]);
  assert.deepEqual(pools(["agy"]), ["agy-claude", "agy-gemini"]);
  assert.deepEqual(pools(["claude", "agy"], '{"pools":["agy-gemini","claude"]}'), [
    "claude",
    "agy-gemini",
  ]);
  assert.deepEqual(pools(["claude"], '{"pools":["codex"]}'), []);
  assert.deepEqual(pools([]), []);
});

test("a chat with nowhere to route says how to set an agent up, and starts nothing", async () => {
  let started = 0;
  const router = createRouter({
    decide: async (_task, forced) => ({
      choice: undefined,
      explanation: "",
      unavailable: unavailableText(forced),
    }),
    start: () => {
      started++;
      throw new Error("nothing should start");
    },
  });
  const said: string[] = [];
  const signal = new AbortController().signal;
  const context: PromptContext = {
    sessionId: "s1",
    cwd: "/work/repo",
    allowAll: "off",
    signal,
    say: (value) => said.push(value),
    update: () => {},
    requestPermission: async () => ({}),
    cancelled: () => signal.aborted,
  };
  const reason = await router.respond([{ type: "text", text: "fix the test" }], context);
  assert.equal(reason, "end_turn");
  assert.match(said.join(""), /No agent to route to\..*Claude Code \(`claude`\)/);
  await router.respond([{ type: "text", text: "@antigravity fix the test" }], context);
  assert.match(said.join(""), /That agent isn't set up here:\*\* Antigravity \(`agy`\) isn't/);
  assert.equal(started, 0);
});
