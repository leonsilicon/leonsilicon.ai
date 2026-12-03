import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  AccountMode,
  FeedDeliverySnapshot,
  InboxTool,
  ToolOutput,
  ToolResult,
  JournalPage,
  JournalWake,
  RoomInfo,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export class FixtureInbox extends WorkerEntrypoint<unknown> {
  async #read<T>(origin: string, path: string, args: unknown = null): Promise<T> {
    const base = new URL(origin);
    if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port)
      throw new Error("expected loopback fixture");
    const response = await fetch(new URL("/inbox/" + path, base), {
      method: "POST",
      body: JSON.stringify(args),
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error("fake inbox unavailable");
    return response.json();
  }

  journalHead(origin: string): Promise<JournalWake> {
    return this.#read(origin, "head");
  }

  mode(origin: string): Promise<AccountMode> {
    return this.#read(origin, "mode");
  }

  changes(
    origin: string,
    input: { after: number; roomId?: string; limit?: number },
  ): Promise<JournalPage> {
    return this.#read(origin, "changes", input);
  }

  rooms(origin: string, ids: string[]): Promise<RoomInfo[]> {
    return this.#read(origin, "rooms", ids);
  }

  senderNames(origin: string): Promise<Record<string, string>> {
    return this.#read(origin, "names");
  }

  deliverySnapshot(
    origin: string,
    input: { roomId: string; eventId: string; revision: number },
  ): Promise<FeedDeliverySnapshot> {
    return this.#read(origin, "snapshot", input);
  }

  callInbox<N extends InboxTool>(origin: string): Promise<ToolResult<ToolOutput[N]>> {
    return this.#read(origin, "refresh");
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
