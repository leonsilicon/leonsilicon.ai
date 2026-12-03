import {
  CodexRelay,
  type CodexSql,
  type SqlValue,
  type CodexRelaySettings,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import type {
  CodexRouteRequest,
  SendReceipt,
  SlackThreadWake,
} from "@-/ai.leonsilicon.services.beeper-contracts";

interface Storage {
  sql: {
    exec(statement: string, ...params: SqlValue[]): { toArray(): Record<string, SqlValue>[] };
  };
  transactionSync<T>(run: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
interface Env {
  UPSTREAM: string;
  RELAY: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

export class TestCodex {
  readonly #relay: CodexRelay;
  readonly #sql: CodexSql;
  readonly #storage: Storage;

  constructor({ storage }: { storage: Storage }, env: Env) {
    this.#storage = storage;
    const sql: CodexSql = {
      exec: (statement, ...params) => storage.sql.exec(statement, ...params).toArray(),
      transaction: (run) => storage.transactionSync(run),
    };
    this.#sql = sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS test_offset (id INTEGER PRIMARY KEY, ms INTEGER NOT NULL)",
    );
    sql.exec("INSERT OR IGNORE INTO test_offset VALUES (1, 0)");
    const offset = () => Number(sql.exec("SELECT ms FROM test_offset WHERE id=1")[0]?.ms);
    const upstream = new URL(env.UPSTREAM);
    if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1" || !upstream.port)
      throw new Error("Fixture requires a loopback origin");
    const call = async <T>(path: string, input: unknown): Promise<T> => {
      const res = await fetch(new URL(path, upstream), {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) throw new Error("Fake returned a transport failure");
      return (await res.json()) as T;
    };
    const settings: CodexRelaySettings = {
      team: "TLOCAL",
      enabled: () => true,
      sql,
      clock: { now: () => Date.now() + offset() },
      alarm: {
        setAlarm: (at) => storage.setAlarm(Math.max(Date.now(), at - offset())),
        deleteAlarm: () => storage.deleteAlarm(),
      },
      slack: { thread: (thread, after) => call("/fixture/slack-thread", { thread, after }) },
      inbox: {
        policy: (roomId) => call("/fixture/policy", { roomId }),
        initialReceipt: (input) => call("/fixture/receipt", input),
        sendFollowUp: (input) => call("/fixture/send", input),
      },
    };
    this.#relay = new CodexRelay(settings);
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/state") {
      return Response.json({
        routes: this.#sql.exec("SELECT cursor, receipt IS NOT NULL AS ready, read_due FROM routes"),
        replies: this.#sql.exec(
          "SELECT ts, text IS NULL AS delivered, started, due, parked FROM replies ORDER BY ts",
        ),
        alarm: await this.#storage.getAlarm(),
      });
    }
    if (path === "/reserve")
      return Response.json(
        await this.#relay.reserveRoute((await request.json()) as CodexRouteRequest),
      );
    if (path === "/activate") {
      const { input, receipt } = (await request.json()) as {
        input: CodexRouteRequest;
        receipt: SendReceipt;
      };
      return Response.json(await this.#relay.recordInitialReceipt(input, receipt));
    }
    if (path === "/wake")
      return Response.json(
        await this.#relay.slackThreadChanged((await request.json()) as SlackThreadWake),
      );
    if (path === "/advance") {
      const delta = (await request.json()) as number;
      this.#sql.exec("UPDATE test_offset SET ms=ms+? WHERE id=1", delta);
      await this.#relay.rearm();
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }

  alarm(): Promise<void> {
    return this.#relay.alarm();
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    if (new URL(request.url).pathname === "/healthz") return new Response("ready");
    return env.RELAY.get(env.RELAY.idFromName("relay")).fetch(request);
  },
};
