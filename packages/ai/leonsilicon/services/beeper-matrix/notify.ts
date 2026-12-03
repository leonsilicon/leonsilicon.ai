import {
  InvalidBody,
  readMatrixPush,
  type MatrixWakeHint,
  type PushKeyCheck,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export const NOTIFY_PATH = "/_matrix/push/v1/notify";

export function notifyResponse(rejected: readonly string[] = []): { rejected: string[] } {
  return { rejected: [...rejected] };
}

/** Call at the push route; reserveWake resolves only after the account's wake is durable. */
export async function matrixNotify(
  request: Request,
  check: PushKeyCheck,
  reserveWake: (hint: MatrixWakeHint) => Promise<void>,
): Promise<Response> {
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  let parsed: Awaited<ReturnType<typeof readMatrixPush>>;
  try {
    parsed = await readMatrixPush(request, check);
  } catch (error) {
    if (error instanceof InvalidBody) return new Response(null, { status: error.status });
    return new Response(null, { status: 503 });
  }
  if (parsed.wake) {
    try {
      await reserveWake(parsed.wake);
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  return Response.json(notifyResponse(parsed.rejected));
}

/** Supply the host's native constant-time primitive over two 32-byte SHA-256 digests. */
export async function createPushKeyCheck(
  appId: string,
  activeKeys: readonly string[],
  equal: (left: Uint8Array, right: Uint8Array) => boolean,
): Promise<PushKeyCheck> {
  if (
    !appId ||
    activeKeys.length === 0 ||
    activeKeys.length > 2 ||
    activeKeys.some((key) => !key || key.length > 512)
  )
    throw new RangeError("Invalid Matrix pusher configuration.");
  const encoder = new TextEncoder();
  const digest = async (key: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key)));
  const expected = await Promise.all(activeKeys.map(digest));
  return {
    appId,
    async isActiveKey(key) {
      const actual = await digest(key);
      let found = 0;
      for (const hash of expected) found |= Number(equal(actual, hash));
      return found !== 0;
    },
  };
}
