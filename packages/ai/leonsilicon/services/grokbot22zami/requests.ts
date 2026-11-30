/**
 * A Grok bot that needs one of Leon's logins asks 1Password for it, and only 1Password can approve
 * the request. grokbot-admin reads these requests from the bots' transcripts as cards with an
 * `onepassword` part; this module turns such a card into what Zami shows.
 */

/** The only kind of link Zami may open in 1Password: an access request, which 1Password shows first. */
export const ACCESS_REQUEST_LINK = "onepassword://grant-brokered-access?";
/** Grok Bot's own page for a request, for a device without the 1Password app. */
const WEB_APPROVAL = "https://cursor.com/bot/1password/approve";
const MAX_LINK = 2600;

/** A card as grokbot-admin's `POST /cards` returns it (the fields used here). */
export interface AdminCard {
  key: string;
  bot: string;
  type: string;
  title: string;
  state: "pending" | "done";
  outcome?: string;
  asked_at?: number;
  expires_at?: number;
  slack?: { channel: string; thread_ts: string };
  onepassword?: {
    access_request_id: string;
    app_link: string;
    logins: { website: string; reason: string }[];
  };
}

/** A 1Password request as Zami gets it. */
export interface OnePasswordRequest {
  /** grokbot-admin's card key: `<agent ID>/<entry ID>`. */
  key: string;
  /** The bot that asks, such as "Grok Bot" or "Task slack:C…/…". */
  bot: string;
  /** What the bot is doing, in its words. */
  title: string;
  logins: { website: string; reason: string }[];
  /** Opens the request in the 1Password app. */
  app_link: string;
  /** Grok Bot's page for the request, which opens 1Password's web approval. */
  web_link: string | null;
  asked_at: number | null;
  expires_at: number | null;
  state: "pending" | "done";
  /** How it ended, once `state` is `done`. */
  outcome: string | null;
}

/** Whether `link` opens a 1Password access request, and nothing else. */
export function isAccessRequestLink(link: string): boolean {
  if (!link.startsWith(ACCESS_REQUEST_LINK) || link.length > MAX_LINK) return false;
  try {
    return new URL(link).protocol === "onepassword:";
  } catch {
    return false;
  }
}

/** Grok Bot's web page for a request, built as its app builds it, or null without a reference. */
export function webApprovalLink(appLink: string, accessRequestId: string): string | null {
  let link: URL;
  try {
    link = new URL(appLink);
  } catch {
    return null;
  }
  if (link.protocol !== "onepassword:") return null;
  const reference =
    link.searchParams.get("access_request_reference") ??
    new URLSearchParams(link.hash.slice(1)).get("access_request_reference");
  if (!reference || !accessRequestId) return null;
  const page = new URL(WEB_APPROVAL);
  page.hash = new URLSearchParams({
    access_request_reference: reference,
    access_request_id: accessRequestId,
  }).toString();
  return page.toString();
}

/** The 1Password request in a card, or null for any other card or a link that isn't safe to open. */
export function onePasswordRequest(card: AdminCard): OnePasswordRequest | null {
  const request = card.onepassword;
  if (!request || !isAccessRequestLink(request.app_link)) return null;
  return {
    key: card.key,
    bot: card.bot,
    title: card.title,
    logins: request.logins,
    app_link: request.app_link,
    web_link: webApprovalLink(request.app_link, request.access_request_id),
    asked_at: card.asked_at ?? null,
    expires_at: card.expires_at ?? null,
    state: card.state,
    outcome: card.outcome ?? null,
  };
}

/** The notification for a new request: who asks, and for which site. */
export function notification(request: OnePasswordRequest): { title: string; body: string } {
  const sites = request.logins
    .map((login) => {
      try {
        return new URL(login.website).hostname;
      } catch {
        return login.website;
      }
    })
    .filter(Boolean);
  const bot = request.bot.startsWith("Task slack:") ? "A Grok task bot" : request.bot || "Grok Bot";
  return {
    title: `${bot} asks 1Password for a login`,
    body: [request.title, sites.length ? sites.join(", ") : ""].filter(Boolean).join(" · "),
  };
}
