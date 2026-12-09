import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types/index.ts";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  feedNames,
  isRecord,
  readBoundedJson,
  type FeedName,
  type JournalWake,
  type JournalWakeSink,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { FeedEngine } from "@-/ai.leonsilicon.services.beeper-to-slack";
import { networks } from "#networks";
import { feedEngine, type FeedRuntime } from "#runtime";

type Env = { SLACK_FEEDS: DurableObjectNamespace<SlackFeed> } & FeedRuntime;

function feedName(name: unknown): FeedName {
  const found = feedNames.find((candidate) => name === candidate);
  if (!found) throw new Error("unknown Beeper feed");
  return found;
}

export class SlackFeed extends DurableObject<Env> {
  readonly #feed: FeedEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const upstream = env.FEED_UPSTREAM;
    this.#feed = feedEngine(
      ctx,
      env,
      networks[feedName(ctx.id.name)],
      upstream && {
        slackURL: "https://slack.com/api",
        decisionsURL: "https://api.openai.com/v1",
        fetch: (input, init) => upstream.fetch(new Request(input, init)),
      },
    );
  }

  journalChanged(wake: JournalWake) {
    return this.#feed.journalChanged(wake);
  }

  watchdog(): Promise<void> {
    return this.#feed.watchdog();
  }

  alarm(): Promise<void> {
    return this.#feed.alarm();
  }

  setEnabled(enabled: boolean) {
    return this.#feed.setEnabled(enabled);
  }

  status() {
    return this.#feed.status();
  }

  importLegacy(
    state: unknown,
    staged?: { head: number; floor: number; dataset: string },
  ): Promise<void> {
    return this.#feed.importLegacy(state, staged);
  }
  checkLegacy(state: unknown, head: number, floor: number) {
    return this.#feed.checkLegacy(state, head, floor);
  }
  abortLegacy(dataset: string) {
    return this.#feed.abortLegacy(dataset);
  }

  exportLegacy() {
    return this.#feed.exportLegacy();
  }

  resolve(eventId: string, ts: string | null): Promise<void> {
    return this.#feed.resolve(eventId, ts);
  }
}

async function fanout<T>(
  env: Env,
  run: (stub: DurableObjectStub<SlackFeed>) => Promise<T>,
): Promise<T[]> {
  const results: PromiseSettledResult<T>[] = [];
  for (let i = 0; i < feedNames.length; i += 3) {
    const batch = feedNames.slice(i, i + 3);
    results.push(
      ...(await Promise.allSettled(batch.map((name) => run(env.SLACK_FEEDS.getByName(name))))),
    );
  }
  const values: T[] = [];
  for (const result of results) {
    if (result.status === "rejected") throw new Error("Beeper feed fanout incomplete");
    values.push(result.value);
  }
  return values;
}

export class FeedWakes extends WorkerEntrypoint<Env> implements JournalWakeSink {
  async journalChanged(wake: JournalWake): ReturnType<JournalWakeSink["journalChanged"]> {
    if (!this.env.BEEPER_INBOX || (await this.env.BEEPER_INBOX.mode()).mode !== "live")
      return "disabled";
    const results = await fanout(this.env, (feed) => feed.journalChanged(wake));
    if (results.includes("accepted")) return "accepted";
    return results.includes("superseded") ? "superseded" : "disabled";
  }
}

export class FeedControls extends WorkerEntrypoint<Env> {
  #feed(name: FeedName) {
    return this.env.SLACK_FEEDS.getByName(feedName(name));
  }

  // The feed's own status type, so a test can override this with an async method.
  setEnabled(name: FeedName, enabled: boolean): ReturnType<SlackFeed["setEnabled"]> {
    return this.#feed(name).setEnabled(enabled);
  }

  status(name: FeedName) {
    return this.#feed(name).status();
  }

  importLegacy(
    name: FeedName,
    state: unknown,
    staged?: { head: number; floor: number; dataset: string },
  ) {
    return this.#feed(name).importLegacy(state, staged);
  }
  checkLegacy(name: FeedName, state: unknown, head: number, floor: number) {
    return this.#feed(name).checkLegacy(state, head, floor);
  }
  abortLegacy(name: FeedName, dataset: string) {
    return this.#feed(name).abortLegacy(dataset);
  }

  exportLegacy(name: FeedName) {
    return this.#feed(name).exportLegacy();
  }

  resolve(name: FeedName, eventId: string, ts: string | null) {
    return this.#feed(name).resolve(eventId, ts);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/admin/deliveries" || !env.BEEPER_FEED_ADMIN_TOKEN)
      return new Response(null, { status: 404 });
    const auth = request.headers.get("authorization") ?? "";
    const expected = "Bearer " + env.BEEPER_FEED_ADMIN_TOKEN;
    if (auth.length > 512) return new Response(null, { status: 401 });
    const encode = new TextEncoder();
    const [actualHash, expectedHash] = await Promise.all(
      [auth, expected].map((value) => crypto.subtle.digest("SHA-256", encode.encode(value))),
    );
    const bytes = new Uint8Array(actualHash);
    const check = new Uint8Array(expectedHash);
    let difference = 0;
    for (const [index, byte] of bytes.entries()) difference |= byte ^ check[index];
    if (difference || request.headers.has("origin")) return new Response(null, { status: 401 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    try {
      const body = await readBoundedJson(request, 4096);
      if (!isRecord(body)) return Response.json({ error: "invalid_request" }, { status: 400 });
      const feed = env.SLACK_FEEDS.getByName(feedName(body.feed));
      if (body.action === "inspect") return Response.json(await feed.status());
      if (
        body.action !== "resolve" ||
        typeof body.eventId !== "string" ||
        (body.ts !== null && typeof body.ts !== "string")
      )
        return Response.json({ error: "invalid_request" }, { status: 400 });
      await feed.resolve(body.eventId, body.ts);
      return Response.json(await feed.status());
    } catch {
      return Response.json({ error: "feed_conflict" }, { status: 409 });
    }
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    if (!env.BEEPER_INBOX || (await env.BEEPER_INBOX.mode()).mode !== "live") return;
    await fanout(env, (feed) => feed.watchdog());
  },
};
