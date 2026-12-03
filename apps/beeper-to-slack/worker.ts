import type { DurableObjectState, DurableObjectStub } from "@cloudflare/workers-types/index.ts";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  feedNames,
  type FeedName,
  type JournalWake,
  type JournalWakeSink,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { FeedEngine } from "@-/ai.leonsilicon.services.beeper-to-slack";
import { networks } from "#networks";
import { feedEngine, type FeedRuntime } from "#runtime";

type Env = Pick<BeeperFeedBindings, "SLACK_FEEDS"> & FeedRuntime;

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

  importLegacy(state: unknown): Promise<void> {
    return this.#feed.importLegacy(state);
  }

  exportLegacy() {
    return this.#feed.exportLegacy();
  }

  resolve(eventId: string, ts: string): void {
    this.#feed.resolve(eventId, ts);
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

  setEnabled(name: FeedName, enabled: boolean) {
    return this.#feed(name).setEnabled(enabled);
  }

  status(name: FeedName) {
    return this.#feed(name).status();
  }

  importLegacy(name: FeedName, state: unknown) {
    return this.#feed(name).importLegacy(state);
  }

  exportLegacy(name: FeedName) {
    return this.#feed(name).exportLegacy();
  }

  resolve(name: FeedName, eventId: string, ts: string) {
    return this.#feed(name).resolve(eventId, ts);
  }
}

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    if (!env.BEEPER_INBOX || (await env.BEEPER_INBOX.mode()).mode !== "live") return;
    await fanout(env, (feed) => feed.watchdog());
  },
};
