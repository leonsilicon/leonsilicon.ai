import { GROK_BOX_ACTIONS } from "#constants";

export interface BrowserAction {
  action: string;
  tab_id?: string;
  url?: string;
  ref?: number;
  selector?: string;
  text?: string;
  key?: string;
  offset?: number;
  /** For `logins`: only Grok Bot's sign-ins for this site, such as utoronto.ca. */
  site?: string;
}

/** A site for `logins`: a host name of at least two labels. */
const SITE = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** The keys `press` takes. The broker maps each to its key code. */
const KEYS = [
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "PageUp",
  "PageDown",
  "End",
  "Home",
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "Delete",
];

/**
 * Refuses an action before it is sent to the box. The broker, which runs the action in Chrome,
 * checks the same (apps/grok-box-browser/box/broker.mjs, `checkAction`): keep the two alike.
 */
export function validateBrowserAction(input: BrowserAction): void {
  if (!GROK_BOX_ACTIONS.some((action) => action === input.action))
    throw new Error("Choose a supported browser action.");
  if (input.action === "navigate" || (input.action === "new_tab" && input.url !== undefined)) {
    const url = URL.parse(input.url ?? "");
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      throw new Error("Pass an HTTP or HTTPS URL without embedded credentials.");
  }
  if (input.action === "click" || input.action === "type") {
    if (!input.tab_id) throw new Error("Pass the tab_id from the snapshot or tab list.");
    const hasRef = Number.isSafeInteger(input.ref) && (input.ref ?? 0) > 0;
    if ((input.ref !== undefined && !hasRef) || hasRef === Boolean(input.selector?.trim()))
      throw new Error("Pass either a snapshot ref or a CSS selector.");
    if (input.action === "type" && !input.text) throw new Error("Pass the text to type.");
  }
  if (input.action === "press" && !KEYS.includes(input.key ?? ""))
    throw new Error(`Choose a key from ${KEYS.join(", ")}.`);
  if (input.action === "close_tab" && !input.tab_id) throw new Error("Pass the tab_id to close.");
  if (input.action === "logins" && input.site !== undefined && !SITE.test(input.site.toLowerCase()))
    throw new Error("Pass site as a host name, such as utoronto.ca or outlook.office.com.");
}
