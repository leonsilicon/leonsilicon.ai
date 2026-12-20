/**
 * What the zone should hold for the tailnet's machines, and the changes that get it there. Pure, so
 * the sync's whole decision is tested without either API.
 *
 * Each machine is `<its MagicDNS label>.<zone>`: an A record for its Tailscale IPv4 address and an
 * AAAA record for its IPv6 one. A record is the sync's own when its comment starts with MARKER; the
 * sync creates, changes and deletes only those, so the zone's other records are never touched. A
 * machine whose name is already taken by a record of someone else's (a CNAME, or an A or AAAA not
 * marked) is left out and reported, so the sync never shadows or fights a hand-made record.
 */

/** The comment prefix that marks a record as the sync's. */
export const MARKER = "tailscale22dns";

/** Record types that cannot share a name with the sync's A and AAAA records without a clash. */
const CLASHING_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** A DNS label: lowercase letters, digits and inner hyphens, at most 63 characters. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A machine of the tailnet, as the Tailscale API lists it. */
export interface TailnetDevice {
  id: string;
  /** Its MagicDNS name: `laptop.example.ts.net`. */
  name: string;
  /** Its Tailscale addresses: one IPv4 (100.x) and one IPv6 (fd7a:…). */
  addresses: string[];
  /** Shared into the tailnet from another one: not a machine of Leon's. */
  isExternal?: boolean;
}

/** A record in the zone, as Cloudflare lists it. */
export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  comment?: string | null;
}

/** A record the zone should hold. */
export interface WantedRecord {
  type: "A" | "AAAA";
  name: string;
  content: string;
  comment: string;
}

export interface Skipped {
  device: string;
  reason: string;
}

export interface Plan {
  create: WantedRecord[];
  update: { id: string; record: WantedRecord }[];
  remove: DnsRecord[];
  /** Machines left out: a name that is not a valid label, or one already taken. */
  skipped: Skipped[];
  /** How many of the sync's records already match. */
  unchanged: number;
}

/** The records the tailnet's machines should have, by name and type. */
export function wantedRecords(
  devices: TailnetDevice[],
  zone: string,
): { records: WantedRecord[]; skipped: Skipped[] } {
  const records: WantedRecord[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  for (const device of devices) {
    if (device.isExternal) continue;
    const label = device.name.split(".")[0]?.toLowerCase() ?? "";
    if (!LABEL.test(label)) {
      skipped.push({ device: device.name, reason: `"${label}" is not a DNS label` });
      continue;
    }
    if (seen.has(label)) {
      skipped.push({ device: device.name, reason: `another machine is also named ${label}` });
      continue;
    }
    seen.add(label);
    const name = `${label}.${zone}`;
    const comment = `${MARKER}: tailnet machine ${device.name.replace(/\.$/, "")}`;
    const v4 = device.addresses.find((address) => !address.includes(":"));
    const v6 = device.addresses.find((address) => address.includes(":"));
    if (v4) records.push({ type: "A", name, content: v4, comment });
    if (v6) records.push({ type: "AAAA", name, content: v6, comment });
  }
  return { records, skipped };
}

export const isOwn = (record: DnsRecord) => (record.comment ?? "").startsWith(MARKER);

/** The changes that bring the zone's records from `existing` to `wanted`. */
export function plan(wanted: WantedRecord[], existing: DnsRecord[], skipped: Skipped[] = []): Plan {
  const result: Plan = { create: [], update: [], remove: [], skipped: [...skipped], unchanged: 0 };
  const own = existing.filter(isOwn);
  const taken = new Set(
    existing
      .filter((record) => !isOwn(record) && CLASHING_TYPES.has(record.type))
      .map((record) => record.name.toLowerCase()),
  );
  const kept = new Set<string>();
  const reported = new Set<string>();
  for (const record of wanted) {
    if (taken.has(record.name)) {
      if (!reported.has(record.name)) {
        reported.add(record.name);
        result.skipped.push({
          device: record.comment.slice(`${MARKER}: tailnet machine `.length),
          reason: `${record.name} already has a record the sync does not own`,
        });
      }
      continue;
    }
    const match = own.find(
      (candidate) =>
        !kept.has(candidate.id) &&
        candidate.type === record.type &&
        candidate.name.toLowerCase() === record.name,
    );
    if (!match) {
      result.create.push(record);
      continue;
    }
    kept.add(match.id);
    if (match.content === record.content && match.comment === record.comment) result.unchanged++;
    else result.update.push({ id: match.id, record });
  }
  result.remove = own.filter((record) => !kept.has(record.id));
  return result;
}
