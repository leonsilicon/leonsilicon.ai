import type {
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types/index.ts";
import { DurableObject } from "cloudflare:workers";
import { feedNames, type JournalWake } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { FeedEngine, Transport } from "@-/ai.leonsilicon.services.beeper-to-slack";
import { networks } from "#networks";
import { feedEngine, type FeedRuntime } from "#runtime";
export { FeedControls, FeedWakes } from "#worker";

interface Env extends Omit<FeedRuntime, "BEEPER_INBOX"> {
  FIXTURE_INBOX: import("./workerd-inbox.ts").FixtureInbox;
  SLACK_FEEDS: DurableObjectNamespace<TestSlackFeed>;
  FIXTURE_ORIGIN: string;
}

export class TestSlackFeed extends DurableObject<Env> {
  readonly #engine: FeedEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const found = feedNames.find((name) => name === ctx.id.name);
    if (!found) throw new Error("a named feed is required");
    const origin = new URL(env.FIXTURE_ORIGIN);
    const peer = env.FIXTURE_INBOX;
    const inbox: FeedRuntime["BEEPER_INBOX"] = {
      journalHead: () => peer.journalHead(origin.origin),
      mode: () => peer.mode(origin.origin),
      consumerMode: () => peer.mode(origin.origin),
      feedChanges: (_feed, input) => peer.changes(origin.origin, input),
      rooms: (_feed, ids) => peer.rooms(origin.origin, ids),
      feedDeliverySnapshot: (_, input) => peer.deliverySnapshot(origin.origin, input),
      senderNames: () => peer.senderNames(origin.origin),
      refreshDirectory: () => peer.callInbox<"list_conversations">(origin.origin),
    };
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
      throw new Error("expected loopback fixture");
    const fetchFixture: Transport = (input, init) => {
      const request = new Request(input, { ...init, redirect: "manual" });
      if (new URL(request.url).origin !== origin.origin) throw new Error("fixture fetch denied");
      return fetch(request);
    };
    this.#engine = feedEngine(ctx, { ...env, BEEPER_INBOX: inbox }, networks[found], {
      slackURL: origin.origin + "/slack/api",
      decisionsURL: origin.origin + "/openai/v1",
      fetch: fetchFixture,
    });
  }

  alarm() {
    return this.#engine.alarm();
  }

  journalChanged(hint: JournalWake) {
    return this.#engine.journalChanged(hint);
  }

  setEnabled(enabled: boolean) {
    return this.#engine.setEnabled(enabled);
  }

  status() {
    return this.#engine.status();
  }

  runForTest() {
    return this.#engine.alarm();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response(null, { status: 204 });
    const feed = env.SLACK_FEEDS.getByName("whatsapp2slack");
    switch (pathname) {
      case "/enable":
        return Response.json(await feed.setEnabled(true));
      case "/pause":
        return Response.json(await feed.setEnabled(false));
      case "/wake":
        return Response.json(
          await feed.journalChanged(await env.FIXTURE_INBOX.journalHead(env.FIXTURE_ORIGIN)),
        );
      case "/run":
        await feed.runForTest();
        return new Response(null, { status: 204 });
      case "/status":
        return Response.json(await feed.status());
      default:
        return new Response(null, { status: 404 });
    }
  },
};
