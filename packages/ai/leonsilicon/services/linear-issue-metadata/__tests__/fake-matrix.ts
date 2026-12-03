import type { JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import { Faults, readFakeObject } from "@-/ai.leonsilicon.testing.beeper-integrations";

export function fakeMatrix() {
  const faults = new Faults();
  const accounts = new Map<string, JsonObject>();
  const transcript: { method: string; path: string; record: JsonObject | null }[] = [];
  return {
    faults,
    accounts,
    transcript,
    handle(request: Request) {
      return faults.dispatch(request, async (incoming) => {
        const path = new URL(incoming.url).pathname;
        if (!path.startsWith("/_matrix/client/v3/user/%40synthetic%3Ax/"))
          return new Response(null, { status: 404 });
        if (incoming.method === "PUT") {
          const record = (await readFakeObject(incoming)) as JsonObject;
          accounts.set(path, record);
          transcript.push({ method: "PUT", path, record });
          return Response.json({});
        }
        if (incoming.method !== "GET") return new Response(null, { status: 405 });
        const record = accounts.get(path) ?? null;
        transcript.push({ method: "GET", path, record });
        return record === null ? new Response(null, { status: 404 }) : Response.json(record);
      });
    },
  };
}
