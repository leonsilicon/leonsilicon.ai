import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearClient, LinearError } from "#linear";

/** A Linear API that answers every query with `body`. */
const answering = (body: unknown, status = 200) =>
  new LinearClient("key", async () => Response.json(body, { status }));

test("a comment deleted before it was read is gone, not an error", async () => {
  const linear = answering({ errors: [{ message: "Entity not found: Comment" }] });
  assert.equal(await linear.comment("c1"), null);
});

test("a comment Linear could not return for another reason is an error", async () => {
  await assert.rejects(
    answering({ errors: [{ message: "Internal server error" }] }).comment("c1"),
    LinearError,
  );
  await assert.rejects(answering({}, 502).comment("c1"), /HTTP 502/);
});

test("a comment on an issue is read with its author", async () => {
  const linear = answering({
    data: {
      comment: {
        id: "c1",
        body: "Looks good",
        issueId: "issue-1",
        parentId: null,
        user: { name: "Ada Lovelace", displayName: "ada", avatarUrl: null },
        botActor: null,
        externalUser: null,
      },
    },
  });
  const comment = await linear.comment("c1");
  assert.equal(comment?.issueId, "issue-1");
  assert.equal(comment?.body, "Looks good");
});

function fakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realAbortTimeout = AbortSignal.timeout;
  let nextId = 1;
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const leakedSignals: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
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
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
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

test("LinearClient.gql clears its 20 s timeout on every exit path and aborts with TimeoutError", async (t) => {
  const timers = fakeTimers();
  t.after(() => timers.restore());

  await answering({ data: { ok: true } }).gql("{ ok }");
  assert.equal(timers.pending(), 0);

  await assert.rejects(answering({}, 502).gql("{ ok }"), /HTTP 502/);
  assert.equal(timers.pending(), 0);

  const thrown = new LinearClient("key", async () => {
    throw new Error("network down");
  });
  await assert.rejects(thrown.gql("{ ok }"), /network down/);
  assert.equal(timers.pending(), 0);

  const badBody = new LinearClient("key", async () => new Response("not-json", { status: 200 }));
  await assert.rejects(badBody.gql("{ ok }"), /HTTP 200/);
  assert.equal(timers.pending(), 0);

  const hung = new LinearClient(
    "key",
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      }),
  );
  let settled = false;
  const pending = hung.gql("{ ok }").finally(() => {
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
