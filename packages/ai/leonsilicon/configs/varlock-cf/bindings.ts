import { bindings } from "cf/config";

/** How `_varlock-cf deploy` hands `cloudflare.config.ts` the app's resolved items: JSON in this variable. */
export const VARLOCK_CF_ENV = "VARLOCK_CF";

/** An app's items from the root .env.schema: vars with their values, and the names of its secrets. */
export interface VarlockItems {
  vars: Record<string, string>;
  secrets: string[];
}

/** The items `_varlock-cf deploy` passed to this run, or null outside one. */
export function varlockItems(
  env: Record<string, string | undefined> = process.env,
): VarlockItems | null {
  const raw = env[VARLOCK_CF_ENV];
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<VarlockItems>;
  if (
    typeof parsed.vars !== "object" ||
    parsed.vars === null ||
    !Array.isArray(parsed.secrets) ||
    !Object.values(parsed.vars).every((value) => typeof value === "string") ||
    !parsed.secrets.every((name) => typeof name === "string")
  )
    throw new Error(`${VARLOCK_CF_ENV} is not the JSON _varlock-cf deploy writes`);
  return { vars: parsed.vars, secrets: parsed.secrets };
}

/**
 * The Worker's vars and secrets as cf bindings, for `worker.env` in `cloudflare.config.ts`: each
 * non-sensitive item as text, each sensitive one as a secret whose value `_varlock-cf deploy` uploads
 * with the version. Outside `_varlock-cf deploy` (`cf build`, `cf dev`, a dry run) there are none, so
 * those only see the config's own bindings.
 */
export function varlockBindings(env: Record<string, string | undefined> = process.env) {
  const items = varlockItems(env);
  if (!items) return {};
  return {
    ...Object.fromEntries(
      Object.entries(items.vars).map(([key, value]) => [key, bindings.text(value)]),
    ),
    ...Object.fromEntries(items.secrets.map((key) => [key, bindings.secret()])),
  };
}
