import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  actionPrefix,
  cardModal,
  clip,
  escape,
  slackChannel,
  slackTs,
  submittedValues,
  validKey,
  readCard,
  viewCallback,
} from "#cards";
import type { Action, Finish, Reservation } from "#state";
import { CardSweep, freshWrite, shownDigest, type ApprovalDependencies } from "#sweep";
import { digest, signedPayload, within } from "#wire";

export interface ApprovalSettings {
  signingSecret: string;
  team: string;
  app: string;
  owner: string;
}

export interface ApprovalOptions extends ApprovalDependencies {
  settings: ApprovalSettings;
  waitUntil(work: Promise<unknown>): void;
}

type Ready = Extract<Reservation, { state: "ready" }>;
type Outcome = { result: Finish; note?: string };

const ack = () => new Response(null, { status: 200 });
const reject = (status: number) => new Response(null, { status });
const viewError = (message: string) =>
  Response.json({ response_action: "errors", errors: { f0: message } });

const validView = (id: unknown): id is string =>
  typeof id === "string" && /^V[A-Z0-9]{1,32}$/.test(id);
const validTrigger = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/.test(id);
const openAgain = "Grok Bot didn't take that. Reopen the card to try again.";
const unconfirmed = "Grok Bot hasn't confirmed that answer. Check the card before trying again.";
const partial = "Saved. The card stays open for the rest.";
const safeRefusals = new Set([
  "Type the value first.",
  "Type an answer first.",
  "Type at least one of them.",
  "Answer every question, or skip the card.",
]);

function parseObject(value: string): Record<string, unknown> | undefined {
  try {
    const decoded: unknown = JSON.parse(value);
    return isRecord(decoded) ? decoded : undefined;
  } catch {
    return;
  }
}

/** This object is invocation-scoped. Its SQLite port and relay alarm carry all durable work. */
export class GrokSlackApprovals {
  private readonly options: ApprovalOptions;
  private readonly sweep: CardSweep;

  constructor(options: ApprovalOptions) {
    this.options = options;
    this.sweep = new CardSweep(options, options.settings.owner, options.settings.app);
  }

  private get configured(): boolean {
    const { signingSecret, owner, team, app } = this.options.settings;
    return Boolean(
      signingSecret &&
      /^[UW][A-Z0-9]{1,32}$/.test(owner) &&
      /^T[A-Z0-9]{1,32}$/.test(team) &&
      /^A[A-Z0-9]{1,32}$/.test(app),
    );
  }

  async tick(input: { activeUntil: number }): Promise<{ hot: boolean }> {
    if (!this.configured) return { hot: false };
    const result = await this.sweep.tick(input);
    if (!(await freshWrite(this.options))) return result;
    const jobs = await this.options.state.readyAnswers(this.options.clock.now());
    await Promise.allSettled(
      jobs
        .slice(0, 4)
        .map(({ id, option, reserved }) =>
          this.tellAfter(this.answer(id, reserved, option, undefined, 5_000), reserved.channel),
        ),
    );
    return { hot: result.hot || jobs.length > 0 };
  }

  async interactivity(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/slack/interactivity") return reject(404);
    if (request.method !== "POST") return reject(405);
    if (!this.configured) return reject(503);
    const started = performance.now();
    try {
      return (
        (await within(2_650, (signal) => this.receive(request, started, signal))) ?? reject(503)
      );
    } catch {
      this.options.report?.("card_interaction_failed");
      return reject(503);
    }
  }

  private async receive(request: Request, started: number, signal: AbortSignal): Promise<Response> {
    const { settings, clock } = this.options;
    const verified = await signedPayload(request, settings.signingSecret, clock.now(), signal);
    if (verified.status !== 200 || !("value" in verified)) return reject(verified.status);
    const event = verified.value;
    if (
      !isRecord(event.team) ||
      event.team.id !== settings.team ||
      event.api_app_id !== settings.app ||
      !isRecord(event.user) ||
      event.user.id !== settings.owner
    )
      return reject(403);
    if (signal.aborted) return reject(503);
    if (event.type === "block_actions") return this.click(event, started, signal);
    if (event.type === "view_submission") return this.submit(event, started, signal);
    return ack();
  }

  private async click(event: Record<string, unknown>, started: number, signal: AbortSignal) {
    const { state, clock, settings } = this.options;
    if (!Array.isArray(event.actions) || event.actions.length !== 1) return ack();
    const raw: unknown = event.actions[0];
    if (
      !isRecord(raw) ||
      typeof raw.action_id !== "string" ||
      typeof raw.value !== "string" ||
      !raw.action_id.startsWith(actionPrefix) ||
      raw.value.length > 2_000
    )
      return ack();
    const name = raw.action_id.slice(actionPrefix.length);
    if (name.startsWith("link_")) return ack();
    const option = /^option_(\d{1,2})$/.exec(name);
    if (name !== "open" && !option) return ack();
    const { container, channel, message, trigger_id: trigger } = event;
    if (
      !isRecord(container) ||
      container.type !== "message" ||
      container.is_ephemeral === true ||
      !slackChannel(container.channel_id) ||
      !slackTs(container.message_ts) ||
      !isRecord(channel) ||
      channel.id !== container.channel_id ||
      (message != null && (!isRecord(message) || message.ts !== container.message_ts)) ||
      !slackTs(raw.action_ts) ||
      (name === "open" && !validTrigger(trigger))
    )
      return reject(403);
    const parsed = parseObject(raw.value);
    const key = parsed?.k ?? (!option ? raw.value : undefined);
    if (!validKey(key) || (option && !validKey(parsed?.o))) return reject(400);
    const coordinates = {
      channel: container.channel_id,
      ts: container.message_ts,
      digest: typeof parsed?.d === "string" ? parsed.d : undefined,
    };
    const action: Action = option
      ? { kind: "option", option: String(parsed?.o), slot: Number(option[1]), ...coordinates }
      : { kind: "open", ...coordinates };
    const id = await digest([
      settings.app,
      key,
      name,
      coordinates.channel,
      coordinates.ts,
      raw.action_ts,
    ]);
    if (!(await freshWrite(this.options)) || signal.aborted) return reject(503);
    const reserved = await state.reserve(id, key, action, clock.now());
    if (reserved.state === "invalid") return reject(403);
    if (reserved.state !== "ready") return ack();
    if (signal.aborted) return reject(503);
    if (action.kind === "open" && validTrigger(trigger)) {
      this.background(this.open(id, trigger, reserved, started));
    } else if (action.kind === "option") {
      const work = this.answer(id, reserved, action.option);
      this.background(this.tellAfter(work, reserved.channel));
    }
    return ack();
  }

  private async open(id: string, trigger: string, reserved: Ready, started: number): Promise<void> {
    const { state, clock, slack } = this.options;
    let view: unknown;
    try {
      if ((await state.mayAct(id, clock.now())) && (await freshWrite(this.options))) {
        const response = await within(2_550 - (performance.now() - started), (signal) =>
          slack("views.open", { trigger_id: trigger, view: cardModal(reserved.card, id) }, signal),
        );
        if (response?.ok === true && isRecord(response.view)) view = response.view.id;
      }
    } catch {
      this.options.report?.("card_modal_unconfirmed", { key: reserved.card.key });
    }
    if (validView(view)) {
      await state.finish(id, { kind: "opened", viewId: view }, clock.now());
    } else {
      await state.finish(id, { kind: "canceled" }, clock.now());
      await this.tell(reserved.channel, "Slack didn't open the form. Tap the button again.");
    }
  }

  private async submit(event: Record<string, unknown>, started: number, signal: AbortSignal) {
    const { state, clock, settings } = this.options;
    const view = event.view;
    if (!isRecord(view) || view.callback_id !== viewCallback) return ack();
    if (
      !validView(view.id) ||
      typeof view.private_metadata !== "string" ||
      view.private_metadata.length > 3_000
    )
      return reject(403);
    const metadata = parseObject(view.private_metadata);
    if (
      !validKey(metadata?.k) ||
      typeof metadata.i !== "string" ||
      !/^[0-9a-f]{64}$/.test(metadata.i)
    )
      return reject(403);
    const key = metadata.k;
    const trigger = validTrigger(event.trigger_id) ? event.trigger_id : view.id;
    const id = await digest([settings.app, "submit", view.id, trigger]);
    if (!(await freshWrite(this.options)) || signal.aborted) return reject(503);
    const reserved = await state.reserve(
      id,
      key,
      {
        kind: "submit",
        opener: metadata.i,
        viewId: view.id,
        metadata: view.private_metadata,
      },
      clock.now(),
    );
    if (reserved.state === "invalid") return reject(403);
    if (reserved.state === "busy")
      return viewError("An answer is already on its way. Check the card before trying again.");
    if (reserved.state === "stale")
      return viewError("That card is over. Grok Bot will ask again if it still needs it.");
    if (reserved.state === "repeat") return reserved.refusal ? viewError(reserved.refusal) : ack();
    if (reserved.state !== "ready") return ack();
    if (signal.aborted || performance.now() - started >= 2_300) {
      this.background(Promise.resolve(state.finish(id, { kind: "canceled" }, clock.now())));
      return viewError(openAgain);
    }

    // Extract field data only after the non-secret interaction is reserved. The request-bound
    // promise forwards it directly to the roster. No RPC to SQLite or background job takes it.
    const work = this.answer(id, reserved, "submit", submittedValues(reserved.card, view.state));
    this.background(work);
    const fast = await within(2_300 - (performance.now() - started), () => work);
    if (fast?.result.kind === "denied") return viewError(fast.result.refusal);
    if (fast?.result.kind === "canceled") return viewError(openAgain);
    this.background(this.tellAfter(work, reserved.channel));
    return ack();
  }

  private async answer(
    id: string,
    reserved: Ready,
    option: string,
    values?: Record<string, string>,
    budgetMs = 25_000,
  ): Promise<Outcome> {
    const { clock, state, roster, report } = this.options;
    const key = reserved.card.key;
    let outcome: Outcome;
    const startedAt = performance.now();
    const options = this.options;
    const cancel = { result: { kind: "canceled" }, note: openAgain } as const;
    const retry = async (provenNotAttempted = false): Promise<Outcome> => {
      const now = clock.now();
      if (option === "submit") {
        await state.finish(id, cancel.result, now);
        return cancel;
      }
      await state.retryAnswer(id, now, now + 4_000, provenNotAttempted);
      return { result: { kind: "uncertain" } };
    };
    if (!(await state.mayAct(id, clock.now()))) return cancel;
    if (!(await freshWrite(options))) return retry();
    const list = await within(Math.min(1_000, budgetMs), (signal) =>
      roster.cards([key], signal, options.requireActionVersion ? key : undefined),
    ).catch(() => undefined);
    const matches =
      list?.ok === true && Array.isArray(list.cards)
        ? list.cards.map(readCard).filter((card) => card?.key === key)
        : [];
    const current = matches.length === 1 ? matches[0] : undefined;
    const expectedAction = current ? await shownDigest(current) : undefined;
    const unavailable = Array.isArray(list?.unavailable) && list.unavailable.includes(key);
    if (
      unavailable ||
      list?.ok !== true ||
      (options.requireActionVersion && list.exact !== key) ||
      (options.requireActionVersion && current?.state === "pending" && !current.actionVersion)
    )
      return retry();
    if (!expectedAction || current?.state !== "pending" || expectedAction !== reserved.digest) {
      await state.finish(id, cancel.result, clock.now());
      return cancel;
    }
    if (!(await freshWrite(options)) || performance.now() - startedAt >= budgetMs) return retry();
    if (!(await state.beginAnswer(id, clock.now()))) return { result: { kind: "uncertain" } };
    const remaining = budgetMs - (performance.now() - startedAt);
    if (remaining <= 0) return retry(true);
    try {
      const result = await within(remaining, (signal) =>
        roster.answer(
          {
            key,
            option,
            expectedAction,
            ...(current.actionVersion ? { expectedVersion: current.actionVersion } : {}),
            interactionId: id,
            ...(values && Object.keys(values).length ? { values } : {}),
          },
          signal,
        ),
      );
      const safeDetail = option !== "submit" && !reserved.formPreviouslySubmitted;
      if (result?.ok === false && result.notAttempted === true) {
        return retry(true);
      } else if (result?.ok === false) {
        const error = typeof result.error === "string" ? result.error : "";
        const refusal =
          error && (safeDetail || safeRefusals.has(error))
            ? clip("Grok Bot didn't take that: " + error, 150)
            : openAgain;
        outcome = { result: { kind: "denied", refusal }, note: refusal };
      } else if (result?.ok === true && (result.done === true || result.done === undefined)) {
        const label = reserved.card.options?.find(({ id: choice }) => choice === option)?.label;
        const reason =
          option === "submit"
            ? "Sent from Slack"
            : (safeDetail && typeof result.outcome === "string" && clip(result.outcome, 400)) ||
              (label ? label + " (from Slack)" : "Answered from Slack");
        outcome = { result: { kind: "closed", outcome: reason } };
      } else if (result?.ok === true && result.done === false && result.note === partial) {
        outcome = { result: { kind: "partial" }, note: partial };
      } else {
        outcome = { result: { kind: "uncertain" }, note: unconfirmed };
      }
    } catch {
      outcome = { result: { kind: "uncertain" }, note: unconfirmed };
    }
    values = undefined;
    if (outcome.result.kind === "uncertain") report?.("card_answer_unconfirmed", { key });
    await state.finish(id, outcome.result, clock.now());
    return outcome;
  }

  private async tellAfter(work: Promise<Outcome>, channel: string) {
    const outcome = await work;
    if (outcome.note) await this.tell(channel, outcome.note);
  }

  private async tell(channel: string, note: string): Promise<void> {
    if (!(await freshWrite(this.options))) return;
    try {
      await within(1_400, (signal) =>
        this.options.slack(
          "chat.postEphemeral",
          {
            channel,
            user: this.options.settings.owner,
            text: escape(note),
          },
          signal,
        ),
      );
    } catch {
      this.options.report?.("card_notice_unconfirmed");
    }
  }

  private background(work: Promise<unknown>): void {
    this.options.waitUntil(work.catch(() => this.options.report?.("card_background_failed")));
  }
}
