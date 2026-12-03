import { isRecord } from "#json";
import type { GrokCard, GrokCardField } from "#integrations";

export const grokCardSlackTs = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,16}\.\d{1,9}$/.test(value);
export const grokCardSlackChannel = (value: unknown): value is string =>
  typeof value === "string" && /^[CDG][A-Z0-9]{1,31}$/.test(value);

export function clipGrokCardText(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length <= limit ? value : characters.slice(0, limit - 1).join("") + "…";
}
function text(value: unknown, limit: number): string {
  return typeof value === "string" ? clipGrokCardText(value, limit) : "";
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

export const validGrokCardKey = (key: unknown): key is string =>
  typeof key === "string" && /^[a-zA-Z0-9_./:-]{1,240}$/.test(key);

/** Copy only known presentation fields, with explicit wire limits and no Zami credentials. */
export function normalizeGrokCard(value: unknown): GrokCard | undefined {
  if (
    !isRecord(value) ||
    value.onepassword != null ||
    !validGrokCardKey(value.key) ||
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
      isRecord(option) && validGrokCardKey(option.id) && text(option.label, 75)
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
      isRecord(route) && grokCardSlackChannel(route.channel) && grokCardSlackTs(route.thread_ts)
        ? { channel: route.channel, thread_ts: route.thread_ts }
        : undefined,
  };
  if (typeof value.actionVersion === "string" && /^[a-f0-9]{64}$/.test(value.actionVersion))
    card.actionVersion = value.actionVersion;
  if (new TextEncoder().encode(JSON.stringify(card)).byteLength > 64 * 1024) {
    card.fields = [];
    card.unsupported = "This form is too large for Slack. Open it in Grok Bot.";
  }
  return card;
}

/** Hash only stable normalized presentation. Ephemeral state and timestamps do not change approval identity. */
export async function grokApprovalDigest(card: GrokCard): Promise<string> {
  const { state: _state, outcome: _outcome, asked_at: _askedAt, ...shown } = card;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(shown)),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
