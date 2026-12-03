import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { MatrixSession } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { AdminClient } from "#admin-api";
import { createBeeperLogin } from "#beeper-login";
import { CliError } from "#cli-error";
import { readPrivateJson, withLoginLock } from "#config";

type PendingLogin = { origin: string; setupId: string } & (
  | { phase: "challenge"; request: string }
  | { phase: "creating" }
  | { phase: "handover"; session: MatrixSession }
);

export function readHidden(stdin: NodeJS.ReadableStream & { isTTY?: boolean }, prompt: () => void) {
  if (stdin.isTTY) prompt();
  return new Promise<string>((resolve, reject) => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const reader = createInterface({
      input: stdin,
      output,
      terminal: stdin.isTTY === true,
      historySize: 0,
    });
    reader.once("line", (line) => {
      resolve(line);
      reader.close();
    });
    reader.once("SIGINT", () => reader.close());
    reader.once("close", () => reject(new CliError("No input was read.")));
    reader.once("error", () => {
      reject(new CliError("Could not read stdin."));
      reader.close();
    });
  });
}

async function save(path: string, pending: PendingLogin) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(pending), { flag: "wx", mode: 0o600, flush: true });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function manageLogin(options: {
  directory: string;
  origin: string;
  fetch: typeof fetch;
  admin: AdminClient;
}) {
  const { directory, origin, admin } = options;
  const path = join(directory, "pending-login.json");
  const login = createBeeperLogin(options.fetch);
  const read = async () => (await readPrivateJson(path)) as PendingLogin | undefined;
  return {
    start: (email: string) =>
      withLoginLock(directory, async () => {
        if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new CliError("Enter a Beeper email address.");
        if ((await admin.status()).device.state !== "empty")
          throw new CliError("The Worker already has a device.");
        const pending = await read();
        if (pending && pending.phase !== "challenge") {
          throw new CliError(
            "Resolve the previous device setup before requesting another email code.",
          );
        }
        await save(path, {
          origin,
          setupId: randomUUID(),
          phase: "challenge",
          request: await login.start(email),
        });
        return { pending: true };
      }),
    finish: (readCode: () => Promise<string>) =>
      withLoginLock(directory, async () => {
        const pending = await read();
        if (!pending || pending.origin !== origin)
          throw new CliError("No pending login for this Worker.");
        if (pending.phase === "creating")
          throw new CliError(
            "Device creation is unresolved. Reconcile it in Beeper before clearing the local checkpoint.",
          );
        const { setupId } = pending;
        let session: MatrixSession;
        if (pending.phase === "challenge") {
          if ((await admin.status()).device.state !== "empty")
            throw new CliError("The Worker already has a device.");
          const code = (await readCode()).trim();
          if (!code) throw new CliError("Enter the emailed code at the prompt.");
          const token = await login.exchangeCode(pending.request, code);
          // Persist intent before a Matrix device creation with no caller-selected idempotency key.
          await save(path, { phase: "creating", origin, setupId });
          session = await login.createDevice(token);
          await save(path, { phase: "handover", origin, setupId, session });
        } else {
          session = pending.session;
        }
        const status = await admin.handover({ setupId, session });
        if (
          (status.state !== "pending" && status.state !== "verified") ||
          status.identity.userId !== session.userId ||
          status.identity.deviceId !== session.deviceId
        ) {
          throw new CliError("The Worker returned a different device during session handover.");
        }
        if (status.state === "verified" || status.stage === "verification") await rm(path);
        return status;
      }),
  };
}
