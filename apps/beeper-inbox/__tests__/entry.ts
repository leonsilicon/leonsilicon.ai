import { readBoundedJson, type SlackThreadWake } from "@-/ai.leonsilicon.services.beeper-contracts";
import worker from "#worker";
import { BeeperSlackEvents } from "#worker";
import type { Settings } from "#config";
export {
  BeeperAccount,
  CodexRelay,
  LinearMetadata,
  InboxService,
  BeeperFeedReader,
  GrokInbox,
  GrokSender,
  GrokSendReservations,
  BeeperSlackEvents,
} from "#worker";

type Env = Settings & {
  FIXTURE_PEERS: { control(input: unknown): Promise<unknown> };
  FIXTURE_GROK: { fetch(request: Request): Promise<Response> };
  FIXTURE_SLACK_WAKE: Pick<BeeperSlackEvents, "slackThreadChanged">;
};

export default {
  ...worker,
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/fixture/crypto" && request.method === "POST")
      return Response.json(
        await env.FIXTURE_PEERS.control(await readBoundedJson(request, 64 * 1024)),
      );
    if (url.pathname.startsWith("/fixture/grok/")) {
      url.pathname = url.pathname.slice("/fixture/grok".length);
      return env.FIXTURE_GROK.fetch(new Request(url, request));
    }
    if (url.pathname === "/fixture/codex-wake" && request.method === "POST")
      return Response.json(
        await env.FIXTURE_SLACK_WAKE.slackThreadChanged(
          (await readBoundedJson(request, 4_096)) as SlackThreadWake,
        ),
      );
    if (url.pathname === "/fixture/watchdog" && request.method === "POST") {
      await worker.scheduled({}, env);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
