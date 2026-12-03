import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  affectedWorkers,
  readWorkspace,
} from "../packages/ai/leonsilicon/configs/deploy-targets/deploy-targets.ts";

const base = process.argv[2] ?? "main";
const root = fileURLToPath(new URL("../", import.meta.url));
const shadow = fileURLToPath(new URL("./", import.meta.url));
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const existing = git("diff", "--name-only", "--diff-filter=a", base, "HEAD");
assert.equal(existing, "", "Stage 1 must leave every existing path unchanged");
const changed = git("diff", "--name-only", base, "HEAD").split("\n").filter(Boolean);
assert.ok(changed.length > 0 && changed.every((path) => path.startsWith("beeper-shadow/")));
const planner = fileURLToPath(
  new URL("../packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts", import.meta.url),
);
const production = JSON.parse(
  execFileSync(process.execPath, [planner, "--base", base], { encoding: "utf8" }),
);
assert.deepEqual(production, []);
const scoped = affectedWorkers(
  readWorkspace(shadow),
  changed.map((path) => path.slice("beeper-shadow/".length)),
);
assert.deepEqual(scoped, ["beeper-inbox", "beeper-to-slack", "slack22grokbot"]);
console.log(JSON.stringify({ existingPathsChanged: [], production, shadow: scoped }));
