import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import { test } from "vite-plus/test";

const run = promisify(execFile);

test("the workspace Node test task passes", { timeout: 420_000 }, async () => {
  try {
    await run("vp", ["run", "-w", "test"], {
      cwd: fileURLToPath(new URL("../../../../../../", import.meta.url)),
      maxBuffer: 16 * 1024 * 1024,
      timeout: 410_000,
    });
  } catch (error) {
    if (!isRecord(error)) throw error;
    const stdout = typeof error.stdout === "string" ? error.stdout : "";
    const stderr = typeof error.stderr === "string" ? error.stderr : "";
    throw new Error(`Workspace Node tests failed\n${stdout.slice(-4000)}\n${stderr}`, {
      cause: error,
    });
  }
});
