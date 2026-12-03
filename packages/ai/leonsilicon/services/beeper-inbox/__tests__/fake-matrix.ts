import { isRecord, type JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import { Faults, readFakeObject } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { bridgeUser, plainRoom, roomId, userId, wire } from "./support.ts";

export function fakeMatrix() {
  const events = new Map<string, JsonObject>();
  const sends = new Map<string, JsonObject>();
  const wireSends: { path: string; content: JsonObject }[] = [];
  const requests: { method: string; path: string }[] = [];
  const faults = new Faults();
  const metadata = new Map<string, JsonObject>();
  const history = new Map<string, JsonObject[]>();
  const members = new Map<string, string[]>();
  events.set(
    roomId + "/$target",
    wire(roomId, "$target", "m.room.message", { msgtype: "m.text", body: "hello" }),
  );

  return {
    events,
    faults,
    sends,
    wireSends,
    requests,
    metadata,
    history,
    members,
    handle: (request: Request) =>
      faults.dispatch(request, async (incoming) => {
        const url = new URL(incoming.url);
        const pieces = url.pathname.split("/").map(decodeURIComponent);
        requests.push({ method: incoming.method, path: url.pathname + url.search });
        if (pieces[4] === "user" && pieces.includes("account_data")) {
          if (incoming.method === "PUT")
            metadata.set(url.pathname, (await readFakeObject(incoming)) as JsonObject);
          const value = metadata.get(url.pathname);
          return value
            ? Response.json(incoming.method === "PUT" ? {} : value)
            : Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
        }
        if (pieces.includes("room_keys")) return Response.json({ session_data: {} });
        if (pieces[4] !== "rooms")
          return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
        const id = pieces[5];
        switch (pieces[6]) {
          case "joined_members": {
            const users = members.get(id) ?? [userId, ...(id === plainRoom ? [] : [bridgeUser])];
            return Response.json({ joined: Object.fromEntries(users.map((user) => [user, {}])) });
          }
          case "state":
            if (pieces[7] === "m.room.encryption" && id !== plainRoom)
              return Response.json({ algorithm: "m.megolm.v1.aes-sha2" });
            return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
          case "messages":
            return Response.json({ chunk: history.get(id) ?? [], end: "next" });
          case "event": {
            const event = events.get(id + "/" + pieces[7]);
            return event
              ? Response.json(event)
              : Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
          }
          case "send": {
            const body = await readFakeObject(incoming);
            if (!isRecord(body)) return Response.json({}, { status: 400 });
            const content = body as JsonObject;
            const key = pieces[8];
            wireSends.push({ path: url.pathname, content });
            if (!sends.has(key)) {
              const event_id = "$sent" + (sends.size + 1);
              const event = wire(id, event_id, pieces[7], content, { sender: userId });
              sends.set(key, event);
              events.set(id + "/" + event_id, event);
            }
            return Response.json({ event_id: sends.get(key)?.event_id });
          }
          default:
            return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
        }
      }),
  };
}
