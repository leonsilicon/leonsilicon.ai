// oxlint-disable-next-line flatcap/no-undeclared-dependencies -- workerd provides this built-in module.
import { DurableObject } from "cloudflare:workers";
import type {
  DurableObjectNamespace,
  DurableObjectState,
  SqlStorage,
} from "@cloudflare/workers-types/index.ts";
import type {
  BoxRepairRequest,
  BrokerHeartbeat,
  BrokerRelease,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { boxEnrollmentHttp, boxRepairHttp } from "#http";
import { GrokBoxRepairCore } from "#repair";

interface Env {
  BOX: DurableObjectNamespace<TestBox>;
  FAKE_ROSTER: string;
}

export const release = {
  commit: "7508f60af76104d31450f3b599138d0581ea8179",
  upSha256: "a".repeat(64),
  brokerSha256: "b".repeat(64),
};
const auth = { repairToken: "test-repair", heartbeatToken: "test-heartbeat" };

export class TestBox extends DurableObject<Env> {
  readonly core: GrokBoxRepairCore;
  readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS test_clock (id INTEGER PRIMARY KEY, offset INTEGER)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS test_delivery (id TEXT PRIMARY KEY, text TEXT NOT NULL)",
    );
    const offset = () =>
      Number(this.sql.exec("SELECT offset FROM test_clock").toArray()[0]?.offset ?? 0);
    this.core = new GrokBoxRepairCore(
      {
        sql: ctx.storage.sql,
        transactionSync: (run) => ctx.storage.transactionSync(run),
        setAlarm: (at) => ctx.storage.setAlarm(at - offset()),
        deleteAlarm: () => ctx.storage.deleteAlarm(),
      },
      {
        clock: {
          now: () => Date.now() + offset(),
        },
        host: {
          sendRepair: async ({ idempotencyKey, text }) => {
            this.sql.exec(
              "INSERT OR IGNORE INTO test_delivery VALUES (?, ?)",
              idempotencyKey,
              text,
            );
            return { eventId: "$confirmed-fake" };
          },
        },
        canWrite: async () => true,
        release,
        origin: "https://box.test",
        brokerToken: "test-broker",
        heartbeatToken: auth.heartbeatToken,
        enrollmentKey: "test-enrollment-signing-key-with-32-plus-characters",
        roster: {
          async wakeSandbox() {
            const url = new URL("/grok/sandbox/ensure", env.FAKE_ROSTER);
            if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
              throw new Error("offline test only");
            const response = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
              signal: AbortSignal.timeout(6_000),
              redirect: "manual",
            });
            if (!response.ok) throw new Error("Fake roster wake failed");
            return response.json() as Promise<{ runState: string }>;
          },
        },
      },
    );
  }

  request(input: BoxRepairRequest) {
    return this.core.request(input);
  }

  status() {
    return this.core.status();
  }

  heartbeat(input: BrokerHeartbeat) {
    return this.core.heartbeat(input);
  }

  async alarm() {
    await this.core.tick();
  }

  redeem(token: string, release: BrokerRelease) {
    return this.core.redeem(token, release);
  }

  async advance(delay: number) {
    if (!Number.isSafeInteger(delay) || delay < 0 || delay > 3_600_000) throw new RangeError();
    this.sql.exec(
      `INSERT INTO test_clock VALUES (1, ?) ON CONFLICT(id)
        DO UPDATE SET offset = offset + excluded.offset`,
      delay,
    );
    await this.ctx.storage.setAlarm(Date.now());
  }

  async state() {
    return {
      next: await this.ctx.storage.getAlarm(),
      text: this.sql
        .exec("SELECT text FROM test_delivery")
        .toArray()
        .map((row) => row.text),
    };
  }

  wakeConfirmed() {
    return (
      this.sql
        .exec("SELECT json_extract(value, '$.awake') AS awake FROM box_repair WHERE id='episode'")
        .toArray()[0]?.awake === 1
    );
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response(null, { status: 204 });
    const box = env.BOX.getByName("repair");
    if (pathname === "/box/enroll") return boxEnrollmentHttp(request, box);
    if (pathname === "/test/advance" && request.method === "POST") {
      await box.advance(Number(await request.text()));
      return new Response(null, { status: 204 });
    }
    if (pathname === "/test/state") return Response.json(await box.state());
    if (pathname === "/test/wake-confirmed") return Response.json(await box.wakeConfirmed());
    return boxRepairHttp(request, box, auth);
  },
};
