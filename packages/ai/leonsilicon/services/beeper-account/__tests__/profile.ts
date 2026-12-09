import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";

export async function sampleHeap<T>(inspector: URL, run: () => Promise<T>) {
  const address = new URL(inspector);
  address.protocol = "ws:";
  const Socket = WebSocket as unknown as new (
    url: URL,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Socket(address, { headers: { Origin: inspector.origin } });
  let id = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = globalThis.setTimeout(
        () => reject(new Error("Workerd inspector connection timeout")),
        5_000,
      );
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("Workerd inspector connection error"));
        },
        { once: true },
      );
    });
    const read = () =>
      new Promise<number>((resolve, reject) => {
        const sample = ++id;
        function handle(event: MessageEvent) {
          if (typeof event.data !== "string") return;
          const report = JSON.parse(event.data) as { id?: number; result?: { usedSize?: number } };
          if (report.id !== sample) return;
          clearTimeout(timer);
          socket.removeEventListener("message", handle);
          if (report.result?.usedSize) resolve(report.result.usedSize);
          else reject(new Error("Workerd inspector returned no heap size"));
        }
        // Inspector replies wait for SQLite work to yield on a busy local test runner.
        const timer = globalThis.setTimeout(() => {
          socket.removeEventListener("message", handle);
          reject(new Error("Workerd heap sample timed out"));
        }, 15_000);
        socket.addEventListener("message", handle);
        socket.send(JSON.stringify({ id: sample, method: "Runtime.getHeapUsage" }));
      });
    let running = true;
    let peak = 0;
    const [result] = await Promise.all([
      run().finally(() => {
        running = false;
      }),
      (async () => {
        while (running) {
          peak = Math.max(peak, await read());
          if (running) await setTimeout(25);
        }
      })(),
    ]);
    peak = Math.max(peak, await read());
    assert.ok(peak > 0);
    return { result, peak };
  } finally {
    socket.close();
  }
}
