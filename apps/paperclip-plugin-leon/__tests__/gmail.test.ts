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
  const headers = [{ name: "Subject", value: "Proof of address" }];
  const message = { id: "m1", threadId: "t1", internalDate: "1700000000000" };
  const attachmentBytes = Buffer.from("document");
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
          assert.equal(url.searchParams.get("pageToken"), "previous");
          assert.equal(url.searchParams.get("maxResults"), "2");
          assert.equal(url.searchParams.get("includeSpamTrash"), "false");
          return Response.json({
            messages: [message, { id: "removed", threadId: "t2" }],
            nextPageToken: "next",
          });
        case "/gmail/v1/users/me/profile":
          return Response.json({ emailAddress: "leon@example.test", historyId: "1" });
        case "/gmail/v1/users/me/messages/m1":
          if (url.searchParams.get("format") === "metadata") {
            assert.ok(url.searchParams.getAll("metadataHeaders").includes("Subject"));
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
        default:
          assert.fail(`Unexpected Gmail path ${url.pathname}`);
      }
    },
  );

  const gmail = new GmailTools({
    companyId: run.companyId,
    agentId: run.agentId,
    dataDir,
    disabledFeatures: new Set(),
    gmail: { clientId: "client", clientSecret: "secret", refreshToken: "refresh" },
  });

  await assert.rejects(
    gmail.search({ query: "has:attachment" }, { ...run, agentId: "other" }),
    /restricted/,
  );
  await assert.rejects(
    gmail.getMessage({ message_id: "m1" }, { ...run, companyId: "other" }),
    /restricted/,
  );
  assert.equal(fetch.mock.callCount(), 0);

  const found = await gmail.search(
    { query: "has:attachment", page_size: 2, page_token: "previous" },
    run,
  );
  assert.equal(found.next_page_token, "next");
  assert.equal(found.messages.length, 1);
  assert.equal(found.messages[0].subject, "Proof of address");
  assert.equal(found.messages[0].message_id, "m1");
  assert.match(found.messages[0].gmail_url, /authuser=leon%40example\.test#all\/t1$/);
  const result = await gmail.getMessage({ message_id: "m1" }, run);
  assert.equal(result.body, "The lease is attached.");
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
