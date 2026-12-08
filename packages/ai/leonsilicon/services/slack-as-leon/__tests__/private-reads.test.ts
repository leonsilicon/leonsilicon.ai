import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPrivateSlackReads,
  privateSessionClient,
} from "@-/ai.leonsilicon.services.slack-as-leon";
import { createFakeUpstreams, rateLimit } from "@-/ai.leonsilicon.testing.beeper-integrations";

const team = "TLOCAL";
const owner = "UOWNER";
const app = "UPAPER";
const codexToken = "codex-reading-fixture";
const markerToken = "marker-reading-fixture";
const codexPath = "/internal/beeper/codex-thread";
const markerPath = "/internal/beeper/slack-marker";

function setup() {
  const fake = createFakeUpstreams();
  const channel = fake.slack.addChannel("task");
  const root = Object.assign(fake.slack.post(channel.id, "Root"), {
    user: app,
    blocks: [{ block_id: "leonsilicon_agent_thread/codex" }],
  });
  const target = { team, channel: channel.id, root: root.ts };
  const calls: string[] = [];
  const writer = "BCARD";
  const slack = privateSessionClient(
    { token: "offline", cookie: "offline" },
    async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, "https://slack.com");
      calls.push(url.pathname);
      if (url.pathname === "/api/auth.test")
        return Response.json({ ok: true, user_id: owner, team_id: team });
      return fake.fetch(new URL(url.pathname, "https://slack.invalid"), init);
    },
  );
  const settings = {
    team,
    codexToken,
    codexAppUsers: app,
    markerToken,
    markerChannels: channel.id,
    markerWriters: writer,
  };
  const reads = createPrivateSlackReads(settings, () => slack);
  const reply = (metadata: Record<string, unknown>) =>
    Object.assign(fake.slack.post(channel.id, "Slack message", root.ts), metadata);
  const request = (path: string, token: string, value: unknown) =>
    new Request(`https://puppet.invalid${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(value),
    });
  return { fake, channel, root, target, request, reply, reads, writer, calls, settings };
}

test("missing scoped settings leave the legacy Slack Puppet path and credentials untouched", async () => {
  const h = setup();
  const disabled = createPrivateSlackReads({}, () =>
    assert.fail("Slack opened with no binding settings"),
  );
  assert.equal(await disabled(h.request(codexPath, codexToken, { thread: h.target })), undefined);
  assert.equal(await disabled(h.request(markerPath, markerToken, {})), undefined);
  assert.equal(await h.reads(h.request("/mcp", codexToken, { method: "tools/list" })), undefined);
  assert.equal(
    (await h.reads(h.request(codexPath, "legacy-mcp-token", { thread: h.target })))?.status,
    401,
  );
  assert.equal((await h.reads(h.request(markerPath, codexToken, {})))?.status, 401);
  assert.deepEqual(h.calls, []);
});

test("Codex read verifies the dedicated Slack root and classifies workspace bot, owner, proxy and peer", async () => {
  const h = setup();
  const owned = h.reply({ user: owner, text: "ship it" });
  const proxied = h.reply({ user: owner, client_msg_id: "de1e6a7e-aaaa-proxy" });
  const agentApp = h.reply({ user: app, bot_id: "BPAPER", subtype: "bot_message" });
  const grok = h.reply({ user: owner, client_msg_id: "de1e6a7e-b075-4b22-bridge" });
  const files = h.reply({
    user: "UOTHER",
    text: "",
    subtype: "file_share",
    files: [{ permalink: "https://files.invalid/file" }],
  });
  h.reply({ user: owner, client_msg_id: "de1e6a7e-c0de-reply" });
  h.reply({
    bot_id: "BCODEX",
    blocks: [{ block_id: "leonsilicon_agent_post/de1e6a7e-c0de-reply" }],
  });
  h.reply({ bot_id: "BPAPERCLIP", text: "⏳ I hit a temporary problem: the run failed." });
  const progress = h.reply({
    bot_id: "BPAPERCLIP",
    blocks: [{ block_id: "paperclip-task-progress-note/1" }],
  });

  const response = await h.reads(
    h.request(codexPath, codexToken, { thread: h.target, after: h.root.ts }),
  );
  assert.equal(response?.status, 200);
  assert.deepEqual(await response?.json(), {
    channel: h.channel.id,
    cursor: progress.ts,
    dedicated: true,
    archived: false,
    more: false,
    replies: [
      { ts: owned.ts, actor: owner, principal: "owner", text: "ship it", files: [] },
      { ts: proxied.ts, actor: owner, principal: "participant", text: "Slack message", files: [] },
      { ts: agentApp.ts, actor: app, principal: "workspace_bot", text: "Slack message", files: [] },
      { ts: grok.ts, actor: owner, principal: "participant", text: "Slack message", files: [] },
      {
        ts: files.ts,
        actor: "UOTHER",
        principal: "participant",
        text: "",
        files: ["https://files.invalid/file"],
      },
    ],
  });
  const wrongRoot = h.request(codexPath, codexToken, { thread: { ...h.target, root: owned.ts } });
  assert.equal((await h.reads(wrongRoot))?.status, 403);
  const wrongTeam = h.request(codexPath, codexToken, { thread: { ...h.target, team: "TOTHER" } });
  assert.equal((await h.reads(wrongTeam))?.status, 403);
  Object.assign(h.channel, { is_ext_shared: true });
  assert.equal(
    (await h.reads(h.request(codexPath, codexToken, { thread: h.target })))?.status,
    403,
  );
});

test("Slack marker reads exact metadata and scope and report an incomplete scan as uncertain", async () => {
  const h = setup();
  const params = { channel: h.channel.id, key: "feed.delivery/one", since: h.root.ts };
  const marker = { event_type: "beeper_feed", event_payload: { marker: params.key } };
  const posted = Object.assign(h.fake.slack.post(h.channel.id, "private text", undefined, marker), {
    bot_id: h.writer,
  });
  h.reply({ bot_id: "BOTHER", metadata: marker });
  const read = async (args: unknown) => {
    const res = await h.reads(h.request(markerPath, markerToken, args));
    assert.ok(res);
    return { code: res.status, value: await res.json() };
  };
  assert.deepEqual(await read(params), { code: 200, value: { ts: posted.ts } });
  assert.deepEqual(await read({ ...params, key: "missing" }), {
    code: 200,
    value: { missing: true },
  });
  assert.deepEqual(await read({ ...params, channel: "CDIFFERENT" }), {
    code: 403,
    value: { error: "target_denied" },
  });
  const approval = h.reply({
    bot_id: h.writer,
    metadata: { event_payload: { marker: "approval.card" } },
  });
  assert.deepEqual(await read({ ...params, key: "approval.card", threadTs: h.root.ts }), {
    code: 200,
    value: { ts: approval.ts },
  });
  h.fake.slack.faults.inject(
    (req) => new URL(req.url).pathname === "/api/conversations.history",
    rateLimit("15"),
  );
  assert.deepEqual(await read(params), { code: 200, value: { uncertain: true } });
});
