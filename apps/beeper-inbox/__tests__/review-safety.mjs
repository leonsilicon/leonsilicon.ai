import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createWorkerdHarness } from "@-/ai.leonsilicon.testing.beeper-integrations";

test("bootstrap handlers serve only health and inactive responses without credentials", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.wrangler/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "bootstrap-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(dir, "feed-probe.json");
  await writeFile(
    probe,
    JSON.stringify({
      name: "bootstrap-review-probe",
      main: "feed-probe.mjs",
      compatibility_date: "2026-11-11",
      services: [{ binding: "FEED", service: "beeper-to-slack" }],
    }),
  );
  await writeFile(
    join(dir, "feed-probe.mjs"),
    `export default { fetch(request, env) {
      return new URL(request.url).pathname === "/healthz"
        ? new Response("ready") : env.FEED.fetch(request);
    }};`,
  );
  const profiles = {
    "beeper-inbox": [
      ["GET", "/healthz", 200],
      ["GET", "/", 404],
      ["POST", "/_matrix/push/v1/notify", 503],
      ["POST", "/mcp", 401],
      ["GET", "/admin/status", 401],
      ["POST", "/routes/codex", 401],
    ],
    "beeper-to-slack": [
      ["GET", "/", 404],
      ["POST", "/admin/deliveries", 404],
    ],
    slack22grokbot: [
      ["GET", "/healthz", 200],
      ["GET", "/", 404],
      ["POST", "/mcp", 401],
      ["POST", "/slack/interactivity", 503],
      ["POST", "/repair/request", 401],
      ["POST", "/box/enroll", 503],
    ],
  };
  for (const [app, routes] of Object.entries(profiles)) {
    const harness = await createWorkerdHarness();
    try {
      const config = `apps/${app}/wrangler.bootstrap.jsonc`;
      const runtime = await harness.start({
        configs: app === "beeper-to-slack" ? [probe, config] : [config],
      });
      for (const [method, path, status] of routes) {
        const response = await runtime.fetch(new URL(path, runtime.origin), {
          method,
          ...(method === "POST"
            ? {
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: "{}",
              }
            : {}),
        });
        const body = await response.text();
        assert.equal(response.status, status, `${app} ${method} ${path} ${body}`);
        if (path === "/healthz") assert.equal(JSON.parse(body).up, true);
      }
    } finally {
      await harness.close();
    }
  }
});

test("inbox reader bindings do not return a raw account capability", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.wrangler/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "safety-review-"));
  const harness = await createWorkerdHarness();
  t.after(async () => {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  });

  const common = {
    compatibility_date: "2026-11-11",
    compatibility_flags: ["nodejs_compat"],
  };
  const inbox = join(dir, "inbox.json");
  const caller = join(dir, "caller.json");
  await writeFile(
    inbox,
    JSON.stringify({
      ...common,
      name: "review-inbox",
      main: fileURLToPath(new URL("../worker.ts", import.meta.url)),
      vars: { BEEPER_INBOX_ADMIN_TOKEN: "synthetic-admin" },
      durable_objects: { bindings: [{ name: "ACCOUNT", class_name: "BeeperAccount" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["BeeperAccount"] }],
    }),
  );
  await writeFile(
    caller,
    JSON.stringify({
      ...common,
      name: "review-caller",
      main: "caller.mjs",
      services: [
        { binding: "FEEDS", service: "review-inbox", entrypoint: "BeeperFeedReader" },
        { binding: "GROK", service: "review-inbox", entrypoint: "GrokInbox" },
        { binding: "ADMIN_HTTP", service: "review-inbox" },
      ],
    }),
  );
  await writeFile(
    join(dir, "caller.mjs"),
    `
export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/healthz") return new Response("ok");
    const peers = [env.FEEDS, env.GROK];
    const modes = await Promise.all(peers.map((peer) => peer.mode()));
    const hasAccount = await Promise.all(peers.map(async (peer) => {
      try {
        using account = await peer.account;
        return account != null;
      } catch {
        return false;
      }
    }));
    const denied = await Promise.all(peers.map(async (peer) => {
      try {
        await peer.status();
        return false;
      } catch {
        return true;
      }
    }));
    const heads = await Promise.all(peers.map((peer) => peer.journalHead()));
    const preflight = (headers) => env.ADMIN_HTTP.fetch(new Request(
      "https://review-inbox.invalid/admin/setup/preflight", { headers }
    ));
    const unauth = await preflight({});
    const invalidSetup = await preflight({ authorization: "Bearer synthetic-admin" });
    return Response.json({ modes, hasAccount, denied, heads, preflight: [unauth.status, invalidSetup.status] });
  },
};
`,
  );
  const runtime = await harness.start({ configs: [caller, inbox], readyTimeoutMs: 60_000 });
  const response = await runtime.fetch(runtime.origin + "/check");
  assert.equal(response.status, 200, runtime.diagnostics());
  const { modes, hasAccount, denied, heads, preflight } = await response.json();
  assert.deepEqual(modes, [
    { mode: "off", generation: 0 },
    { mode: "off", generation: 0 },
  ]);
  assert.deepEqual(hasAccount, [false, false]);
  assert.deepEqual(denied, [true, true]);
  assert.deepEqual(heads, peersAtZero());
  assert.deepEqual(preflight, [401, 503]);
});

function peersAtZero() {
  return Array.from({ length: 2 }, () => ({
    version: 1,
    head: 0,
    generation: 0,
    directoryRevision: 0,
  }));
}

test("migration payloads expire off, promotion receipts survive, and oversized consumers fail before local replacement", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.wrangler/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "migration-retention-"));
  const harness = await createWorkerdHarness();
  t.after(async () => {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  });
  const config = join(dir, "migration.json");
  await writeFile(
    config,
    JSON.stringify({
      compatibility_date: "2026-11-11",
      compatibility_flags: ["nodejs_compat"],
      name: "migration-fixture",
      main: fileURLToPath(new URL("retention-worker.mjs", import.meta.url)),
      durable_objects: {
        bindings: [
          { name: "MIGRATION", class_name: "MigrationFixture" },
          { name: "RETENTION", class_name: "AccountRetentionFixture" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["MigrationFixture", "AccountRetentionFixture"] },
      ],
      r2_buckets: [{ binding: "BEEPER_ATTACHMENTS", bucket_name: "retention-fixture" }],
      vars: {
        BEEPER_GROK_RESERVATIONS_PER_HOUR: "1",
        BEEPER_INBOX_BRIDGE_ROOMS: JSON.stringify({ "!approved:matrix.test": { network: "grok" } }),
      },
    }),
  );
  const runtime = await harness.start({ configs: [config], readyTimeoutMs: 60_000 });
  const response = await runtime.fetch(runtime.origin + "/check");
  assert.equal(response.status, 200, runtime.diagnostics());
  assert.deepEqual(await response.json(), {
    before: [false, false, false, true],
    snapshots: [{ dataset: "fresh" }],
    frozen: 0,
    records: [{ id: "valid.journal" }],
    receipts: { id: "promoted.journal", state: "promoted", received: [0] },
    rejected: true,
    journalChecks: 0,
    active: null,
    journal: "keep",
  });
  const seeded = await runtime.fetch(runtime.origin + "/seed");
  assert.equal(seeded.status, 200);
  assert.deepEqual(await seeded.json(), ["allowed", "refused"]);
  await runtime.stop();
  const reopened = await harness.start({ configs: [config], readyTimeoutMs: 60_000 });
  const expired = await reopened.fetch(reopened.origin + "/expire");
  assert.equal(expired.status, 200, reopened.diagnostics());
  assert.deepEqual(await expired.json(), {
    mode: { mode: "off", generation: 0 },
    active: { dataset: "partial" },
    journal: 0,
    receipt: {
      payload_hash: "stable-digest",
      txn_id: "stable-txn",
      status: "unknown",
      wire_payload: null,
    },
    attachment: false,
  });
  const reservations = await reopened.fetch(reopened.origin + "/reservations");
  assert.equal(reservations.status, 200);
  assert.deepEqual(await reservations.json(), ["allowed", "refused", "refused"]);
});

test("the runbook shadow abort fences and drains only the Worker", () => {
  const runbook = readFileSync(
    new URL("../../beeperd/SERVERLESS-RUNBOOK.md", import.meta.url),
    "utf8",
  );
  const branch = runbook
    .split("## Abort a shadow-only attempt\n")[1]
    ?.split("\n## Roll back and retire")[0];
  const fence = branch?.match(
    /\x60\x60\x60bash\n(\s*# Checked shadow-only fence and drain[\s\S]*?)\x60\x60\x60/,
  )?.[1];
  const remove = branch?.match(
    /\x60\x60\x60bash\n(\s*# Checked shadow pusher removal[\s\S]*?)\x60\x60\x60/,
  )?.[1];
  const revoked = branch?.match(
    /\x60\x60\x60bash\n(\s*# Check inactive callbacks after verified provider revocation[\s\S]*?)\x60\x60\x60/,
  )?.[1];
  assert.ok(fence && remove && revoked && branch);
  assert.doesNotMatch(branch, /stop_checked|writer-fence|wrangler|deploy:|rollback-fence/);
  const run = (sends, providerRevoked = false, pusherEnabled = false) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
    set -euo pipefail
    WORKER_USER='@fixture:test' WORKER_DEVICE=SHADOW
    change_mode() { test "$*" = off && echo 1; }
    inbox() {
      printf '%s\\n' "$*" >&2
      case "$*" in
        drain-account) echo '{"inFlight":0,"sends":${JSON.stringify(sends)},"accountData":[],"downstream":[]}' ;;
        'pusher off') ${providerRevoked ? "return 1" : `echo '{"enabled":false}'`} ;;
        status) echo '{"mode":"off","pusherEnabled":${pusherEnabled},"device":{"identity":{"deviceId":"SHADOW","userId":"@fixture:test"}}}' ;;
        *) return 41 ;;
      esac
    }
    ${fence}
    ${providerRevoked ? revoked : remove}
  `,
      ],
      { encoding: "utf8" },
    );
  const drained = run([]);
  assert.equal(drained.status, 0);
  assert.equal(drained.stderr, "drain-account\npusher off\n");
  const ambiguous = run(["fixture-send"]);
  assert.equal(ambiguous.status, 1);
  assert.equal(ambiguous.stderr, "drain-account\n");
  const alreadyRevoked = run([], true);
  assert.equal(alreadyRevoked.status, 0, alreadyRevoked.stderr);
  assert.match(alreadyRevoked.stderr, /pusher off\n.*\nstatus\n$/);
  assert.equal(run([], true, true).status, 1);
});

test("runbook transition script checks the fresh generation and stops an ambiguous rollback", () => {
  const runbook = readFileSync(
    new URL("../../beeperd/SERVERLESS-RUNBOOK.md", import.meta.url),
    "utf8",
  );
  const scripts = [...runbook.matchAll(/\x60\x60\x60bash\n([\s\S]+?)\n\s*\x60\x60\x60/g)].map(
    ([, script]) => script.trimStart(),
  );
  const functions = scripts.find((script) => script.startsWith("# Checked mode commands"));
  const rollback = scripts.find((script) => script.startsWith("# Checked rollback fence"));
  assert.ok(functions && rollback);
  const run = (ambiguous) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
    ${functions}
    inbox() {
      case "$*" in
        status) printf '%s\\n' '{"mode":"live","generation":18}' ;;
        "mode off --generation 18 --rollback-fence --disable "*) printf '%s\\n' '{"mode":"off","generation":19,"fenced":${!ambiguous},"ambiguousOperations":${ambiguous ? '["grok"]' : "[]"}}' ;;
        "pusher off") printf '{"enabled":false}\\n' ;;
        "drain-account") return 0 ;;
        "migration export-go "*) node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" ;;
        *) return 41 ;;
      esac
    }
    ${rollback}
    printf '%s\\n' "$OFF_GEN"
    GO_HOME="old home" PRIVATE_RUN="private run" CODEX_DBS="first db,second db" REPAIR_DIR="repair dir" export_go final-go "$OFF_GEN"
  `,
      ],
      { encoding: "utf8" },
    );
  const success = run(false);
  assert.equal(success.status, 0, success.stderr);
  const [, generation, args] = success.stdout.trim().split("\n");
  assert.equal(generation, "19");
  assert.deepEqual(JSON.parse(args), [
    "migration",
    "export-go",
    "--source",
    "old home",
    "--output",
    "private run/final-go",
    "--generation",
    "19",
    "--codex",
    "first db,second db",
    "--repair",
    "repair dir",
  ]);
  const blocked = run(true);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.equal(blocked.stdout, "");

  const refused = spawnSync(
    "bash",
    [
      "-c",
      `${functions}
      inbox() {
        if [ "$1" = status ]; then printf '%s\\n' '{"mode":"off","generation":18}'
        else printf '%s\\n' '{"mode":"live","generation":19,"ambiguousOperations":["grok"]}'
        fi
      }
      fake_stop() { printf '%s\\n' '{"stopped":false,"pid":321}'; }
      if change_mode live --yes --enable whatsapp2slack; then exit 10; fi
      if BEEPERD_BIN=fake_stop GO_HOME=/fake OLD_SOCKET=/fake/socket stop_checked; then exit 11; fi
    `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(refused.status, 0, refused.stderr);
});

test("runbook rollback installs the single Codex owner, retires stale sidecars and applies explicit removals", () => {
  const runbook = readFileSync(
    new URL("../../beeperd/SERVERLESS-RUNBOOK.md", import.meta.url),
    "utf8",
  );
  const script = [...runbook.matchAll(/\x60\x60\x60bash\n([\s\S]+?)\n\s*\x60\x60\x60/g)]
    .map(([, body]) =>
      body
        .split("\n")
        .map((line) => line.replace(/^   /, ""))
        .join("\n"),
    )
    .find((body) => body.startsWith("# Checked rollback installation"));
  assert.ok(script);
  const dir = mkdtempSync(join(tmpdir(), "beeper-rollback-runbook-"));
  const paths = {
    PRIVATE_RUN: dir,
    GO_HOME: join(dir, "old home"),
    ROLLBACK_BACKUP: join(dir, "backup"),
    ROLLBACK_CODEX_DB: join(dir, "first producer", "codex.db"),
    REPAIR_DIR: join(dir, "external repair"),
  };
  const retired = join(dir, "second producer", "codex.db");
  try {
    for (const file of ["state/inbox.db", "agent-threads/codex.db"]) {
      const target = join(dir, "restore", file);
      mkdirSync(join(target, ".."), { recursive: true });
      const db = new DatabaseSync(target);
      db.exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('restored')");
      db.close();
    }
    const repair = join(paths.REPAIR_DIR, "repair-status.json");
    const protectedFile = join(paths.GO_HOME, "state/session.json");
    for (const file of [
      protectedFile,
      repair,
      paths.ROLLBACK_CODEX_DB,
      retired,
      retired + "-shm",
      paths.ROLLBACK_CODEX_DB + "-wal",
    ]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "original");
    }
    const removals = join(dir, "restore/removed-state.json");
    const apply = () =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -eu
        stop_checked() { return 0; }
        flock() { test "$1" = -n && test "$2" = "$GO_HOME/state/owner.lock" || return 1; shift 2; "$@"; }
        ${script}`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, ...paths, CODEX_DBS: `${paths.ROLLBACK_CODEX_DB},${retired}` },
        },
      );
    writeFileSync(removals, JSON.stringify(["state/session.json"]));
    assert.notEqual(apply().status, 0);
    assert.equal(existsSync(paths.ROLLBACK_BACKUP), false);
    writeFileSync(removals, JSON.stringify(["slack22grokbot/state/repair-status.json"]));
    const installed = apply();
    assert.equal(installed.status, 0, installed.stderr);
    const restored = new DatabaseSync(paths.ROLLBACK_CODEX_DB, { readOnly: true });
    assert.equal(restored.prepare("SELECT value FROM fixture").get().value, "restored");
    restored.close();
    assert.equal(readFileSync(protectedFile, "utf8"), "original");
    for (const file of [repair, retired, retired + "-shm", paths.ROLLBACK_CODEX_DB + "-wal"]) {
      assert.equal(existsSync(file), false);
      const backedUp = JSON.parse(
        readFileSync(join(paths.ROLLBACK_BACKUP, "paths.json"), "utf8"),
      ).indexOf(file);
      assert.equal(readFileSync(join(paths.ROLLBACK_BACKUP, String(backedUp)), "utf8"), "original");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the final Go rollback snapshot requires a stopped receiver and the same fence", () => {
  const runbook = readFileSync(
    new URL("../../beeperd/SERVERLESS-RUNBOOK.md", import.meta.url),
    "utf8",
  );
  const script = [...runbook.matchAll(/\x60\x60\x60bash\n([\s\S]+?)\n\s*\x60\x60\x60/g)]
    .map(([, content]) => content.trimStart())
    .find((content) => content.startsWith("# Stopped Go rollback checkpoint"));
  assert.ok(script);
  const run = (stopped, id) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
    set -euo pipefail
    GO_HOME="fixture home"
    BEEPERD_BIN=daemon
    OLD_SOCKET=/dev/null
    GO_FENCE_ID=fixture-fence
    OFF_GEN=2
    daemon() {
      test "$BEEPERD_HOME" = "fixture home" || return 1
      case "$*" in
        stop) printf '%s\\n' '{"stopped":${stopped}}'; touch "$1-marker" ;;
        "writer-fence checkpoint") test -f stop-marker
          printf '%s\\n' '{"writer_fence":{"id":"${id}"}}' ;;
        *) return 1 ;;
      esac
    }
    checkpointdir=$(mktemp -d)
    trap 'rm -rf "$checkpointdir"' EXIT
    cd "$checkpointdir"
    mkdir -p "$GO_HOME/state"
    stop_checked() {
      result=$(BEEPERD_HOME="$GO_HOME" "$BEEPERD_BIN" stop) || return 1
      test "$result" = '{"stopped":true}' && test ! -S "$OLD_SOCKET"
    }
    flock() { test "$*" = "-n 9"; }
    export_go() { test -f stop-marker && printf '%s\\n' "$*"; }
    ${script}
  `,
      ],
      { encoding: "utf8" },
    );
  assert.equal(run(false, "fixture-fence").status, 1);
  assert.equal(run(true, "another-home").status, 1);
  const success = run(true, "fixture-fence");
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stdout.trim(), "reverse-baseline 2");
});
