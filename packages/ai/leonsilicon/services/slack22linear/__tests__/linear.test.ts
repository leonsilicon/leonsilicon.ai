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
