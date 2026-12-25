import assert from "node:assert/strict";
import { test } from "node:test";
import { botClient, privateSessionClient, sessionClient, SlackError } from "#slack";

function fakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realAbortTimeout = AbortSignal.timeout;
  let nextId = 1;
  let now = 0;
  const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  const leakedSignals: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;
  AbortSignal.timeout = ((ms: number) => {
    leakedSignals.push(ms);
    return realAbortTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  return {
    pending: () => timers.size + leakedSignals.length,
    delays: () => [...timers.values()].map((timer) => timer.ms).concat(leakedSignals),
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; ms: number; fn: () => void }] | undefined;
        for (const entry of timers)
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      AbortSignal.timeout = realAbortTimeout;
    },
  };
}

function hangingFetch(): typeof fetch {
  return ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })) as typeof fetch;
}

test("sessionClient clears its 20 s timeout on every exit path and aborts with TimeoutError", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());
  const session = { token: "xoxc-test", cookie: "d-test" };

  await sessionClient(session, (async () => Response.json({ ok: true })) as typeof fetch)(
    "auth.test",
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    sessionClient(session, (async () =>
      Response.json({ ok: false, error: "invalid_auth" }, { status: 401 })) as typeof fetch)(
      "auth.test",
    ),
    SlackError,
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    sessionClient(session, (async () => {
      throw new Error("network down");
    }) as typeof fetch)("auth.test"),
    /network down/,
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    sessionClient(
      session,
      (async () => new Response("not-json", { status: 200 })) as typeof fetch,
    )("auth.test"),
    (error: unknown) => error instanceof SlackError && error.code === "http_200",
  );
  assert.equal(timers.pending(), 0);

  let settled = false;
  const pending = sessionClient(
    session,
    hangingFetch(),
  )("auth.test").finally(() => {
    settled = true;
  });
  timers.advance(19_999);
  await Promise.resolve();
  assert.equal(settled, false);
  timers.advance(1);
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof DOMException);
    assert.equal(error.name, "TimeoutError");
    return true;
  });
  assert.equal(timers.pending(), 0);
});

test("botClient clears its request timer before waiting after a 429 and sets a fresh one for retry", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());
  let calls = 0;
  const call = botClient("xoxb-test", (async () => {
    calls += 1;
    if (calls === 1) return new Response(null, { status: 429, headers: { "retry-after": "2" } });
    return Response.json({ ok: true });
  }) as typeof fetch)("conversations.info");

  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual(timers.delays(), [2000]);

  timers.advance(2000);
  await call;
  assert.equal(calls, 2);
  assert.equal(timers.pending(), 0);
});

test("privateSessionClient clears its 3.5 s timeout on every exit path and aborts with TimeoutError", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());
  const session = { token: "xoxc-test", cookie: "d-test" };

  await privateSessionClient(session, (async () => Response.json({ ok: true })) as typeof fetch)(
    "conversations.replies",
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    privateSessionClient(
      session,
      (async () => new Response(null, { status: 429 })) as typeof fetch,
    )("conversations.replies"),
    (error: unknown) => error instanceof SlackError && error.code === "ratelimited",
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    privateSessionClient(session, (async () => {
      throw new Error("network down");
    }) as typeof fetch)("conversations.replies"),
    /network down/,
  );
  assert.equal(timers.pending(), 0);

  await assert.rejects(
    privateSessionClient(
      session,
      (async () => new Response("not-json", { status: 200 })) as typeof fetch,
    )("conversations.replies"),
    (error: unknown) => error instanceof SlackError && error.code === "http_200",
  );
  assert.equal(timers.pending(), 0);

  let settled = false;
  const pending = privateSessionClient(
    session,
    hangingFetch(),
  )("conversations.replies").finally(() => {
    settled = true;
  });
  timers.advance(3499);
  await Promise.resolve();
  assert.equal(settled, false);
  timers.advance(1);
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof DOMException);
    assert.equal(error.name, "TimeoutError");
    return true;
  });
  assert.equal(timers.pending(), 0);
});
