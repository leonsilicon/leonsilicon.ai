import assert from "node:assert/strict";
import { test } from "node:test";
import { slackReply } from "#policy";

const reply = (text: string, from = "paperclip") =>
  slackReply({
    ts: "1796663585.000100",
    from,
    author: "Paperclip",
    userId: "U0PAPERCLIP",
    text,
    files: [],
  });

test("the Paperclip gateway's notices about a turn are not handed to a Grok bot as a reply", () => {
  const notices = [
    ":hourglass_flowing_sand: I couldn't start on this yet: Paperclip's plugin host was restarting. Your message is queued and I'll run it as soon as Paperclip recovers.",
    ":hourglass_flowing_sand: I can't answer yet: the model provider's usage limit was reached. Paperclip will try again shortly, and I'll post the answer here.",
    "⏳ I hit a temporary problem: the run failed. Paperclip will try again shortly, and I'll post the answer here.",
    ":x: I gave up on this message after retrying: Paperclip's plugin host was restarting. Send it again when you want me to try once more.",
    ":x: I couldn’t answer this: the model provider's usage limit was reached, and Paperclip has stopped retrying. Send it again once the limit has reset.",
    ":warning: I lost track of this run: it may have done some of the work. Reply here and I'll check what was done before continuing.",
    "❌ I couldn't complete this: the run failed. Reply here to have me try again.",
    ":x: I couldn't post my reply in <#C0ISSUE>: Slack said `is_archived`. Here it is:",
    ":warning: I couldn't post this in our DM: Slack said `channel_not_found`.",
    ":zzz: Slack messages I missed while I was not connected. It is more than 2 hours old, so I have not acted on it:\n• our DM: “book the dentist”",
  ];
  for (const text of notices) assert.deepEqual(reply(text), { label: "", body: "" }, text);

  // An answer that only resembles one, and anyone else's words, still go through.
  assert.equal(
    reply("I couldn't complete this without the invoice number.").body,
    "I couldn't complete this without the invoice number.",
  );
  assert.match(
    reply(":x: I couldn't complete this: no.", "codex").body,
    /I couldn't complete this/,
  );
});
