import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { listenLocal } from "@-/ai.leonsilicon.testing.beeper-integrations";

export async function createProfileConfig() {
  const probe = await listenLocal(() => new Response(null));
  const inspector = new URL(probe.origin);
  await probe.close();
  const parent = await mkdtemp(join(tmpdir(), "beeper-crypto-profile-"));
  const path = join(parent, "wrangler.jsonc");
  const source = await readFile(new URL("./wrangler.jsonc", import.meta.url), "utf8");
  const main = fileURLToPath(new URL("./workerd-worker.ts", import.meta.url));
  const configured = source
    .replace('"main": "workerd-worker.ts",', '"main": ' + JSON.stringify(main) + ",")
    .replace('"inspector_port": 0', '"inspector_port": ' + inspector.port);
  assert.notEqual(source, configured);
  await writeFile(path, configured);
  return { path, inspector, close: () => rm(parent, { recursive: true, force: true }) };
}

type InspectorResult = { id?: number; result?: { usedSize: number }; error?: unknown };

async function connect(inspector: URL) {
  const url = new URL("/ws", inspector);
  url.protocol = "ws:";
  // The Node 24 WebSocket client supports upgrade headers. Wrangler checks Origin.
  const NodeWebSocket = WebSocket as unknown as new (
    url: URL,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new NodeWebSocket(url, { headers: { Origin: inspector.origin } });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = AbortSignal.timeout(5_000);
      socket.addEventListener("open", () => resolve(), { once: true, signal: timeout });
      socket.addEventListener("error", () => reject(new Error("Local workerd inspector failed")), {
        once: true,
        signal: timeout,
      });
      timeout.addEventListener(
        "abort",
        () => reject(new Error("Local workerd inspector timed out")),
        { once: true },
      );
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  return socket;
}

export async function profileHeap<T>(inspector: URL, run: () => Promise<T>) {
  const socket = await connect(inspector);
  let sample = 0;
  async function read() {
    const id = ++sample;
    return new Promise<number>((resolve, reject) => {
      function onMessage(event: MessageEvent) {
        if (typeof event.data !== "string") return;
        const report = JSON.parse(event.data) as InspectorResult;
        if (report.id !== id) return;
        socket.removeEventListener("message", onMessage);
        clearTimeout(timeout);
        if (typeof report.result?.usedSize !== "number" || report.result.usedSize <= 0)
          reject(new Error("Local workerd inspector did not report heap usage"));
        else resolve(report.result.usedSize);
      }
      const timeout = globalThis.setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        reject(new Error("Local workerd heap sample timed out"));
      }, 4_000);
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ id, method: "Runtime.getHeapUsage" }));
    });
  }

  let measuring = true;
  let peakHeapBytes = 0;
  try {
    const [result] = await Promise.all([
      run().finally(() => {
        measuring = false;
      }),
      (async () => {
        do {
          peakHeapBytes = Math.max(peakHeapBytes, await read());
          if (measuring) await setTimeout(25);
        } while (measuring);
      })(),
    ]);
    peakHeapBytes = Math.max(peakHeapBytes, await read());
    return { result, peakHeapBytes };
  } finally {
    measuring = false;
    socket.close();
  }
}
