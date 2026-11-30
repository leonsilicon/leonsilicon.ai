/**
 * `GET /1password`: opens a 1Password access request in the 1Password app.
 *
 * A Grok bot's 1Password request is approved in 1Password itself, through an `onepassword://` link
 * the request carries. Slack only opens web links, so the card's button comes here, and this page
 * hands the link to the app. The link stays in the URL's fragment, which a browser never sends: this
 * service doesn't see it. The page opens nothing but a `grant-brokered-access` link.
 */

const ALLOWED_PREFIX = "onepassword://grant-brokered-access?";

const page = (nonce: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Approve in 1Password</title>
<style nonce="${nonce}">
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d12; color: #e8eaf0;
    font: 16px/1.5 system-ui, -apple-system, sans-serif; }
  main { max-width: 26rem; padding: 2rem 1.5rem; text-align: center; }
  h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
  p { margin: 0 0 1.25rem; color: #aab0c0; }
  a { display: inline-block; padding: .75rem 1.5rem; border-radius: .6rem; background: #1a6dff; color: #fff;
    font-weight: 600; text-decoration: none; }
  a[hidden] { display: none; }
</style>
<main>
  <h1>Approve in 1Password</h1>
  <p id="note">Opening 1Password…</p>
  <a id="open" hidden>Open 1Password</a>
</main>
<script nonce="${nonce}">
  const link = new URLSearchParams(location.hash.slice(1)).get("l") || "";
  const note = document.getElementById("note");
  const open = document.getElementById("open");
  history.replaceState(null, "", location.pathname);
  if (link.startsWith(${JSON.stringify(ALLOWED_PREFIX)}) && link.length < 2600) {
    open.href = link;
    open.hidden = false;
    note.textContent = "Approve the request there, then go back to Slack. If 1Password didn't open, tap the button.";
    location.href = link;
  } else {
    note.textContent = "This link is incomplete. Open the request again from Slack.";
  }
</script>
</html>
`;

/** The page behind a card's "Approve in 1Password" button. */
export function onePasswordPage(): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(page(nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
