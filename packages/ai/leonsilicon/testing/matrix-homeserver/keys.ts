import type { MatrixSession } from "@-/ai.leonsilicon.services.beeper-contracts";
import { invalidParameter, isObject, object, type JsonObject } from "#protocol";

export interface ToDeviceEvent {
  type: string;
  sender: string;
  content: JsonObject;
}

export interface SyncCursor {
  position: number;
  deliveredUntil: number;
}

function algorithm(keyId: string): string {
  return keyId.split(":", 1)[0];
}

export class FakeDevice {
  readonly session: MatrixSession;
  signedOut = false;
  deviceKeys?: JsonObject;
  keyChangedAt = 0;
  readonly pending: { position: number; event: ToDeviceEvent }[] = [];
  readonly cursors = new Map<string, SyncCursor>();
  readonly transactions = new Map<string, JsonObject>();
  private readonly knownOneTimeKeys = new Set<string>();
  private readonly oneTimeKeys = new Map<string, unknown>();
  private readonly fallbackKeys = new Map<string, { id: string; key: unknown; unused: boolean }>();

  constructor(session: MatrixSession) {
    this.session = session;
  }

  acknowledge(deliveredUntil: number): void {
    const count = this.pending.findIndex(({ position }) => position > deliveredUntil);
    this.pending.splice(0, count < 0 ? this.pending.length : count);
  }

  upload(body: JsonObject, nextPosition: () => number): Response {
    const keys = body.device_keys;
    if (keys !== undefined) {
      if (
        !isObject(keys) ||
        keys.user_id !== this.session.userId ||
        keys.device_id !== this.session.deviceId
      ) {
        return invalidParameter();
      }
      if (JSON.stringify(this.deviceKeys) !== JSON.stringify(keys)) {
        this.deviceKeys = keys;
        this.keyChangedAt = nextPosition();
      }
    }
    for (const [id, key] of Object.entries(object(body.one_time_keys))) {
      if (this.knownOneTimeKeys.has(id)) continue;
      this.oneTimeKeys.set(id, key);
      this.knownOneTimeKeys.add(id);
    }
    for (const [id, key] of Object.entries(object(body.fallback_keys))) {
      const type = algorithm(id);
      if (this.fallbackKeys.get(type)?.id !== id) {
        this.fallbackKeys.set(type, { id, key, unused: true });
      }
    }
    return Response.json({ one_time_key_counts: this.keyCounts() });
  }

  keyCounts(): Record<string, number> {
    const counts = new Map<string, number>();
    for (const id of this.knownOneTimeKeys) counts.set(algorithm(id), 0);
    for (const id of this.oneTimeKeys.keys()) {
      const type = algorithm(id);
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return Object.fromEntries(counts);
  }

  unusedFallbackTypes(): string[] {
    return Array.from(this.fallbackKeys).flatMap(([type, value]) => (value.unused ? [type] : []));
  }

  claim(type: string): JsonObject | undefined {
    for (const [id, key] of this.oneTimeKeys) {
      if (algorithm(id) !== type) continue;
      this.oneTimeKeys.delete(id);
      return { [id]: key };
    }
    const fallback = this.fallbackKeys.get(type);
    if (!fallback) return;
    fallback.unused = false;
    return { [fallback.id]: fallback.key };
  }
}

function mergeSignatures(keys: JsonObject, signed: JsonObject): void {
  const signatures = new Map(Object.entries(object(keys.signatures)));
  for (const [user, values] of Object.entries(object(signed.signatures))) {
    signatures.set(user, { ...object(signatures.get(user)), ...object(values) });
  }
  keys.signatures = Object.fromEntries(signatures);
}

export class FakeCrossSigningKeys {
  private readonly master = new Map<string, JsonObject>();
  private readonly selfSigning = new Map<string, JsonObject>();
  private readonly userSigning = new Map<string, JsonObject>();

  upload(userId: string, body: JsonObject): Response {
    if (isObject(body.master_key)) this.master.set(userId, body.master_key);
    if (isObject(body.self_signing_key)) this.selfSigning.set(userId, body.self_signing_key);
    if (isObject(body.user_signing_key)) this.userSigning.set(userId, body.user_signing_key);
    return Response.json({});
  }

  query(requester: string, users: string[]): JsonObject {
    return {
      master_keys: Object.fromEntries(
        users.flatMap((id) => (this.master.has(id) ? [[id, this.master.get(id)]] : [])),
      ),
      self_signing_keys: Object.fromEntries(
        users.flatMap((id) => (this.selfSigning.has(id) ? [[id, this.selfSigning.get(id)]] : [])),
      ),
      user_signing_keys:
        users.includes(requester) && this.userSigning.has(requester)
          ? { [requester]: this.userSigning.get(requester) }
          : {},
    };
  }

  uploadSignatures(
    body: JsonObject,
    deviceKeys: (userId: string, deviceId: string) => JsonObject | undefined,
  ): Response {
    for (const [userId, values] of Object.entries(body)) {
      for (const [keyId, signed] of Object.entries(object(values))) {
        const keys = deviceKeys(userId, keyId);
        if (keys) {
          mergeSignatures(keys, object(signed));
          continue;
        }
        for (const byUser of [this.master, this.selfSigning, this.userSigning]) {
          const key = byUser.get(userId);
          if (key && Object.values(object(key.keys)).includes(keyId)) {
            mergeSignatures(key, object(signed));
          }
        }
      }
    }
    return Response.json({ failures: {} });
  }
}
