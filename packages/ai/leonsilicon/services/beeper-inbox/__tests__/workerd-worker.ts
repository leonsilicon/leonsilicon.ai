import {
  type InboxTool,
  type JsonObject,
  type MatrixSession,
  type SyncCryptoInput,
  type ToolInput,
  type MetadataTarget,
  type MetadataWrite,
  type MetadataFence,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  openCryptoDevice,
  type CryptoContext,
} from "@-/ai.leonsilicon.services.beeper-crypto-device";
import { CheckedMetadataWriter } from "#metadata";
import {
  createBridgeDevice,
  type BridgeDevice,
} from "@-/ai.leonsilicon.services.beeper-crypto-device/_testing";
import {
  appendSyncCrypto,
  createMatrixClient,
  type MatrixClient,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import {
  BeeperMedia,
  createMatrixMediaTransport,
  createMediaHandler,
  type MediaBucket,
} from "@-/ai.leonsilicon.services.beeper-media";
import { BeeperInbox, createInboxMatrix } from "../+.ts";
import { fakeAccount, fakeWriter } from "./support.ts";

interface Env {
  DEVICE: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  MATRIX_ORIGIN: string;
  MEDIA: MediaBucket;
}

function client(origin: string, session: Omit<MatrixSession, "homeserver">): MatrixClient {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("invalid test origin");
  return createMatrixClient(
    { ...session, homeserver: origin },
    {
      requestTimeoutMs: 30_000,
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== origin) throw new Error("network denied by offline test transport");
        return fetch(input, init);
      },
    },
  );
}

async function syncSlice(matrix: MatrixClient): Promise<SyncCryptoInput> {
  const slice: SyncCryptoInput = {
    toDevice: [],
    deviceLists: { changed: [], left: [] },
    oneTimeKeyCounts: {},
  };
  await matrix.sync({}, (record) => appendSyncCrypto(slice, record));
  return slice;
}

export class InboxTestObject {
  private readonly ctx: CryptoContext;
  private readonly env: Env;
  private readonly peers = new Map<string, BridgeDevice>();
  private loaded?: ReturnType<InboxTestObject["open"]>;
  private tail = Promise.resolve();

  constructor(ctx: CryptoContext, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  private async open() {
    const writer = fakeWriter();
    const matrix = client(this.env.MATRIX_ORIGIN, {
      ...writer,
      accessToken: "fixture-owner-token",
    });
    const crypto = await openCryptoDevice(this.ctx, writer);
    const account = fakeAccount(writer);
    account.bridgeStatus = async ({ roomId, bridgeSender, eventId }) =>
      (await matrix.bridgeStatus(roomId, bridgeSender, eventId)).receipt;
    const media = new BeeperMedia(
      this.env.MEDIA,
      createMatrixMediaTransport(matrix, { uploadById: true }),
    );
    const handler = createMediaHandler(media, async (request) =>
      request.headers.get("authorization") === "Bearer fixture-media" ? "test-principal" : null,
    );
    const inbox = new BeeperInbox({
      database: this.ctx.storage,
      account,
      matrix: createInboxMatrix(matrix),
      crypto,
      media,
      identity: writer,
      withCrypto: (run) => {
        const queued = this.tail.then(run);
        this.tail = queued.then(
          () => undefined,
          () => undefined,
        );
        return queued;
      },
    });
    const metadata = new CheckedMetadataWriter(this.ctx.storage, matrix, account);
    return { matrix, crypto, inbox, media, handler, writer, metadata };
  }

  private async peer(path: string, request: Request) {
    const input = (await request.json()) as {
      who: Omit<MatrixSession, "homeserver">;
      event?: JsonObject;
    };
    const matrix = client(this.env.MATRIX_ORIGIN, input.who);
    let peer = this.peers.get(input.who.deviceId);
    if (!peer) {
      peer = await createBridgeDevice(input.who);
      this.peers.set(input.who.deviceId, peer);
    }
    if (path === "/peer/flush") {
      await peer.flush(matrix.request);
      return Response.json(true);
    }
    if (!input.event) throw new Error("test event missing");
    await peer.receive(await syncSlice(matrix));
    return Response.json(await peer.decrypt(input.event));
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/peer/")) return await this.peer(path, request);
      const { matrix, crypto, inbox, media, handler, writer, metadata } = await (this.loaded ??=
        this.open());
      if (path === "/metadata/read")
        return Response.json(
          await metadata.readMetadata(
            (await request.json()) as MetadataTarget & { expectedGeneration: number },
          ),
        );
      if (path === "/metadata/write")
        return Response.json(
          await metadata.publishMetadataChecked(
            (await request.json()) as MetadataWrite & MetadataFence,
          ),
        );
      if (path.startsWith("/media/")) return await handler(request);
      if (path === "/flush") {
        await crypto.flush(matrix.request);
        return Response.json(true);
      }
      if (path === "/profile") return Response.json(crypto.stats());
      if (path === "/bulk") {
        const { from, to, who } = (await request.json()) as {
          from: number;
          to: number;
          who: Omit<MatrixSession, "homeserver">;
        };
        const bulk = await createBridgeDevice(who);
        const upstream = client(this.env.MATRIX_ORIGIN, who);
        try {
          for (let start = from; start < to; start += 50) {
            const packets: JsonObject[] = [];
            for (let i = start; i < Math.min(to, start + 50); i++) {
              const { toDevice } = await bulk.shareRoomKey(
                "!bulk" + i + ":example.test",
                writer,
                upstream.request,
              );
              packets.push(...toDevice);
            }
            await crypto.receive({
              toDevice: packets,
              deviceLists: { changed: [], left: [] },
              oneTimeKeyCounts: {},
            });
          }
        } finally {
          bulk.close();
        }
        return Response.json(crypto.stats());
      }
      if (path === "/prune") {
        const kind = (await request.json()) as "uploads" | "downloads";
        return Response.json(await media.prune(kind));
      }
      if (path.startsWith("/tool/")) {
        const name = path.slice("/tool/".length) as InboxTool;
        return Response.json(
          await inbox.callInbox(name, (await request.json()) as ToolInput[InboxTool], {
            mediaCapability: "test-principal",
          }),
        );
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      return new Response(error instanceof Error ? error.stack : "test error", { status: 500 });
    }
  }
}

export default {
  fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response(null, { status: 204 });
    return env.DEVICE.getByName(path.startsWith("/peer/") ? "peers" : "account").fetch(request);
  },
};
