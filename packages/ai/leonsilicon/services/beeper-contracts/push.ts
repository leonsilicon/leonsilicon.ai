import { isRecord } from "#json";

export const matrixPushLimits = { maxBytes: 32 * 1024, maxDevices: 32 } as const;

export class InvalidBody extends Error {
  readonly status: 400 | 413;

  constructor(status: 400 | 413) {
    super(status === 413 ? "request body too large" : "invalid request body");
    this.status = status;
  }
}

export async function readBoundedJson(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
  timeoutMs?: number,
): Promise<unknown> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("invalid body limit");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    throw new InvalidBody(/^\d+$/.test(declared) ? 413 : 400);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody(400);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let text = "";
  let complete = false;
  let timedOut = false;
  const deadline =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          void reader.cancel().catch(() => {});
        }, timeoutMs);
  try {
    for (;;) {
      const item = await reader.read();
      if (timedOut) throw new InvalidBody(400);
      if (item.done) break;
      length += item.value.byteLength;
      if (length > maxBytes) throw new InvalidBody(413);
      text += decoder.decode(item.value, { stream: true });
    }
    complete = true;
    const decoded: unknown = JSON.parse(text + decoder.decode());
    return decoded;
  } catch (error) {
    if (error instanceof InvalidBody) throw error;
    throw new InvalidBody(400);
  } finally {
    clearTimeout(deadline);
    if (!complete && !timedOut) {
      const cancelled = reader.cancel().catch(() => {});
      if (timeoutMs === undefined) await cancelled;
    }
    reader.releaseLock();
  }
}

export interface MatrixWakeHint {
  roomId: string;
  eventId: string;
}

export interface PushKeyCheck {
  appId: string;
  /** Compare with every currently active or rotating key using a fixed-length timing-safe check. */
  isActiveKey(key: string): Promise<boolean>;
}

export async function readMatrixPush(
  request: Request,
  check: PushKeyCheck,
): Promise<{ wake: MatrixWakeHint | null; rejected: string[] }> {
  const body = await readBoundedJson(request, matrixPushLimits.maxBytes, 5_000);
  const notification = isRecord(body) && body.notification;
  if (!isRecord(notification) || !Array.isArray(notification.devices)) throw new InvalidBody(400);
  if (notification.devices.length > matrixPushLimits.maxDevices) throw new InvalidBody(413);
  const devices: readonly unknown[] = notification.devices;
  const { event_id: eventId, room_id: roomId } = notification;
  if (
    eventId !== undefined &&
    (typeof eventId !== "string" ||
      !eventId.startsWith("$") ||
      typeof roomId !== "string" ||
      !roomId.startsWith("!"))
  )
    throw new InvalidBody(400);

  const rejected = new Set<string>();
  let accepted = false;
  for (const device of devices) {
    if (
      !isRecord(device) ||
      typeof device.pushkey !== "string" ||
      !device.pushkey ||
      device.pushkey.length > 512 ||
      typeof device.app_id !== "string"
    )
      throw new InvalidBody(400);
    if (await check.isActiveKey(device.pushkey)) {
      accepted ||= device.app_id === check.appId;
    } else {
      rejected.add(device.pushkey);
    }
  }
  return {
    wake:
      accepted && typeof roomId === "string" && typeof eventId === "string"
        ? { roomId, eventId }
        : null,
    rejected: [...rejected],
  };
}
