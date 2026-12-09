# @-/ai.leonsilicon.configs.cloudflare

Provides the shared asset handler for Cloudflare Workers and the scripts and styles used by applications in [`www/`](../../../../../www). Each application is entered through its `index.html` at the reverse-hostname path. For example, `cronometer.leonsilicon.ai` uses `www/ai/leonsilicon/cronometer/index.html`. Vite builds the pages into `dist/www`, which each Worker uploads as its static assets.

## Behavior

- A browser asking for `https://<host>/<path>` (GET or HEAD with `Accept: text/html`) gets `dist/www/<reversed host>/<path>`, with `index.html` added to a path that ends in `/`. So `https://cronometer.leonsilicon.ai/` is that service's page.
- `/assets/*` (Vite's hashed scripts and styles, shared by every page) is served for any host.
- Anything else, and anything the build doesn't have, is left to the Worker's own handler. MCP clients ask for JSON or `text/event-stream`, never `text/html`, so the MCP endpoint at `/` keeps working, and so does `/healthz` in a browser.
- Paths resolve under the host's own directory, so one host can't serve another's pages.

The Worker needs an assets binding with `run_worker_first`, so it decides before the asset server does, and `html_handling: "none"`, so asset paths are never redirected:

```jsonc
"assets": {
  "directory": "../../dist/www",
  "binding": "ASSETS",
  "run_worker_first": true,
  "html_handling": "none",
  "not_found_handling": "none",
},
```

## API

From `@-/ai.leonsilicon.configs.cloudflare` (Worker side):

- `sitePath(host)`: the `www/` directory for a hostname, such as `/ai/leonsilicon/cronometer/`, or `null` for anything that isn't a plain DNS name.
- `serveSite(request, assets)`: the page or shared asset for a request, or `null` when the Worker's own handler should answer.
- `Assets`: the assets binding's type. `SHARED_ASSETS` is `/assets/`.

From `@-/ai.leonsilicon.configs.cloudflare/client` (browser side, imported by the pages):

- `mountServicePage()` loads the shared styles and fills the page's `[data-health]` element from the service's own `/healthz`. It also enables `[data-copy]` buttons in secure contexts with clipboard support. Each button copies the `code` element in the same snippet.

## Test

```sh
node --test packages/ai/leonsilicon/configs/cloudflare/__tests__/*.test.ts
```

Tests check that every Custom Domain in the Workers' configs (`worker.domains` in `apps/*/cloudflare.config.ts`, and the Wrangler configs still in use) has a page in `www/` and that each site is a private application with no exports or workspace dependents.
