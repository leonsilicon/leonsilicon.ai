import assert from "node:assert/strict";
import test from "node:test";
import { shareFiles } from "#host";
import { SlackFileShareUnconfirmedError } from "#slack-client";

const file = (filename: string, size = 3) => ({ filename, data: Buffer.alloc(size, 1) });
const quick = { triesMs: 60, pauseMs: 1 };

function slack(answers: Record<string, (tries: number) => void>) {
  const tried: string[] = [];
  return {
    tried,
    client: {
      uploadThreadFile: async (_channel: string, _thread: string, upload: { filename: string }) => {
        tried.push(upload.filename);
        answers[upload.filename]?.(tried.filter((name) => name === upload.filename).length);
        return {} as never;
      },
    },
  };
}
const place = { platformId: "C1", threadId: "1797800000.000100" };

test("a file Slack does not take at first is tried again, and the others go too", async () => {
  const s = slack({
    "a.pdf": (tries) => {
      if (tries < 3) throw new Error("ratelimited");
    },
    "b.pdf": () => {
      throw new Error("too large");
    },
  });
  const missed = await shareFiles(
    s.client,
    { ...place, files: [file("a.pdf"), file("b.pdf"), file("c.pdf")] },
    quick,
  );
  assert.deepEqual(missed, [{ filename: "b.pdf", reason: "too large" }]);
  assert.equal(s.tried.filter((name) => name === "a.pdf").length, 3);
  assert.equal(s.tried.at(-1), "c.pdf");
});

test("a file Slack may have shared is not sent a second time", async () => {
  const s = slack({
    "a.pdf": () => {
      throw new SlackFileShareUnconfirmedError("no answer");
    },
  });
  const missed = await shareFiles(s.client, { ...place, files: [file("a.pdf")] }, quick);
  assert.equal(s.tried.length, 1);
  assert.equal(missed.length, 1);
});
