import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { GmailTools } from "#gmail-tools";

test("Paperclip scopes Gmail reads and can search, read and download without mailbox writes", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "paperclip-gmail-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const run = { companyId: "company", agentId: "agent", runId: "run", projectId: "" };
  const headers = [
    { name: "Subject", value: "Proof of address" },
    { name: "To", value: "leon@example.test" },
  ];
  const message = {
    id: "m1",
    threadId: "t1",
    internalDate: "1700000000000",
    labelIds: ["INBOX"],
    snippet: "The lease &amp; proof are attached.",
  };
  const attachmentBytes = Buffer.from("document");
  const tokenAfterMatches = "17843215678912345678";
  const tokenAfterEmptyPage = "ghp_syntheticpaginationvalue1234";
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (input: URL | string, init: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        assert.equal(init.method, "POST");
        return Response.json({ access_token: "access" });
      }
      assert.equal(url.hostname, "gmail.googleapis.com");
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer access");
      switch (url.pathname) {
        case "/gmail/v1/users/me/messages":
          assert.equal(url.searchParams.get("q"), "has:attachment");
          assert.equal(url.searchParams.get("maxResults"), "2");
          assert.equal(url.searchParams.get("includeSpamTrash"), "true");
          if (url.searchParams.get("pageToken") === tokenAfterMatches) {
            return Response.json({ nextPageToken: tokenAfterEmptyPage });
          }
          if (url.searchParams.get("pageToken") === tokenAfterEmptyPage) {
            return Response.json({ messages: [{ id: "m2", threadId: "t1" }] });
          }
          assert.equal(url.searchParams.get("pageToken"), null);
          return Response.json({
            messages: [message, { id: "removed", threadId: "t2" }],
            nextPageToken: tokenAfterMatches,
          });
        case "/gmail/v1/users/me/profile":
          return Response.json({ emailAddress: "leon@example.test", historyId: "1" });
        case "/gmail/v1/users/me/threads/t1":
          assert.equal(url.searchParams.get("format"), "metadata");
          assert.ok(url.searchParams.getAll("metadataHeaders").includes("To"));
          return Response.json({
            id: "t1",
            messages: [
              { ...message, payload: { headers } },
              {
                id: "m2",
                threadId: "t1",
                internalDate: "1700000100000",
                labelIds: ["SENT"],
                snippet: "Thanks, received.",
                payload: { headers },
              },
            ],
          });
        case "/gmail/v1/users/me/messages/m1":
          if (url.searchParams.get("format") === "metadata") {
            assert.ok(url.searchParams.getAll("metadataHeaders").includes("Subject"));
            assert.ok(url.searchParams.getAll("metadataHeaders").includes("To"));
            return Response.json({ ...message, payload: { headers } });
          }
          assert.equal(url.searchParams.get("format"), "full");
          return Response.json({
            ...message,
            payload: {
              headers,
              parts: [
                { partId: "0", mimeType: "text/plain", body: { attachmentId: "plain" } },
                {
                  filename: "../../lease.pdf",
                  mimeType: "application/pdf",
                  body: { attachmentId: "pdf", size: attachmentBytes.length },
                },
              ],
            },
          });
        case "/gmail/v1/users/me/messages/m1/attachments/plain":
          return Response.json({
            data: Buffer.from("The lease is attached.").toString("base64url"),
          });
        case "/gmail/v1/users/me/messages/m1/attachments/pdf":
          return Response.json({ data: attachmentBytes.toString("base64url") });
        case "/gmail/v1/users/me/messages/removed":
          return Response.json({ error: { errors: [{ reason: "notFound" }] } }, { status: 404 });
        case "/gmail/v1/users/me/messages/m2":
          assert.equal(url.searchParams.get("format"), "metadata");
          return Response.json({ ...message, id: "m2", payload: { headers } });
        default:
          assert.fail(`Unexpected Gmail path ${url.pathname}`);
      }
    },
  );

  const config = {
    companyId: run.companyId,
    agentId: run.agentId,
    dataDir,
    disabledFeatures: new Set(),
    gmail: { clientId: "client", clientSecret: "secret", refreshToken: "refresh" },
  } satisfies ConstructorParameters<typeof GmailTools>[0];
  const gmail = new GmailTools(config);
  assert.equal(gmail.available(), true);

  await assert.rejects(
    gmail.search({ query: "has:attachment" }, { ...run, agentId: "other" }),
    /restricted/,
  );
  await assert.rejects(
    gmail.getThread({ thread_id: "t1" }, { ...run, agentId: "other" }),
    /restricted/,
  );
  await assert.rejects(
    gmail.getMessage({ message_id: "m1" }, { ...run, companyId: "other" }),
    /restricted/,
  );
  assert.equal(fetch.mock.callCount(), 0);

  const search = { query: "has:attachment", page_size: 2, include_spam_trash: true };
  const found = await gmail.search(search, run);
  assert.equal(typeof found.next_page_ref, "number");
  assert.ok(found.next_cursor);
  assert.match(found.next_cursor, /^gmail-page-[a-f0-9-]+$/);
  assert.ok(!JSON.stringify(found).includes(tokenAfterMatches));
  assert.deepEqual(found.unavailable_message_ids, ["removed"]);
  assert.equal(found.messages.length, 1);
  assert.equal(found.messages[0].subject, "Proof of address");
  assert.equal(found.messages[0].message_id, "m1");
  assert.deepEqual(found.messages[0].to, ["leon@example.test"]);
  assert.deepEqual(found.messages[0].labels, ["INBOX"]);
  assert.equal(found.messages[0].snippet, "The lease & proof are attached.");
  assert.match(found.messages[0].gmail_url, /authuser=leon%40example\.test#all\/t1$/);

  const requestsBeforeInvalidCursors = fetch.mock.callCount();
  await assert.rejects(
    gmail.search({ ...search, cursor: "***REDACTED***" }, run),
    /redacted.*Restart the search without a cursor/,
  );
  await assert.rejects(
    gmail.search({ ...search, page_size: 3, page_ref: found.next_page_ref }, run),
    /Use the same query, page_size and include_spam_trash/,
  );
  await assert.rejects(
    new GmailTools(config).search({ ...search, page_ref: found.next_page_ref }, run),
    /expired.*Restart the search without a continuation/,
  );
  await assert.rejects(
    gmail.search({ ...search, page_ref: "***REDACTED***" }, run),
    /page_ref must be an integer/,
  );
  assert.equal(fetch.mock.callCount(), requestsBeforeInvalidCursors);

  const emptyPage = await gmail.search({ ...search, page_ref: found.next_page_ref }, run);
  assert.deepEqual(emptyPage.messages, []);
  assert.equal(typeof emptyPage.next_page_ref, "number");
  assert.ok(!JSON.stringify(emptyPage).includes(tokenAfterEmptyPage));
  const lastPage = await gmail.search({ ...search, page_ref: emptyPage.next_page_ref }, run);
  assert.deepEqual(
    lastPage.messages.map((message) => message.message_id),
    ["m2"],
  );
  assert.equal(lastPage.next_page_ref, null);
  assert.equal(lastPage.next_cursor, null);
  assert.deepEqual(await gmail.search({ ...search, cursor: emptyPage.next_cursor }, run), lastPage);
  assert.deepEqual(
    await gmail.search({ ...search, page_token: tokenAfterEmptyPage }, run),
    lastPage,
  );

  const thread = await gmail.getThread({ thread_id: "t1" }, run);
  assert.equal(thread.thread_id, "t1");
  assert.match(thread.gmail_url, /authuser=leon%40example\.test#all\/t1$/);
  assert.equal(thread.messages.length, 2);
  assert.deepEqual(thread.messages[1].labels, ["SENT"]);
  assert.equal(thread.messages[1].snippet, "Thanks, received.");

  const result = await gmail.getMessage({ message_id: "m1" }, run);
  assert.equal(result.body, "The lease is attached.");
  assert.deepEqual(result.labels, ["INBOX"]);
  assert.equal(result.attachments[0].attachment_number, 1);
  assert.equal(result.attachments[0].filename, "../../lease.pdf");

  const downloaded = await gmail.downloadAttachment(
    { message_id: "m1", attachment_number: 1 },
    run,
  );
  assert.equal(path.dirname(path.dirname(downloaded.path)), path.join(dataDir, "gmail-downloads"));
  assert.equal(path.basename(downloaded.path), "attachment.pdf");
  assert.deepEqual(await readFile(downloaded.path), attachmentBytes);
  assert.equal((await stat(downloaded.path)).mode & 0o777, 0o600);
});
