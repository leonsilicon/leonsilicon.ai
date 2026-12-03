/**
 * Grok Bot's cards: what a bot shows Leon when it needs him (a question, an approval, a secret or a
 * form to fill in, a login to allow), read from the bots' transcripts and answered with the calls
 * the Grok Bot desktop app makes. slack22grokbot shows them in Slack; grokbot22zami takes the 1Password
 * requests to Zami.
 *
 * A transcript row is JSON: `{ kind: "send-message", id, message: { type, … }, timestampMs }`, with
 * the card's outcome in sibling fields (`respondedValue`, `credentialResolution`, …) or in the
 * card's own `status`. Shapes and calls are from Grok Bot 1.3.0 (2026-11-30).
 */
import { createHash } from "node:crypto";
import { grokApprovalDigest, normalizeGrokCard } from "@-/ai.leonsilicon.services.beeper-contracts";
import { GrokBotApiError, type GrokBotApi } from "#api";
import type { ApiBot } from "#roster";

/** A button that answers a card in one click. */
export interface CardOption {
  id: string;
  label: string;
  style?: "primary" | "danger";
}

/** One value Leon gives in a form: typed, or picked from `choices`. */
export interface CardField {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  multiline?: boolean;
  hint?: string;
  placeholder?: string;
  initial?: string;
  /** A pick list. The answer is the picked `value`s, joined with a newline. */
  choices?: { label: string; value: string }[];
  multiple?: boolean;
}

export interface Card {
  /** `<agent ID>/<entry ID>`. */
  key: string;
  actionVersion?: string;
  agent_id: string;
  entry_id: string;
  /** The bot's name. */
  bot: string;
  /** Grok Bot's own name for the kind of card, such as `widget` or `secret-request`. */
  type: string;
  title: string;
  lines: string[];
  /** A command or request, shown as a code block. */
  code?: string;
  options: CardOption[];
  fields: CardField[];
  /** The label of the button that opens the form for `fields`. */
  input_label?: string;
  /** Approvals that happen somewhere else, such as a payment page. */
  links: { label: string; url: string }[];
  /**
   * A 1Password access request (Grok Bot's `brokered-login`), which only 1Password can approve.
   * grokbot22zami brings these to Zami; slack22grokbot leaves them out of Slack.
   */
  onepassword?: OnePasswordRequest;
  state: "pending" | "done";
  /** How it ended, once `state` is `done`. */
  outcome?: string;
  /** Why it can't be answered here, or can only be refused. */
  unsupported?: string;
  asked_at?: number;
  expires_at?: number;
  /** The Slack thread the bot works for. */
  slack?: { channel: string; thread_ts: string };
}

/** What 1Password is asked for: the request, its link for the 1Password app, and the logins. */
export interface OnePasswordRequest {
  access_request_id: string;
  /** `onepassword://grant-brokered-access?…`: opens the request in the 1Password app. */
  app_link: string;
  logins: { website: string; reason: string }[];
}

/** A refused answer, with a message written for Leon. */
export class CardRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardRefused";
  }
}

type Json = Record<string, unknown>;

interface Call {
  method: string;
  body: Json;
  service?: string;
  /** The response field that must be true for the call to count. */
  expect?: "accepted" | "ok" | "dispatched";
  /** A call made to help the next one, whose failure doesn't matter. */
  optional?: boolean;
}

interface Step {
  calls: Call[];
  /** How the card ended, shown in Slack. */
  outcome?: string;
  /** False when the card stays open after this answer. */
  done?: boolean;
  note?: string;
}

type Act = (option: string, values: Record<string, string>) => Step;

interface Draft extends Omit<Card, "key" | "agent_id" | "entry_id" | "bot" | "slack"> {
  act?: Act;
}

interface Row extends Json {
  id?: string;
  kind?: string;
  role?: string;
  branched?: boolean;
  content?: unknown;
  timestampMs?: number;
  message?: Json & { type?: string };
}

interface ApiEntry {
  seq?: string;
  body?: string;
  blobHash?: string;
  bodyOmitted?: boolean;
}

interface ApiStatus {
  agentId?: string;
  isRunning?: boolean;
  live?: { isRunning?: boolean; hasRunningSubagents?: boolean; awaiting?: unknown };
  client?: { lastActivityAtMs?: string };
}

interface Bot extends ApiBot {
  harness?: string;
}

/** What a reader may look up. Each is fetched at most once per request. */
interface Lookups {
  vault(): Promise<Json[]>;
  onePasswordItems(): Promise<Json[]>;
  appSecrets(scope: Json): Promise<Json[] | null>;
}

interface Context {
  bot: Bot;
  now: number;
  /** A later message from Leon, or a later answered question: the app drops an open question then. */
  movedOn: boolean;
  lookups: Lookups;
}

const APP_PUBLISH = "aiserver.v1.AppPublishService";
const VAULT_CONNECTION = "grok-bot-vault";
/** A bot is read when it worked this recently, and polled fast while it did this recently. */
const ACTIVE_MS = 30 * 60_000;
const HOT_MS = 10 * 60_000;
const TAIL = 60;
const PAGE = 200;
const MAX_PAGES = 3;
/** How long an answer waits for a card to close after Grok Bot took it without saying so. */
const SETTLE_MS = 12_000;
const SETTLE_EVERY_MS = 2000;
const STILL_SAVING = /still being saved/i;
/** How long an answering call may take before the card is watched instead. */
const ANSWER_TIMEOUT_MS = 10_000;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const record = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const number = (value: unknown): number | undefined => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};
const clip = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
const compact = (values: (string | false | undefined)[]) =>
  values.filter((value): value is string => Boolean(value));

function money(cents: unknown, currency: unknown): string {
  const amount = number(cents);
  if (amount === undefined) return "";
  return `${(amount / 100).toFixed(2)} ${text(currency).toUpperCase() || "USD"}`;
}

/** `SandCredentialDecisionHarness`: 1 box, 2 temporal. */
const harness = (bot: Bot) => (bot.harness === "temporal" ? 2 : bot.harness ? 1 : 0);

const pending = (extra: Partial<Draft> & Pick<Draft, "type" | "title">): Draft => ({
  lines: [],
  options: [],
  fields: [],
  links: [],
  state: "pending",
  ...extra,
});

const over = (draft: Draft, outcome: string): Draft => ({
  ...draft,
  options: [],
  fields: [],
  links: [],
  state: "done",
  outcome,
  act: undefined,
  input_label: undefined,
});

const STATUS: Record<string, string> = {
  approved: "Approved",
  always: "Always allowed",
  allowed: "Allowed",
  denied: "Denied",
  never: "Never allowed",
  skipped: "Skipped",
  expired: "Expired",
  failed: "Failed",
  published: "Published",
  granted: "Granted",
};

/** A card whose own `status` says how it ended. */
const byStatus = (draft: Draft, status: string): Draft =>
  status === "pending" ? draft : over(draft, STATUS[status] ?? (status || "No longer waiting"));

// -- questions ------------------------------------------------------------------------------------

interface WidgetOption {
  label: string;
  value: string;
  style?: "primary" | "danger";
}

function widgetOptions(value: unknown): WidgetOption[] {
  return list(value)
    .map(record)
    .filter((option) => text(option.label) || text(option.value))
    .map((option) => ({
      label: text(option.label) || text(option.value),
      value: text(option.value) || text(option.label),
      ...(option.style === "primary" || option.style === "danger" ? { style: option.style } : {}),
    }));
}

/** The picked options of a pick list, which carries each option's index as its value. */
const picked = (answer: string | undefined, options: WidgetOption[]) =>
  (answer ?? "")
    .split("\n")
    .filter((index) => /^\d+$/.test(index))
    .map((index) => options[Number(index)])
    .filter((option, index, all) => option && all.indexOf(option) === index)
    .map((option) => oneLine(option!.value));

function widget(row: Row, context: Context): Draft | null {
  const agentId = context.bot.agentId ?? "";
  const body = record(row.message?.widget);
  const options = widgetOptions(body.options);
  const steps = list(body.steps).map(record);
  const multi = body.multiSelect === true;
  const custom = body.allowCustom === true;
  const draft = pending({
    type: "widget",
    title: text(body.prompt) || "Grok Bot has a question",
    lines: compact([text(body.helpText)]),
  });
  const target = { agentId, entryId: row.id ?? "" };
  const dismiss: Call = { method: "DismissGrokBotWidget", body: target, expect: "accepted" };
  const respond = (value: string): Call => ({
    method: "RespondGrokBotWidget",
    body: { ...target, value },
    expect: "accepted",
  });

  if (typeof row.respondedValue === "string")
    return over(draft, `Answered: ${clip(oneLine(row.respondedValue), 200)}`);
  if (row.widgetDismissed === true) return over(draft, "Dismissed");
  if (row.widgetSkipped === true || context.movedOn) return over(draft, "Skipped");

  // A checkout, and a change to the bot's own safety rules, do more in the app than send an answer.
  if (body.order !== undefined)
    return { ...draft, unsupported: "This is a purchase. Answer it in the Grok Bot app." };
  if (body.ruleChange !== undefined)
    return {
      ...draft,
      unsupported: "This changes the bot's rules. Answer it in the Grok Bot app.",
    };

  const skip: CardOption = { id: "dismiss", label: "Skip" };
  if (steps.length >= 2) {
    const stepOptions = steps.map((step) => widgetOptions(step.options));
    draft.fields = steps.flatMap((step, index) => [
      {
        key: `s${index}`,
        label: clip(text(step.prompt) || `Question ${index + 1}`, 150),
        optional: true,
        multiple: multi,
        choices: stepOptions[index]!.map((option, at) => ({
          label: option.label,
          value: String(at),
        })),
      },
      ...(step.allowCustom === true
        ? [{ key: `c${index}`, label: "Or your own answer", optional: true }]
        : []),
    ]);
    draft.input_label = "Answer";
    draft.options = [skip];
    draft.act = (option, values) => {
      if (option === "dismiss") return { calls: [dismiss], outcome: "Skipped (from Slack)" };
      const answers = steps.map((step, index) => {
        const chosen = [
          ...picked(values[`s${index}`], stepOptions[index]!),
          ...compact([oneLine(values[`c${index}`] ?? "")]),
        ];
        if (!chosen.length) throw new CardRefused("Answer every question, or skip the card.");
        return [oneLine(text(step.prompt)), ...chosen].join("\n");
      });
      return { calls: [respond(answers.join("\n\n"))] };
    };
    return draft;
  }
  if (multi) {
    draft.fields = [
      {
        key: "pick",
        label: "Pick any",
        optional: true,
        multiple: true,
        choices: options.map((option, at) => ({ label: option.label, value: String(at) })),
      },
      ...(custom ? [{ key: "custom", label: "Something else", optional: true }] : []),
    ];
    draft.input_label = "Answer";
    draft.options = [skip];
    draft.act = (option, values) => {
      const chosen = [...picked(values.pick, options), ...compact([oneLine(values.custom ?? "")])];
      // The app skips a pick list sent with nothing picked.
      if (option === "dismiss" || !chosen.length)
        return { calls: [dismiss], outcome: "Skipped (from Slack)" };
      return { calls: [respond(chosen.join("\n"))] };
    };
    return draft;
  }
  draft.options = [
    ...options.map((option, index) => ({
      id: `o${index}`,
      label: option.label,
      ...(option.style ? { style: option.style } : {}),
    })),
    skip,
  ];
  if (custom || !options.length) {
    draft.fields = [{ key: "custom", label: "Your answer", multiline: true }];
    draft.input_label = options.length ? "Type an answer" : "Answer";
  }
  draft.act = (option, values) => {
    if (option === "dismiss") return { calls: [dismiss], outcome: "Skipped (from Slack)" };
    if (option === "submit") {
      const typed = (values.custom ?? "").trim();
      if (!typed) throw new CardRefused("Type an answer first.");
      return { calls: [respond(typed)] };
    }
    const chosen = /^o\d+$/.test(option) ? options[Number(option.slice(1))] : undefined;
    if (!chosen) throw new CardRefused("That choice isn't on the card any more.");
    return { calls: [respond(chosen.value)], outcome: `Answered: ${clip(chosen.label, 200)}` };
  };
  return draft;
}

// -- secrets and forms ----------------------------------------------------------------------------

function secretRequest(row: Row, context: Context): Draft | null {
  const request = record(row.message?.secretRequest);
  const target = record(request.target);
  const kind = text(target.kind);
  const where: Record<string, string> = {
    "box-env": `Set as ${text(target.name)} in the bot's cloud computer`,
    "bot-secret": `Saved as the bot's secret ${text(target.name)}`,
    "bot-plugin-variable": `Saved as the bot's setting ${text(target.key)}`,
    "channel-credential": `Used to connect ${text(target.platform)}`,
  };
  const draft = pending({
    type: "secret-request",
    title: text(request.label) || "Grok Bot asks for a secret",
    lines: compact([text(request.description), where[kind]]),
  });
  if (row.secretProvided === true) return over(draft, "Provided");
  if (!where[kind])
    return { ...draft, unsupported: "Grok Bot's app has to take this one: answer it there." };
  draft.fields = [{ key: "value", label: clip(draft.title, 150), secret: true, multiline: true }];
  draft.input_label = "Enter it";
  draft.act = (_option, values) => {
    const value = values.value ?? "";
    if (!value.trim()) throw new CardRefused("Type the value first.");
    return {
      calls: [
        // Grok Bot pauses the cloud computer when no bot uses it, and a secret written into a paused
        // one took over a minute to save (2026-11-30). The app wakes it whenever it opens.
        ...(kind === "box-env" ? [{ method: "EnsureSandBox", body: {}, optional: true }] : []),
        {
          method: "SubmitGrokBotSecret",
          body: { agentId: context.bot.agentId ?? "", entryId: row.id ?? "", value },
          expect: "accepted",
        },
      ],
    };
  };
  return draft;
}

const FORM_ENDS: Record<string, string> = {
  submitted: "Submitted",
  dismissed: "Dismissed",
  escalated: "Handed to the Grok Bot app",
  fill_failed: "Submitted, but Grok Bot couldn't fill it in",
};

function userForm(row: Row, context: Context): Draft | null {
  const request = record(row.message?.formRequest);
  const question = row.message?.phoneCallQuestion ? record(row.message.phoneCallQuestion) : null;
  const target = { agentId: context.bot.agentId ?? "", entryId: row.id ?? "" };
  const draft = pending({
    type: "user-form",
    title: text(question?.prompt) || text(request.title) || "Grok Bot has a form for you",
    lines: compact([
      text(request.instruction),
      text(question?.askedBy) && `Asked by ${text(question?.askedBy)}`,
    ]),
  });
  const resolution = text(row.formResolution);
  if (resolution) return over(draft, FORM_ENDS[resolution] ?? resolution);
  const submit = (values: Record<string, string>): Call => ({
    method: "SubmitGrokBotUserForm",
    body: { ...target, values },
    expect: "accepted",
  });

  if (question) {
    const deadline = number(question.deadlineAtMs);
    if (question.closed === true || (deadline !== undefined && context.now >= deadline))
      return over(draft, "Expired");
    draft.expires_at = deadline;
    draft.fields = [
      {
        key: "answer",
        label: "Your answer",
        multiline: true,
        ...(text(question.placeholder) ? { placeholder: text(question.placeholder) } : {}),
        ...(text(question.prefill) ? { initial: text(question.prefill) } : {}),
      },
    ];
    draft.input_label = "Answer";
    draft.options = [{ id: "dismiss", label: "Skip" }];
    draft.act = (option, values) => {
      if (option === "dismiss")
        return {
          calls: [
            { method: "DismissGrokBotUserForm", body: { ...target, mode: 1 }, expect: "accepted" },
          ],
          outcome: "Skipped (from Slack)",
        };
      const answer = (values.answer ?? "").trim();
      if (!answer) throw new CardRefused("Type an answer first.");
      return { calls: [submit({ answer })] };
    };
    return draft;
  }

  const fields = list(request.fields)
    .map(record)
    .filter((field) => text(field.id));
  const choices = fields.map((field) =>
    list(field.options).map((option) =>
      typeof option === "string"
        ? { label: option, value: option }
        : {
            label: text(record(option).label) || text(record(option).value),
            value: text(record(option).value) || text(record(option).label),
          },
    ),
  );
  if (!fields.length)
    return {
      ...draft,
      unsupported: "This form has nothing to fill in here: open the Grok Bot app.",
    };
  draft.fields = fields.map((field, index) => {
    const type = text(field.type);
    const common = {
      key: text(field.id),
      label: clip(text(field.label) || text(field.id), 150),
      optional: field.required !== true,
    };
    if (type === "checkbox")
      return { ...common, optional: true, choices: [{ label: "Yes", value: "true" }] };
    if (type === "select" && choices[index]!.length)
      return {
        ...common,
        choices: choices[index]!.map((choice, at) => ({ label: choice.label, value: String(at) })),
      };
    return {
      ...common,
      ...(field.secret === true || type === "password" || type === "otp" ? { secret: true } : {}),
      ...(type === "textarea" ? { multiline: true } : {}),
      ...(text(field.placeholder) ? { placeholder: text(field.placeholder) } : {}),
      ...(typeof field.defaultValue === "string" && field.defaultValue && field.secret !== true
        ? { initial: field.defaultValue }
        : {}),
    };
  });
  draft.input_label = "Fill in";
  draft.act = (_option, values) => {
    const sent: Record<string, string> = {};
    fields.forEach((field, index) => {
      const id = text(field.id);
      const given = values[id] ?? "";
      const value =
        text(field.type) === "select" && choices[index]!.length
          ? ((/^\d+$/.test(given) ? choices[index]![Number(given)]?.value : undefined) ?? "")
          : given;
      if (value !== "" && given !== "") sent[id] = value;
      else if (field.required === true && text(field.type) !== "checkbox")
        throw new CardRefused(`"${text(field.label) || id}" is required.`);
    });
    return { calls: [submit(sent)] };
  };
  return draft;
}

async function appSecrets(row: Row, context: Context): Promise<Draft | null> {
  const request = record(row.message?.request);
  const scope = { bcId: text(request.bcId), projectDir: text(request.projectDir) };
  const asked = list(request.secrets)
    .map(record)
    .filter((secret) => text(secret.name));
  if (!asked.length || !scope.bcId) return null;
  // The row keeps what was asked; whether each secret is set by now is the app's own state.
  const live = await context.lookups.appSecrets(scope);
  const set = new Set(
    (live ?? asked)
      .filter(
        (secret) => /set$/i.test(text(secret.state)) && !/requested$/i.test(text(secret.state)),
      )
      .map((secret) => text(secret.name)),
  );
  const missing = asked.map((secret) => text(secret.name)).filter((name) => !set.has(name));
  const draft = pending({
    type: "app-secrets-request",
    title: "Grok Bot's app needs secrets",
    lines: [asked.map((secret) => text(secret.name)).join(", ")],
  });
  if (!missing.length) return over(draft, "Provided");
  if (live === null) return over(draft, "No longer waiting");
  draft.fields = missing.map((name) => ({ key: name, label: name, secret: true, optional: true }));
  draft.input_label = "Enter them";
  draft.options = [{ id: "decline", label: "Decline" }];
  draft.act = (option, values) => {
    if (option === "decline")
      return {
        calls: [
          { method: "DeclineAppSecrets", service: APP_PUBLISH, body: { scope, declined: missing } },
        ],
        outcome: "Declined (from Slack)",
      };
    const given = missing.filter((name) => (values[name] ?? "").trim());
    if (!given.length) throw new CardRefused("Type at least one of them.");
    return {
      calls: given.map((name) => ({
        method: "CreateAppSecret",
        service: APP_PUBLISH,
        body: { scope, name, value: values[name] },
      })),
      // The card stays open for the ones left out.
      done: given.length === missing.length,
      note:
        given.length === missing.length ? undefined : "Saved. The card stays open for the rest.",
    };
  };
  return draft;
}

// -- logins ---------------------------------------------------------------------------------------

const CREDENTIAL_ENDS: Record<string, string> = {
  approved: "Approved",
  denied: "Denied",
  failed: "Failed",
  filling: "Approved: Grok Bot is signing in",
};

async function credentialRequest(row: Row, context: Context): Promise<Draft | null> {
  const request = record(row.message?.credentialRequest);
  const agentId = context.bot.agentId ?? "";
  const entryId = row.id ?? "";
  const resolution = text(row.credentialResolution);
  const ended = resolution && resolution !== "retryable" ? CREDENTIAL_ENDS[resolution] : "";

  if (request.kind === "brokered-login") {
    const entries = list(request.entries).map(record);
    const expires = number(request.expiresAtMs);
    const accessRequestId = text(request.accessRequestId);
    const draft = pending({
      type: "credential-request",
      title: text(request.goal) || "Grok Bot asks for a login from 1Password",
      lines: [
        "It asks 1Password for:",
        ...entries.map((entry) =>
          compact([`• ${text(entry.website) || "a login"}`, text(entry.reason)]).join(": "),
        ),
      ],
      ...(expires ? { expires_at: expires } : {}),
    });
    // A request nobody answered in time ends as "failed" too.
    const lapsed = expires !== undefined && context.now >= expires;
    if (resolution && resolution !== "retryable")
      return over(draft, resolution === "failed" && lapsed ? "Expired" : ended || resolution);
    if (lapsed) return over(draft, "Expired");
    const appLink = text(request.appLink);
    draft.onepassword = {
      access_request_id: accessRequestId,
      app_link: appLink.startsWith("onepassword://") ? appLink : "",
      logins: entries.map((entry) => ({
        website: text(entry.website),
        reason: text(entry.reason),
      })),
    };
    draft.unsupported = "Only 1Password can approve it.";
    // 1Password tells Grok Bot nothing by itself: the app asks Grok Bot to check the request again
    // when its window comes back. grokbot22zami does the same when Zami does.
    if (accessRequestId)
      draft.act = (option) => {
        if (option !== "recheck") throw new CardRefused("Only 1Password can approve it.");
        return {
          calls: [
            {
              method: "NudgeOnePasswordAccessRequest",
              body: { accessRequestId, agentId, entryId },
            },
          ],
          done: false,
        };
      };
    return draft;
  }

  if (request.kind !== "browser-login" || request.autoFill === true) return null;
  const credentialId = text(request.credentialId);
  const connectionId = text(request.connectionId);
  const revision = text(request.catalogRevision);
  const site = text(request.targetSite);
  const addSite = request.addSite ? record(request.addSite) : null;
  const fromVault = connectionId === VAULT_CONNECTION;
  const draft = pending({
    type: "credential-request",
    title: `Grok Bot wants to sign in to ${site || "a site"}`,
    lines: compact([text(request.purpose)]),
  });
  if (resolution && resolution !== "retryable") return over(draft, ended || resolution);

  // The card names a saved login by ID; the app shows it by title, and only lets a known one through.
  const item = fromVault
    ? (await context.lookups.vault()).find(
        (saved) => text(saved.id) === credentialId && text(saved.updatedAtMs) === revision,
      )
    : (await context.lookups.onePasswordItems()).find(
        (saved) =>
          text(saved.credentialId) === credentialId &&
          text(saved.connectionId) === connectionId &&
          text(saved.catalogRevision) === revision,
      );
  const decision = { entryId, agentId, harness: harness(context.bot) };
  const deny: Step = {
    calls: [{ method: "DenyOnePasswordCredentialRequest", body: decision, expect: "ok" }],
    outcome: "Denied (from Slack)",
  };
  if (!item) {
    draft.lines.push(
      `It names a saved login that ${fromVault ? "Vault" : "1Password"} no longer lists.`,
    );
    draft.unsupported = "It can only be denied here.";
    draft.options = [{ id: "deny", label: "Deny", style: "danger" }];
    draft.act = () => deny;
    return draft;
  }
  draft.lines.push(
    compact([
      `With the login "${text(item.title)}"`,
      text(item.username) && `(${text(item.username)})`,
      `from ${fromVault ? "Vault" : `1Password${text(item.vaultName) ? ` (${text(item.vaultName)})` : ""}`}`,
    ]).join(" "),
  );
  if (addSite)
    draft.lines.push(
      `That login is saved for ${list(addSite.savedDomains).map(text).join(", ") || "another site"}, not ${text(addSite.registrableDomain)}. Allowing it adds ${text(addSite.registrableDomain)} to it.`,
    );
  draft.options = [
    { id: "approve", label: "Allow", style: "primary" },
    { id: "deny", label: "Deny", style: "danger" },
  ];
  draft.act = (option) => {
    if (option !== "approve") return deny;
    return {
      calls: [
        {
          method: "ApproveOnePasswordCredentialRequest",
          body: {
            ...decision,
            credentialId,
            connectionId,
            catalogRevision: revision,
            targetSite: site,
            ...(addSite ? { confirmedAddSite: text(addSite.registrableDomain) } : {}),
          },
          expect: "ok",
        },
      ],
      outcome: "Allowed (from Slack)",
    };
  };
  return draft;
}

// -- approvals ------------------------------------------------------------------------------------

function autoReview(row: Row, context: Context): Draft | null {
  const approval = record(row.message?.approval);
  const requestId = text(approval.requestId);
  const subagent = record(approval.subagent);
  const meeting = row.message?.type === "meeting-join-consent";
  const draft = pending({
    type: text(row.message?.type),
    title:
      text(approval.cardDescription) ||
      text(approval.summary) ||
      (meeting ? "Let the bot join a meeting?" : "Grok Bot asks for approval"),
    lines: compact([
      text(approval.cardDescription) && text(approval.summary),
      text(approval.reason),
      text(subagent.title) && `Asked by its helper: ${text(subagent.title)}`,
    ]),
    ...(text(approval.command) ? { code: text(approval.command) } : {}),
  });
  const status = text(approval.status);
  if (status !== "pending") return byStatus(draft, status);
  const resolve = (resolution: number): Call => ({
    method: "ResolveGrokBotAutoReviewApproval",
    body: {
      agentId: context.bot.agentId ?? "",
      requestId,
      resolution,
      approvalPlatform: "desktop",
    },
    expect: "dispatched",
  });
  // A connector asking for input sends a form with its approval, which only the app can fill in.
  const form = text(record(approval.summaryCopy).kind) === "mcp_elicitation";
  draft.options = [
    ...(form ? [] : [{ id: "approve", label: "Approve", style: "primary" as const }]),
    { id: "deny", label: "Deny", style: "danger" },
  ];
  if (form)
    draft.unsupported = "It comes with a form: approve it in the Grok Bot app, or deny it here.";
  draft.act = (option) =>
    option === "approve" && !form
      ? { calls: [resolve(1)], outcome: "Approved (from Slack)" }
      : { calls: [resolve(2)], outcome: "Denied (from Slack)" };
  return draft;
}

function connectorGrant(row: Row, context: Context): Draft | null {
  const ask = record(row.message?.ask);
  const draft = pending({
    type: "connector-grant",
    title: `Let the bot use ${text(ask.serverName) || "a connector"}?`,
  });
  const status = text(ask.status);
  if (status !== "pending" || ask.interrupted === true)
    return byStatus(draft, status === "pending" ? "skipped" : status);
  const resolve = (resolution: number): Call => ({
    method: "ResolveGrokBotConnectorGrant",
    body: {
      agentId: context.bot.agentId ?? "",
      requestId: text(ask.requestId),
      resolution,
      entryId: row.id ?? "",
    },
    expect: "dispatched",
  });
  draft.options = [
    { id: "allow", label: "Allow once", style: "primary" },
    { id: "always", label: "Always for this bot" },
    { id: "skip", label: "Skip" },
  ];
  draft.act = (option) =>
    option === "allow"
      ? { calls: [resolve(1)], outcome: "Allowed once (from Slack)" }
      : option === "always"
        ? { calls: [resolve(3)], outcome: "Always allowed for this bot (from Slack)" }
        : { calls: [resolve(2)], outcome: "Skipped (from Slack)" };
  return draft;
}

function localToolPermission(row: Row, context: Context): Draft | null {
  const ask = record(row.message?.ask);
  const draft = pending({
    type: "local-tool-permission",
    title: `Permission on ${text(ask.machineLabel) || "your computer"}: ${text(ask.target) || text(ask.action) || "an action"}`,
    lines: compact([text(ask.description)]),
    unsupported: "Allowing it needs the Grok Bot app on that computer. It can be denied here.",
  });
  const status = text(ask.status);
  if (status !== "pending") return byStatus(draft, status);
  draft.options = [{ id: "deny", label: "Deny", style: "danger" }];
  draft.act = () => ({
    calls: [
      {
        method: "ResolveGrokBotLocalToolPermission",
        body: {
          agentId: context.bot.agentId ?? "",
          entryId: row.id ?? "",
          requestId: text(ask.requestId),
          resolution: 2,
        },
        expect: "dispatched",
      },
    ],
    outcome: "Denied (from Slack)",
  });
  return draft;
}

function virtualCard(row: Row, context: Context): Draft | null {
  const approval = record(row.message?.approval);
  const amount = money(approval.amountCents, approval.currency);
  const draft = pending({
    type: "virtual-card-approval",
    title: `Pay ${text(approval.merchantName) || "a merchant"}${amount ? ` ${amount}` : ""}?`,
    lines: compact([text(approval.title), text(approval.context)]),
    unsupported:
      "Approving a payment takes your passkey in the Grok Bot app. It can be denied here.",
  });
  const status = text(approval.status);
  if (status !== "pending") return byStatus(draft, status);
  draft.options = [{ id: "deny", label: "Deny", style: "danger" }];
  draft.act = () => ({
    calls: [
      {
        method: "ResolveGrokBotVirtualCardApproval",
        body: {
          agentId: context.bot.agentId ?? "",
          entryId: row.id ?? "",
          requestId: text(approval.requestId),
          resolution: 2,
        },
      },
    ],
    outcome: "Denied (from Slack)",
  });
  return draft;
}

function walletApproval(row: Row, context: Context): Draft | null {
  const approval = record(row.message?.approval);
  const amount = money(approval.amountCents, approval.currency);
  const expires = number(approval.expiresAtMs);
  const draft = pending({
    type: "wallet-approval",
    title: `Pay ${text(approval.merchantName) || "a merchant"}${amount ? ` ${amount}` : ""}?`,
    ...(expires ? { expires_at: expires } : {}),
  });
  const status = text(approval.status);
  if (status !== "pending") return byStatus(draft, status);
  if (expires !== undefined && context.now >= expires) return over(draft, "Expired");
  const url = text(approval.approvalUrl);
  if (url.startsWith("https://")) draft.links = [{ label: "Open the approval", url }];
  else draft.unsupported = "Approve it in the Grok Bot app.";
  return draft;
}

/** Cards the app answers somewhere this service can't reach: Leon is told the bot is waiting. */
function appOnly(type: string, title: string, statusOf: (message: Json) => string, note: string) {
  return (row: Row): Draft | null =>
    byStatus(pending({ type, title, unsupported: note }), statusOf(row.message ?? {}));
}

type Reader = (row: Row, context: Context) => Draft | null | Promise<Draft | null>;

const READERS: Record<string, Reader> = {
  widget,
  "secret-request": secretRequest,
  "user-form": userForm,
  "app-secrets-request": appSecrets,
  "credential-request": credentialRequest,
  "auto-review-approval": autoReview,
  "meeting-join-consent": autoReview,
  "connector-grant": connectorGrant,
  "local-tool-permission": localToolPermission,
  "virtual-card-approval": virtualCard,
  "wallet-approval": walletApproval,
  "x-money-challenge": appOnly(
    "x-money-challenge",
    "A payment is waiting in X Money",
    (message) => text(record(message.challenge).status),
    "Approve it in the X Money app.",
  ),
  "cookie-origin-approval": appOnly(
    "cookie-origin-approval",
    "The bot wants to use your existing logins",
    (message) => text(record(message.approval).status),
    "Answer it in the Grok Bot app.",
  ),
  "publish-approval": appOnly(
    "publish-approval",
    "The bot wants to publish an app",
    (message) => text(record(message.approval).status),
    "Publish it from the Grok Bot app.",
  ),
};

// -- reading --------------------------------------------------------------------------------------

/** The Slack thread a task bot is named for (`Task slack:<channel>/<thread_ts>`). */
const TASK_BOT = /^Task slack:([CG][A-Z0-9]{6,})\/(\d{9,11}\.\d{6})$/;
/** The thread a handoff names, in the message that asked the bot for the work. */
const HANDOFF = /slack:([CG][A-Z0-9]{6,})\/(\d{9,11}\.\d{6})/g;

function decode(body: string): Row | null {
  try {
    const bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
    const row = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return row && typeof row === "object" ? (row as Row) : null;
  } catch {
    return null;
  }
}

export interface CardsOptions {
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** Waits between looks at a card that Grok Bot may still be closing (the tests don't wait). */
  sleep?: (ms: number) => Promise<void>;
  /** How long an answering call may take before the card is watched instead (default 10 s). */
  answerTimeoutMs?: number;
}

export interface CardList {
  cards: Card[];
  /** Tracked cards whose bot no longer exists. */
  gone: string[];
  /** A bot is working or a card is waiting: worth asking again in a few seconds. */
  hot: boolean;
  exact?: string;
  unavailable?: string[];
}

export interface AnswerArgs {
  key: string;
  option: string;
  values?: Record<string, string>;
  expectedAction?: string;
  expectedVersion?: string;
  interactionId?: string;
  scoped?: boolean;
  legacyPresentation?: boolean;
}

export interface Answered {
  ok: true;
  /** False when the card stays open after this answer. */
  done: boolean;
  outcome?: string;
  note?: string;
}

/** Include the resolver's native calls using synthetic input and every advertised option mapping. */
function actionVersion(draft: Draft, agentId: string, entryId: string, thread: Card["slack"]) {
  if (draft.state !== "pending" || !draft.act || draft.onepassword) return undefined;
  const { act, fields: _fields, ...presentation } = draft;
  const fields = draft.fields;
  const values = Object.fromEntries(
    fields.map((field) => [field.key, field.choices?.[0]?.value ?? "fixture-field-" + field.key]),
  );
  const options = draft.options.map(({ id }) => id);
  if (fields.length && !options.includes("submit")) options.push("submit");
  if (options.length + fields.reduce((n, field) => n + (field.choices?.length ?? 0), 0) > 512)
    return undefined;
  const sample = (option: string, form: Record<string, string>) => {
    try {
      return act(option, form).calls;
    } catch (error) {
      if (!(error instanceof CardRefused)) throw error;
      return null;
    }
  };
  const actions = options.map((option) => [option, sample(option, values)]);
  const mappings = fields.flatMap((field) =>
    (field.choices ?? []).map((choice) => [
      field.key,
      choice.value,
      sample("submit", { ...values, [field.key]: choice.value }),
    ]),
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        agentId,
        entryId,
        thread,
        presentation,
        fields.map(({ initial: _initial, ...field }) => field),
        actions,
        mappings,
      ]),
    )
    .digest("hex");
}

export class CardReadUnavailable extends Error {
  constructor() {
    super("The exact Grok card read is unavailable");
  }
}

/** Leon's bots' cards: lists the ones waiting for him, and answers one. */
export class Cards {
  private readonly api: GrokBotApi;
  private readonly now: () => number;
  private readonly log: (event: string, fields: Record<string, unknown>) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly answerTimeoutMs: number;

  constructor(api: GrokBotApi, options: CardsOptions = {}) {
    this.api = api;
    this.now = options.now ?? Date.now;
    this.log =
      options.log ?? ((event, fields) => console.log(JSON.stringify({ event, ...fields })));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  }

  /**
   * The cards waiting for Leon, plus the current state of each card in `track` (the ones Hermes has
   * on screen). Reads the transcript of every bot that worked lately or has a tracked card.
   */
  async list(track: string[] = [], scoped = false, exact?: string): Promise<CardList> {
    if (scoped && exact) {
      const [agentId, entryId] = split(exact);
      const bot = (await this.bots(true)).find((candidate) => candidate.agentId === agentId);
      if (!bot || !entryId) return { cards: [], gone: [exact], hot: false, exact };
      try {
        const read = await this.read(
          bot,
          new Set([entryId]),
          this.now(),
          this.lookups(),
          false,
          true,
        );
        const card = read.find(({ card }) => card.key === exact)?.card;
        return card
          ? { cards: [card], gone: [], hot: card.state === "pending", exact }
          : { cards: [], gone: [exact], hot: false, exact };
      } catch {
        return { cards: [], gone: [], unavailable: [exact], hot: false, exact };
      }
    }
    const now = this.now();
    const bots = await this.bots(scoped);
    const tracked = new Map<string, Set<string>>();
    for (const key of track) {
      const [agentId, entryId] = split(key);
      if (!agentId || !entryId) continue;
      if (!tracked.has(agentId)) tracked.set(agentId, new Set());
      tracked.get(agentId)!.add(entryId);
    }
    const known = new Set(bots.map((bot) => bot.agentId));
    const gone = track.filter((key) => !known.has(split(key)[0]));
    const statuses = bots.length
      ? ((
          await this.api.call<{ statuses?: ApiStatus[] }>("ListGrokBotAgentStatuses", {
            agentIds: bots.map((bot) => bot.agentId),
          })
        ).statuses ?? [])
      : [];
    const status = new Map(statuses.map((entry) => [entry.agentId, entry]));
    const working = (bot: Bot) => {
      const entry = status.get(bot.agentId);
      return Boolean(
        entry?.isRunning ||
        entry?.live?.isRunning ||
        entry?.live?.hasRunningSubagents ||
        entry?.live?.awaiting,
      );
    };
    const idle = (bot: Bot) =>
      now - (number(status.get(bot.agentId)?.client?.lastActivityAtMs) ?? 0);
    const lookups = this.lookups();
    const read = bots.filter(
      (bot) => working(bot) || idle(bot) < ACTIVE_MS || tracked.has(bot.agentId ?? ""),
    );
    const unavailable: string[] = [];
    const found = await Promise.all(
      read.map(async (bot) => {
        try {
          return await this.read(
            bot,
            tracked.get(bot.agentId ?? "") ?? new Set(),
            now,
            lookups,
            false,
            scoped,
          );
        } catch (error) {
          if (!scoped) throw error;
          unavailable.push(...track.filter((key) => split(key)[0] === bot.agentId));
          return [];
        }
      }),
    );
    const cards: Card[] = [];
    for (const [index, drafts] of found.entries()) {
      const bot = read[index]!;
      const wanted = tracked.get(bot.agentId ?? "");
      for (const { card } of drafts) {
        if (card.state !== "pending" && !wanted?.has(card.entry_id)) continue;
        cards.push(card);
      }
    }
    // One line per poll that found something: how many cards wait, and how many Hermes has shown.
    if (cards.length)
      this.log("cards", {
        waiting: cards.filter((card) => card.state === "pending").length,
        shown: track.length,
      });
    return {
      cards,
      gone,
      ...(unavailable.length ? { unavailable } : {}),
      hot:
        cards.some((card) => card.state === "pending") ||
        bots.some((bot) => working(bot) || idle(bot) < HOT_MS),
    };
  }

  /** Answers one card the way the app would: `option` is a button's ID, or `submit` with `values`. */
  async answer({
    key,
    option,
    values = {},
    expectedAction,
    expectedVersion,
    interactionId,
    scoped,
    legacyPresentation,
  }: AnswerArgs): Promise<Answered> {
    const [agentId, entryId] = split(key);
    let drafts;
    let bot;
    try {
      bot = (await this.bots(scoped)).find((candidate) => candidate.agentId === agentId);
      if (!bot || !entryId) throw new CardRefused("That bot is gone, and its card with it.");
      drafts = await this.read(bot, new Set([entryId]), this.now(), this.lookups(), true, scoped);
    } catch (error) {
      if (
        scoped &&
        !(error instanceof CardRefused) &&
        !(error instanceof GrokBotApiError && error.signedOut)
      )
        throw new CardReadUnavailable();
      throw error;
    }
    const found = drafts.find(({ card }) => card.entry_id === entryId);
    if (!found) throw new CardRefused("That card is no longer in the bot's recent history.");
    if (found.card.state !== "pending")
      throw new CardRefused(`That card is over (${found.card.outcome ?? "no longer waiting"}).`);
    if (!found.act)
      throw new CardRefused(found.card.unsupported ?? "That card can't be answered here.");
    const step = found.act(option, values);
    const taken = { agent_id: agentId, entry_id: entryId, type: found.card.type, option };
    if (expectedAction !== undefined || interactionId !== undefined) {
      const normalized = normalizeGrokCard(
        legacyPresentation ? { ...found.card, actionVersion: undefined } : found.card,
      );
      if (
        !expectedAction ||
        !interactionId ||
        !normalized ||
        (scoped && (!expectedVersion || normalized.actionVersion !== expectedVersion)) ||
        (await grokApprovalDigest(normalized)) !== expectedAction
      )
        throw new CardRefused("The pending card changed. Refresh the Slack approval.");
    }
    for (const call of step.calls) {
      let response: Json;
      try {
        response = await this.api.call<Json>(
          call.method,
          call.body,
          call.service,
          this.answerTimeoutMs,
        );
      } catch (error) {
        if (call.optional) continue;
        // Grok Bot can take an answer and still drop the connection: a secret for a paused cloud
        // computer came back as HTTP 502 and was saved a minute later (2026-11-30). So look at the
        // card before calling it a failure.
        if (!(error instanceof GrokBotApiError) || error.status < 500) throw error;
        this.log("card_unconfirmed", { ...taken, status: error.status });
        return this.settle(bot, entryId, step);
      }
      const refusal = record(response.refusal);
      const refused = list(response.refused).map(record)[0];
      if (STILL_SAVING.test(text(refusal.message))) return this.settle(bot, entryId, step);
      if (text(refusal.message) || text(refusal.failureCode))
        throw new CardRefused(text(refusal.message) || text(refusal.failureCode));
      if (refused)
        throw new CardRefused(text(refused.message) || text(refused.reason) || "Refused.");
      if (call.expect && response[call.expect] !== true)
        throw new CardRefused(
          text(response.detail) || "Grok Bot didn't accept it. The card may have expired.",
        );
    }
    // Never the values: an answer can be a password.
    this.log("card_answered", taken);
    return {
      ok: true,
      done: step.done !== false,
      ...(step.outcome ? { outcome: step.outcome } : {}),
      ...(step.note ? { note: step.note } : {}),
    };
  }

  /**
   * After an answer Grok Bot didn't confirm: watches the card for a few seconds. Closed means the
   * answer landed. Still open, Leon is told it may yet close, and that he can answer again.
   */
  private async settle(bot: Bot, entryId: string, step: Step): Promise<Answered> {
    for (let waited = 0; waited < SETTLE_MS; waited += SETTLE_EVERY_MS) {
      await this.sleep(SETTLE_EVERY_MS);
      const drafts = await this.read(bot, new Set([entryId]), this.now(), this.lookups());
      const card = drafts.find((draft) => draft.card.entry_id === entryId)?.card;
      if (card && card.state !== "pending")
        return { ok: true, done: true, ...(step.outcome ? { outcome: step.outcome } : {}) };
    }
    return {
      ok: true,
      done: false,
      note: "Grok Bot is slow to take that. The card closes by itself once it has; if it's still open in a few minutes, answer it again.",
    };
  }

  private async bots(strict = false): Promise<Bot[]> {
    const response = await this.api.call<{ agents?: Bot[] }>("ListGrokBotAgents", {});
    if (strict && !Array.isArray(response.agents)) throw new CardReadUnavailable();
    return (response.agents ?? []).filter((bot) => bot.agentId);
  }

  private lookups(): Lookups {
    let vault: Promise<Json[]> | undefined;
    let items: Promise<Json[]> | undefined;
    const secrets = new Map<string, Promise<Json[] | null>>();
    return {
      vault: () =>
        (vault ??= this.api
          .call<{ credentials?: Json[] }>("ListGrokBotVaultCredentials", {})
          .then((response) => response.credentials ?? [])),
      onePasswordItems: () =>
        (items ??= this.api
          .call<{ items?: Json[] }>("GetOnePasswordState", {})
          .then((response) => response.items ?? [])),
      appSecrets: (scope) => {
        const id = JSON.stringify(scope);
        if (!secrets.has(id))
          secrets.set(
            id,
            this.api
              .call<{ secrets?: Json[] }>("ListAppSecrets", { scope }, APP_PUBLISH)
              .then((response) => response.secrets ?? [])
              // Not the app's owner any more, or the app is gone.
              .catch(() => null),
          );
        return secrets.get(id)!;
      },
    };
  }

  /** One bot's cards, oldest first, from the end of its transcript (further back for `wanted`). */
  private async read(
    bot: Bot,
    wanted: Set<string>,
    now: number,
    lookups: Lookups,
    withActs = false,
    strict = false,
  ): Promise<{ card: Card; act?: Act }[]> {
    const agentId = bot.agentId ?? "";
    const rows: Row[] = [];
    const missing = new Set(wanted);
    let before: string | undefined;
    for (let page = 0; page <= MAX_PAGES; page++) {
      const response = await this.api.call<{ entries?: ApiEntry[] }>(
        "ListGrokBotTranscriptEntries",
        {
          agentId,
          limit: page === 0 ? TAIL : PAGE,
          sessionId: "",
          ...(before ? { beforeSeq: before } : {}),
        },
      );
      if (strict && !Array.isArray(response.entries)) throw new CardReadUnavailable();
      const entries = response.entries ?? [];
      for (const entry of entries) {
        const row = entry.body ? decode(entry.body) : null;
        if (!row && strict) throw new CardReadUnavailable();
        if (!row) continue;
        rows.push(row);
        if (row.id) missing.delete(row.id);
      }
      // Newest first: the last row is the oldest, and the next page ends before it.
      const next = entries.at(-1)?.seq;
      const complete = entries.length < (page === 0 ? TAIL : PAGE);
      if (strict && missing.size && !complete && (!next || next === before || page === MAX_PAGES))
        throw new CardReadUnavailable();
      before = next;
      if (!missing.size || !before || complete) break;
    }
    rows.reverse();

    const named = TASK_BOT.exec(bot.name ?? "");
    let thread = named ? { channel: named[1]!, thread_ts: named[2]! } : undefined;
    // Each row's "moved on": whether Leon wrote, or answered a later question, after it.
    const movedOn: boolean[] = [];
    let later = false;
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!;
      movedOn[index] = later;
      if (
        (row.kind === "message" && row.role === "user") ||
        (row.message?.type === "widget" && typeof row.respondedValue === "string")
      )
        later = true;
    }
    const found: { card: Card; act?: Act }[] = [];
    for (const [index, row] of rows.entries()) {
      if (!named && row.kind === "message" && row.role === "user") {
        const handoffs = [...text(row.content).matchAll(HANDOFF)];
        const last = handoffs.at(-1);
        thread = last ? { channel: last[1]!, thread_ts: last[2]! } : undefined;
      }
      const type = text(row.message?.type);
      const reader = READERS[type];
      if (row.kind !== "send-message" || row.branched === true || !row.id || !reader) continue;
      let draft: Draft | null;
      try {
        draft = await reader(row, {
          bot,
          now,
          movedOn: movedOn[index]!,
          lookups,
        });
      } catch (error) {
        if (strict && wanted.has(row.id)) throw new CardReadUnavailable();
        this.log("card_unreadable", {
          agent_id: agentId,
          entry_id: row.id,
          type,
          error: String(error),
        });
        continue;
      }
      if (!draft) continue;
      const { act, ...shown } = draft;
      const asked = number(row.timestampMs);
      const version = actionVersion(draft, agentId, row.id, thread);
      found.push({
        card: {
          key: `${agentId}/${row.id}`,
          agent_id: agentId,
          entry_id: row.id,
          bot: bot.name ?? "",
          ...shown,
          ...(version ? { actionVersion: version } : {}),
          title: clip(oneLine(shown.title), 300),
          lines: shown.lines.map((line) => clip(line.trim(), 600)).filter(Boolean),
          ...(shown.code ? { code: clip(shown.code, 1500) } : {}),
          ...(asked ? { asked_at: asked } : {}),
          ...(thread ? { slack: thread } : {}),
        },
        ...(withActs && act ? { act } : {}),
      });
    }
    return found;
  }
}

function split(key: string): [string, string] {
  const at = key.indexOf("/");
  return at < 0 ? ["", ""] : [key.slice(0, at), key.slice(at + 1)];
}
