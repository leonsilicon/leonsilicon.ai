import type {
  JournalWake,
  JsonObject,
  SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { BeeperAccount, type AccountStorage } from "@-/ai.leonsilicon.services.beeper-account";
import {
  openCryptoDevice,
  type CryptoContext,
} from "@-/ai.leonsilicon.services.beeper-crypto-device";
import {
  createBridgeDevice,
  type BridgeDevice,
} from "@-/ai.leonsilicon.services.beeper-crypto-device/_testing";
import { createMatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";
import { bridge, owner, text, version } from "./values.ts";

type Context = CryptoContext & { storage: AccountStorage; abort?: (reason?: string) => void };
interface Env {
  ACCOUNT: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  WAKES: { send(wake: JournalWake): Promise<void> };
  MATRIX_ORIGIN: string;
  ACCOUNT_PROFILE?: string;
}

export class AccountFixture {
  readonly #account: BeeperAccount;
  readonly #ctx: Context;
  readonly #env: Env;
  readonly #instance = crypto.randomUUID();
  #bridge: BridgeDevice | undefined;

  constructor(ctx: Context, env: Env) {
    this.#ctx = ctx;
    this.#env = env;
    this.#account = new BeeperAccount(ctx.storage, {
      enqueue: (wake) => env.WAKES.send(wake),
      cadence: env.ACCOUNT_PROFILE ? { ordinaryMs: 300_000 } : undefined,
      loadDevice: async (identity) => ({
        ...identity,
        client: this.#client(owner),
        crypto: await openCryptoDevice(ctx, identity),
      }),
    });
  }

  #client(who: typeof owner) {
    const origin = new URL(this.#env.MATRIX_ORIGIN);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
      throw new Error("Loopback Matrix fixture required");
    return createMatrixClient(
      { ...who, homeserver: origin.origin },
      {
        requestTimeoutMs: 24_000,
        fetch(input, init) {
          const request = new Request(input, init);
          if (new URL(request.url).origin !== origin.origin)
            throw new Error("Unexpected fixture request origin");
          return fetch(request);
        },
      },
    );
  }

  alarm(): Promise<void> {
    return this.#account.alarm();
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return Response.json(await this.#route(request));
    } catch (error) {
      return new Response(error instanceof Error ? error.message : "fixture error", {
        status: 500,
      });
    }
  }

  async #route(request: Request): Promise<unknown> {
    const path = new URL(request.url).pathname;
    const account = this.#account;
    switch (path) {
      case "/start":
        await account.recordDevice(owner, Date.now());
        return account.setMode("live", 0);
      case "/status":
        return {
          coverage: account.coverage(),
          directory: account.directoryStatus(),
          head: await account.journalHead(),
          instance: this.#instance,
        };
      case "/evict":
        this.#ctx.abort?.("evict");
        return true;
      case "/wake":
        await account.wakeForPush({ roomId: "!hint:test", eventId: "$hint" });
        return true;
      case "/tick":
        await account.requestSync({ reason: "tool" });
        return true;
      case "/directory":
        await account.requestDirectoryRefresh();
        return true;
      case "/page":
        return account.directoryPage(await json(request));
      case "/changes":
        return account.changes(await json(request));
      case "/counts":
        return [
          ...this.#ctx.storage.sql.exec<{ rooms: number; keys: number; remaining: number }>(
            "SELECT (SELECT COUNT(*) FROM rooms) AS rooms, (SELECT COUNT(*) FROM room_key_age) AS keys, (SELECT COUNT(*) FROM sync_stage) AS remaining",
          ),
        ][0];
      case "/profile-keys": {
        if (!this.#env.ACCOUNT_PROFILE) throw new Error("Profile route disabled");
        const toDevice = await json<JsonObject[]>(request);
        const slice: SyncCryptoInput = {
          toDevice,
          deviceLists: { changed: [], left: [] },
          oneTimeKeyCounts: {},
        };
        await account.withCrypto(async ({ crypto }) => crypto.receive(slice));
        return true;
      }
      case "/crypto":
        return (await openCryptoDevice(this.#ctx, owner)).stats();
      case "/install": {
        const { decryptionKey, publicKey } = await json<{
          decryptionKey: string;
          publicKey: string;
        }>(request);
        return (await openCryptoDevice(this.#ctx, owner)).setBackupKey(
          decryptionKey,
          version,
          publicKey,
        );
      }
      case "/bridge/share": {
        this.#bridge ??= await createBridgeDevice(bridge);
        const { rooms, message, makeBackup, backupPublicKey, sender } = await json<{
          rooms: string[];
          message?: string;
          makeBackup?: boolean;
          backupPublicKey?: string;
          sender?: string;
        }>(request);
        const send = this.#client(bridge).request;
        await this.#bridge.flush(send);
        const result: {
          keys: JsonObject[];
          wire?: JsonObject;
          backup?: Awaited<ReturnType<BridgeDevice["backupSession"]>>;
        }[] = [];
        for (const id of rooms) {
          const { toDevice: keys } = await this.#bridge.shareRoomKey(id, owner, send);
          if (message === undefined) {
            result.push({ keys });
            continue;
          }
          const wire = await this.#bridge.encryptRoomEvent(id, text(message), { sender });
          const sessionId = (wire.content as JsonObject).session_id;
          if (typeof sessionId !== "string") throw new Error("Fixture session ID missing");
          const backup = makeBackup
            ? await this.#bridge.backupSession(id, sessionId, backupPublicKey)
            : undefined;
          result.push({ keys, wire, backup });
        }
        return result;
      }
      case "/dispositions":
        return [
          ...this.#ctx.storage.sql.exec(
            "SELECT event_id,disposition FROM event_seen ORDER BY event_id",
          ),
        ];
      case "/seed-legacy-crypto": {
        const { keys, rows } = await json<{
          keys: JsonObject[];
          rows: {
            roomId: string;
            id: string;
            sender: string;
            sessionId: string;
            disposition: "invalid" | "invalid:sender_mismatch" | "missing_key";
            pending?: boolean;
          }[];
        }>(request);
        await account.setMode("off", (await account.mode()).generation);
        await account.withCrypto(({ crypto }) =>
          crypto.receive({
            toDevice: keys,
            deviceLists: { changed: [], left: [] },
            oneTimeKeyCounts: {},
          }),
        );
        const sql = this.#ctx.storage.sql;
        const at = Date.now() - 2_000;
        for (const row of rows) {
          sql.exec(
            "INSERT INTO event_seen(room_id,event_id,ts,disposition) VALUES (?,?,?,?)",
            row.roomId,
            row.id,
            at,
            row.disposition,
          );
          if (!row.pending) continue;
          sql.exec(
            `INSERT INTO journal(seq,rev,room_id,event_id,sender,is_me,type,text,ts,received_at,pending,attempts)
            VALUES (1,1,?,?,?,0,'','',?,?,1,5)`,
            row.roomId,
            row.id,
            row.sender,
            at,
            at,
          );
          sql.exec(
            `INSERT INTO pending_key(event_id,room_id,session_id,due_at,sender,ts,attempts)
            VALUES (?,?,?,?,?,?,5)`,
            row.id,
            row.roomId,
            row.sessionId,
            at + 60_000,
            row.sender,
            at,
          );
          sql.exec("INSERT OR REPLACE INTO journal_meta VALUES ('head',1)");
          sql.exec("UPDATE journal_wake SET head=1 WHERE id=1");
        }
        sql.exec(`DELETE FROM journal_meta
          WHERE key IN ('bridge_pending_rechecked','bridge_mismatch_replay_cutoff')`);
        return true;
      }
      case "/resume-shadow":
        return account.setMode("shadow", (await account.mode()).generation);
      default:
        throw new Error("Unexpected account fixture path");
    }
  }
}
async function json<T>(request: Request): Promise<T> {
  return (await request.json()) as T;
}

export default {
  fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response(null, { status: 204 });
    return env.ACCOUNT.getByName(path.startsWith("/bridge/") ? "bridge" : "account").fetch(request);
  },
  async queue(batch: { messages: { body: JournalWake }[] }, env: Env): Promise<void> {
    const origin = new URL(env.MATRIX_ORIGIN);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
      throw new Error("Loopback fixture required");
    const response = await fetch(origin.origin + "/wakes", {
      method: "POST",
      body: JSON.stringify(batch.messages.map(({ body }) => body)),
    });
    if (!response.ok) throw new Error("Fake wake sink unavailable");
    await response.body?.cancel();
  },
};
