import {
  isRecord,
  grokApprovalDigest,
  normalizeGrokCard,
  type GrokCard,
  type GrokRosterBot,
  type JsonObject,
  type LinearMetadataSnapshot,
  type SlackReply,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { Faults, offlineFetch, readFakeObject } from "#fake-http";

export const fakeOrigins = {
  slack: "https://slack.invalid",
  openai: "https://openai.invalid",
  grok: "https://grok.invalid",
  linear: "https://linear.invalid",
} as const;
type Upstream = keyof typeof fakeOrigins;

const time = (order: number) => `1800000000.${String(order).padStart(6, "0")}`;
const missing = () => Response.json({ error: "no fake route" }, { status: 404 });
const ok = (extra: JsonObject = {}) => Response.json({ ok: true, ...extra });
const slackError = (error: string) => Response.json({ ok: false, error });
const pathOf = (request: Request) => new URL(request.url).pathname;
const string = (value: unknown) => (typeof value === "string" ? value : "");

export interface FakeSlackMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  text: string;
  metadata?: unknown;
}

interface FakeChannel {
  id: string;
  name: string;
  is_archived: boolean;
}

export function fakeSlack() {
  const channels: FakeChannel[] = [];
  const messages: FakeSlackMessage[] = [];
  const replies = new Map<string, SlackReply[]>();
  const mirrors = new Map<string, FakeSlackMessage>();
  const faults = new Faults();
  let order = 0;

  function addChannel(
    name: string,
    id = `C${String(channels.length + 1).padStart(8, "0")}`,
  ): FakeChannel {
    const entry = { id, name, is_archived: false };
    channels.push(entry);
    return entry;
  }

  function post(
    channel: string,
    text: string,
    root?: string,
    metadata?: unknown,
  ): FakeSlackMessage {
    const message = {
      channel,
      ts: time(++order),
      ...(root ? { thread_ts: root } : {}),
      text,
      metadata,
    };
    messages.push(message);
    return message;
  }

  async function dispatch(request: Request): Promise<Response> {
    const path = pathOf(request);
    if (request.method !== "POST") return missing();
    const body = await readFakeObject(request);
    const channel = string(body.channel);
    const root = string(body.thread_ts);
    const destination = channels.find(
      (entry) => entry.id === channel || entry.name === channel.replace(/^#/, ""),
    );
    switch (path) {
      case "/api/conversations.list":
        return Response.json({ ok: true, channels, response_metadata: { next_cursor: "" } });
      case "/api/conversations.create":
        if (channels.some((entry) => entry.name === body.name)) return slackError("name_taken");
        return Response.json({ ok: true, channel: addChannel(string(body.name)) });
      case "/api/conversations.info":
        return destination
          ? Response.json({ ok: true, channel: destination })
          : slackError("channel_not_found");
      case "/api/conversations.join":
      case "/api/conversations.invite":
      case "/api/conversations.setPurpose":
        return destination
          ? Response.json({ ok: true, channel: destination })
          : slackError("channel_not_found");
      case "/api/conversations.open":
        return ok({ channel: { id: "D00000001" } });
      case "/api/conversations.history":
      case "/api/conversations.replies":
        return Response.json({
          ok: true,
          has_more: false,
          messages: messages.filter(
            (item) =>
              item.channel === channel &&
              (path.endsWith(".history")
                ? !item.thread_ts
                : item.ts === body.ts || item.thread_ts === body.ts),
          ),
        });
      case "/api/chat.postMessage": {
        if (!destination && channel !== "D00000001") return slackError("channel_not_found");
        if (destination?.is_archived) return slackError("is_archived");
        if (root && !messages.some((item) => item.channel === channel && item.ts === root))
          return slackError("thread_not_found");
        const message = post(channel, string(body.text), root, body.metadata);
        return ok({ ts: message.ts, channel });
      }
      case "/api/chat.update": {
        const message = messages.find((item) => item.channel === channel && item.ts === body.ts);
        if (!message) return slackError("message_not_found");
        message.text = string(body.text);
        return ok({ ts: message.ts, channel });
      }
      case "/api/chat.postEphemeral":
        return ok({ message_ts: time(++order) });
      case "/api/views.open":
        return body.trigger_id ? ok({ view: { id: "V00000001" } }) : slackError("invalid_trigger");
      case "/slack22grokbot/thread": {
        if (!destination || !root) return slackError("thread_not_found");
        const after = string(body.after);
        const found = after
          ? (replies.get(`${destination.id}/${root}`) ?? []).filter((item) => item.ts > after)
          : [];
        return Response.json({
          ok: true,
          channel: destination.id,
          cursor: found.at(-1)?.ts ?? after,
          replies: found,
          dedicated: true,
          archived: destination.is_archived,
        });
      }
      case "/slack22grokbot/message": {
        if (!destination || !root) return slackError("thread_not_found");
        if (destination.is_archived) return slackError("is_archived");
        const key = `${destination.id}/${root}/${string(body.eventId)}`;
        const previous = mirrors.get(key);
        if (previous) {
          previous.text = string(body.text);
          return ok({ ts: previous.ts });
        }
        const message = post(destination.id, string(body.text), root);
        mirrors.set(key, message);
        return ok({ ts: message.ts });
      }
      default:
        return missing();
    }
  }

  return {
    addChannel,
    messages,
    post,
    replies,
    faults,
    handle: (request: Request) => faults.dispatch(request, dispatch),
  };
}

export function fakeDecisions() {
  const responses: JsonObject[] = [];
  const faults = new Faults();
  const decision: JsonObject = { answers: [{ name: "safety", type: "choice", choice: "ok" }] };
  let calls = 0;
  const dispatch = async (request: Request) => {
    if (request.method !== "POST" || pathOf(request) !== "/v1/decisions") return missing();
    const body = await readFakeObject(request);
    if (typeof body.model !== "string" || !Array.isArray(body.questions))
      return Response.json({ error: "invalid fake request" }, { status: 400 });
    calls++;
    return Response.json(responses.shift() ?? decision);
  };
  return {
    responses,
    faults,
    callCount: () => calls,
    handle: (request: Request) => faults.dispatch(request, dispatch),
  };
}

export function fakeGrok() {
  const bots = new Map<string, GrokRosterBot>();
  const cards = new Map<string, GrokCard>();
  const faults = new Faults();
  const sandbox = { runState: "RUNNING", wakes: 0 };
  const removed: string[] = [];
  const answered: string[] = [];
  const dispatch = async (request: Request) => {
    if (request.method !== "POST") return missing();
    const body = await readFakeObject(request);
    switch (pathOf(request)) {
      case "/":
      case "/mcp": {
        if (!isRecord(body.params)) return missing();
        const { name, arguments: args } = body.params;
        let result: object;
        if (name === "grok_bots") result = { ok: true, bots: [...bots.values()] };
        else if (name === "grok_bot_delete" && isRecord(args) && typeof args.bot === "string") {
          if (bots.delete(args.bot)) removed.push(args.bot);
          result = { ok: true };
        } else return missing();
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? null,
          result: { content: [{ type: "text", text: JSON.stringify(result) }] },
        });
      }
      case "/cards": {
        const exact = typeof body.exact === "string" ? body.exact : undefined;
        const track: readonly unknown[] = Array.isArray(body.track) ? body.track : [];
        const waiting = [...cards.values()].filter((card) =>
          exact ? card.key === exact : card.state === "pending" || track.includes(card.key),
        );
        return Response.json({
          ok: true,
          cards: waiting,
          gone: (exact ? [exact] : track).filter(
            (key) => typeof key === "string" && !cards.has(key),
          ),
          ...(exact ? { exact } : {}),
          hot: waiting.some((card) => card.state === "pending"),
        });
      }
      case "/cards/answer": {
        const key = string(body.key);
        const card = cards.get(key);
        if (!card || card.state !== "pending")
          return Response.json({ ok: false, error: "card has ended" });
        if (body.expectedVersion !== undefined) {
          const current = normalizeGrokCard(card);
          if (
            !current ||
            body.expectedVersion !== current.actionVersion ||
            body.expectedAction !== (await grokApprovalDigest(current))
          )
            return Response.json({ ok: false, error: "card action changed" });
        }
        card.state = "done";
        card.outcome = "answered";
        answered.push(key);
        return ok({ done: true, outcome: "answered" });
      }
      case "/sandbox/ensure":
        sandbox.wakes++;
        return ok({ runState: sandbox.runState });
      default:
        return missing();
    }
  };
  return {
    bots,
    cards,
    sandbox,
    removed,
    answered,
    faults,
    handle: (request: Request) => faults.dispatch(request, dispatch),
  };
}

export function fakeLinear() {
  const snapshot: LinearMetadataSnapshot = {
    teamId: "T00000001",
    records: [],
    projectAppearances: [],
    closedProjectChannelIds: [],
  };
  const graphql = { data: {} as JsonObject };
  const faults = new Faults();
  return {
    snapshot,
    graphql,
    faults,
    handle: (request: Request) =>
      faults.dispatch(request, (incoming) => {
        const path = pathOf(incoming);
        if (incoming.method === "GET" && path === "/matrix/issue-metadata")
          return Response.json(snapshot);
        if (incoming.method === "POST" && path === "/graphql") return Response.json(graphql);
        return missing();
      }),
  };
}

export function createFakeUpstreams() {
  const services = {
    slack: fakeSlack(),
    openai: fakeDecisions(),
    grok: fakeGrok(),
    linear: fakeLinear(),
  };
  const keys = ["slack", "openai", "grok", "linear"] as const;
  const handlers = new Map(keys.map((key) => [fakeOrigins[key], services[key].handle]));
  return {
    ...services,
    fetch: offlineFetch(handlers),
    /** Mount at /slack, /openai, /grok, and /linear on the loopback server. */
    handle(request: Request): Response | Promise<Response> {
      const url = new URL(request.url);
      const [, prefix, ...rest] = url.pathname.split("/");
      if (!keys.some((key) => key === prefix)) return missing();
      const key = prefix as Upstream;
      const target = new URL(fakeOrigins[key]);
      target.pathname = "/" + rest.join("/");
      target.search = url.search;
      return services[key].handle(new Request(target, request));
    },
  };
}
