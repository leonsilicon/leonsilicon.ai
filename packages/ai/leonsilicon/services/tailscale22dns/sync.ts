/**
 * One sync: read the tailnet's machines from Tailscale, the zone's records from Cloudflare, and
 * apply the plan (#plan). Safe to run at any time and as often as wanted: a run that finds nothing
 * to change changes nothing.
 */
import {
  plan,
  type DnsRecord,
  type Plan,
  type TailnetDevice,
  type WantedRecord,
  wantedRecords,
} from "#plan";

const TAILSCALE_API = "https://api.tailscale.com/api/v2";
const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
/** Short, so a machine's new address reaches resolvers within minutes. */
export const RECORD_TTL = 300;

export interface SyncConfig {
  /** A Tailscale OAuth client with the `devices:core:read` scope. */
  tailscaleClientId: string;
  tailscaleClientSecret: string;
  /** A Cloudflare API token with DNS Write and Zone Read on `zone` only. */
  cloudflareToken: string;
  /** The zone the machines' names go in: `leonsilicon.io`. */
  zone: string;
  /** Plan only; change nothing. */
  dryRun?: boolean;
  fetch?: typeof fetch;
}

export interface SyncResult {
  devices: number;
  created: string[];
  updated: string[];
  removed: string[];
  skipped: Plan["skipped"];
  unchanged: number;
  dryRun: boolean;
}

async function call<T>(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  what: string,
): Promise<T> {
  const response = await doFetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${what}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** The tailnet's own machines (not ones shared in from other tailnets). */
export async function listDevices(config: SyncConfig): Promise<TailnetDevice[]> {
  const doFetch = config.fetch ?? fetch;
  const token = await call<{ access_token: string }>(
    doFetch,
    `${TAILSCALE_API}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.tailscaleClientId,
        client_secret: config.tailscaleClientSecret,
        grant_type: "client_credentials",
      }).toString(),
    },
    "Tailscale OAuth token",
  );
  const { devices } = await call<{ devices: TailnetDevice[] }>(
    doFetch,
    `${TAILSCALE_API}/tailnet/-/devices`,
    { headers: { authorization: `Bearer ${token.access_token}` } },
    "Tailscale devices",
  );
  return devices.filter((device) => !device.isExternal);
}

interface CloudflareList<T> {
  result: T[];
  result_info?: { page: number; total_pages: number };
}

class Zone {
  private readonly doFetch: typeof fetch;
  private readonly token: string;
  readonly id: string;

  private constructor(doFetch: typeof fetch, token: string, id: string) {
    this.doFetch = doFetch;
    this.token = token;
    this.id = id;
  }

  static async open(config: SyncConfig): Promise<Zone> {
    const doFetch = config.fetch ?? fetch;
    const zones = await call<CloudflareList<{ id: string; name: string }>>(
      doFetch,
      `${CLOUDFLARE_API}/zones?name=${encodeURIComponent(config.zone)}`,
      { headers: { authorization: `Bearer ${config.cloudflareToken}` } },
      "Cloudflare zone",
    );
    const zone = zones.result.find((candidate) => candidate.name === config.zone);
    if (!zone) throw new Error(`Cloudflare zone ${config.zone} not found for this token`);
    return new Zone(doFetch, config.cloudflareToken, zone.id);
  }

  private request<T>(path: string, init: RequestInit, what: string): Promise<T> {
    return call<T>(
      this.doFetch,
      `${CLOUDFLARE_API}/zones/${this.id}/dns_records${path}`,
      {
        ...init,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      },
      what,
    );
  }

  async records(): Promise<DnsRecord[]> {
    const all: DnsRecord[] = [];
    for (let page = 1; ; page++) {
      const list = await this.request<CloudflareList<DnsRecord>>(
        `?per_page=1000&page=${page}`,
        {},
        "Cloudflare DNS records",
      );
      all.push(...list.result);
      if (!list.result_info || page >= list.result_info.total_pages) return all;
    }
  }

  private body(record: WantedRecord): string {
    return JSON.stringify({ ...record, ttl: RECORD_TTL, proxied: false });
  }

  create(record: WantedRecord) {
    return this.request("", { method: "POST", body: this.body(record) }, `create ${record.name}`);
  }

  update(id: string, record: WantedRecord) {
    return this.request(
      `/${id}`,
      { method: "PUT", body: this.body(record) },
      `update ${record.name}`,
    );
  }

  remove(record: DnsRecord) {
    return this.request(`/${record.id}`, { method: "DELETE" }, `delete ${record.name}`);
  }
}

export async function sync(config: SyncConfig): Promise<SyncResult> {
  const [devices, zone] = await Promise.all([listDevices(config), Zone.open(config)]);
  const wanted = wantedRecords(devices, config.zone);
  // An empty machine list is a broken answer, not an empty tailnet (this one always has the
  // machine the sync's own credentials belong to): acting on it would delete every name.
  if (wanted.records.length === 0) {
    throw new Error(
      `Tailscale listed ${devices.length} machines and none can be named; nothing changed`,
    );
  }
  const changes = plan(wanted.records, await zone.records(), wanted.skipped);
  const label = (record: { type: string; name: string; content: string }) =>
    `${record.type} ${record.name} ${record.content}`;
  const result: SyncResult = {
    devices: devices.length,
    created: changes.create.map(label),
    updated: changes.update.map(({ record }) => label(record)),
    removed: changes.remove.map(label),
    skipped: changes.skipped,
    unchanged: changes.unchanged,
    dryRun: Boolean(config.dryRun),
  };
  if (config.dryRun) return result;
  // Removals last, so a machine renamed in this run never has a moment without its new name.
  for (const record of changes.create) await zone.create(record);
  for (const { id, record } of changes.update) await zone.update(id, record);
  for (const record of changes.remove) await zone.remove(record);
  return result;
}
