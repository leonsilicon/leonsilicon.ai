// oxlint-disable-next-line flatcap/no-undeclared-dependencies -- Built into the workerd runtime.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import {
  isDeadline,
  isJsonObject,
  importLegacyState,
  LegacyMigrationHold,
  type JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { readCard, slackChannel, slackTs, validKey } from "#cards";
import {
  ApprovalState,
  type Action,
  type ApprovalResolution,
  type CardRecord,
  type Finish,
} from "#state";

/** Private SQLite binding. Application code passes a named stub as the approval state port. */
export class GrokApprovalStateObject extends DurableObject<unknown> {
  readonly #state: ApprovalState;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.#state = new ApprovalState({
      exec: (sql, ...values) => ctx.storage.sql.exec(sql, ...values),
      transaction: (callback) => ctx.storage.transactionSync(callback),
    });
  }

  claimSweep(id: string, now: number) {
    return this.#state.claimSweep(id, now);
  }
  releaseSweep(id: string) {
    this.#state.releaseSweep(id);
  }
  snapshot(now: number) {
    return this.#state.snapshot(now);
  }
  getDm() {
    return this.#state.getDm();
  }
  setDm(channel: string) {
    this.#state.setDm(channel);
  }
  replace(row: CardRecord) {
    return this.#state.replace(row);
  }
  reserve(id: string, key: string, action: Action, now: number) {
    return this.#state.reserve(id, key, action, now);
  }
  finish(id: string, result: Finish, now: number) {
    this.#state.finish(id, result, now);
  }
  readyAnswers(now: number) {
    return this.#state.readyAnswers(now);
  }
  beginAnswer(id: string, now: number) {
    return this.#state.beginAnswer(id, now);
  }
  retryAnswer(id: string, now: number, at: number, provenNotAttempted?: boolean) {
    this.#state.retryAnswer(id, now, at, provenNotAttempted);
  }
  mayAct(id: string, now: number) {
    return this.#state.mayAct(id, now);
  }
  status(now?: number) {
    return this.#state.status(now);
  }
  inspectEffects() {
    return this.#state.inspectEffects();
  }
  resolveEffect(input: ApprovalResolution, now: number) {
    if (input.kind === "post" && input.ts !== null && !slackTs(input.ts)) return false;
    return this.#state.resolveEffect(input, now);
  }

  importLegacy(dataset: string, input: JsonValue, validateOnly = false) {
    return importLegacyState(() => {
      const rows = this.#readLegacy(input);
      if (validateOnly) this.#state.checkLegacy(dataset, rows);
      else this.#state.importLegacy(dataset, rows);
    });
  }

  #readLegacy(input: JsonValue) {
    if (!isJsonObject(input) || !isJsonObject(input.cards))
      throw new LegacyMigrationHold("Invalid legacy approvals");
    return Object.entries(input.cards).map(([key, value]): CardRecord => {
      if (!validKey(key) || !isJsonObject(value))
        throw new LegacyMigrationHold("Invalid legacy approval");
      const { state, channel, ts, digest, at, doneAt, expiresAt } = value;
      const card = readCard(value.card);
      const closed = state === "done" && isDeadline(doneAt) && doneAt > 0;
      if (
        (!closed && (state !== "pending" || !card || card.key !== key)) ||
        !slackChannel(channel) ||
        !slackTs(ts) ||
        typeof digest !== "string" ||
        digest.length > 128 ||
        !isDeadline(at)
      )
        throw new LegacyMigrationHold("Legacy approval needs receipt reconciliation");
      return {
        key,
        revision: 0,
        card: card ?? null,
        digest,
        channel,
        ts,
        startedAt: at,
        dueAt: at,
        phase: closed ? "closed" : "posted",
        closedAt: closed ? doneAt : undefined,
        expiresAt: isDeadline(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
        dirty: !closed,
      };
    });
  }

  exportLegacy() {
    return { cards: this.#state.exportLegacy() };
  }
  abortLegacy(dataset: string) {
    this.#state.abortLegacy(dataset);
  }
}
