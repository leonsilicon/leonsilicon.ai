import {
  isRecord,
  type GrokCard,
  type GrokCardField,
  type JsonObject,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export const actionPrefix = "grok_bot_card_";
export const viewCallback = "grok_bot_card_submit";
export const maxCardAge = 12 * 3_600_000;
export const keepClosed = 24 * 3_600_000;

export const slackTs = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,16}\.\d{1,9}$/.test(value);
export const slackChannel = (value: unknown): value is string =>
  typeof value === "string" && /^[CDG][A-Z0-9]{1,31}$/.test(value);

export function clip(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length <= limit ? value : characters.slice(0, limit - 1).join("") + "…";
}
export const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? clip(value, limit) : "";
}
function items(value: unknown, limit: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, limit) : [];
}
function epoch(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 8_640_000_000_000_000
    ? value
    : undefined;
}
function safeLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 3_000) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return value;
  } catch {
    return;
  }
}

function fieldsOf(value: unknown): GrokCardField[] {
  const fields: GrokCardField[] = [];
  for (const field of items(value, 40)) {
    if (
      !isRecord(field) ||
      typeof field.key !== "string" ||
      !field.key ||
      field.key.length > 200 ||
      field.key === "__proto__" ||
      fields.some(({ key }) => key === field.key)
    )
      continue;
    const choices = items(field.choices, 100).flatMap((choice) =>
      isRecord(choice) &&
      typeof choice.value === "string" &&
      choice.value &&
      Array.from(choice.value).length <= 150
        ? [{ value: choice.value, label: text(choice.label, 75) }]
        : [],
    );
    fields.push({
      key: field.key,
      label: text(field.label, 150),
      secret: field.secret === true,
      optional: field.optional === true,
      multiple: field.multiple === true,
      multiline: field.multiline === true,
      hint: text(field.hint, 150),
      placeholder: text(field.placeholder, 150),
      initial: field.secret === true ? undefined : text(field.initial, 3_000),
      choices,
    });
  }
  // Slack allows 3,000 characters in private_metadata, including the opener and card key.
  while (JSON.stringify(fields.map(({ key }) => key)).length > 2_000) fields.pop();
  return fields;
}

export const validKey = (key: unknown): key is string =>
  typeof key === "string" && /^[a-zA-Z0-9_./:-]{1,240}$/.test(key);

/** Copy only known presentation fields, with explicit wire limits and no Zami credentials. */
export function readCard(value: unknown): GrokCard | undefined {
  if (
    !isRecord(value) ||
    value.onepassword != null ||
    !validKey(value.key) ||
    (value.state !== "pending" && value.state !== "done")
  )
    return;
  const route = value.slack;
  const card: GrokCard = {
    key: value.key,
    bot: text(value.bot, 160),
    type: text(value.type, 80),
    title: text(value.title, 2_900),
    state: value.state,
    lines: items(value.lines, 40)
      .map((line) => text(line, 2_900))
      .join("\n")
      .slice(0, 2_900)
      .split("\n"),
    code: text(value.code, 1_200),
    options: items(value.options, 20).flatMap((option) =>
      isRecord(option) && validKey(option.id) && text(option.label, 75)
        ? [{ id: option.id, label: text(option.label, 75), style: text(option.style, 20) }]
        : [],
    ),
    fields: fieldsOf(value.fields),
    input_label: text(value.input_label, 75),
    links: items(value.links, 3).flatMap((link) => {
      if (!isRecord(link)) return [];
      const url = safeLink(link.url);
      const label = text(link.label, 75);
      return url && label ? [{ url, label }] : [];
    }),
    outcome: text(value.outcome, 400),
    unsupported: text(value.unsupported, 400),
    asked_at: epoch(value.asked_at),
    expires_at: epoch(value.expires_at),
    slack:
      isRecord(route) && slackChannel(route.channel) && slackTs(route.thread_ts)
        ? { channel: route.channel, thread_ts: route.thread_ts }
        : undefined,
  };
  if (new TextEncoder().encode(JSON.stringify(card)).byteLength > 64 * 1024) {
    card.fields = [];
    card.unsupported = "This form is too large for Slack. Open it in Grok Bot.";
  }
  return card;
}

const toronto = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Toronto",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const plain = (text: string) => ({ type: "plain_text", text });
const mrkdwn = (text: string) => ({ type: "mrkdwn", text, verbatim: true });
const context = (text: string) => ({ type: "context", elements: [mrkdwn(text)] });
const section = (text: string) => ({ type: "section", text: mrkdwn(text) });

function body(card: GrokCard, title: string): JsonObject {
  const lines = (card.lines ?? [])
    .map((line) => line.trim())
    .filter(Boolean)
    .map(escape);
  return section(clip([`*${escape(title)}*`, ...lines].join("\n"), 2_900));
}

function button(label: string, id: string, value: string, extra: JsonObject = {}): JsonObject {
  return {
    type: "button",
    text: { ...plain(clip(label, 75)), emoji: true },
    action_id: actionPrefix + id,
    value,
    ...extra,
  };
}

export function cardMessage(card: GrokCard, owner: string, outcome?: string, digest?: string) {
  const name = card.bot.startsWith("Task slack:")
    ? "Grok task bot"
    : escape(clip(card.bot || "Grok Bot", 80));
  const header = [`🤖 *${name}*`];
  if (card.slack) {
    const { channel, thread_ts: ts } = card.slack;
    header.push(
      `<https://app.slack.com/archives/${channel}/p${ts.replace(".", "")}|its Slack conversation>`,
    );
  }
  if (owner && outcome === undefined) header.push(`<@${owner}> it's waiting for you`);
  const blocks: JsonObject[] = [
    context(header.join(" · ")),
    body(card, card.title.trim() || "Grok Bot is asking"),
  ];
  if (card.code?.trim()) {
    const code = escape(card.code.trim().replaceAll("```", "ʼʼʼ"));
    blocks.push(section("```" + clip(code, 2_900) + "```"));
  }
  const title = escape(clip(card.title, 200));
  if (outcome !== undefined) {
    const mark = /^(den|expir|fail|dismiss|skip|cancel|no longer|the bot)/i.test(outcome)
      ? "⚪"
      : "✅";
    blocks.push(context(`${mark} ${escape(outcome)}`));
    return { text: `Grok Bot: ${title} (${escape(outcome)})`, blocks };
  }
  const links = (card.links ?? []).map(({ label, url }, index) =>
    button(label, `link_${index}`, card.key, index === 0 ? { url, style: "primary" } : { url }),
  );
  const options = (card.options ?? []).map(({ id, label, style }, index) =>
    button(
      label,
      `option_${index}`,
      JSON.stringify({ k: card.key, o: id, d: digest }),
      style === "primary" || style === "danger" ? { style } : {},
    ),
  );
  const main = links.length === 0 && !options.some((option) => option.style);
  const form = card.fields?.length
    ? [
        button(
          card.input_label || "Fill in",
          "open",
          JSON.stringify({ k: card.key, d: digest }),
          main ? { style: "primary" } : {},
        ),
      ]
    : [];
  const elements = main ? [...form, ...options] : [...links, ...options, ...form];
  if (elements.length) blocks.push({ type: "actions", elements });
  const notes: string[] = [];
  if (card.unsupported) notes.push(escape(card.unsupported));
  if (card.fields?.some(({ secret }) => secret))
    notes.push("What you type goes straight to Grok Bot: it isn't posted or logged.");
  if (card.expires_at)
    notes.push(
      `Expires ${toronto.format(card.expires_at).replace("AM", "a.m.").replace("PM", "p.m.")} Toronto time`,
    );
  if (notes.length) blocks.push(context(notes.join(" · ")));
  return { text: `Grok Bot needs you: ${title}`, blocks };
}

export const fields = (card: GrokCard) => (card.fields ?? []).map(({ key }) => key);
export const viewMetadata = (card: GrokCard, opener: string) =>
  JSON.stringify({ f: fields(card), k: card.key, i: opener });

export function cardModal(card: GrokCard, opener: string): JsonObject {
  const inputs = (card.fields ?? []).map((field, index): JsonObject => {
    const element: JsonObject = field.choices?.length
      ? {
          type: field.multiple ? "multi_static_select" : "static_select",
          action_id: "v",
          options: field.choices.map(({ label, value }) => ({
            text: plain(clip(label || value, 75)),
            value,
          })),
        }
      : {
          type: "plain_text_input",
          action_id: "v",
          ...(field.multiline ? { multiline: true } : {}),
          ...(field.placeholder ? { placeholder: plain(field.placeholder) } : {}),
          ...(field.initial ? { initial_value: field.initial } : {}),
        };
    return {
      type: "input",
      block_id: `f${index}`,
      optional: field.optional === true,
      label: plain(field.label || field.key),
      element,
      ...(field.hint ? { hint: plain(field.hint) } : {}),
    };
  });
  return {
    type: "modal",
    callback_id: viewCallback,
    private_metadata: viewMetadata(card, opener),
    title: plain("Grok Bot"),
    submit: plain("Send"),
    close: plain("Cancel"),
    blocks: [
      body(card, card.title),
      ...inputs,
      context("This goes straight to Grok Bot. It isn't posted in Slack or logged."),
    ],
  };
}

export function submittedValues(card: GrokCard, state: unknown): Record<string, string> {
  const values: [string, string][] = [];
  if (!isRecord(state) || !isRecord(state.values)) return {};
  for (const [index, field] of (card.fields ?? []).entries()) {
    const input = state.values[`f${index}`];
    if (!isRecord(input) || !isRecord(input.v)) continue;
    const selection = input.v;
    const picks = field.choices?.map(({ value }) => value) ?? [];
    let value = "";
    if (picks.length && field.multiple && Array.isArray(selection.selected_options)) {
      value = selection.selected_options
        .slice(0, 100)
        .flatMap((pick) =>
          isRecord(pick) && typeof pick.value === "string" && picks.includes(pick.value)
            ? [pick.value]
            : [],
        )
        .join("\n");
    } else if (picks.length && isRecord(selection.selected_option)) {
      const pick = selection.selected_option.value;
      if (typeof pick === "string" && picks.includes(pick)) value = pick;
    } else if (
      !picks.length &&
      typeof selection.value === "string" &&
      selection.value.length <= 12_000
    ) {
      value = selection.value;
    }
    if (value) values.push([field.key, value]);
  }
  return Object.fromEntries(values);
}
