// oxlint-disable-next-line flatcap/no-undeclared-dependencies -- Built into the workerd runtime.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import { ApprovalState, type Action, type CardRecord, type Finish } from "#state";

/** Private SQLite binding. Application code passes a named stub as the approval state port. */
export class GrokApprovalStateObject extends DurableObject<unknown> {
  private readonly state: ApprovalState;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.state = new ApprovalState({
      exec: (sql, ...values) => ctx.storage.sql.exec(sql, ...values),
      transaction: (callback) => ctx.storage.transactionSync(callback),
    });
  }

  claimSweep(id: string, now: number) {
    return this.state.claimSweep(id, now);
  }
  releaseSweep(id: string) {
    this.state.releaseSweep(id);
  }
  snapshot(now: number) {
    return this.state.snapshot(now);
  }
  getDm() {
    return this.state.getDm();
  }
  setDm(channel: string) {
    this.state.setDm(channel);
  }
  replace(row: CardRecord) {
    return this.state.replace(row);
  }
  reserve(id: string, key: string, action: Action, now: number) {
    return this.state.reserve(id, key, action, now);
  }
  finish(id: string, result: Finish, now: number) {
    this.state.finish(id, result, now);
  }
  mayAct(id: string, now: number) {
    return this.state.mayAct(id, now);
  }
  status(now?: number) {
    return this.state.status(now);
  }
}
