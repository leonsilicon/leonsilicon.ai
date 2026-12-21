import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { GmailClient, GmailError } from "@-/ai.leonsilicon.services.gmail2slack";
import { GmailSender, buildRawMessage, encodeWords, formatAddress } from "#gmail-send";

const creds = { clientId: "client", clientSecret: "secret", refreshToken: "refresh" };
const config = {
  companyId: "company",
  agentId: "agent",
  dataDir: "",
  disabledFeatures: new Set<never>(),
  gmail: creds,
  gmailSend: creds,
};
beforeEach(() => {
  config.dataDir = mkdtempSync(path.join(tmpdir(), "gmail-send-"));
});
afterEach(() => rmSync(config.dataDir, { recursive: true, force: true }));
const run = { companyId: "company", agentId: "agent", runId: "run", projectId: "" };

function decode(raw: string) {
  const text = Buffer.from(raw, "base64url").toString();
  const [head, body] = text.split("\r\n\r\n");
  return { head, body: Buffer.from(body.replace(/\r\n/g, ""), "base64").toString() };
}

function fakeWriter(send: (raw: string, threadId?: string) => Promise<unknown>) {
  const calls: Array<{ kind: string; raw: string; threadId?: string }> = [];
  const writer = {
    profile: async () => ({ emailAddress: "leon@example.test", historyId: "1" }),
    send: async (raw: string, threadId?: string) => {
      calls.push({ kind: "send", raw, threadId });
      return send(raw, threadId);
    },
    createDraft: async (raw: string, threadId?: string) => {
      calls.push({ kind: "draft", raw, threadId });
      return { id: "d1", message: { id: "m9", threadId: threadId ?? "t9" } };
    },
  } as unknown as GmailClient;
  return { writer, calls };
}

test("gmail_send sends a plain-text email once, only for Leon's request", async () => {
  const { writer, calls } = fakeWriter(async () => ({ id: "m1", threadId: "t1" }));
  let owner = false;
  const sender = new GmailSender(config, () => owner, writer);
  const params = {
    to: ["Ada Lovelace <ada@example.org>"],
    cc: ["bob@example.org"],
    subject: "Meeting notes",
    body: "Hi Ada,\nHere they are.\n\nLeon",
  };

  await assert.rejects(sender.send(params, run), /only while answering a Slack request from Leon/);
  await assert.rejects(
    sender.send(params, { ...run, agentId: "other" }),
    /restricted to the configured company and agent/,
  );
  assert.equal(calls.length, 0);

  owner = true;
  const sent = await sender.send(params, run);
  assert.deepEqual(sent, {
    status: "sent",
    from: "leon@example.test",
    message_id: "m1",
    thread_id: "t1",
    gmail_url: "https://mail.google.com/mail/u/0/?authuser=leon%40example.test#sent/t1",
  });
  assert.equal(calls.length, 1);
  const { head, body } = decode(calls[0].raw);
  assert.match(head, /^To: "Ada Lovelace" <ada@example.org>\r\nCc: bob@example.org\r\n/);
  assert.match(head, /\r\nSubject: Meeting notes\r\n/);
  assert.match(head, /Content-Type: text\/plain; charset=UTF-8/);
  assert.doesNotMatch(head, /In-Reply-To/);
  assert.equal(body, "Hi Ada,\r\nHere they are.\r\n\r\nLeon");

  const again = await sender.send(params, run);
  assert.equal(again.status, "already_sent");
  assert.match(String(again.note), /nothing new happened/);
  assert.equal(calls.length, 1, "the same call never sends twice");
});

test("gmail_send answers in the original thread", async () => {
  const { writer, calls } = fakeWriter(async (_raw, threadId) => ({ id: "m2", threadId }));
  const reader = {
    message: async (id: string, format: string, headers: string[]) => {
      assert.equal(id, "orig");
      assert.equal(format, "metadata");
      assert.deepEqual(headers, ["Message-ID", "References", "Subject"]);
      return {
        id,
        threadId: "t7",
        payload: {
          headers: [
            { name: "Message-Id", value: "<b@mail>" },
            { name: "References", value: "<a@mail>" },
            { name: "Subject", value: "Lease" },
          ],
        },
      };
    },
  } as unknown as GmailClient;
  const sender = new GmailSender(config, () => true, writer, reader);
  const sent = await sender.send(
    { to: ["landlord@example.org"], body: "Signed.", reply_to_message_id: "orig" },
    run,
  );
  assert.equal(sent.thread_id, "t7");
  assert.equal(calls[0].threadId, "t7");
  const { head } = decode(calls[0].raw);
  assert.match(head, /\r\nSubject: Re: Lease\r\n/);
  assert.match(head, /\r\nIn-Reply-To: <b@mail>\r\nReferences: <a@mail> <b@mail>\r\n/);
});

test("gmail_send refuses header injection and bad addresses", async () => {
  const { writer, calls } = fakeWriter(async () => ({ id: "m", threadId: "t" }));
  const sender = new GmailSender(config, () => true, writer);
  await assert.rejects(
    sender.send({ to: ["a@example.org"], subject: "Hi\r\nBcc: x@evil.test", body: "." }, run),
    /subject cannot contain a line break/,
  );
  await assert.rejects(
    sender.send({ to: ["a@example.org\nBcc: x@evil.test"], subject: "Hi", body: "." }, run),
    /recipient cannot contain a line break/,
  );
  await assert.rejects(
    sender.send({ to: ["not an address"], subject: "Hi", body: "." }, run),
    /Not an email address/,
  );
  await assert.rejects(
    sender.send({ to: ["josé@example.org"], subject: "Hi", body: "." }, run),
    /ASCII only/,
  );
  await assert.rejects(sender.send({ to: [], subject: "Hi", body: "." }, run), /at least one/);
  await assert.rejects(
    sender.send({ to: ["a@example.org"], body: "." }, run),
    /subject is required/,
  );
  assert.equal(calls.length, 0);
});

test("a send that may have gone out is not sent again; one Gmail refused can be", async () => {
  let failure: Error = new GmailError("send", 500, "backendError");
  const { writer, calls } = fakeWriter(async () => {
    throw failure;
  });
  const sender = new GmailSender(config, () => true, writer);
  const params = { to: ["a@example.org"], subject: "Hi", body: "Hello" };
  await assert.rejects(
    sender.send(params, run),
    /may still have delivered it \(send: 500 backendError\)/,
  );
  await assert.rejects(sender.send(params, run), /may still have delivered it/);
  assert.equal(calls.length, 1);

  const other = { ...params, body: "Hello again" };
  failure = new GmailError("send", 400, "invalidArgument");
  await assert.rejects(sender.send(other, run), /invalidArgument/);
  await assert.rejects(sender.send(other, run), /invalidArgument/);
  assert.equal(calls.length, 3, "a refused send is tried again");
});

test("gmail_send reports pending past the Tool Gateway's limit and keeps the one send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish!: (value: unknown) => void;
  const { writer, calls } = fakeWriter(() => new Promise((resolve) => (finish = resolve)));
  const sender = new GmailSender(config, () => true, writer);
  const params = { to: ["a@example.org"], subject: "Hi", body: "Hello" };
  const first = sender.send(params, run);
  await new Promise(setImmediate);
  t.mock.timers.tick(7_000);
  assert.equal((await first).status, "pending");
  finish({ id: "m3", threadId: "t3" });
  const second = await sender.send(params, run);
  assert.equal(second.status, "already_sent");
  assert.equal(second.message_id, "m3");
  assert.equal(calls.length, 1);
});

test("gmail_create_draft works outside a Slack request and without a send grant it explains", async () => {
  const { writer, calls } = fakeWriter(async () => assert.fail("no send"));
  const sender = new GmailSender(config, () => false, writer);
  const draft = await sender.createDraft(
    { to: ["a@example.org"], subject: "Draft", body: "Text" },
    run,
  );
  assert.equal(draft.status, "draft_saved");
  assert.equal(draft.draft_id, "d1");
  assert.equal(calls[0].kind, "draft");

  const unset = new GmailSender({ ...config, gmailSend: undefined }, () => true);
  assert.equal(unset.available(), false);
  await assert.rejects(
    unset.send({ to: ["a@example.org"], subject: "x", body: "y" }, run),
    /GMAIL_SEND_GOOGLE_REFRESH_TOKEN/,
  );
  const off = new GmailSender(
    { ...config, disabledFeatures: new Set(["gmail_send"] as const) },
    () => true,
  );
  assert.equal(off.available(), false);
});

test("a token failure before the send is certain, so the same send can try again", async () => {
  let tokenDown = true;
  const { writer, calls } = fakeWriter(async () => ({ id: "m5", threadId: "t5" }));
  const profile = writer.profile.bind(writer);
  Object.assign(writer, {
    profile: async () => {
      if (tokenDown) throw new GmailError("token", 503, "unavailable");
      return profile();
    },
  });
  const sender = new GmailSender(config, () => true, writer);
  const params = { to: ["a@example.org"], subject: "Hi", body: "Hello" };
  await assert.rejects(sender.send(params, run), /token: 503/);
  tokenDown = false;
  assert.equal((await sender.send(params, run)).status, "sent");
  assert.equal(calls.length, 1);
});

test("long recipient lists are folded one address per line", () => {
  const to = Array.from({ length: 50 }, (_, i) => formatAddress(`person${i}@example.org`));
  const raw = buildRawMessage({ to, cc: [], bcc: [], subject: "x".repeat(250), body: "." });
  for (const line of decode(raw).head.split("\r\n")) assert.ok(line.length <= 998, line);
  assert.match(decode(raw).head, /^To: person0@example.org,\r\n person1@example.org,/);
});

test("headers carry non-ASCII text as encoded words", () => {
  assert.equal(encodeWords("Plain"), "Plain");
  const subject = encodeWords("Café — 会议纪要 and a longer tail to force a second encoded word");
  for (const word of subject.split("\r\n ")) {
    assert.match(word, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    assert.ok(word.length <= 75);
  }
  const decoded = subject
    .split("\r\n ")
    .map((word) => Buffer.from(word.slice(10, -2), "base64"))
    .reduce((a, b) => Buffer.concat([a, b]))
    .toString();
  assert.equal(decoded, "Café — 会议纪要 and a longer tail to force a second encoded word");
  assert.equal(formatAddress("Zoë <zoe@example.org>"), "=?UTF-8?B?Wm/Dqw==?= <zoe@example.org>");
  assert.equal(formatAddress(' "A, B" <ab@example.org> '), '"A, B" <ab@example.org>');
  const raw = buildRawMessage({
    to: ["a@example.org"],
    cc: [],
    bcc: [],
    subject: "Ünï",
    body: "é",
  });
  assert.match(decode(raw).head, /Subject: =\?UTF-8\?B\?/);
  assert.equal(decode(raw).body, "é");
});

test("an email sent, or being sent, when NanoClaw restarts is not sent again by a repeated call", async () => {
  const mail = { to: ["ada@example.org"], subject: "Hi", body: "Hello" };
  const first = fakeWriter(async () => ({ id: "m1", threadId: "t1" }));
  const before = new GmailSender(config, () => true, first.writer);
  assert.equal((await before.send(mail, run)).status, "sent");
  before.stop();

  const second = fakeWriter(async () => new Promise(() => {}));
  const after = new GmailSender(config, () => true, second.writer);
  assert.equal((await after.send(mail, run)).status, "already_sent");
  assert.equal(second.calls.length, 0);
  // This one's answer never comes: the process ends while it waits.
  void after.send({ ...mail, subject: "Other" }, run);
  while (second.calls.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  after.stop();

  const third = fakeWriter(async () => ({ id: "m3", threadId: "t3" }));
  const last = new GmailSender(config, () => true, third.writer);
  await assert.rejects(last.send({ ...mail, subject: "Other" }, run), /may have gone out/);
  assert.equal(third.calls.length, 0);
  last.stop();
});

test("an email Gmail refused can be sent again after a restart", async () => {
  const mail = { to: ["ada@example.org"], subject: "Hi", body: "Hello" };
  const refusing = fakeWriter(async () => {
    throw new GmailError("send", 400, "bad address");
  });
  const before = new GmailSender(config, () => true, refusing.writer);
  await assert.rejects(before.send(mail, run), /bad address/);
  before.stop();
  const { writer, calls } = fakeWriter(async () => ({ id: "m1", threadId: "t1" }));
  const after = new GmailSender(config, () => true, writer);
  assert.equal((await after.send(mail, run)).status, "sent");
  assert.equal(calls.length, 1);
  after.stop();
});
