import {
  notification,
  onePasswordRequest,
  type AdminCard,
  type OnePasswordRequest,
} from "#requests";
import { isExpoPushToken, type PushMessage, type PushResult } from "#push";

/** Where state lives: a Durable Object's storage, or a Map in the tests. */
export interface WatcherStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

/** grokbot-admin, which holds Leon's Grok Bot sign-in. */
export interface Admin {
  cards(track: string[]): Promise<{ cards: AdminCard[]; gone: string[]; hot: boolean }>;
  /** Has Grok Bot ask 1Password again whether a request was decided. */
  recheck(key: string): Promise<void>;
}

export interface Device {
  token: string;
  /** Zami's app ID: `com.leonsilicon.zami` or its staging variant. */
  app_id: string;
  name: string;
}

interface Known {
  request: OnePasswordRequest;
  /** When it was first seen, and when Leon was notified (ms). */
  seen_at: number;
  notified_at: number | null;
  done_at: number | null;
}

interface StoredDevice extends Device {
  seen_at: number;
}

/** A request seen older than this is history, not something to notify about. */
const MAX_AGE_MS = 12 * 3_600_000;
/** Ended requests stay listed this long, so Zami can say how one it showed ended. */
const KEEP_DONE_MS = 10 * 60_000;
/** A device Zami hasn't registered again in this long is forgotten. */
const DEVICE_MS = 60 * 86_400_000;
/** Zami gets a fresh read when the last one is older than this. */
const FRESH_MS = 5000;
/** One recheck per request this often at most: Zami asks each time it comes back to the front. */
const RECHECK_MS = 3000;
const MAX_DEVICES = 20;

export interface WatcherOptions {
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
  push: (tokens: string[], message: PushMessage) => Promise<PushResult>;
}

/**
 * Follows Leon's 1Password requests through grokbot-admin: notifies Zami of each new one, keeps
 * each one's state until it ends, and keeps the Zami devices to notify.
 */
export class Watcher {
  readonly #storage: WatcherStorage;
  readonly #admin: Admin;
  readonly #push: WatcherOptions["push"];
  readonly #now: () => number;
  readonly #log: NonNullable<WatcherOptions["log"]>;
  #polling: Promise<{ hot: boolean }> | undefined;

  constructor(storage: WatcherStorage, admin: Admin, options: WatcherOptions) {
    this.#storage = storage;
    this.#admin = admin;
    this.#push = options.push;
    this.#now = options.now ?? Date.now;
    this.#log =
      options.log ?? ((event, fields) => console.log(JSON.stringify({ event, ...fields })));
  }

  /** One read of Grok Bot. True while a bot works or a request waits: worth reading again soon. */
  poll(): Promise<{ hot: boolean }> {
    this.#polling ??= this.#poll().finally(() => {
      this.#polling = undefined;
    });
    return this.#polling;
  }

  async #poll(): Promise<{ hot: boolean }> {
    const now = this.#now();
    const known = (await this.#storage.get<Record<string, Known>>("requests")) ?? {};
    const pending = Object.keys(known).filter((key) => known[key]!.request.state === "pending");
    const read = await this.#admin.cards(pending);
    const fresh: OnePasswordRequest[] = [];
    const seen = new Set<string>();
    for (const card of read.cards) {
      const request = onePasswordRequest(card);
      if (!request) continue;
      seen.add(request.key);
      const entry = known[request.key];
      if (!entry) {
        if (request.state !== "pending") continue;
        known[request.key] = { request, seen_at: now, notified_at: null, done_at: null };
        if (!request.asked_at || now - request.asked_at < MAX_AGE_MS) fresh.push(request);
        continue;
      }
      if (entry.request.state === "done") continue;
      entry.request = request;
      if (request.state === "done") entry.done_at = now;
    }
    for (const key of pending) {
      const entry = known[key]!;
      if (seen.has(key) || entry.request.state !== "pending") continue;
      const expired = entry.request.expires_at !== null && now > entry.request.expires_at + 60_000;
      const gone = read.gone.includes(key);
      if (!expired && !gone) continue;
      entry.request = {
        ...entry.request,
        state: "done",
        outcome: gone ? "The bot was deleted" : "Expired",
      };
      entry.done_at = now;
    }
    for (const [key, entry] of Object.entries(known))
      if (entry.done_at !== null && now - entry.done_at > KEEP_DONE_MS) delete known[key];
    await this.#storage.put("requests", known);

    for (const request of fresh) {
      const sent = await this.#notify(request);
      known[request.key]!.notified_at = sent ? now : null;
    }
    if (fresh.length) await this.#storage.put("requests", known);
    await this.#storage.put("polled_at", now);
    return {
      hot: read.hot || Object.values(known).some((entry) => entry.request.state === "pending"),
    };
  }

  async #notify(request: OnePasswordRequest): Promise<boolean> {
    const devices = (await this.#storage.get<Record<string, StoredDevice>>("devices")) ?? {};
    const tokens = Object.keys(devices);
    this.#log("onepassword_request", { key: request.key, devices: tokens.length });
    if (!tokens.length) return false;
    const now = this.#now();
    const result = await this.#push(tokens, {
      ...notification(request),
      data: { grokbot22zami: { key: request.key } },
      ...(request.expires_at ? { ttl: (request.expires_at - now) / 1000 } : {}),
    });
    // For /healthz: when the last notification went out and how it went, never to whom.
    await this.#storage.put("last_push", {
      at: now,
      sent: result.sent,
      dead: result.dead.length,
      errors: result.errors.slice(0, 5),
    });
    if (result.dead.length) {
      for (const token of result.dead) delete devices[token];
      await this.#storage.put("devices", devices);
    }
    // Counts and Expo's error codes only: a token is enough to push to its device.
    this.#log("pushed", {
      key: request.key,
      sent: result.sent,
      dead: result.dead.length,
      errors: result.errors,
    });
    return result.sent > 0;
  }

  /** What Zami shows: waiting requests, and the ones that ended in the last few minutes. */
  async requests(): Promise<OnePasswordRequest[]> {
    const polledAt = (await this.#storage.get<number>("polled_at")) ?? 0;
    if (this.#now() - polledAt > FRESH_MS) await this.poll();
    const known = (await this.#storage.get<Record<string, Known>>("requests")) ?? {};
    return Object.values(known)
      .map((entry) => entry.request)
      .sort((a, b) => (a.asked_at ?? 0) - (b.asked_at ?? 0));
  }

  /**
   * Leon came back to Zami, maybe from 1Password: Grok Bot learns of his decision only when asked,
   * so ask, then read again.
   */
  async recheck(key: string): Promise<OnePasswordRequest[]> {
    const known = (await this.#storage.get<Record<string, Known>>("requests")) ?? {};
    if (known[key]?.request.state === "pending") {
      const now = this.#now();
      const last = (await this.#storage.get<Record<string, number>>("rechecked")) ?? {};
      if (now - (last[key] ?? 0) >= RECHECK_MS) {
        last[key] = now;
        for (const [other, at] of Object.entries(last))
          if (now - at > KEEP_DONE_MS) delete last[other];
        await this.#storage.put("rechecked", last);
        try {
          await this.#admin.recheck(key);
        } catch (error) {
          this.#log("recheck_failed", {
            key,
            error: String((error as Error).message).slice(0, 200),
          });
        }
      }
    }
    await this.poll();
    return this.requests();
  }

  /** Zami's devices to notify. Each registration refreshes them; unseen ones go after 60 days. */
  async register(devices: Device[]): Promise<number> {
    const now = this.#now();
    const stored = (await this.#storage.get<Record<string, StoredDevice>>("devices")) ?? {};
    for (const device of devices) {
      if (
        !isExpoPushToken(device.token) ||
        !/^com\.leonsilicon\.zami(\.[a-z]+)?$/.test(device.app_id)
      )
        continue;
      stored[device.token] = {
        token: device.token,
        app_id: device.app_id,
        name: device.name.slice(0, 100),
        seen_at: now,
      };
    }
    const kept = Object.values(stored)
      .filter((device) => now - device.seen_at < DEVICE_MS)
      .sort((a, b) => b.seen_at - a.seen_at)
      .slice(0, MAX_DEVICES);
    await this.#storage.put(
      "devices",
      Object.fromEntries(kept.map((device) => [device.token, device])),
    );
    return kept.length;
  }

  /** For /healthz: counts, the last read and the last push, nothing that identifies a request or a device. */
  async status(): Promise<{
    polled_at: number | null;
    waiting: number;
    devices: number;
    last_push: { at: number; sent: number; dead: number; errors: string[] } | null;
  }> {
    const known = (await this.#storage.get<Record<string, Known>>("requests")) ?? {};
    const devices = (await this.#storage.get<Record<string, StoredDevice>>("devices")) ?? {};
    return {
      polled_at: (await this.#storage.get<number>("polled_at")) ?? null,
      waiting: Object.values(known).filter((entry) => entry.request.state === "pending").length,
      devices: Object.keys(devices).length,
      last_push:
        (await this.#storage.get<{ at: number; sent: number; dead: number; errors: string[] }>(
          "last_push",
        )) ?? null,
    };
  }
}

/** grokbot-admin over HTTPS, with its bearer token. */
export function httpAdmin(
  origin: string,
  token: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Admin {
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        ),
      25_000,
    );
    try {
      const response = await fetchImpl(`${origin.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "grokbot22zami",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const answer = (await response.json().catch(() => ({}))) as T & {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok || answer.ok === false)
        throw new Error(answer.error ?? `grokbot-admin answered HTTP ${response.status}`);
      return answer;
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    cards: async (track) => {
      const answer = await post<{ cards?: AdminCard[]; gone?: string[]; hot?: boolean }>("/cards", {
        track,
      });
      return { cards: answer.cards ?? [], gone: answer.gone ?? [], hot: answer.hot === true };
    },
    recheck: async (key) => {
      await post("/cards/answer", { key, option: "recheck" });
    },
  };
}
