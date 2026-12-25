import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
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
  reserveInspector,
  listenLocal,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  createFakeHomeserver,
  type ToDeviceEvent,
} from "@-/ai.leonsilicon.testing.matrix-homeserver";
import { sampleHeap } from "./profile.ts";
import { bridge, owner, recovery, secure, version } from "./values.ts";
import config from "./workerd.config.ts";
const MiB = 1024 * 1024;
type State = {
  coverage: CoverageReport;
  directory: { rebuilding: boolean; revision: number; refreshedAt: number };
  head: JournalWake;
  instance: string;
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
  backup?: { decryptionKey: string | null; publicKey: string; session: KeyBackupSession };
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
  const eventReads: string[] = [];
  const failNextState = new Set<string>();
  const http = await listenLocal(async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/wakes") {
      wakes.push(...((await req.json()) as JournalWake[]));
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/sync")) cursors.push(url.searchParams.get("since"));
    if (url.pathname.includes("/event/"))
      eventReads.push(decodeURIComponent(url.pathname.split("/").at(-1)!));
    const roomState = url.pathname.match(/\/rooms\/([^/]+)\/state$/);
    if (roomState && failNextState.delete(decodeURIComponent(roomState[1])))
      return Response.json({ errcode: "M_UNKNOWN" }, { status: 503 });
    return handle(req);
  });
  const server = createFakeHomeserver({
    session: { ...owner, homeserver: http.origin },
    syncWire: { roomsFirst: true, chunkSize: 32768, seed: 42 },
  });
  handle = server.handle;
  server.addDevice(bridge);
  return { server, wakes, cursors, eventReads, failNextState, http };
}

void test(
  "real workerd alarm replays a truncated cursor, delivers keys first and restores encrypted news and queue hints across restart",
  { timeout: 130_000 },
  async (t) => {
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
    const unrelated = "!unrelated-backup:test";
    const otherBridge = "@other-bridge:test";
    server.addRoom(unrelated, {
      encrypted: true,
      creator: otherBridge,
      members: [member, bridge.userId],
      bridge: { bridgebot: otherBridge, protocol: { id: "signal" } },
    });
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = {
      workers: [config],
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
      await t.test("backup does not make an unrelated Megolm owner acceptable", async () => {
        const [thirdParty] = await call<Share[]>(peer, "/bridge/share", {
          rooms: [unrelated],
          message: "placeholder",
          makeBackup: true,
          backupPublicKey: backup.publicKey,
          sender: member,
        });
        const thirdPartyBackup = thirdParty.backup;
        assert.ok(thirdPartyBackup);
        assert.equal(thirdPartyBackup.publicKey, backup.publicKey);
        const thirdPartySession = thirdParty.wire.content.session_id;
        assert.equal(typeof thirdPartySession, "string");
        server.putBackupSession(
          unrelated,
          thirdPartySession as string,
          thirdPartyBackup.session,
          version,
        );
        server.injectTimelineEvent(unrelated, thirdParty.wire);
        await call(account, "/tick");
        const disposition = await waitFor(
          async () =>
            (
              await call<{ event_id: string; disposition: string }[]>(account, "/dispositions")
            ).find(({ event_id }) => event_id === thirdParty.wire.event_id),
          (value) => value !== undefined,
        );
        assert.equal(disposition?.disposition, "invalid:sender_mismatch");
      });
    } finally {
      await Promise.all([accounts.close(), peers.close(), http.close()]);
    }
  },
);

void test(
  "workerd replays pre-upgrade bridge failures and refuses unrelated Olm owners",
  { timeout: 130_000 },
  async () => {
    const { server, http, eventReads, failNextState } = await fixture();
    const member = "@remote-member:test";
    const alternate = "@second-bridge:test";
    const genuine = ["!legacy:test", "!pending:test", "!orphan:test", "!expired:test"];
    const plain = "!unbridged:test";
    const forged = "!wrong-bridge:test";
    const claim = "!uncorroborated:test";
    const dispute = "!disputed:test";
    const bridgeState = { bridgebot: bridge.userId, protocol: { id: "whatsapp" } };
    for (const room of genuine)
      server.addRoom(room, {
        encrypted: true,
        creator: bridge.userId,
        members: [member],
        bridge: bridgeState,
      });
    server.addRoom(plain, { encrypted: true, members: [bridge.userId, member] });
    server.addRoom(forged, {
      encrypted: true,
      creator: alternate,
      members: [bridge.userId, member],
      bridge: { bridgebot: alternate, protocol: { id: "signal" } },
    });
    server.addRoom(claim, {
      encrypted: true,
      creator: owner.userId,
      members: [bridge.userId, member],
      bridge: bridgeState,
    });
    server.addRoom(dispute, {
      encrypted: true,
      creator: bridge.userId,
      members: [alternate, member],
      bridge: bridgeState,
    });
    server.injectTimelineEvent(dispute, {
      type: "uk.half-shot.bridge",
      sender: bridge.userId,
      state_key: "other",
      content: { bridgebot: alternate, protocol: { id: "signal" } },
    });
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = {
      workers: [config],
      vars: { MATRIX_ORIGIN: http.origin },
      readyTimeoutMs: 55_000,
    };
    try {
      let account = await accounts.start(options);
      const peer = await peers.start(options);
      await call(account, "/start");
      await call(account, "/tick");
      await waitFor(
        () => call<State>(account, "/status"),
        ({ coverage }) => coverage.state === "covered",
      );
      const rooms = [...genuine, plain, forged, claim, dispute];
      const shared = await call<Share[]>(peer, "/bridge/share", {
        rooms,
        message: "Bridge proof",
        sender: member,
      });
      const [legacy, pending, orphan, expired, unbridged, wrong, unconfirmed, disputed] = shared;
      pending.wire.sender = owner.userId;
      expired.wire.origin_server_ts = Date.now() - 8 * 86_400_000;
      const recoveryRows = [legacy, pending, orphan, expired, wrong].map(({ wire }) => {
        const index = shared.findIndex((item) => item.wire === wire);
        return {
          roomId: rooms[index],
          id: wire.event_id,
          sender: wire.sender,
          sessionId: wire.content.session_id,
          disposition:
            index === 0
              ? "invalid:sender_mismatch"
              : index === 1 || index === 2
                ? "missing_key"
                : "invalid",
          pending: index === 1,
        };
      });
      await call(account, "/seed-legacy-crypto", {
        keys: shared.flatMap(({ keys }) => keys),
        rows: recoveryRows,
      });
      for (const [index, { wire }] of shared.entries())
        server.injectTimelineEvent(rooms[index], wire);
      // A correctly matched ordinary-room sender still works without any bridge state.
      const [ordinary] = await call<Share[]>(peer, "/bridge/share", {
        rooms: [plain],
        message: "Ordinary direct key",
      });
      server.injectTimelineEvent(plain, ordinary.wire);
      await account.stop();
      account = await accounts.start(options);
      failNextState.add(genuine[1]);
      await call(account, "/resume-shadow");
      const dispositions = () =>
        call<{ event_id: string; disposition: string }[]>(account, "/dispositions");
      await waitFor(
        dispositions,
        (rows) =>
          [legacy, pending, orphan, ordinary].every(({ wire }) =>
            rows.some((row) => row.event_id === wire.event_id && row.disposition === "message"),
          ) &&
          [unbridged, wrong, unconfirmed, disputed].every(({ wire }) =>
            rows.some(
              (row) =>
                row.event_id === wire.event_id && row.disposition === "invalid:sender_mismatch",
            ),
          ),
      );
      assert.equal(failNextState.size, 0);
      assert.ok(eventReads.filter((id) => id === pending.wire.event_id).length >= 2);
      const journal = (await call<JournalPage>(account, "/changes", { after: 0 })).entries;
      assert.equal(journal.length, 4);
      assert.deepEqual(
        new Map(journal.map(({ eventId, sender, isMe }) => [eventId, { sender, isMe }])),
        new Map([
          [legacy.wire.event_id, { sender: member, isMe: false }],
          [pending.wire.event_id, { sender: owner.userId, isMe: true }],
          [orphan.wire.event_id, { sender: member, isMe: false }],
          [ordinary.wire.event_id, { sender: bridge.userId, isMe: false }],
        ]),
      );
      assert.equal(journal.find(({ eventId }) => eventId === pending.wire.event_id)?.seq, 1);
      const reads = () => eventReads.filter((id) => id === wrong.wire.event_id).length;
      assert.equal(reads(), 1);
      await account.stop();
      account = await accounts.start(options);
      await call(account, "/tick");
      await waitFor(
        () => call<State>(account, "/status"),
        ({ coverage }) => coverage.state === "covered",
      );
      assert.equal(reads(), 1);
      assert.deepEqual(
        (await call<JournalPage>(account, "/changes", { after: 0 })).entries,
        journal,
      );
    } finally {
      await Promise.all([accounts.close(), peers.close(), http.close()]);
    }
  },
);

void test(
  "profiles real account directory streaming and a 2,400-room crypto store in workerd",
  { timeout: 155_000 },
  async (t) => {
    const inspector = await reserveInspector(config);
    const { server, http } = await fixture();
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = {
      workers: [config],
      inspectorPort: inspector.port,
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
      const peer = await peers.start({ ...options, inspectorPort: undefined });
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
      const { result: stats, peak } = await sampleHeap(inspector.url, async () => {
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
      await Promise.all([accounts.close(), peers.close(), http.close()]);
    }
  },
);

void test(
  "workerd alarm carries sync forward from saved state after object eviction",
  { timeout: 90_000 },
  async () => {
    const { server, cursors, http } = await fixture();
    const room = "!evict-sync:test";
    const member = "@member:example.test";
    server.addRoom(room, { members: [member] });
    const accounts = await createWorkerdHarness();
    const options = {
      workers: [config],
      vars: { MATRIX_ORIGIN: http.origin },
      readyTimeoutMs: 45_000,
    };
    try {
      const account = await accounts.start(options);
      const status = () => call<State>(account, "/status");
      await call(account, "/start");
      await waitFor(status, (value) => value.coverage.state === "covered");

      server.injectTimelineEvent(room, {
        event_id: "$before-evict",
        type: "m.room.message",
        sender: member,
        content: { msgtype: "m.text", body: "before eviction" },
        origin_server_ts: Date.now(),
      });
      await call(account, "/wake");
      await waitFor(
        () => call<JournalPage>(account, "/changes", { after: 0 }),
        (page) => page.entries.some((entry) => entry.eventId === "$before-evict"),
      );
      const before = await status();
      const cursorsBefore = cursors.length;

      // Evict the Durable Object instance in-process via ctx.abort().
      await account.fetch(account.origin + "/evict", { method: "POST" }).catch(() => undefined);

      server.injectTimelineEvent(room, {
        event_id: "$after-evict",
        type: "m.room.message",
        sender: member,
        content: { msgtype: "m.text", body: "after eviction" },
        origin_server_ts: Date.now(),
      });
      await call(account, "/wake");
      const page = await waitFor(
        () => call<JournalPage>(account, "/changes", { after: 0 }),
        (result) => result.entries.some((entry) => entry.eventId === "$after-evict"),
      );
      const after = await status();
      assert.notEqual(after.instance, before.instance);
      assert.equal(after.coverage.state, "covered");
      assert.deepEqual(
        page.entries.map(({ seq, rev, eventId, text }) => [seq, rev, eventId, text]),
        [
          [1, 1, "$before-evict", "before eviction"],
          [2, 2, "$after-evict", "after eviction"],
        ],
      );
      const postEvictCursors = cursors.slice(cursorsBefore);
      assert.ok(postEvictCursors.length >= 1);
      assert.ok(
        postEvictCursors.every((cursor) => cursor !== null),
        JSON.stringify({ postEvictCursors }),
      );
    } finally {
      await Promise.all([accounts.close(), http.close()]);
    }
  },
);
