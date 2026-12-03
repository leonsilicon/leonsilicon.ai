import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  JournalPage,
  JournalWake,
  JsonObject,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { CoverageReport, DirectoryPage } from "@-/ai.leonsilicon.services.beeper-account";
import type { CryptoDeviceStats } from "@-/ai.leonsilicon.services.beeper-crypto-device";
import type { KeyBackupSession } from "@-/ai.leonsilicon.services.beeper-matrix";
import {
  createWorkerdHarness,
  listenLocal,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  createFakeHomeserver,
  type ToDeviceEvent,
} from "@-/ai.leonsilicon.testing.matrix-homeserver";
import { accountProfileConfig, sampleHeap } from "./profile.ts";
import { bridge, owner, recovery, secure, version } from "./values.ts";

const config = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
const MiB = 1024 * 1024;
type State = {
  coverage: CoverageReport;
  directory: { rebuilding: boolean; revision: number; refreshedAt: number };
  head: JournalWake;
};
type Share = {
  keys: ToDeviceEvent[];
  wire: {
    type: string;
    sender: string;
    event_id: string;
    origin_server_ts: number;
    content: JsonObject;
  };
  backup?: { decryptionKey: string; publicKey: string; session: KeyBackupSession };
};

async function call<T>(worker: WorkerdInstance, path: string, payload?: unknown): Promise<T> {
  try {
    const result = await worker.fetch(worker.origin + path, {
      method: "POST",
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(65_000),
    });
    if (!result.ok) throw new Error(await result.text());
    return (await result.json()) as T;
  } catch (error) {
    throw new Error("Fixture request " + path + " failed", { cause: error });
  }
}
async function waitFor<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeout = 25_000,
): Promise<T> {
  const stop = Date.now() + timeout;
  let value: T;
  do {
    value = await read();
    if (accept(value)) return value;
    await setTimeout(80);
  } while (Date.now() < stop);
  throw new Error("Fixture did not reach the expected state " + JSON.stringify(value));
}

async function fixture() {
  let handle: (request: Request) => Promise<Response>;
  const wakes: JournalWake[] = [];
  const cursors: (string | null)[] = [];
  const http = await listenLocal(async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/wakes") {
      wakes.push(...((await req.json()) as JournalWake[]));
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/sync")) cursors.push(url.searchParams.get("since"));
    return handle(req);
  });
  const server = createFakeHomeserver({
    session: { ...owner, homeserver: http.origin },
    syncWire: { roomsFirst: true, chunkSize: 32768, seed: 42 },
  });
  handle = server.handle;
  server.addDevice(bridge);
  return { server, wakes, cursors, http };
}

void test(
  "real workerd alarm replays a truncated cursor, delivers keys first and restores encrypted news and queue hints across restart",
  { timeout: 130_000 },
  async () => {
    const { server, wakes, cursors, http } = await fixture();
    const member = "@bridged-member:example.test";
    const bridged = {
      encrypted: true,
      creator: bridge.userId,
      members: [member],
      bridge: { bridgebot: bridge.userId, protocol: { id: "whatsapp" } },
    };
    server.addRoom(secure, bridged);
    server.addRoom(recovery, bridged);
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = {
      configs: [config],
      vars: { MATRIX_ORIGIN: http.origin },
      readyTimeoutMs: 45_000,
    };
    try {
      let account = await accounts.start(options);
      const peer = await peers.start(options);
      await call(account, "/start");
      const status = () => call<State>(account, "/status");
      await waitFor(
        status,
        (value) => value.coverage.state === "covered" || value.coverage.failureCount > 0,
      );
      assert.equal(
        (await status()).coverage.state,
        "covered",
        JSON.stringify({ status: await status(), cursors }),
      );
      const [first] = await call<Share[]>(peer, "/bridge/share", {
        rooms: [secure],
        message: "ordered encrypted message",
        sender: member,
      });
      assert.ok(first?.keys.length);
      server.injectTimelineEvent(secure, first.wire);
      for (const key of first.keys) server.queueToDevice(key);
      server.injectFault(
        "/_matrix/client/v3/sync",
        { kind: "truncate", afterBytes: 350 },
        1,
        "after",
      );
      await call(account, "/wake");
      await waitFor(status, (value) => value.coverage.failureCount === 1);
      await account.stop();
      account = await accounts.start(options);
      await waitFor(
        () => call<{ event_id: string; disposition: string }[]>(account, "/dispositions"),
        (rows) => rows.some((row) => row.event_id === first.wire.event_id),
      );
      await waitFor(status, (value) => value.coverage.state === "covered");
      const news = await call<JournalPage>(account, "/changes", { after: 0 });
      assert.deepEqual(
        news.entries.map(({ seq, rev, eventId, text, sender, isMe }) => [
          seq,
          rev,
          eventId,
          text,
          sender,
          isMe,
        ]),
        [[1, 1, first.wire.event_id, "ordered encrypted message", member, false]],
      );
      assert.equal(cursors[1], cursors[2]);
      const [late] = await call<Share[]>(peer, "/bridge/share", {
        rooms: [recovery],
        message: "verified backup",
        makeBackup: true,
        sender: owner.userId,
      });
      assert.ok(late?.backup);
      server.injectTimelineEvent(recovery, late.wire);
      await call(account, "/tick");
      await waitFor(status, (value) => value.coverage.waitingForKeys === 1);
      const head = (await status()).head.head;
      assert.deepEqual((await call<JournalPage>(account, "/changes", { after: 1 })).entries, []);
      const backup = late.backup;
      server.setBackupVersion({
        version,
        algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
        auth_data: { public_key: backup.publicKey },
        etag: "fixture",
        count: 1,
      });
      const sid = late.wire.content.session_id;
      assert.equal(typeof sid, "string");
      server.putBackupSession(recovery, sid as string, backup.session, version);
      assert.equal(await call(account, "/install", backup), true);
      // Kick the real pending-keys alarm using an unrelated to-device envelope. The missing
      // session can only come from the verified backup because its actual key was withheld.
      server.queueToDevice({ sender: bridge.userId, type: "test.wake", content: {} });
      await call(account, "/wake");
      await waitFor(
        status,
        (value) => value.head.head > head && value.coverage.waitingForKeys === 0,
      );
      const recovered = await call<JournalPage>(account, "/changes", { after: head });
      assert.deepEqual(
        recovered.entries.map(({ seq, rev, text, sender, isMe }) => [seq, rev, text, sender, isMe]),
        [[head, head + 1, "verified backup", owner.userId, true]],
      );
      await waitFor(
        async () => wakes,
        (hints) => hints.some((hint) => hint.head === head + 1),
      );
      for (const hint of wakes)
        assert.deepEqual(Object.keys(hint).sort(), [
          "directoryRevision",
          "generation",
          "head",
          "version",
        ]);
    } finally {
      await Promise.all([accounts.close(), peers.close(), http.close()]);
    }
  },
);

void test(
  "profiles real account directory streaming and a 2,400-room crypto store in workerd",
  { timeout: 155_000 },
  async (t) => {
    const profile = await accountProfileConfig();
    const { server, http } = await fixture();
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = {
      configs: [profile.path],
      vars: { MATRIX_ORIGIN: http.origin, ACCOUNT_PROFILE: "1" },
      readyTimeoutMs: 45_000,
    };
    const ids = Array.from(
      { length: 2400 },
      (_, index) => "!room-" + index.toString().padStart(4, "0") + ":test",
    );
    const filler = "é🌱".repeat(1900);
    try {
      server.addRoom(secure, { encrypted: true, members: [bridge.userId] });
      let account = await accounts.start(options);
      const peer = await peers.start({ ...options, configs: [config] });
      const status = () => call<State>(account, "/status");
      await call(account, "/start");
      await waitFor(status, (value) => value.coverage.state === "covered");
      const counts = () =>
        call<{ rooms: number; keys: number; remaining: number }>(account, "/counts");
      // Load real Olm-delivered Megolm keys in batches before profiling the populated store.
      for (let start = 0; start < ids.length; start += 100) {
        const shares = await call<{ keys: ToDeviceEvent[] }[]>(peer, "/bridge/share", {
          rooms: ids.slice(start, start + 100),
        });
        const keys = shares.flatMap((share) => share.keys);
        assert.equal(keys.length, 100);
        await call(account, "/profile-keys", keys);
        assert.equal((await counts()).keys, start + 100, "after delivering batch " + start);
      }
      await waitFor(status, (value) => value.coverage.state === "covered");
      t.diagnostic("Seeded 2,400 real room keys");
      for (const id of ids)
        server.addRoom(id, {
          name: id,
          bridge: { protocol: { id: "discordgo" }, fixture: filler },
        });
      await account.stop();
      account = await accounts.start(options);
      const { result: stats, peak } = await sampleHeap(profile.inspector, async () => {
        const before = await status();
        await call(account, "/directory");
        await waitFor(
          status,
          (value) =>
            value.directory.revision > before.directory.revision && !value.directory.rebuilding,
          50_000,
        );
        const page = await call<DirectoryPage>(account, "/page", { after: ids.at(-2) });
        assert.equal(page.rooms[0]?.roomId, ids.at(-1));
        assert.equal(page.rooms[0]?.network, "discord");
        assert.deepEqual(await counts(), { rooms: 2401, keys: 2400, remaining: 0 });
        return call<CryptoDeviceStats>(account, "/crypto");
      });
      const combined = (peak + stats.wasmMemoryBytes) / MiB;
      t.diagnostic(
        "Account + crypto peak sampled heap and wasm: " +
          combined.toFixed(2) +
          " MiB; " +
          (peak / MiB).toFixed(2) +
          " MiB heap, " +
          (stats.wasmMemoryBytes / MiB).toFixed(2) +
          " MiB wasm",
      );
      assert.ok(combined < 128, "Sampled account and crypto exceed 128 MiB");
    } finally {
      await Promise.all([accounts.close(), peers.close(), http.close(), profile.close()]);
    }
  },
);
