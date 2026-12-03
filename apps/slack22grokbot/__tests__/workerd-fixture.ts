import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  GrokSender,
  InboxService,
  InboxTool,
  JournalPage,
  RoomInfo,
  JournalWake,
  ToolInput,
  ToolOutput,
  ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import worker from "#worker";
export { GrokRelay } from "#worker";

interface FakeEnv {
  FAKE_ORIGIN: string;
}

function local(origin: string, path: string, init?: RequestInit) {
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !path.startsWith("/")
  ) {
    throw new Error("Offline workerd fixture requires a loopback endpoint");
  }
  return fetch(new URL(path, url), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(6_000),
  });
}

export class Inbox extends WorkerEntrypoint<FakeEnv> implements InboxService {
  async mode() {
    return { mode: "live" as const, generation: 1 };
  }
  async journalHead(): Promise<JournalWake> {
    return { version: 1, generation: 1, head: 0, directoryRevision: 1 };
  }
  async requestSync(input: Parameters<InboxService["requestSync"]>[0]) {
    await (
      await local(this.env.FAKE_ORIGIN, "/matrix/sync", {
        method: "POST",
        body: JSON.stringify(input),
      })
    ).body?.cancel();
  }
  async rooms(roomIds: string[]) {
    const response = await local(this.env.FAKE_ORIGIN, "/matrix/rooms", {
      method: "POST",
      body: JSON.stringify({ roomIds }),
    });
    return response.json() as Promise<RoomInfo[]>;
  }
  async latest() {
    return [];
  }
  async changes(input: Parameters<InboxService["changes"]>[0]) {
    const response = await local(this.env.FAKE_ORIGIN, "/matrix/changes", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return response.json() as Promise<JournalPage>;
  }
  async connections() {
    return [];
  }
  async senderNames() {
    return {};
  }
  async callInbox<N extends InboxTool>(name: N, _args: ToolInput[N]) {
    const response = await local(this.env.FAKE_ORIGIN, "/matrix/tool/" + name);
    return response.json() as Promise<ToolResult<ToolOutput[N]>>;
  }
}

export class Sender extends WorkerEntrypoint<FakeEnv> implements GrokSender {
  async reserveGrok() {}
  async sendGrok(input: Parameters<GrokSender["sendGrok"]>[0]) {
    const response = await local(this.env.FAKE_ORIGIN, "/matrix/send", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Injected offline Matrix ambiguity");
    }
    return response.json() as ReturnType<GrokSender["sendGrok"]>;
  }
}
export class Upstreams extends WorkerEntrypoint<FakeEnv> {
  fetch(request: Request) {
    const url = new URL(request.url);
    const prefix =
      url.hostname === "slack.invalid" ? "/slack" : url.hostname === "grok.invalid" ? "/grok" : "";
    if (!prefix) throw new Error("Offline upstream denied");
    return local(this.env.FAKE_ORIGIN, prefix + url.pathname, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
  }
}
export default {
  async fetch(request: Request, env: Parameters<typeof worker.fetch>[1]) {
    if (new URL(request.url).pathname === "/box/health") {
      let opened = false;
      const response = await worker.fetch(request, {
        ...env,
        SLACK22GROKBOT_REPAIR_TOKEN: "fixture-repair",
        SLACK22GROKBOT_HEARTBEAT_TOKEN: "fixture-heartbeat",
        BEEPER_INBOX: { ...env.BEEPER_INBOX!, mode: async () => ({ mode: "off", generation: 1 }) },
        GROK_BOX_STATE: new Proxy({} as NonNullable<typeof env.GROK_BOX_STATE>, {
          get() {
            opened = true;
            throw new Error("An off heartbeat must not resolve the repair stub");
          },
        }),
      });
      const headers = new Headers(response.headers);
      headers.set("fixture-opened", String(opened));
      return new Response(response.body, { status: response.status, headers });
    }
    if (new URL(request.url).pathname === "/box/enroll") {
      return worker.fetch(request, {
        ...env,
        GROK_BOX_ENROLLMENT_KEY: "offline-enrollment-key",
        GROK_ENROLL_LIMIT: { limit: () => Promise.resolve({ success: false }) },
        GROK_BOX_STATE: new Proxy({} as NonNullable<typeof env.GROK_BOX_STATE>, {
          get() {
            throw new Error("Enrollment must not resolve the repair stub");
          },
        }),
      });
    }
    if (new URL(request.url).pathname === "/fixture-status") {
      return env.GROK_RELAY.getByName("relay")
        .status()
        .then((status: unknown) => Response.json(status));
    }
    if (new URL(request.url).pathname === "/fixture-journal") {
      return request
        .json()
        .then((wake) => env.GROK_RELAY.getByName("relay").journalChanged(wake as JournalWake))
        .then((result) => Response.json({ result }));
    }
    return worker.fetch(request, env);
  },
};
