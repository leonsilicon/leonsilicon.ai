import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { DeviceStatus } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  dropReply,
  offlineFetch,
  readFakeObject,
  type FakeHandler,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { runCommand } from "@-/com.npmjs.citty-universal";
import { createInboxCommand } from "#command";
import { keys, secretStore } from "#__tests__/vectors";

test("hidden email and recovery input, lost handover response, cross-signing, mode and pusher controls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "beeper-cli-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = secretStore();
  const adminOrigin = "https://worker.example.test";
  const identity = { userId: keys.user_id, deviceId: keys.device_id };
  let deviceState: DeviceStatus = { state: "empty" };
  let setup: unknown;
  let created = 0;
  let uploads = 0;
  let installerCalls = 0;
  let mode = "off";
  let generation = 0;
  let pusherEnabled = false;
  let wrongBackup = true;

  const handlers = new Map<string, FakeHandler>([
    [
      "https://api.beeper.com",
      async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/user/login") return Response.json({ request: "fake-challenge" });
        const data = await readFakeObject(request);
        assert.equal(data.appType, "pickle");
        assert.equal(data.request, "fake-challenge");
        if (path === "/user/login/email") {
          assert.equal(data.email, "owner@example.test");
          return Response.json({});
        }
        assert.equal(path, "/user/login/response");
        assert.equal(data.response, "778899");
        return Response.json({ token: "fake-login-token" });
      },
    ],
    [
      "https://matrix.beeper.com",
      async (request) => {
        assert.equal(new URL(request.url).pathname, "/_matrix/client/v3/login");
        assert.equal((await readFakeObject(request)).token, "fake-login-token");
        created++;
        return Response.json({ ...keys, access_token: "fake-access-token" });
      },
    ],
    [
      adminOrigin,
      async (request) => {
        assert.equal(request.headers.get("authorization"), "Bearer fake-admin");
        const path = new URL(request.url).pathname;
        switch (path) {
          case "/admin/status":
            return Response.json({
              device: deviceState,
              mode,
              generation,
              pusherEnabled,
              private: "forbidden-status-data",
            });
          case "/admin/session": {
            assert.equal(request.method, "PUT");
            const body = await readFakeObject(request);
            if (setup === undefined) {
              setup = body;
              deviceState = { state: "pending", identity, stage: "verification" };
              return dropReply();
            }
            assert.deepEqual(body, setup);
            return Response.json(deviceState);
          }
          case "/admin/device":
            return Response.json(keys);
          case "/admin/backup-version":
            return Response.json(
              wrongBackup
                ? { ...fixture.backupVersion, publicKey: Buffer.alloc(32).toString("base64") }
                : fixture.backupVersion,
            );
          case "/admin/signatures": {
            uploads++;
            const body = await readFakeObject(request);
            const user = body[identity.userId] as Record<string, Record<string, unknown>>;
            const { signatures, ...signed } = user[identity.deviceId]!;
            const publicKey = createPublicKey(fixture.selfSigning.privateKey);
            const id = `ed25519:${Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")
              .toString("base64")
              .replace(/=+$/, "")}`;
            const signature = Buffer.from(
              (signatures as Record<string, Record<string, string>>)[identity.userId]![id]!,
              "base64",
            );
            assert.equal(
              verify(
                null,
                Buffer.from(
                  JSON.stringify({
                    algorithms: signed.algorithms,
                    device_id: signed.device_id,
                    keys: {
                      "curve25519:JAWS": "curve25519-public-key",
                      "ed25519:JAWS": "ed25519-public-key",
                    },
                    user_id: signed.user_id,
                  }),
                ),
                publicKey,
                signature,
              ),
              true,
            );
            return new Response(null, { status: 204 });
          }
          case "/admin/backup-key": {
            installerCalls++;
            assert.equal(request.method, "PUT");
            const body = await readFakeObject(request);
            assert.equal(body.version, fixture.backupVersion.version);
            assert.deepEqual(Buffer.from(String(body.base64), "base64"), fixture.backupKey);
            deviceState = {
              state: "verified",
              identity,
              backupVersion: String(body.version),
              verifiedAt: 123,
            };
            return Response.json(deviceState);
          }
          case "/admin/pusher":
            assert.equal(request.method, "PUT");
            pusherEnabled = (await readFakeObject(request)).enabled === true;
            return Response.json({ enabled: pusherEnabled });
          case "/admin/mode": {
            const body = await readFakeObject(request);
            assert.equal(body.expectedGeneration, generation);
            if (body.mode === "live") assert.deepEqual(body.consumers, { whatsapp2slack: true });
            mode = String(body.mode);
            generation++;
            return Response.json({
              mode,
              generation,
              fenced: mode !== "live",
              ambiguousOperations: [],
            });
          }
          default:
            assert.ok(path.startsWith("/admin/account-data/"));
            return Response.json(fixture.accountData[decodeURIComponent(path.split("/").at(-1)!)]);
        }
      },
    ],
  ]);
  const output: string[] = [];
  const errors: string[] = [];
  let failures = 0;
  async function call(args: string[], input?: string) {
    await runCommand(
      createInboxCommand({
        env: {
          XDG_CONFIG_HOME: root,
          BEEPER_INBOX_URL: adminOrigin,
          BEEPER_INBOX_ADMIN_TOKEN: "fake-admin",
        },
        fetch: offlineFetch(handlers),
        stdin: Readable.from(input ? [input + "\n"] : []),
        stdout: (line) => output.push(line),
        stderr: (line) => errors.push(line),
        fail: () => {
          failures++;
        },
      }),
      { rawArgs: args },
    );
  }
  await call(["login", "start", "--email", "owner@example.test"]);
  await call(["login", "finish"], "778899");
  assert.equal(failures, 1);
  const checkpoint = join(root, "beeper-inbox", "pending-login.json");
  assert.equal((await stat(checkpoint)).mode & 0o777, 0o600);
  await call(["login", "finish"]);
  assert.equal(created, 1);
  await assert.rejects(stat(checkpoint), { code: "ENOENT" });
  await call(["verify"], fixture.recovery);
  assert.equal(uploads, 0);
  assert.equal(installerCalls, 0);
  wrongBackup = false;
  await call(["verify"], fixture.recovery);
  assert.equal(uploads, 1, errors.join("\n"));
  assert.equal(installerCalls, 1);
  await call(["mode", "shadow", "--generation", "0"]);
  await call(["pusher", "on"]);
  await call(["pusher", "off"]);
  await call(["mode", "live", "--generation", "1"]);
  await call(["mode", "live", "--generation", "1", "--enable", "whatsapp2slack", "--yes"]);
  await call(["mode", "off", "--generation", "2"]);
  await call(["status"]);
  assert.equal(failures, 3);
  assert.match(output.at(-1)!, /"state":"verified"/);
  assert.match(output.at(-1)!, /"pusherEnabled":false/);
  for (const secret of [
    "fake-login-token",
    "fake-access-token",
    fixture.recovery,
    "778899",
    "forbidden-status-data",
  ]) {
    assert.ok(!output.join("\n").includes(secret) && !errors.join("\n").includes(secret));
  }
});
