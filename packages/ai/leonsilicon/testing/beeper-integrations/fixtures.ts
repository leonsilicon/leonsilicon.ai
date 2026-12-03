import { readFile } from "node:fs/promises";

const goFixtures = {
  feedScenarios: "feeds/testdata/scenarios.json",
  feedState: "feeds/testdata/state.json",
  feedTypeScript: "feeds/testdata/typescript.json",
  grokText: "grokrelay/testdata/text.json",
  grokEnv: "grokrelay/testdata/parse-env.json",
  handoffBlocks: "handoff/testdata/blocks.json",
  inboxTools: "inbox/tools.json",
  grokTools: "grokrelay/tools.json",
} as const;

/** Loads the Go baseline directly so a golden file has a single source of truth. */
export async function readGoFixture(name: keyof typeof goFixtures): Promise<unknown> {
  const path = new URL(`../../../../../apps/beeperd/internal/${goFixtures[name]}`, import.meta.url);
  const decoded: unknown = JSON.parse(await readFile(path, "utf8"));
  return decoded;
}
