import assert from "node:assert/strict";
import { test } from "node:test";
import { MARKER, plan, type DnsRecord, type TailnetDevice, wantedRecords } from "#plan";
import { sync } from "#sync";

const ZONE = "leonsilicon.io";

const device = (name: string, v4: string, v6?: string, extra: Partial<TailnetDevice> = {}) => ({
  id: name,
  name: `${name}.tailnet-example.ts.net`,
  addresses: v6 ? [v4, v6] : [v4],
  ...extra,
});

const own = (id: string, type: string, name: string, content: string, machine = name) => ({
  id,
  type,
  name: `${name}.${ZONE}`,
  content,
  comment: `${MARKER}: tailnet machine ${machine}.tailnet-example.ts.net`,
});

test("each machine gets an A and an AAAA record under its MagicDNS label", () => {
  const { records, skipped } = wantedRecords(
    [device("laptop", "100.64.0.11", "fd7a:115c:a1e0::11"), device("headset", "100.64.0.14")],
    ZONE,
  );
  assert.deepEqual(skipped, []);
  assert.deepEqual(
    records.map((r) => `${r.type} ${r.name} ${r.content}`),
    [
      "A laptop.leonsilicon.io 100.64.0.11",
      "AAAA laptop.leonsilicon.io fd7a:115c:a1e0::11",
      "A headset.leonsilicon.io 100.64.0.14",
    ],
  );
  assert.equal(records[0]!.comment, `${MARKER}: tailnet machine laptop.tailnet-example.ts.net`);
});

test("shared-in machines and names that are not DNS labels are left out", () => {
  const { records, skipped } = wantedRecords(
    [
      device("exit-node-001", "100.64.0.16", undefined, { isExternal: true }),
      { id: "x", name: "bad_name.tailnet-example.ts.net", addresses: ["100.1.1.1"] },
    ],
    ZONE,
  );
  assert.deepEqual(records, []);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]!.reason, /not a DNS label/);
});

test("the plan creates what is missing, fixes what changed, and keeps what matches", () => {
  const { records } = wantedRecords(
    [
      device("server", "100.64.0.12"),
      device("kvm", "100.64.0.13"),
      device("headset", "100.64.0.14"),
    ],
    ZONE,
  );
  const existing: DnsRecord[] = [
    own("1", "A", "server", "100.64.0.12"),
    own("2", "A", "kvm", "100.64.0.99"),
  ];
  const changes = plan(records, existing);
  assert.deepEqual(
    changes.create.map((r) => r.name),
    ["headset.leonsilicon.io"],
  );
  assert.deepEqual(
    changes.update.map((u) => [u.id, u.record.content]),
    [["2", "100.64.0.13"]],
  );
  assert.deepEqual(changes.remove, []);
  assert.equal(changes.unchanged, 1);
});

test("the sync deletes only its own records, of machines that are gone", () => {
  const { records } = wantedRecords([device("server", "100.64.0.12")], ZONE);
  const existing: DnsRecord[] = [
    own("1", "A", "server", "100.64.0.12"),
    own("2", "A", "oldbox", "100.64.0.15"),
    { id: "3", type: "CNAME", name: `app.${ZONE}`, content: "hosted.example.com", comment: null },
    { id: "4", type: "A", name: `old.${ZONE}`, content: "100.9.9.9", comment: "hand-made" },
  ];
  const changes = plan(records, existing);
  assert.deepEqual(
    changes.remove.map((r) => r.id),
    ["2"],
  );
});

test("a machine whose name is already taken by someone else's record is skipped, not shadowed", () => {
  const { records } = wantedRecords(
    [device("app", "100.1.2.3", "fd7a::3"), device("www", "100.1.2.4")],
    ZONE,
  );
  const existing: DnsRecord[] = [
    { id: "1", type: "CNAME", name: `app.${ZONE}`, content: "hosted.example.com", comment: null },
    // A TXT record does not clash with an A record.
    { id: "2", type: "TXT", name: `www.${ZONE}`, content: "v=spf1 -all" },
  ];
  const changes = plan(records, existing);
  assert.deepEqual(
    changes.create.map((r) => `${r.type} ${r.name}`),
    ["A www.leonsilicon.io"],
  );
  assert.equal(changes.skipped.length, 1);
  assert.match(changes.skipped[0]!.reason, /app\.leonsilicon\.io already has a record/);
});

test("duplicate records of the sync's are collapsed to one", () => {
  const { records } = wantedRecords([device("headset", "100.64.0.14")], ZONE);
  const existing = [
    own("1", "A", "headset", "100.64.0.14"),
    own("2", "A", "headset", "100.64.0.14"),
  ];
  const changes = plan(records, existing);
  assert.equal(changes.unchanged, 1);
  assert.deepEqual(
    changes.remove.map((r) => r.id),
    ["2"],
  );
});

/** Fake Tailscale and Cloudflare APIs, recording every change. */
function fakeApis(devices: TailnetDevice[], records: DnsRecord[]) {
  const calls: string[] = [];
  let next = 100;
  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    if (url.host === "api.tailscale.com") {
      if (url.pathname.endsWith("/oauth/token")) return respond({ access_token: "ts-token" });
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer ts-token");
      return respond({ devices });
    }
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer cf-token");
    if (url.pathname === "/client/v4/zones") return respond({ result: [{ id: "z1", name: ZONE }] });
    const id = url.pathname.split("/dns_records/")[1];
    if (method === "GET")
      return respond({ result: records, result_info: { page: 1, total_pages: 1 } });
    const body = init.body
      ? (JSON.parse(init.body as string) as DnsRecord & { ttl: number; proxied: boolean })
      : null;
    if (body) {
      assert.equal(body.proxied, false);
      assert.equal(body.ttl, 300);
    }
    calls.push(
      `${method} ${id ?? ""} ${body ? `${body.type} ${body.name} ${body.content}` : ""}`.trim(),
    );
    return respond({ result: { id: id ?? String(next++) } });
  }) as typeof fetch;
  return { fake, calls };
}

const config = (doFetch: typeof fetch, dryRun = false) => ({
  tailscaleClientId: "id",
  tailscaleClientSecret: "secret",
  cloudflareToken: "cf-token",
  zone: ZONE,
  dryRun,
  fetch: doFetch,
});

test("a sync applies the plan, creating before removing", async () => {
  const { fake, calls } = fakeApis(
    [device("server", "100.64.0.12"), device("headset", "100.64.0.14")],
    [own("1", "A", "server", "100.64.0.12"), own("2", "A", "oldbox", "100.64.0.15")],
  );
  const result = await sync(config(fake));
  assert.deepEqual(calls, ["POST  A headset.leonsilicon.io 100.64.0.14", "DELETE 2"]);
  assert.deepEqual(result.created, ["A headset.leonsilicon.io 100.64.0.14"]);
  assert.deepEqual(result.removed, ["A oldbox.leonsilicon.io 100.64.0.15"]);
  assert.equal(result.unchanged, 1);
});

test("a dry run changes nothing", async () => {
  const { fake, calls } = fakeApis([device("headset", "100.64.0.14")], []);
  const result = await sync(config(fake, true));
  assert.deepEqual(calls, []);
  assert.deepEqual(result.created, ["A headset.leonsilicon.io 100.64.0.14"]);
});

test("an empty machine list deletes nothing", async () => {
  const { fake, calls } = fakeApis([], [own("1", "A", "server", "100.64.0.12")]);
  await assert.rejects(sync(config(fake)), /none can be named; nothing changed/);
  assert.deepEqual(calls, []);
});
