import assert from "node:assert/strict";
import {
  isRecord,
  type JsonObject,
  type MatrixIdentity,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { Faults, readFakeObject } from "@-/ai.leonsilicon.testing.beeper-integrations";
import type { OutboundRoom } from "#outbound";
import { backupVersion, owner } from "#test-values";

export class KeyServer {
  readonly faults = new Faults();
  readonly devices = new Map<string, Record<string, JsonObject>>();
  readonly keys = new Map<string, Record<string, unknown>>();
  readonly rooms = new Map<string, OutboundRoom>();
  readonly toDevice = new Map<string, JsonObject[]>();
  readonly shares = new Map<string, string>();
  readonly shareAttempts: string[] = [];
  readonly claims: string[] = [];
  readonly queries: string[][] = [];
  readonly uploads: string[] = [];
  readonly backups = new Map<string, Map<string, JsonObject>>();
  readonly claimUnavailable = new Set<string>();
  publicKey = "";
  version = backupVersion;

  drain(who: MatrixIdentity) {
    const key = JSON.stringify([who.userId, who.deviceId]);
    const messages = this.toDevice.get(key) ?? [];
    this.toDevice.delete(key);
    return messages;
  }

  serve = (request: Request) => this.faults.dispatch(request, (req) => this.#serve(req));

  async #serve(request: Request) {
    const url = new URL(request.url);
    const base = "/_matrix/client/v3/";
    const path = url.pathname.slice(base.length);
    assert.ok(url.pathname.startsWith(base));
    const user = request.headers.get("x-user");
    const device = request.headers.get("x-device");
    assert.ok(user && device);
    const identity = JSON.stringify([user, device]);
    if (request.method === "GET") {
      if (path === "room_keys/version")
        return Response.json({
          version: this.version,
          algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
          auth_data: { public_key: this.publicKey },
        });
      const [prefix, main, ...parts] = path.split("/");
      if (prefix === "room_keys" && main === "keys") {
        assert.equal(url.searchParams.get("version"), this.version);
        const session = this.backups
          .get(decodeURIComponent(parts[0]))
          ?.get(decodeURIComponent(parts[1]));
        return session
          ? Response.json(session)
          : Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
      }
      if (prefix === "rooms") {
        const room = this.rooms.get(decodeURIComponent(main));
        if (!room) return Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 });
        if (parts[0] === "joined_members")
          return Response.json({
            joined: Object.fromEntries(room.joinedUsers.map((id) => [id, {}])),
          });
        if (parts[1] === "m.room.encryption")
          return Response.json({
            algorithm: room.algorithm,
            rotation_period_ms: room.rotationPeriodMs,
            rotation_period_msgs: room.rotationPeriodMessages,
          });
        if (parts[1] === "m.room.history_visibility")
          return Response.json({ history_visibility: room.historyVisibility });
      }
      throw new Error("Unexpected Matrix crypto read");
    }

    const body = await readFakeObject(request);
    if (path === "keys/upload") {
      this.uploads.push(identity);
      if (isRecord(body.device_keys)) {
        assert.equal(body.device_keys.user_id, user);
        assert.equal(body.device_keys.device_id, device);
        if (!this.devices.has(user)) this.devices.set(user, {});
        this.devices.get(user)![device] = body.device_keys as JsonObject;
      }
      const keys = this.keys.get(identity) ?? {};
      if (isRecord(body.one_time_keys)) Object.assign(keys, body.one_time_keys);
      this.keys.set(identity, keys);
      return Response.json({
        one_time_key_counts: { signed_curve25519: Object.keys(keys).length },
      });
    }
    if (path === "keys/query") {
      assert.ok(isRecord(body.device_keys));
      const users = Object.keys(body.device_keys);
      if (user === owner.userId && device === owner.deviceId) this.queries.push(users);
      return Response.json({
        device_keys: Object.fromEntries(users.map((id) => [id, this.devices.get(id) ?? {}])),
        failures: {},
      });
    }
    if (path === "keys/claim") {
      assert.ok(isRecord(body.one_time_keys));
      const users: Record<string, Record<string, unknown>> = {};
      for (const [name, devices] of Object.entries(body.one_time_keys)) {
        assert.ok(isRecord(devices));
        users[name] = {};
        for (const id of Object.keys(devices)) {
          const recipient = JSON.stringify([name, id]);
          this.claims.push(recipient);
          if (this.claimUnavailable.has(id)) continue;
          const keys = this.keys.get(recipient) ?? {};
          const first = Object.keys(keys)[0];
          if (first) {
            users[name][id] = { [first]: keys[first] };
            delete keys[first];
          }
        }
      }
      return Response.json({ one_time_keys: users, failures: {} });
    }
    if (path.startsWith("sendToDevice/")) {
      const [, type, txn] = path.split("/").map(decodeURIComponent);
      const transaction = JSON.stringify([user, device, type, txn]);
      this.shareAttempts.push(transaction);
      const content = JSON.stringify(body);
      if (this.shares.has(transaction)) {
        assert.equal(this.shares.get(transaction), content);
        return Response.json({});
      }
      assert.ok(isRecord(body.messages));
      for (const [name, devices] of Object.entries(body.messages)) {
        assert.ok(isRecord(devices));
        for (const [id, event] of Object.entries(devices)) {
          assert.ok(isRecord(event));
          const recipient = JSON.stringify([name, id]);
          const queue = this.toDevice.get(recipient) ?? [];
          queue.push({ type, sender: user, content: event as JsonObject });
          this.toDevice.set(recipient, queue);
        }
      }
      this.shares.set(transaction, content);
      return Response.json({});
    }
    if (path === "room_keys/keys") {
      assert.equal(request.method, "PUT");
      assert.equal(url.searchParams.get("version"), this.version);
      assert.ok(isRecord(body.rooms));
      for (const [room, entry] of Object.entries(body.rooms)) {
        assert.ok(isRecord(entry) && isRecord(entry.sessions));
        const sessions = this.backups.get(room) ?? new Map<string, JsonObject>();
        for (const [id, session] of Object.entries(entry.sessions)) {
          assert.ok(isRecord(session) && typeof session.first_message_index === "number");
          const old = sessions.get(id)?.first_message_index;
          if (typeof old !== "number" || session.first_message_index <= old)
            sessions.set(id, session as JsonObject);
        }
        this.backups.set(room, sessions);
      }
      return Response.json({
        count: [...this.backups.values()].reduce((n, values) => n + values.size, 0),
        etag: "test",
      });
    }
    throw new Error("Unexpected Matrix crypto write");
  }
}
