import { defineCommand } from "@-/com.npmjs.citty-universal";
import {
  feedNames,
  type ConsumerName,
  type ModeChange,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  auditBundle,
  exportGo,
  exportWorker,
  MigrationError,
  prepareRollback,
  promoteBundle,
  stageImport,
} from "@-/ai.leonsilicon.services.beeper-migration";
import { createAdminClient } from "#admin-api";
import { CliError } from "#cli-error";
import { configDirectory, readAdminConfig } from "#config";
import { manageLogin, readHidden } from "#login";
import { decodeRecoveryKey, verifyDevice } from "#verification";

export interface CliRuntime {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout(line: string): void;
  stderr(line: string): void;
  fail(): void;
}

const required = (description: string) =>
  ({ type: "string", required: true, description }) as const;
const optional = (description: string) => ({ type: "string", description }) as const;
const generation = required("Expected Worker generation");
const source = required("Local source directory");
const output = required("New owner-only output directory");
const device = required("Device ID of the writer receiving this snapshot");
const consumerNames: readonly string[] = [
  ...feedNames,
  "slack22grokbot",
  "slack22chatgpt",
  "linear-issue-metadata",
];

function readGeneration(text: string) {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value))
    throw new CliError("Enter a valid generation.");
  return value;
}

function consumers(enable: string | undefined, disable: string | undefined) {
  const gates: Partial<Record<ConsumerName, boolean>> = {};
  for (const [list, value] of [
    [enable, true],
    [disable, false],
  ] as const) {
    if (list === undefined) continue;
    for (const item of list.split(",")) {
      const name = item as ConsumerName;
      if (!consumerNames.includes(name) || Object.hasOwn(gates, name)) {
        throw new CliError("Use distinct names of known consumers in the mode switch.");
      }
      gates[name] = value;
    }
  }
  return gates;
}

function runtimeDefaults(): CliRuntime {
  return {
    env: process.env,
    fetch: globalThis.fetch,
    stdin: process.stdin,
    stdout: (line) => {
      process.stdout.write(line + "\n");
    },
    stderr: (line) => {
      process.stderr.write(line + "\n");
    },
    fail: () => {
      process.exitCode = 1;
    },
  };
}

export function createInboxCommand(runtime = runtimeDefaults()) {
  const directory = configDirectory(runtime.env);
  async function admin() {
    const config = await readAdminConfig(directory, runtime.env);
    return createAdminClient({ ...config, fetch: runtime.fetch });
  }
  async function login() {
    const config = await readAdminConfig(directory, runtime.env);
    return manageLogin({
      directory,
      origin: config.url,
      fetch: runtime.fetch,
      admin: createAdminClient({ ...config, fetch: runtime.fetch }),
    });
  }
  function hidden(message: string) {
    return readHidden(runtime.stdin, () => runtime.stderr(message + " Input is hidden."));
  }
  async function invoke(args: { _: string[] }, run: () => Promise<unknown>) {
    try {
      if (args._.length > 0) throw new CliError("Unexpected positional arguments. See --help.");
      runtime.stdout(JSON.stringify(await run()));
    } catch (error) {
      runtime.stderr(
        error instanceof CliError || error instanceof MigrationError
          ? error.message
          : "The command failed. Check local files, permissions and Worker status.",
      );
      runtime.fail();
    }
  }
  function mode(target: ModeChange["mode"]) {
    return defineCommand({
      meta: { name: target, description: `Set the account to ${target} mode` },
      args: {
        generation,
        enable: optional("Comma-separated consumers to enable"),
        disable: optional("Comma-separated consumers to disable"),
        yes: { type: "boolean", description: "Confirm live writes" } as const,
        "rollback-fence": {
          type: "boolean",
          description: "Revoke the transfer before restoring the old writer",
        } as const,
      },
      run: ({ args, rawArgs }) =>
        invoke(args, async () => {
          const end = rawArgs.indexOf("--");
          if (
            target === "live" &&
            (!args.yes || !rawArgs.slice(0, end < 0 ? rawArgs.length : end).includes("--yes"))
          ) {
            throw new CliError("Add --yes to confirm live writes.");
          }
          if (args["rollback-fence"] && target !== "off")
            throw new CliError("The rollback fence requires off mode.");
          return (await admin()).mode({
            mode: target,
            expectedGeneration: readGeneration(args.generation),
            consumers: consumers(args.enable, args.disable),
            rollbackFence: args["rollback-fence"] ? true : undefined,
          });
        }),
    });
  }
  function pusher(enabled: boolean) {
    return defineCommand({
      meta: { name: enabled ? "on" : "off", description: "Set this device's pusher registration" },
      run: ({ args }) => invoke(args, async () => (await admin()).pusher({ enabled })),
    });
  }
  return defineCommand({
    meta: { name: "beeper-inbox", description: "Administer and migrate the Beeper Inbox Worker" },
    subCommands: {
      login: defineCommand({
        meta: { name: "login" },
        subCommands: {
          start: defineCommand({
            meta: { name: "start", description: "Request a Beeper email code" },
            args: { email: required("Beeper account email address") },
            run: ({ args }) => invoke(args, async () => (await login()).start(args.email.trim())),
          }),
          finish: defineCommand({
            meta: {
              name: "finish",
              description: "Read the code from stdin and hand the device to the Worker",
            },
            run: ({ args, rawArgs }) =>
              invoke(args, async () => {
                if (rawArgs.length) throw new CliError("Enter the email code on stdin.");
                return (await login()).finish(() => hidden("Enter Beeper's emailed code."));
              }),
          }),
        },
      }),
      verify: defineCommand({
        meta: {
          name: "verify",
          description: "Cross-sign the exact Worker device and install its backup key",
        },
        run: ({ args, rawArgs }) =>
          invoke(args, async () => {
            if (rawArgs.length) throw new CliError("Enter the recovery key on stdin.");
            const client = await admin();
            const { device: current } = await client.status();
            if (
              current.state === "empty" ||
              current.state === "signed_out" ||
              (current.state === "pending" && current.stage === "keys")
            )
              throw new CliError("Complete device handover before verification.");
            const key = decodeRecoveryKey(await hidden("Paste your Beeper recovery key."));
            try {
              return {
                verified: true,
                backupVersion: await verifyDevice(client, current.identity, key),
              };
            } finally {
              key.fill(0);
            }
          }),
      }),
      status: defineCommand({
        meta: { name: "status", description: "Read the account's administrative status" },
        run: ({ args }) => invoke(args, async () => (await admin()).status()),
      }),
      pusher: defineCommand({
        meta: { name: "pusher" },
        subCommands: { on: pusher(true), off: pusher(false) },
      }),
      mode: defineCommand({
        meta: { name: "mode" },
        subCommands: { off: mode("off"), shadow: mode("shadow"), live: mode("live") },
      }),
      sweep: defineCommand({
        meta: { name: "sweep", description: "Reserve a sync sweep" },
        run: ({ args }) => invoke(args, async () => (await admin()).sweep()),
      }),
      "reconcile-crypto": defineCommand({
        meta: {
          name: "reconcile-crypto",
          description: "Retry an exact key upload or release a reviewed claim reservation",
        },
        args: {
          device: required("Worker Matrix device ID"),
          user: optional("Recipient user ID for a parked claim"),
          "claim-device": optional("Recipient device ID for a parked claim"),
        },
        run: ({ args }) =>
          invoke(args, async () => {
            if (Boolean(args.user) !== Boolean(args["claim-device"]))
              throw new CliError("Provide both claim coordinates.");
            return (await admin()).reconcileCrypto(
              args.device,
              args.user && args["claim-device"]
                ? { userId: args.user, deviceId: args["claim-device"] }
                : undefined,
            );
          }),
      }),
      "retry-coverage": defineCommand({
        meta: {
          name: "retry-coverage",
          description: "Retry blocked room pagination from its saved boundary",
        },
        args: { directory: { type: "boolean" } },
        run: ({ args }) =>
          invoke(args, async () =>
            (await admin()).retryCoverage(args.directory ? "directory" : "sync"),
          ),
      }),
      "drain-account": defineCommand({
        meta: {
          name: "drain-account",
          description: "Reconcile old Worker write receipts while off",
        },
        args: {
          txn: optional("Worker Matrix transaction ID"),
          event: optional("Exact Matrix event ID"),
        },
        run: ({ args }) =>
          invoke(args, async () => {
            if (args.event && !args.txn)
              throw new CliError("Provide the transaction for that event.");
            return (await admin()).drainAccount(
              args.txn ? { txnId: args.txn, eventId: args.event } : undefined,
            );
          }),
      }),
      "refresh-directory": defineCommand({
        meta: { name: "refresh-directory", description: "Reserve a room directory refresh" },
        run: ({ args }) => invoke(args, async () => (await admin()).refreshDirectory()),
      }),
      migration: defineCommand({
        meta: { name: "migration" },
        subCommands: {
          "export-go": defineCommand({
            meta: {
              name: "export-go",
              description: "Snapshot a local Beeper daemon state directory",
            },
            args: {
              source,
              output,
              generation,
              codex: optional("Comma-separated local Codex database paths"),
              repair: optional("Local Grok browser repair state directory"),
            },
            run: ({ args }) =>
              invoke(args, async () => {
                const {
                  datasetId,
                  journalHead,
                  generation: target,
                } = await exportGo({
                  ...args,
                  generation: readGeneration(args.generation),
                  codex: args.codex?.split(","),
                });
                return { datasetId, journalHead, generation: target };
              }),
          }),
          audit: defineCommand({
            meta: {
              name: "audit",
              description: "Preview a bundle and compare it to a local baseline",
            },
            args: {
              source,
              baseline: optional("Local comparison bundle"),
              device: optional("Target writer device ID"),
            },
            run: ({ args }) =>
              invoke(args, () =>
                auditBundle({
                  candidate: args.source,
                  baseline: args.baseline,
                  targetDeviceId: args.device,
                }),
              ),
          }),
          stage: defineCommand({
            meta: { name: "stage", description: "Validate and stage an import bundle" },
            args: { source },
            run: ({ args }) => invoke(args, async () => stageImport(await admin(), args.source)),
          }),
          abort: defineCommand({
            meta: { name: "abort", description: "Restore an unfinished fenced migration" },
            args: { dataset: { type: "string", required: true }, generation },
            run: ({ args }) =>
              invoke(args, async () =>
                (await admin()).abortImport(args.dataset, readGeneration(args.generation)),
              ),
          }),
          promote: defineCommand({
            meta: {
              name: "promote",
              description: "Promote a checked bundle while outputs are fenced",
            },
            args: {
              source,
              generation,
              "shadow-fence-at": optional("Confirmed old writer fence in epoch milliseconds"),
            },
            run: ({ args }) =>
              invoke(args, async () => {
                const fence = args["shadow-fence-at"];
                return promoteBundle(
                  await admin(),
                  args.source,
                  readGeneration(args.generation),
                  fence === undefined ? undefined : readGeneration(fence),
                );
              }),
          }),
          "export-worker": defineCommand({
            meta: {
              name: "export-worker",
              description: "Download a fenced Worker rollback snapshot",
            },
            args: { output },
            run: ({ args }) =>
              invoke(args, async () => {
                const {
                  datasetId,
                  journalHead,
                  generation: current,
                } = await exportWorker(await admin(), args.output);
                return { datasetId, journalHead, generation: current };
              }),
          }),
          "prepare-rollback": defineCommand({
            meta: {
              name: "prepare-rollback",
              description: "Materialize Go-compatible state in a fresh directory",
            },
            args: {
              source,
              output,
              baseline: required("Fresh fenced Go snapshot"),
              cutover: optional("Final Go snapshot from cutover"),
              "dry-run": {
                type: "boolean",
                description: "Validate and report without writing files",
              } as const,
              device,
            },
            run: ({ args }) =>
              invoke(args, () =>
                prepareRollback({
                  ...args,
                  candidate: args.source,
                  targetDeviceId: args.device,
                  dryRun: args["dry-run"],
                }),
              ),
          }),
        },
      }),
    },
  });
}
