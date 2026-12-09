# @-/ai.leonsilicon.configs.varlock-cf

Deploys a Cloudflare Worker with [`cf`](https://developers.cloudflare.com/cf/), the Worker's vars and secrets coming from the root `.env.schema`: the items tagged with the app's name, values in Infisical. It does for `cf` what `varlock-wrangler deploy` did for Wrangler, which `cf` replaced on 2026-12-09.

Run it from the Worker's directory, whose `package.json` sets the varlock filter (`"varlock": { "loadPath": "../../", "filter": "#<app>" }`):

```sh
_varlock-cf deploy            # what each deploy:<app> task in the root vite.config.ts runs
_varlock-cf deploy --dry-run  # builds and checks every binding, secrets included, without uploading
_varlock-cf deploy --mode bootstrap  # passes cf's --mode, which cloudflare.config.ts and the build see
```

1. `varlock load` resolves the app's items. As with `varlock-wrangler`, sensitive items become secrets and the rest vars.
2. The vars, and the names of the secrets, reach `cloudflare.config.ts` through the `VARLOCK_CF` variable. There, `...varlockBindings()` in `worker.env` turns them into `bindings.text(value)` and `bindings.secret()`.
3. The secret values go to `cf deploy --secrets-file`, in a file only the current user can read, removed when `cf` exits. `cf` uploads only the secrets the config declares, which is all of them.

Outside a `_varlock-cf` run (`cf build`, `cf dev`, `cf deploy --dry-run` in CI), `varlockBindings()` is empty, so those see only the Worker's own bindings. Unlike `varlock-wrangler`, it does not upload `__VARLOCK_ENV` (no Worker reads it), and a secret removed from `.env.schema` is not deleted from the Worker: delete it with `vpx cf workers secrets delete <NAME> --worker <worker>`.

Public API: `varlockBindings(env?)`, `varlockItems(env?)`, `splitItems(config)`, `deploy({ cwd, dryRun, mode })`, `VARLOCK_CF_ENV`.
