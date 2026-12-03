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
const ciPaths = new Set([
  ".eslintignore",
  ".prettierignore",
  ".github/workflows/beeper-shadow.yml",
]);
const shadowPaths = changed.filter((path) => path.startsWith("beeper-shadow/"));
const integrationPaths = changed.filter((path) => !path.startsWith("beeper-shadow/"));
assert.ok(shadowPaths.length > 0);
assert.ok(integrationPaths.every((path) => ciPaths.has(path)));
const planner = fileURLToPath(
  new URL("../packages/ai/leonsilicon/configs/deploy-targets/_deploy-targets.ts", import.meta.url),
);
const production = JSON.parse(
  execFileSync(process.execPath, [planner, "--base", base], { encoding: "utf8" }),
);
assert.deepEqual(production, []);
const scoped = affectedWorkers(
  readWorkspace(shadow),
  shadowPaths.map((path) => path.slice("beeper-shadow/".length)),
);
assert.deepEqual(scoped, ["beeper-inbox", "beeper-to-slack", "slack22grokbot"]);
console.log(
  JSON.stringify({ existingPathsChanged: [], integrationPaths, production, shadow: scoped }),
);
