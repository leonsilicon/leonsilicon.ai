import { LinearMetadata } from "#publisher";
import { createLinearSnapshotSource } from "#snapshot";
import type { LinearMetadataStorage } from "#store";
import { FakeDirectory, fixtureAccount } from "./fixture.ts";

interface Env {
  FAKE_ORIGIN: string;
  PUBLISHER: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

export class TestPublisher {
  readonly #publisher: LinearMetadata;

  constructor(state: { storage: LinearMetadataStorage }, env: Env) {
    const origin = new URL(env.FAKE_ORIGIN);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
      throw new Error("test requires a loopback origin");
    const local: typeof fetch = (input, init) => {
      const request = new Request(input, { ...init, redirect: "manual" });
      if (new URL(request.url).origin !== origin.origin) throw new Error("non-local fixture fetch");
      return fetch(request);
    };
    const directory = new FakeDirectory();
    this.#publisher = new LinearMetadata(state.storage, {
      directory,
      account: fixtureAccount(origin.origin, local, directory),
      source: createLinearSnapshotSource({
        origin: origin.origin,
        token: "synthetic-token",
        fetch: local,
      }),
    });
  }

  alarm(): Promise<void> {
    return this.#publisher.alarm();
  }

  async fetch(request: Request): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/enable":
        return Response.json(await this.#publisher.setEnabled(true));
      case "/watchdog":
        await this.#publisher.ensureAlarm();
        return new Response(null, { status: 204 });
      default:
        return Response.json(this.#publisher.status());
    }
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    if (new URL(request.url).pathname === "/healthz") return new Response(null, { status: 204 });
    return env.PUBLISHER.get(env.PUBLISHER.idFromName("publisher")).fetch(request);
  },
};
