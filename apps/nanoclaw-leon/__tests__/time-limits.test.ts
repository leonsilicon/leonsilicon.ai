import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

/**
 * Every timer in the plugin runs under a flag that is cleared when its job ends. A job that waits
 * on something outside with no time limit would keep the flag for good, and the timer's work would
 * stop without an error: a conversation that says "Thinking…" and never answers. These tests read
 * the sources, so a new wait without a limit fails here with its place.
 */

const dir = path.join(import.meta.dirname, "..");
const sources = readdirSync(dir)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, text: readFileSync(path.join(dir, name), "utf8") }));

/** The text of each call of `callee` in a source, from its name to its closing bracket. */
function calls(text: string, callee: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(`(?<![.\\w])${callee}\\(`, "g");
  for (const match of text.matchAll(pattern)) {
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    if (/^\s*(\/\/|\*)/.test(text.slice(lineStart, match.index))) continue;
    let depth = 0;
    for (let at = match.index + callee.length; at < text.length; at += 1) {
      if (text[at] === "(") depth += 1;
      else if (text[at] === ")" && (depth -= 1) === 0) {
        found.push(text.slice(match.index, at + 1).replace(/\s+/g, " "));
        break;
      }
    }
  }
  return found;
}

/** Calls that get their limit another way, each with where it comes from. */
const LIMITED_ELSEWHERE: Record<string, string> = {
  // `init` is built just above the call, with the signal of a controller that aborts after 15 s.
  "slack-client.ts: fetch(url, init)": "signal: controller.signal",
  // Nothing waits for this heartbeat, and no flag is held while it is sent.
  "slack-gateway.ts: fetch(`${base}/turns`": "// non-fatal heartbeat",
};

test("every request the plugin sends has a time limit", () => {
  const without: string[] = [];
  let seen = 0;
  for (const { name, text } of sources) {
    for (const call of calls(text, "fetch")) {
      seen += 1;
      if (/\bsignal\b/.test(call)) continue;
      const known = Object.keys(LIMITED_ELSEWHERE).find(
        (key) => key.startsWith(`${name}: `) && call.startsWith(key.slice(name.length + 2)),
      );
      if (known && text.includes(LIMITED_ELSEWHERE[known]!)) continue;
      without.push(`${name}: ${call.slice(0, 80)}`);
    }
  }
  assert.ok(seen >= 20, `the search still finds the plugin's requests (${seen})`);
  assert.deepEqual(without, [], "give each of these an AbortSignal.timeout");
});

test("every program the plugin runs and waits for has a time limit", () => {
  const without: string[] = [];
  let seen = 0;
  for (const { name, text } of sources) {
    for (const call of calls(text, "execFileAsync")) {
      seen += 1;
      if (!/\btimeout\b/.test(call)) without.push(`${name}: ${call.slice(0, 80)}`);
    }
  }
  assert.ok(seen >= 5, `the search still finds the plugin's programs (${seen})`);
  assert.deepEqual(without, [], "give each of these a timeout");
});

test("the search for calls reads a call to its closing bracket and skips comments", () => {
  const text = [
    "// fetch(commented)",
    " * fetch(documented)",
    "await fetch(url, { signal: AbortSignal.timeout(5) });",
    "await fetch(",
    "  join(a, b),",
    ");",
    "await this.fetch(own);",
    "await refetch(other);",
  ].join("\n");
  assert.deepEqual(calls(text, "fetch"), [
    "fetch(url, { signal: AbortSignal.timeout(5) })",
    "fetch( join(a, b), )",
  ]);
});
