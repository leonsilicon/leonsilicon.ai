import {
  isRecord,
  readBoundedJson,
  type GrokAdmin,
  type GrokRosterBot,
  type LinearMetadataSnapshot,
  type SlackPuppet,
  type SlackThread,
  type SlackThreadPage,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { Refusal } from "#backend";
import { validSlackTs } from "#policy";

type Transport = (request: Request) => Promise<Response>;
export interface Upstream {
  origin: string;
  token: string;
  fetch: Transport;
  markerToken?: string;
}

class UpstreamStatus extends Error {
  readonly status: number;
  readonly notAttempted: boolean;
  constructor(status: number, notAttempted = false) {
    super("Grok relay upstream HTTP " + status);
    this.status = status;
    this.notAttempted = notAttempted;
  }
}

export class GrokEffectNotAttempted extends Error {}

async function request<T>(upstream: Upstream, path: string, body?: object): Promise<T> {
  if (!upstream.token) throw new Error("Grok relay upstream is not configured");
  const url = new URL(path, upstream.origin);
  const headers = {
    Authorization: "Bearer " + upstream.token,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "slack22grokbot-worker/1.0",
  };
  const upstreamResponse = await upstream.fetch(
    new Request(url, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    }),
  );
  if (!upstreamResponse.ok) {
    const result: unknown =
      path === "/slack22grokbot/message" && upstreamResponse.status === 400
        ? await readBoundedJson(upstreamResponse, 4096).catch(() => null)
        : (await upstreamResponse.body?.cancel(), null);
    throw new UpstreamStatus(
      upstreamResponse.status,
      isRecord(result) && result.notAttempted === true,
    );
  }
  if (!upstreamResponse.body) throw new Error("Missing Grok relay upstream response");
  const init = {
    method: "POST",
    body: upstreamResponse.body,
    duplex: "half",
    signal: AbortSignal.timeout(10_000),
  };
  const decoded = await readBoundedJson(new Request(url, init), 2_000_000);
  if (!isRecord(decoded) || decoded.ok === false)
    throw new Error("Invalid Grok relay upstream response");
  return decoded as T;
}

const threadWire = (thread: SlackThread) => ({
  channel: thread.channel,
  threadTs: thread.root,
  team: thread.team,
});

export function slackPuppet(upstream: Upstream): SlackPuppet {
  return {
    thread: (thread, after) =>
      request<SlackThreadPage>(upstream, "/slack22grokbot/thread", {
        ...threadWire(thread),
        ...(after ? { after } : {}),
      }).catch((error: unknown) => {
        if (error instanceof UpstreamStatus && (error.status === 400 || error.status === 403))
          throw new Refusal("Slack no longer authorizes the task thread");
        throw error;
      }),
    mirror: async (thread, post) => {
      try {
        return await request(upstream, "/slack22grokbot/message", {
          ...threadWire(thread),
          ...post,
        });
      } catch (error) {
        if (error instanceof UpstreamStatus && error.notAttempted)
          throw new GrokEffectNotAttempted("Slack refused the mirror before writing");
        throw error;
      }
    },
    async findMarker(marker) {
      const response = await request<Record<string, unknown>>(
        { ...upstream, token: upstream.markerToken ?? upstream.token },
        "/slack22grokbot/marker",
        {
          channel: marker.channel,
          threadTs: marker.threadTs,
          eventId: marker.key,
          since: marker.since,
        },
      );
      if (typeof response.ts === "string" && validSlackTs(response.ts)) return { ts: response.ts };
      return response.missing === true ? { missing: true } : { uncertain: true };
    },
  };
}

async function rosterCall(
  upstream: Upstream,
  name: string,
  args: object,
): Promise<Record<string, unknown>> {
  const wire = await request<unknown>(upstream, "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (
    !isRecord(wire) ||
    wire.id !== 1 ||
    !isRecord(wire.result) ||
    !Array.isArray(wire.result.content) ||
    typeof wire.result.content[0]?.text !== "string"
  ) {
    throw new Error("Grok roster returned no matching tool result");
  }
  const decoded: unknown = JSON.parse(wire.result.content[0].text);
  if (isRecord(decoded) && decoded.ok === false && decoded.notAttempted === true)
    throw new GrokEffectNotAttempted("Grok roster refused the effect before dispatch");
  if (wire.result.isError === true || !isRecord(decoded) || decoded.ok !== true)
    throw new Error("Grok roster refused the request");
  return decoded;
}

export function grokAdmin(upstream: Upstream): GrokAdmin {
  return {
    async list() {
      const answer = await rosterCall(upstream, "grok_bots_list", {});
      if (
        !Array.isArray(answer.bots) ||
        answer.bots.length > 5_000 ||
        !answer.bots.every(
          (bot) =>
            isRecord(bot) &&
            typeof bot.id === "string" &&
            Boolean(bot.id) &&
            typeof bot.name === "string",
        )
      ) {
        throw new Error("Invalid Grok roster");
      }
      return answer.bots as GrokRosterBot[];
    },
    async remove(id, expectedTaskName) {
      await rosterCall(upstream, "grok_bot_delete", { bot: id, expectedTaskName });
    },
    cards: (track) => request(upstream, "/cards", { track }),
    answer: (input) => request(upstream, "/cards/answer", input),
    wakeSandbox: () => request(upstream, "/sandbox/ensure", {}),
  };
}

export function linearIssues(upstream: Upstream): Promise<LinearMetadataSnapshot> {
  return request(upstream, "/matrix/issue-metadata");
}

export async function retirementIssue(upstream: Upstream, thread: SlackThread) {
  const result = await request<Record<string, unknown>>(
    upstream,
    "/matrix/issue-metadata/retirement",
    { team: thread.team, channel: thread.channel },
  );
  return typeof result.statusType === "string" ? { statusType: result.statusType } : null;
}
