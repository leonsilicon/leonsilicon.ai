import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createWorkerdHarness } from "@-/ai.leonsilicon.testing.beeper-integrations";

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
        { binding: "FEEDS", service: "review-inbox", entrypoint: "InboxService" },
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
      durable_objects: { bindings: [{ name: "MIGRATION", class_name: "MigrationFixture" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["MigrationFixture"] }],
    }),
  );
  const runtime = await harness.start({ configs: [config], readyTimeoutMs: 60_000 });
  const response = await runtime.fetch(runtime.origin + "/check");
  assert.equal(response.status, 200, runtime.diagnostics());
  assert.deepEqual(await response.json(), {
    before: [false, false, true],
    snapshots: [{ dataset: "fresh" }],
    frozen: 0,
    records: [{ id: "valid.journal" }],
    receipts: { id: "promoted.journal", state: "promoted", received: [0] },
    rejected: true,
    journalChecks: 0,
    active: null,
    journal: "keep",
  });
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
