// oxlint-disable-next-line flatcap/no-undeclared-dependencies -- Built into the workerd runtime.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { isRecord, settleAlarm } from "@-/ai.leonsilicon.services.beeper-contracts";
import { GrokSlackApprovals } from "#approvals";
import { now, settings } from "#fixtures";
import type { ApprovalStatePort } from "#state";
import { approvalRoster, approvalSlack } from "#wire";
import { GrokApprovalStateObject } from "#worker";

interface Env {
  FAKE_ORIGIN: string;
  TEST_START: string;
  STATE: { getByName(name: string): ApprovalStatePort & { inspect(): Promise<unknown> } };
  SWEEP: { getByName(name: string): { arm(): Promise<void>; canWrite(): Promise<boolean> } };
  APPROVALS: Pick<Approvals, "tick" | "interactivity">;
}

export class ApprovalFixtureState extends GrokApprovalStateObject {
  inspect() {
    const sql = this.ctx.storage.sql;
    return {
      approval: sql.exec("SELECT * FROM approval").toArray(),
      interaction: sql.exec("SELECT * FROM interaction").toArray(),
      meta: sql.exec("SELECT * FROM approval_meta").toArray(),
    };
  }
}

function loopback(origin: string) {
  const local = new URL(origin);
  if (local.protocol !== "http:" || local.hostname !== "127.0.0.1" || !local.port)
    throw new Error("workerd fixture requires a loopback endpoint");
  return local;
}

export class Approvals extends WorkerEntrypoint<Env> {
  private service() {
    const origin = loopback(this.env.FAKE_ORIGIN);
    const transport = (prefix: string) => ({
      origin: origin.origin,
      token: "offline",
      fetch(request: Request) {
        if (new URL(request.url).origin !== origin.origin)
          throw new Error("offline fixture origin");
        const target = new URL(prefix + new URL(request.url).pathname, origin);
        return fetch(target, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: request.signal,
          redirect: "manual",
        });
      },
    });
    const start = Number(this.env.TEST_START);
    return new GrokSlackApprovals({
      settings,
      clock: { now: () => now + Date.now() - start },
      state: this.env.STATE.getByName("approvals"),
      roster: approvalRoster(transport("/grok")),
      slack: approvalSlack(transport("/slack")),
      markers: {
        async findMarker(marker) {
          const response = await fetch(new URL("/marker", origin), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(marker),
            redirect: "manual",
            signal: AbortSignal.timeout(900),
          });
          if (!response.ok) {
            await response.body?.cancel();
            return { uncertain: true };
          }
          const data: unknown = await response.json();
          return isRecord(data) && typeof data.ts === "string"
            ? { ts: data.ts }
            : { uncertain: true };
        },
      },
      canWrite: () => this.env.SWEEP.getByName("relay").canWrite(),
      waitUntil: (work) => this.ctx.waitUntil(work),
      report: (reason, fields) => console.log({ reason, ...fields }),
    });
  }

  tick(input: { activeUntil: number }) {
    return this.service().tick(input);
  }
  interactivity(request: Request) {
    return this.service().interactivity(request);
  }
}

// This is the task 8 alarm-to-ApprovalRelay port shape, with shortened test wake intervals.
export class Sweep extends DurableObject<Env> {
  async arm() {
    await this.ctx.storage.put("live", true);
    await this.ctx.storage.setAlarm(Date.now() + 50);
  }
  async canWrite() {
    return (await this.ctx.storage.get<boolean>("live")) === true;
  }
  async alarm() {
    await settleAlarm(this.ctx.storage, { kind: "scheduled", at: Date.now() + 1_000 });
    await this.env.APPROVALS.tick({ activeUntil: 0 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/healthz":
        return new Response(null, { status: 204 });
      case "/arm":
        await env.SWEEP.getByName("relay").arm();
        return new Response(null, { status: 204 });
      case "/state":
        return Response.json(await env.STATE.getByName("approvals").inspect());
      case "/capabilities": {
        const state = env.STATE.getByName("approvals");
        const probe = state as unknown as {
          state?: unknown;
          readLegacy(input: unknown): Promise<unknown>;
        };
        const denied = await Promise.all([
          Promise.resolve()
            .then(async () => (await probe.state) == null)
            .catch(() => true),
          Promise.resolve()
            .then(async () => {
              await probe.readLegacy({});
              return false;
            })
            .catch(() => true),
        ]);
        return Response.json({ denied, waiting: (await state.status()).waiting });
      }
      case "/slack/interactivity":
        return env.APPROVALS.interactivity(request);
      default:
        return new Response(null, { status: 404 });
    }
  },
};
