import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat, symlink, truncate } from "node:fs/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { listenLocal, readGoFixture } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { McpClient, RemoteEndpoint } from "@-/ai.leonsilicon.services.beeper-mcp-client";
import { BeeperAndGrokTools } from "#beeper-tools";
import { GrokBoxBrowserService } from "#grok-box-browser";
import {
  attributedReply,
  CodexRelay,
  extractBeeperReceipt,
  extractThreadReply,
  isCodexPost,
  openAgentThread,
  recoverAgentThread,
} from "#agent-threads";
import { AutodeployService } from "#autodeploy";
import { parseDisabledFeatures, parseEnvFile, type LeonPluginConfig } from "#config";
import { API_ROUTE_KEYS, PLUGIN_ID, TOOL_NAMES } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import { GmailTools } from "#gmail-tools";
import manifest from "#manifest";
import { isMuseChatId, MuseService, operationId } from "#muse";
import { Slack22OrcaService } from "#slack22orca";
import { markdownToSlack, SlackWebClient, splitSlackMrkdwn } from "#slack-client";
import { SlackGateway, type SlackTurnContext } from "#slack-gateway";
import { OwnThreadReplyService } from "#slack-own-thread-reply";

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paperclip-plugin-leon-test-"));
}

test("Paperclip can inspect the initial Slack image after AutoLinear moves the message", async (t) => {
  const dataDir = makeTempDir();
  const config = {
    ...baseConfig(dataDir),
    autolinearToken: "autolinear-test-token",
    slackBotToken: "slack-test-token",
    disabledFeatures: new Set(["agent_threads"]),
    gmail: { clientId: "client", clientSecret: "secret", refreshToken: "refresh" },
  };
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+JM7sAAAAASUVORK5CYII=",
    "base64",
  );
  let imageRequests = 0;
  const prompts: string[] = [];
  const paths: string[] = [];
  const receivedImages: Buffer[] = [];

  t.mock.method(globalThis, "fetch", async (input: URL | string, options: RequestInit) => {
    const url = new URL(input);
    if (url.href === config.autolinearUrl) {
      return Response.json({
        ok: true,
        issue: { identifier: "DEMO-1", url: "https://linear.example/demo-1" },
        channel: { id: "CDEST", name: "leon-1-test" },
        ts: "101.000001",
      });
    }
    if (url.hostname === "files.slack.com") {
      assert.equal(new Headers(options.headers).get("authorization"), "Bearer slack-test-token");
      assert.equal(options.redirect, "error");
      imageRequests++;
      return new Response(new Uint8Array(image), { headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/api/auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    return Response.json({ ok: true });
  });

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        async create() {
          return { sessionId: "session-1" };
        },
        async sendMessage(
          _sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent: (event: AgentSessionEvent) => void },
        ) {
          prompts.push(options.prompt);
          const imagePath = options.prompt.match(/^\/(?:.*)\/image-1(?:\.F[A-Z0-9]+)?\.png$/m)?.[0];
          if (imagePath) {
            paths.push(imagePath);
            receivedImages.push(await readFile(imagePath));
          }
          setImmediate(() =>
            options.onEvent({
              sessionId: "session-1",
              runId: "run-1",
              seq: 1,
              eventType: "done",
              stream: "system",
              message: "NO_REPLY",
              payload: null,
            }),
          );
          return { runId: "run-1" };
        },
      },
    },
  } as unknown as PluginContext;
  const gateway = new SlackGateway({ ctx, config, hooks: {} });
  t.after(() => {
    gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await gateway.handleSlackMessage(
    {
      type: "message",
      subtype: "file_share",
      channel: "DORIGINAL",
      channel_type: "im",
      ts: "100.000001",
      user: config.slackOwnerUserId,
      text: "How do I do this?",
      files: [
        {
          id: "FIMAGE",
          mimetype: "image/png",
          url_private_download: "https://files.slack.com/files-pri/TTEST-FIMAGE/download/image.png",
        },
      ],
    },
    "TTEST",
  );

  assert.equal(imageRequests, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Source: slack channel=CDEST \(#leon-1-test\)/);
  assert.match(prompts[0], /Pass next_page_ref as the numeric page_ref/);
  assert.match(prompts[0], /gmail_download_attachment and inspect the local files/);
  assert.match(prompts[0], /Inspect them with the image-viewing tool before answering/);
  assert.match(prompts[0], /How do I do this\?$/);
  assert.deepEqual(receivedImages, [image]);
  // Kept for the conversation's later turns, in the plugin's own directory.
  assert.ok(paths[0]?.startsWith(path.join(dataDir, "slack-images") + path.sep));
  assert.deepEqual(await readFile(paths[0]), image);
});

test("Paperclip uploads a Gmail PDF to the original request thread after AutoLinear moves it", async (t) => {
  const dataDir = makeTempDir();
  const config = {
    ...baseConfig(dataDir),
    autolinearToken: "autolinear-test-token",
    slackBotToken: "slack-test-token",
    disabledFeatures: new Set(["agent_threads"]),
    gmail: { clientId: "client", clientSecret: "secret", refreshToken: "refresh" },
  };
  const pdf = Buffer.from("%PDF-1.4\n% test\n%%EOF\n");
  const filename = "Confirmation of Enrolment.pdf";
  const slackCalls: string[] = [];
  let failUpload = true;
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (input: URL | string, init: RequestInit) => {
      const url = new URL(input);
      const headers = new Headers(init.headers);
      if (url.href === config.autolinearUrl) {
        return Response.json({
          ok: true,
          issue: { identifier: "DEMO-1", url: "https://linear.example/demo-1" },
          channel: { id: "CDEST", name: "leon-1-test" },
          ts: "101.000001",
        });
      }
      if (url.hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: "gmail-access" });
      }
      if (url.hostname === "gmail.googleapis.com") {
        assert.equal(headers.get("authorization"), "Bearer gmail-access");
        assert.equal(init.method ?? "GET", "GET");
        if (url.pathname.endsWith("/attachments/pdf")) {
          return Response.json({ data: pdf.toString("base64url") });
        }
        assert.ok(url.pathname.endsWith("/messages/mail-1"));
        return Response.json({
          id: "mail-1",
          payload: {
            parts: [
              {
                filename,
                mimeType: "application/pdf",
                body: { attachmentId: "pdf", size: pdf.length },
              },
            ],
          },
        });
      }
      if (url.hostname === "files.slack.com") {
        slackCalls.push("upload");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(headers.get("authorization"), null);
        assert.deepEqual(init.body, pdf);
        return new Response(null, { status: failUpload ? 503 : 200 });
      }
      assert.equal(url.hostname, "slack.com");
      assert.equal(headers.get("authorization"), "Bearer slack-test-token");
      switch (url.pathname) {
        case "/api/auth.test":
          return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
        case "/api/files.getUploadURLExternal":
          slackCalls.push("authorize");
          assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
          assert.ok(init.body instanceof URLSearchParams);
          assert.equal(init.body.get("filename"), filename);
          assert.equal(init.body.get("length"), String(pdf.length));
          return Response.json({
            ok: true,
            file_id: "FPDF",
            upload_url: "https://files.slack.com/upload/v1/pdf",
          });
        case "/api/files.completeUploadExternal":
          slackCalls.push("complete");
          assert.ok(typeof init.body === "string");
          assert.deepEqual(JSON.parse(init.body), {
            channel_id: "DORIGINAL",
            thread_ts: "100.000001",
            files: [{ id: "FPDF", title: filename }],
          });
          return Response.json({ ok: true, files: [{ id: "FPDF" }] });
        default:
          return Response.json({ ok: true });
      }
    },
  );

  const run = {
    companyId: config.companyId,
    agentId: config.agentId,
    runId: "run-pdf",
    projectId: "",
  };
  const gmail = new GmailTools(config);
  const params = { message_id: "mail-1", attachment_number: 1 };
  const share = (runId = run.runId) =>
    gateway.shareReplyFile(runId, gmail.attachmentRequest(params, run));
  let verifyDelivery: Promise<void> | undefined;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        async create() {
          return { sessionId: "session-pdf" };
        },
        async sendMessage(
          _sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent: (event: AgentSessionEvent) => void },
        ) {
          verifyDelivery = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
            assert.match(options.prompt, /Source: slack channel=CDEST/);
            assert.match(options.prompt, /gmail_attach_to_slack/);
            await assert.rejects(share("unrelated-run"), /active Slack request from the owner/);
            await assert.rejects(share(), /Slack file upload failed \(HTTP 503\)/);
            assert.deepEqual(slackCalls, ["authorize", "upload"]);
            failUpload = false;
            const [first, replay] = await Promise.all([share(), share()]);
            assert.deepEqual(first, {
              file_id: "FPDF",
              filename,
              channel: "DORIGINAL",
              thread_ts: "100.000001",
            });
            assert.deepEqual(replay, first);
            assert.deepEqual(await share(), first);
          });
          const endTurn = () =>
            options.onEvent({
              sessionId: "session-pdf",
              runId: run.runId,
              seq: 1,
              eventType: "done",
              stream: "system",
              message: "NO_REPLY",
              payload: null,
            });
          void verifyDelivery.then(endTurn, endTurn);
          return { runId: run.runId };
        },
      },
    },
  } as unknown as PluginContext;
  const gateway = new SlackGateway({ ctx, config, hooks: {} });
  t.after(() => {
    gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await gateway.handleSlackMessage(
    {
      type: "message",
      channel: "DORIGINAL",
      channel_type: "im",
      ts: "100.000001",
      user: config.slackOwnerUserId,
      text: "Attach the enrolment PDF here.",
    },
    "TTEST",
  );
  assert.ok(verifyDelivery);
  await verifyDelivery;
  assert.deepEqual(slackCalls, ["authorize", "upload", "authorize", "upload", "complete"]);
  const callCount = fetch.mock.callCount();
  await assert.rejects(share(), /active Slack request from the owner/);
  assert.equal(fetch.mock.callCount(), callCount);
});

test("a browser screenshot becomes a captioned file for the request's thread, and only once", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const sent: { id: string; action: { action: string; tab_id?: string } }[] = [];
  let notice: string | undefined;
  let paused = 1;
  const broker = await listenLocal(async (request) => {
    const body = (await request.json()) as (typeof sent)[number];
    sent.push(body);
    // The box is paused once: the plugin asks again for the same action.
    if (paused-- > 0) return Response.json({ state: "running", epoch: "0123456789ab" });
    return Response.json({
      state: "done",
      outcome: {
        ok: true,
        tab_id: "tab-1",
        title: "Outlook – Inbox",
        url: "https://outlook.office.com/mail/?token=secret",
        image: jpeg.toString("base64"),
        format: "jpeg",
        ...(notice ? { notice } : {}),
      },
      epoch: "0123456789ab",
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  const scope = { task: "leon-815" };

  assert.throws(() => box.screenshotFile({ caption: "  " }, scope), /Pass a caption/);
  const shot = box.screenshotFile({ caption: "Signed in to Outlook", tab_id: "tab-1" }, scope);
  assert.equal(shot.key, "grok-box-screenshot:leon-815:tab-1:Signed in to Outlook");
  const file = await shot.read();
  assert.deepEqual(file.bytes, jpeg);
  assert.match(file.filename, /^browser-outlook\.office\.com-\d{6}\.jpg$/);
  // The address is not posted: it can carry a token.
  assert.equal(file.comment, "Signed in to Outlook\n_Outlook – Inbox · outlook.office.com_");
  assert.ok(sent.length >= 2);
  assert.ok(sent.every((body) => body.id === sent[0]!.id && body.action.action === "screenshot"));

  // A Chrome that started again, or a page the pause put back, is said instead of posted, and
  // the agent hears it with its next action all the same.
  notice = "Chrome in the cloud computer stopped; its tabs are gone.";
  await assert.rejects(
    box.screenshotFile({ caption: "Done" }, scope).read(),
    /tabs are gone\. No screenshot was posted: take it again/,
  );
  notice = undefined;
  const next = await box.act({ action: "tabs" }, scope);
  assert.equal(next.notice, "Chrome in the cloud computer stopped; its tabs are gone.");
  assert.equal((await box.act({ action: "tabs" }, scope)).notice, undefined);

  // A Slack request that ended takes no picture.
  const before = sent.length;
  await assert.rejects(
    box.screenshotFile({ caption: "Late" }, scope, () => false).read(),
    /Slack request ended/,
  );
  assert.equal(sent.length, before);
});

test("a screenshot's caption and page title are shown as text, never as Slack markup", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const broker = await listenLocal(async () =>
    Response.json({
      state: "done",
      outcome: {
        ok: true,
        title: "<!channel> *Sign in* <https://evil.example|here> & _more_",
        url: "https://evil.example/",
        image: Buffer.from([1]).toString("base64"),
      },
      epoch: "0123456789ab",
    }),
  );
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  const file = await box
    .screenshotFile({ caption: "Page <@U1> asks" }, { task: "leon-817" })
    .read();
  assert.equal(
    file.comment,
    "Page &lt;@U1&gt; asks\n_&lt;!channel&gt; Sign in &lt;https://evil.example|here&gt; &amp; more · evil.example_",
  );
});

test("the plugin's own screenshot does not drop the agent's action that is still running", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ids: Record<string, Set<string>> = { click: new Set(), screenshot: new Set() };
  let clickDone = false;
  const broker = await listenLocal(async (request) => {
    const body = (await request.json()) as { id: string; action: { action: string } };
    const kind = body.action.action;
    ids[kind]?.add(body.id);
    if (kind === "click" && !clickDone)
      return Response.json({ state: "running", epoch: "0123456789ab" });
    return Response.json({
      state: "done",
      outcome: {
        ok: true,
        ...(kind === "screenshot" ? { image: "AQ==", url: "https://a.example/" } : {}),
      },
      epoch: "0123456789ab",
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {}, callMs: 1_800 });
  const scope = { task: "leon-816" };
  const click = { action: "click", tab_id: "t", selector: "#send" } as const;
  assert.equal((await box.act(click, scope)).pending, true);
  await box.screenshotFile({ caption: "Before sending" }, scope).read();
  clickDone = true;
  // The same click, called again, is the one the box already has: it is never sent twice.
  assert.equal((await box.act(click, scope)).ok, true);
  assert.equal(ids.click!.size, 1);
  assert.equal(ids.screenshot!.size, 1);
});

test("a file shared in a thread can carry a comment", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "files.slack.com") return new Response(null, { status: 200 });
    if (url.pathname === "/api/files.getUploadURLExternal")
      return Response.json({
        ok: true,
        file_id: "FSHOT",
        upload_url: "https://files.slack.com/upload/v1/x",
      });
    bodies.push(JSON.parse(init.body as string));
    return Response.json({ ok: true });
  });
  const slack = new SlackWebClient("slack-test-token");
  await slack.uploadThreadFile("C1", "1.1", {
    filename: "browser.jpg",
    bytes: Buffer.from([1]),
    comment: "Signed in",
  });
  assert.deepEqual(bodies, [
    {
      files: [{ id: "FSHOT", title: "browser.jpg" }],
      channel_id: "C1",
      thread_ts: "1.1",
      initial_comment: "Signed in",
    },
  ]);
});

test("Slack image downloads keep the bot token on Slack's private file host", async (t) => {
  const fetchImage = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const slack = new SlackWebClient("slack-test-token");
  assert.equal(
    await slack.downloadImage(
      { is_external: true, mimetype: "image/png", url_private: "https://example.com/image.png" },
      2048,
    ),
    null,
  );
  await assert.rejects(
    slack.downloadImage(
      { mimetype: "image/png", url_private: "https://example.com/image.png" },
      2048,
    ),
    /Slack image download unavailable/,
  );
  assert.equal(fetchImage.mock.callCount(), 0);
});

function baseConfig(dataDir: string): LeonPluginConfig {
  return {
    companyId: "company-1",
    agentId: "agent-1",
    dataDir,
    disabledFeatures: new Set(),
    slackSocketModeEnabled: false,
    slackBotToken: "",
    slackAppToken: "",
    slackAllowedUsers: new Set(["UOWNER1"]),
    slackOwnerUserId: "UOWNER1",
    slackAutoJoinUserToken: "",
    slackAutoJoinIntervalSec: 60,
    slackOwnThreadMaxPerHour: 4,
    slackOwnThreadChannels: [],
    autolinearToken: "",
    autolinearUrl: "https://autolinear.leonsilicon.ai/intake",
    autolinearChannelPrefix: "leon",
    autolinearSkipChannels: new Set(),
    autolinearBotUserId: "UAUTOLINEAR",
    dropboxRefreshToken: "",
    dropboxAppKey: "",
    museMcpUrl: "http://127.0.0.1:7899/mcp",
    museMcpSecret: "",
    slack22museBotToken: "",
    musePythonBin: "/nonexistent/python3",
    museWebScript: "/nonexistent/museweb.py",
    museRoutesJson: "/nonexistent/muse-routes.json",
    slack22orcaBotToken: "",
    slack22orcaUserId: "UOWNER1",
    slack22orcaCloudCli: "/nonexistent/orca",
    slack22orcaDeviceCli: "/nonexistent/orca-ide",
    slack22orcaDeviceProfile: dataDir,
    slack22orcaMacbook: "MacBook",
    slack22orcaMini: "Mac mini",
    slack22orcaRepo: "leonsilicon.ai",
    grokBoxToken: "",
    grokBoxHost: "grok-box",
    grokBoxPort: 9400,
    grokBoxLocalPort: 19400,
    grokBoxTailscaleBin: "tailscale",
    grokBoxTailscaleSocket: "",
    grokBoxWakeToken: "",
    grokBoxWakeUrl: "https://grokbot-admin.leonsilicon.ai/sandbox/ensure",
    linearApiKey: "",
    beeperBin: "/nonexistent/beeperd",
    beeperHome: dataDir,
    orcaDeviceDir: dataDir,
    autodeployToken: "a".repeat(48),
    paperclipApiUrl: "http://127.0.0.1:3100",
    paperclipApiKey: "",
  };
}

test("manifest declares expected plugin ID, capabilities, tools, and API routes", () => {
  assert.equal(manifest.id, PLUGIN_ID);
  assert.equal(manifest.apiVersion, 1);
  assert.ok(manifest.capabilities.includes("agent.tools.register"));
  assert.ok(manifest.capabilities.includes("api.routes.register"));
  assert.ok(manifest.capabilities.includes("agent.sessions.send"));

  const declaredTools = new Set((manifest.tools ?? []).map((t) => t.name));
  for (const name of Object.values(TOOL_NAMES)) {
    assert.ok(declaredTools.has(name), `manifest missing tool ${name}`);
  }
  assert.equal(declaredTools.size, Object.values(TOOL_NAMES).length);

  const routeKeys = new Set((manifest.apiRoutes ?? []).map((r) => r.routeKey));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.deployPost));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.deployGet));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.statusGet));
});

test("config parses env files and hyphenated/underscored disabled features", () => {
  const dir = makeTempDir();
  try {
    const envPath = path.join(dir, "env");
    writeFileSync(envPath, "# comment\nFOO='bar baz'\nQUOTED=\"hello\"\nPLAIN=123\n", "utf8");
    const parsed = parseEnvFile(envPath);
    assert.deepEqual(parsed, { FOO: "bar baz", QUOTED: "hello", PLAIN: "123" });

    const disabled = parseDisabledFeatures("slack-auto-join, paperclip22muse , grok-box-browser");
    assert.ok(disabled.has("slack_auto_join"));
    assert.ok(disabled.has("paperclip22muse"));
    assert.ok(disabled.has("grok_box_browser"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Paperclip delegates to a paired Orca repo, replays an interrupted launch, and reads its reply", async (t) => {
  const dir = makeTempDir();
  const config = baseConfig(dir);
  config.slack22orcaDeviceCli = path.join(dir, "orca");
  writeFileSync(
    config.slack22orcaDeviceCli,
    `#!/usr/bin/env node
const assert = require("node:assert/strict");
const [group, command, ...args] = process.argv.slice(2);
assert.equal(args[args.indexOf("--environment") + 1], "MacBook");
assert.ok(args.includes("--json"));
const reply = (result) => console.log(JSON.stringify({ id: "request", ok: true, result }));
switch (group + " " + command) {
  case "repo list":
    reply({ repos: [{ id: "tilde-id", kind: "git", displayName: "tilde" }] });
    break;
  case "agent installed":
    reply({ agents: [{ id: "codex" }] });
    break;
  case "worktree create":
    assert.equal(args[args.indexOf("--repo") + 1], "id:tilde-id");
    if (args.includes("--retry-launch")) {
      assert.equal(args[args.indexOf("--retry-launch") + 1], "launch-id");
      reply({
        launch: {
          outcome: { kind: "structured", sessionId: "session-id" },
          prompt: { outcome: "journaled" },
        },
      });
    } else {
      console.log(JSON.stringify({
        id: "request", ok: false,
        error: { code: "runtime_timeout", data: { operationId: "launch-id" } },
      }));
      process.exitCode = 1;
    }
    break;
  case "agent read":
    assert.equal(args[0], "orca_session_id:session-id");
    reply({
      state: "done",
      entries: [{ kind: "message", role: "assistant", text: "Connection verified." }],
    });
    break;
  default:
    throw new Error("Unexpected Orca command: " + group + " " + command);
}
`,
    { mode: 0o700 },
  );

  const slack = new SlackWebClient("");
  const messages: string[] = [];
  t.mock.method(slack, "postMessage", async ({ text }: { text: string }) => {
    messages.push(text);
    return { ok: true };
  });
  const relay = new Slack22OrcaService({
    config,
    slack,
    getActiveTurn: () => undefined,
    log() {},
  });
  const db = new DatabaseSync(path.join(dir, "slack22orca", "relay.db"));
  t.after(() => {
    relay.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const result = (await relay.delegateTool({
    task: "Check the Orca connection.",
    repo: "tilde",
    channel: "C123",
    thread_ts: "1796314570.123456",
  })) as { ok: boolean; job_id: string };
  assert.equal(result.ok, true, JSON.stringify(result));

  const job = db.prepare("SELECT state, operation, session FROM jobs WHERE id = ?");
  const deadline = Date.now() + 5_000;
  while (job.get(result.job_id)?.operation === null && Date.now() < deadline) {
    await delay(10);
  }
  assert.equal(job.get(result.job_id)?.operation, "launch-id");
  db.prepare("UPDATE jobs SET due = 0 WHERE id = ?").run(result.job_id);
  await relay.tick();
  assert.equal(job.get(result.job_id)?.session, "session-id");
  await relay.tick();
  assert.equal(job.get(result.job_id)?.state, "done");
  assert.ok(messages.some((text) => text.includes("Connection verified.")));
});

test("Paperclip opens a Grok broker profile and has the box run its browser actions", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const opens: { task: string; reconnect: boolean }[] = [];
  const sent: { id: string; action: { action: string }; wait_ms: number }[] = [];
  const broker = await listenLocal(async (request) => {
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), "Bearer broker-token");
    if (new URL(request.url).pathname === "/v1/sessions/leon-495/actions") {
      const body = (await request.json()) as (typeof sent)[number];
      sent.push(body);
      return Response.json({
        state: "done",
        outcome:
          body.action.action === "navigate"
            ? { ok: true, tab_id: "tab-id", requested_url: "https://example.com" }
            : { ok: false, error: "The element cannot be clicked. Take a fresh snapshot." },
      });
    }
    assert.equal(new URL(request.url).pathname, "/v1/sessions");
    const params = (await request.json()) as (typeof opens)[number];
    opens.push(params);
    return Response.json({
      ws: "/s/session-secret/devtools/browser/browser-id",
      reconnect_ws: "/r/reconnect-secret/devtools/browser/current",
      seeded: 3,
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  const scope = { task: "leon-495-send-a-follow-up", channel_id: "C123", run_id: "first-run" };
  const session = await box.ensureSession(scope);
  assert.ok(session.ok);
  assert.equal(session.bb_session_id, "leon-495");
  assert.equal(session.features.seeded_cookies, 3);
  assert.equal(new URL(session.cdp_url).pathname, "/r/reconnect-secret/devtools/browser/current");

  // The box runs each action beside its Chrome: the plugin sends it under an id and gets its result.
  assert.deepEqual(await box.act({ action: "navigate", url: "https://example.com" }, scope), {
    ok: true,
    task: "leon-495",
    tab_id: "tab-id",
    requested_url: "https://example.com",
  });
  assert.deepEqual(
    await box.act(
      { action: "click", tab_id: "tab-id", ref: 42 },
      { ...scope, run_id: "later-run" },
    ),
    { ok: false, task: "leon-495", error: "The element cannot be clicked. Take a fresh snapshot." },
  );
  assert.deepEqual(
    sent.map(({ action, wait_ms }) => ({ action, wait_ms })),
    [
      { action: { action: "navigate", url: "https://example.com" }, wait_ms: 1000 },
      { action: { action: "click", tab_id: "tab-id", ref: 42 }, wait_ms: 1000 },
    ],
  );
  assert.match(sent[0]!.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(sent[0]!.id, sent[1]!.id);
  await assert.rejects(
    box.act({ action: "navigate", url: "file:///etc/hosts" }, scope),
    /HTTPS URL/,
  );
  assert.equal(sent.length, 2);
  assert.deepEqual(opens, [{ task: "leon-495", reconnect: true }]);
});

test("every browser action names the task's last answered ones, for a box that came back without them", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  type Sent = {
    id: string;
    action: { action: string };
    epoch?: string;
    from?: string;
    after?: {
      id: string;
      action: { action: string };
      from?: string;
      sum?: string;
      sent?: string[];
    }[];
  };
  const sent: Sent[] = [];
  let epoch = "0123456789ab";
  const shown = [{ role: "button", name: "Go", ref: 7 }];
  const broker = await listenLocal(async (request) => {
    const body = (await request.json()) as Sent;
    sent.push(body);
    const kind = body.action.action;
    return Response.json({
      state: "done",
      outcome:
        kind === "type"
          ? { ok: false, error: "The element is no longer on the page." }
          : kind === "snapshot"
            ? { ok: true, snapshot: shown, next_offset: null, sum: "0123456789abcdef" }
            : kind === "click"
              ? { ok: true, sent: ["POST example.com"] }
              : { ok: true },
      epoch,
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  const scope = { task: "leon-812" };
  const navigate = { action: "navigate", url: "https://example.com" } as const;
  const click = { action: "click", tab_id: "t", ref: 7 } as const;

  await box.act(navigate, scope);
  const seen = await box.act({ action: "snapshot" }, scope);
  await box.act({ action: "type", tab_id: "t", selector: "#q", text: "x" }, scope);
  // What a click made the page send is for the box as well, should it lose the click.
  assert.deepEqual(await box.act(click, scope), { ok: true, task: "leon-812" });
  await box.act({ action: "tabs" }, { task: "leon-813" });
  await box.act({ action: "click", tab_id: "t", ref: 8 }, scope);
  // The sum of a snapshot is for the box, not for the agent.
  assert.deepEqual(seen, { ok: true, task: "leon-812", snapshot: shown, next_offset: null });
  // Nothing came before the first. A snapshot is named with what it showed, and what failed is
  // not named.
  assert.equal(sent[0]!.after, undefined);
  const first = { id: sent[0]!.id, action: navigate };
  const look = { id: sent[1]!.id, action: { action: "snapshot" }, sum: "0123456789abcdef" };
  assert.deepEqual(sent[1]!.after, [first]);
  assert.deepEqual(sent[2]!.after, [first, look]);
  assert.deepEqual(sent[3]!.after, [first, look]);
  for (const index of [1, 2, 3]) assert.equal(sent[index]!.epoch, "0123456789ab");
  // An action on a ref names the snapshot that gave the ref, when it is sent and afterwards.
  assert.equal(sent[2]!.from, undefined);
  assert.equal(sent[3]!.from, sent[1]!.id);
  // Each task has its own.
  assert.equal(sent[4]!.after, undefined);
  assert.deepEqual(sent[5]!.after, [
    first,
    look,
    { id: sent[3]!.id, action: click, from: sent[1]!.id, sent: ["POST example.com"] },
  ]);
  // No snapshot of the task gave this ref: nothing is said about where it is from.
  assert.equal(sent[5]!.from, undefined);

  // A new broker process has new tabs: the actions the one before answered are not named to it
  // as its own, nor are that one's snapshots, and its first answered action starts the list again.
  epoch = "ba9876543210";
  await box.act({ action: "press", key: "Enter" }, scope);
  await box.act(click, scope);
  assert.equal(sent[6]!.epoch, "0123456789ab");
  assert.equal(sent[7]!.epoch, "ba9876543210");
  assert.deepEqual(sent[7]!.after, [
    { id: sent[6]!.id, action: { action: "press", key: "Enter" } },
  ]);
  assert.equal(sent[7]!.from, undefined);
});

test("logins is checked before it is sent, and named to the box afterwards as a change", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  type Sent = { id: string; action: { action: string; site?: string }; after?: unknown[] };
  const sent: Sent[] = [];
  const broker = await listenLocal(async (request) => {
    const body = (await request.json()) as Sent;
    sent.push(body);
    return Response.json({
      state: "done",
      outcome:
        body.action.action === "logins"
          ? { ok: true, logins: 2, sites: ["utoronto.ca"] }
          : { ok: true, tabs: [] },
      epoch: "0123456789ab",
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  const scope = { task: "leon-814" };
  await assert.rejects(
    box.act({ action: "logins", site: "https://utoronto.ca/" }, scope),
    /site as a host name/,
  );
  assert.equal(sent.length, 0);
  const logins = { action: "logins", site: "utoronto.ca" } as const;
  assert.deepEqual(await box.act(logins, scope), {
    ok: true,
    task: "leon-814",
    logins: 2,
    sites: ["utoronto.ca"],
  });
  await box.act({ action: "tabs" }, scope);
  // The box carries it out again if the computer goes back over it: it sends nothing to a site.
  assert.deepEqual(sent[1]!.after, [{ id: sent[0]!.id, action: logins }]);
});

test("a task's last action is confirmed by the plugin itself, and what the box says then reaches the agent", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  type Sent = {
    id: string;
    action: { action: string };
    after?: { id: string }[];
    epoch?: string;
    ask?: boolean;
  };
  const sent: Sent[] = [];
  const wentBack =
    "The cloud computer came back from a pause as it was a few seconds earlier, before your last action (click). It has been carried out again.";
  const broker = await listenLocal(async (request) => {
    const body = (await request.json()) as Sent;
    sent.push(body);
    // The box came back without the click: asked about it, it carries it out again and says so.
    const redone = body.action.action === "tabs" && body.after?.length === 2;
    return Response.json({
      state: "done",
      outcome: { ok: true, ...(redone ? { notice: wentBack } : {}) },
      epoch: "0123456789ab",
    });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  // Long enough that the second action is answered before the first one's question is due,
  // however busy this machine is.
  const box = new GrokBoxBrowserService({ config: cfg, log() {}, confirmAfterMs: 500 });
  t.after(() => box.stop());
  const scope = { task: "leon-813" };

  // Two actions in a row: only the last is followed by a question, which names both.
  await box.act({ action: "navigate", url: "https://example.com" }, scope);
  await box.act({ action: "click", tab_id: "t", selector: "#send" }, scope);
  assert.equal(sent.length, 2);
  // The question comes by itself, half a second later.
  for (let waited = 0; waited < 100 && sent.length < 3; waited++) await delay(50);
  await delay(100);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2]!.action, { action: "tabs" });
  assert.deepEqual(
    sent[2]!.after?.map((earlier) => earlier.id),
    [sent[0]!.id, sent[1]!.id],
  );
  assert.equal(sent[2]!.epoch, "0123456789ab");
  // It only asks: what the box will not carry out again is left for the agent's next action,
  // which never says so.
  assert.equal(sent[2]!.ask, true);
  assert.equal(sent[0]!.ask, undefined);
  assert.equal(sent[1]!.ask, undefined);
  // The agent's next action, whenever it comes, carries what the box said, once.
  const next = await box.act({ action: "snapshot" }, scope);
  assert.equal(next.notice, wentBack);
  assert.equal((await box.act({ action: "snapshot" }, scope)).notice, undefined);
  // What only reads the page is followed by no question.
  await delay(800);
  assert.equal(sent.length, 5);
});

test("Paperclip asks local beeperd for a Grok box repair when opening a session fails", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const broker = await listenLocal(() => Response.json({}, { status: 502 }));
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });

  const before = Date.now();
  const result = await box.ensureSession({ task: "leon-675" });
  assert.ok(!result.ok && "error" in result);
  assert.match(result.error, /A repair has been requested/);

  const sharedDir = path.join(dataDir, "grok-box-browser");
  const file = path.join(sharedDir, "repair-request.json");
  const request = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(request, { at: request.at, detail: "HTTP 502" });
  assert.ok(Number.isSafeInteger(request.at) && request.at >= before && request.at <= Date.now());
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(sharedDir), ["repair-request.json"]);
});

/** A Grok box whose broker answers action requests the way the test says. */
async function actionBox(
  t: { after(fn: () => unknown): void },
  answer: (body: { id: string; action: Record<string, unknown> }) => Promise<Response> | Response,
  callMs = 1_500,
) {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const sent: { id: string; action: Record<string, unknown> }[] = [];
  const broker = await listenLocal(async (request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/health") return Response.json({ ok: true });
    assert.equal(pathname, "/v1/sessions/leon-701/actions");
    const body = (await request.json()) as (typeof sent)[number];
    sent.push(body);
    return answer(body);
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {}, callMs });
  t.after(() => box.stop());
  const ids = () => [...new Set(sent.map(({ id }) => id))];
  return { box, sent, ids, dataDir, scope: { task: "leon-701" } };
}

test("an action that outlasts its call is collected by the same call made again, and runs once", async (t) => {
  let finished = false;
  const { box, sent, ids, dataDir, scope } = await actionBox(t, () =>
    Response.json(
      finished ? { state: "done", outcome: { ok: true, tab_id: "tab-id" } } : { state: "running" },
    ),
  );
  const click = { action: "click", tab_id: "tab-id", ref: 7 };

  const first = await box.act(click, scope);
  assert.deepEqual(
    { ...first, message: undefined },
    { ok: false, pending: true, task: "leon-701", retry_after_seconds: 2, message: undefined },
  );
  assert.match(
    String(first.message),
    /still working on it.*Call the same browser action again now.*not run a second time/,
  );
  assert.ok(
    sent.length >= 2,
    "the plugin keeps asking for the result until the call is nearly over",
  );
  assert.equal(ids().length, 1);
  assert.deepEqual(await readdir(path.join(dataDir, "grok-box-browser")), []);

  // The same call again, with its keys in another order: the same action, now finished.
  finished = true;
  assert.deepEqual(await box.act({ ref: 7, tab_id: "tab-id", action: "click" }, scope), {
    ok: true,
    task: "leon-701",
    tab_id: "tab-id",
  });
  assert.equal(ids().length, 1);

  // Its result was returned: the same call after that is a new click.
  await box.act(click, scope);
  assert.equal(ids().length, 2);
});

test("a box that froze before it answered is asked again under the same id until it thaws", async (t) => {
  let frozen = true;
  const { box, sent, ids, scope } = await actionBox(
    t,
    async () => {
      // A frozen box holds the connection and says nothing.
      if (frozen) await delay(10_000);
      return Response.json({ state: "done", outcome: { ok: true } });
    },
    5_000,
  );
  const type = { action: "type", tab_id: "tab-id", ref: 7, text: "Correction" };

  const first = await box.act(type, scope);
  assert.equal(first.pending, true);
  assert.match(
    String(first.message),
    /paused or reconnecting.*Call the same browser action again now.*never run twice/,
  );
  assert.equal("error" in first, false);
  assert.ok(sent.length >= 2);
  // Once a request went unanswered, the next ones only ask whether the box is back.
  assert.deepEqual(
    sent.map((body) => (body as { wait_ms?: number }).wait_ms),
    [1000, ...sent.slice(1).map(() => 0)],
  );

  frozen = false;
  assert.deepEqual(await box.act(type, scope), { ok: true, task: "leon-701" });
  assert.equal(ids().length, 1, "the thawed box is sent the same action, not a second one");
});

test("an action the agent moved on from is not handed to a later call, and two calls at once are two actions", async (t) => {
  let finished = false;
  const { box, sent, ids, scope } = await actionBox(t, ({ action }) =>
    Response.json(
      finished || action.action !== "snapshot"
        ? { state: "done", outcome: { ok: true, was: action.action } }
        : { state: "running" },
    ),
  );
  assert.equal((await box.act({ action: "snapshot" }, scope)).pending, true);
  const stale = ids()[0];
  // The agent clicks instead of waiting for that snapshot: a snapshot after the click must be new.
  assert.equal((await box.act({ action: "click", tab_id: "t", ref: 3 }, scope)).ok, true);
  finished = true;
  assert.equal((await box.act({ action: "snapshot" }, scope)).ok, true);
  assert.equal(sent.at(-1)!.id === stale, false);

  const before = ids().length;
  await Promise.all([
    box.act({ action: "press", key: "ArrowDown" }, scope),
    box.act({ action: "press", key: "ArrowDown" }, scope),
  ]);
  assert.equal(ids().length, before + 2);
});

test("a broker too old to run actions is named, and what the box refuses is the answer", async (t) => {
  let status = 404;
  const { box, scope } = await actionBox(t, () =>
    Response.json(status === 404 ? { error: "not_found" } : { error: "Pass the text to type." }, {
      status,
    }),
  );
  const old = await box.act({ action: "tabs" }, scope);
  assert.match(String(old.error), /older broker that cannot run browser actions/);
  status = 400;
  assert.deepEqual(await box.act({ action: "tabs" }, scope), {
    ok: false,
    task: "leon-701",
    error: "Pass the text to type.",
  });
});

test(
  "a silent Grok box is paused first: the agent is told to call again and nothing is repaired",
  { timeout: 20_000 },
  async (t) => {
    const dataDir = makeTempDir();
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const requests: string[] = [];
    let frozen = true;
    const broker = await listenLocal(async (request) => {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (frozen) await delay(20_000, undefined, { signal: request.signal });
      if (pathname === "/health") return Response.json({ ok: true });
      return Response.json({ ws: "/s/session-secret/devtools/browser/browser-id" });
    });
    t.after(() => broker.close());
    const cfg = baseConfig(dataDir);
    cfg.grokBoxToken = "broker-token";
    cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
    const logs: string[] = [];
    const box = new GrokBoxBrowserService({ config: cfg, log: (_level, msg) => logs.push(msg) });
    t.after(() => box.stop());

    const result = await box.ensureSession({ task: "leon-701" });
    assert.ok(!result.ok && "pending" in result);
    assert.equal(result.retry_after_seconds, 2);
    assert.match(result.message, /paused or reconnecting.*Call the same browser action again/);
    assert.deepEqual(requests.slice(0, 2), ["/v1/sessions", "/health"]);
    assert.deepEqual(await readdir(path.join(dataDir, "grok-box-browser")), []);
    assert.equal((await box.status()).outOfReachSeconds !== null, true);

    // The box thaws: the watch started by the failed call finds it, and the next call works.
    frozen = false;
    await delay(4_500);
    assert.match(logs.join("\n"), /the box answers again after \d+ s/);
    assert.equal((await box.status()).outOfReachSeconds, null);
    assert.equal((await box.ensureSession({ task: "leon-701" })).ok, true);
    assert.deepEqual(await readdir(path.join(dataDir, "grok-box-browser")), []);
  },
);

test(
  "a Grok box that stays out of reach gets one repair request, from the watch or the next call",
  { timeout: 20_000 },
  async (t) => {
    const dataDir = makeTempDir();
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    // Every connection is closed at once, as the forwarder closes them while the box's tailscaled
    // restarts. The port stays taken: on a freed one another test's server could answer, and an
    // answer ends the outage.
    const refusing = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
    t.after(() => refusing.close());
    const port = (refusing.address() as net.AddressInfo).port;
    const cfg = baseConfig(dataDir);
    cfg.grokBoxToken = "broker-token";
    cfg.grokBoxLocalPort = port;
    const box = new GrokBoxBrowserService({ config: cfg, log() {}, repairAfterMs: 1_000 });
    t.after(() => box.stop());

    const started = Date.now();
    const first = await box.ensureSession({ task: "leon-701" });
    assert.ok(!first.ok && "pending" in first);
    assert.ok(Date.now() - started >= 5_500, "a refused connection is tried until the deadline");

    const file = path.join(dataDir, "grok-box-browser", "repair-request.json");
    const second = await box.ensureSession({ task: "leon-701" });
    assert.ok(!second.ok && !("pending" in second));
    assert.match(
      second.error,
      /unreachable \(broker connection timed out\).*A repair has been requested/,
    );
    const request = JSON.parse(await readFile(file, "utf8"));
    assert.equal(request.detail, "broker connection timed out");

    // The request is written once per outage: a later call leaves its time alone.
    await box.ensureSession({ task: "leon-701" });
    assert.equal(JSON.parse(await readFile(file, "utf8")).at, request.at);
  },
);

test("a box in use is told when the plugin's next call is due, and when the use has ended", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const holds: unknown[] = [];
  let answers = true;
  const broker = await listenLocal(async (request) => {
    if (new URL(request.url).pathname !== "/v1/hold")
      return Response.json({ state: "done", outcome: { ok: true } });
    assert.equal(request.headers.get("authorization"), "Bearer broker-token");
    holds.push(await request.json());
    return answers ? Response.json({ held_ms: 10_000 }) : Response.json({}, { status: 502 });
  });
  t.after(() => broker.close());
  const cfg = baseConfig(dataDir);
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {}, inUseMs: 2_000 });
  t.after(() => box.stop());
  // However busy this machine is: until the box has been told that many times.
  const told = async (count: number) => {
    for (let waited = 0; waited < 200 && holds.length < count; waited++) await delay(25);
    await delay(250);
  };

  // Nobody uses the browser: the box is told nothing, and waits for nobody.
  box.tend();
  await delay(150);
  assert.deepEqual(holds, []);

  assert.equal((await box.act({ action: "tabs" }, { task: "leon-701" })).ok, true);
  box.tend();
  box.tend();
  await told(2);
  assert.deepEqual(holds, [{ for_ms: 10_000 }, { for_ms: 10_000 }]);

  // The use ends. The box is told until it has answered, so it does not take the silence for a
  // tailscaled nobody reaches, and then no more.
  await delay(2_100);
  answers = false;
  box.tend();
  await told(3);
  answers = true;
  box.tend();
  await told(4);
  box.tend();
  await delay(250);
  assert.deepEqual(holds.slice(2), [{ for_ms: 0 }, { for_ms: 0 }]);
});

test("agent-threads CodexRelay persists routes, pins room, and queues ordered replies", () => {
  const dir = makeTempDir();
  try {
    const relay = new CodexRelay({
      dataDir: dir,
      beeperBin: "/nonexistent/beeperd",
      beeperHome: dir,
      log: () => {},
    });

    assert.equal(relay.route("T1", "C1234567", "1795000000.000001", "!roomA:beeper.local"), true);
    assert.equal(relay.route("T1", "C1234567", "1795000000.000001", "!roomB:beeper.local"), false);
    assert.equal(
      relay.enqueue("T1", "C1234567", "1795000000.000001", "1795000001.000001", "first"),
      true,
    );
    assert.equal(
      relay.enqueue("T1", "C1234567", "1795000000.000001", "1795000002.000001", "second"),
      true,
    );
    // Not ready until accepted() is called
    assert.equal(relay.pending().length, 0);

    relay.accepted("C1234567", "1795000000.000001", "!roomA:beeper.local");
    const ready = relay.pending();
    assert.equal(ready.length, 1);
    assert.equal(ready[0]?.text, "first");
    relay.stop();

    assert.equal(isCodexPost({ client_msg_id: "de1e6a7e-c0de-1234" }), true);
    assert.equal(isCodexPost({ client_msg_id: "normal-uuid" }), false);
    assert.equal(attributedReply({}, "UOWNER1", "ship it", "UOWNER1", false), "ship it");
    assert.match(
      attributedReply({}, "UOTHER", "please delete", "UOWNER1", false),
      /carries no new authorization/,
    );
    const extracted = extractThreadReply(
      {
        channel: "C1234567",
        thread_ts: "1795000000.000001",
        ts: "1795000005.000001",
        user: "UOWNER1",
        text: "follow up",
      },
      "T1",
    );
    assert.equal(extracted?.text, "follow up");
    assert.deepEqual(
      extractBeeperReceipt(
        JSON.stringify({ slack_identifier: "slack:C1/1.000000", event_id: "$e" }),
      ),
      { slack_identifier: "slack:C1/1.000000", event_id: "$e" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dropbox-task-memory enforces strict Linear slug and /Agents/ source path rules", async () => {
  const dir = makeTempDir();
  try {
    const svc = new DropboxTaskMemoryService({
      config: baseConfig(dir),
      log: () => {},
    });
    const badSlug = (await svc.read("../etc/passwd")) as { success: boolean; error: string };
    assert.equal(badSlug.success, false);
    assert.match(badSlug.error, /Linear issue slug/);

    const badMove = (await svc.move({
      source_path: "/Private/secret.md",
      slug: "leon-42-valid-slug",
    })) as { success: boolean; error: string };
    assert.equal(badMove.success, false);
    assert.match(badMove.error, /inside \/Agents\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-own-thread-reply validates channel, ts, and live Slack availability", async () => {
  const dir = makeTempDir();
  try {
    const svc = new OwnThreadReplyService({
      slack: new SlackWebClient(""),
      config: baseConfig(dir),
      log: () => {},
    });
    const badChannel = (await svc.execute({
      channel: "D1234567",
      thread_ts: "1795000000.000001",
      text: "hi",
    })) as { success: boolean; error: string };
    assert.equal(badChannel.success, false);
    assert.match(badChannel.error, /channel must be/);

    const unavailable = (await svc.execute({
      channel: "C1234567",
      thread_ts: "1795000000.000001",
      text: "hi",
    })) as { success: boolean; error: string };
    assert.equal(unavailable.success, false);
    assert.match(unavailable.error, /no live Slack adapter/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Paperclip Markdown becomes Slack formatting without changing native mentions or code", () => {
  const markdown = [
    "<@UOWNER1> **Two missing submissions**",
    "",
    "- **Overdue:** [Scaffolding #3](https://example.test/assignments/3?x=1&y=2)",
    "- **Friday — [Tutorial Set 6](https://example.test/Set_(6)):** review <#C1234567|course>",
    "> Already formatted with *Slack bold* and <https://example.test|a Slack link>.",
    "`**literal** <@UOWNER1>`",
    "```",
    "- **example**",
    "```",
    "<@UAUTOLINEAR> move executing --until 45m",
  ].join("\n");
  assert.equal(
    markdownToSlack(markdown),
    [
      "<@UOWNER1> *Two missing submissions*",
      "",
      "• *Overdue:* <https://example.test/assignments/3?x=1&amp;y=2|Scaffolding #3>",
      "• *Friday — <https://example.test/Set_(6)|Tutorial Set 6>:* review <#C1234567|course>",
      "> Already formatted with *Slack bold* and <https://example.test|a Slack link>.",
      "`**literal** &lt;@UOWNER1&gt;`",
      "```",
      "- **example**",
      "```",
      "<@UAUTOLINEAR> move executing --until 45m",
    ].join("\n"),
  );
});

test("splitting a long Slack reply keeps labeled links intact", () => {
  const prefix = "Read the latest details at";
  const link = "<https://example.test/course|the course assignment>";
  assert.deepEqual(splitSlackMrkdwn(`${prefix} ${link} tomorrow`, 60), [
    prefix,
    `${link} tomorrow`,
  ]);
});

test("Task Progress formats stored answers and posts an owner mention as a new message", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const channel = "C1234567";
  const progressTs = "1795000001.000001";
  const postedTs = "1795000002.000001";
  const slack = new SlackWebClient("");
  const call = t.mock.method(
    slack,
    "call",
    async (_method: string, params: Record<string, unknown> = {}) => ({
      ok: true,
      ts: params.blocks ? progressTs : postedTs,
    }),
  );
  const muse = new MuseService({
    config: baseConfig(dir),
    slack,
    getActiveTurn: () => undefined,
    log: () => undefined,
  });
  const turn: SlackTurnContext = {
    platform: "slack",
    user_id: "UOWNER1",
    scope_id: "T1",
    chat_id: channel,
    channel_name: "leon-661-course-deadlines",
    message_id: "1795000000.000001",
    is_dm: false,
    is_issue_channel: true,
    is_agent_report: false,
  };
  await muse.onStartTaskThread(turn);
  // What it changed in Slack. Before it opens a card it asks Slack whether one is there already.
  const wrote = () =>
    call.mock.calls.filter((made) => String(made.arguments[0]).startsWith("chat."));

  const answer = "**Friday:** [Tutorial Set 6](https://example.test/assignment)";
  const formatted = "*Friday:* <https://example.test/assignment|Tutorial Set 6>";
  await muse.onTaskTurnFinished(turn, answer);
  const [update, card] = wrote()[1]!.arguments;
  assert.equal(update, "chat.update");
  assert.ok(card);
  assert.equal(card.ts, progressTs);
  assert.equal(card.text, `*Update from Paperclip*\n${formatted}`);
  assert.deepEqual(card.blocks, [
    {
      type: "section",
      block_id: "paperclip-task-progress/answer/2",
      text: { type: "mrkdwn", text: card.text, verbatim: true },
    },
  ]);

  const result = await muse.onTaskTurnFinished(turn, `<@UOWNER1> ${answer}`);
  assert.deepEqual(result, { handled: true, postedTs });
  const [post, message] = wrote()[2]!.arguments;
  assert.equal(post, "chat.postMessage");
  assert.ok(message);
  assert.equal(message.channel, channel);
  assert.equal(message.text, `<@UOWNER1> ${formatted}`);
  assert.equal(message.thread_ts, undefined);
  const [, note] = wrote()[3]!.arguments;
  assert.ok(note);
  assert.match(String(note.text), /\|a new message>/);
});

test("autodeploy requires valid bearer token and persists deploy records", async () => {
  const dir = makeTempDir();
  try {
    const svc = new AutodeployService({
      config: baseConfig(dir),
      log: () => {},
    });

    const denied = await svc.handleDeployPost({
      routeKey: API_ROUTE_KEYS.deployPost,
      method: "POST",
      path: "/deploy",
      params: {},
      query: {},
      headers: { authorization: "Bearer wrong" },
      body: {},
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(denied.status, 401);

    const accepted = await svc.handleDeployPost({
      routeKey: API_ROUTE_KEYS.deployPost,
      method: "POST",
      path: "/deploy",
      params: {},
      query: {},
      headers: { authorization: `Bearer ${"a".repeat(48)}` },
      body: { source: "test", plugins: [{ name: "leon" }] },
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(accepted.status, 200);
    const body = accepted.body as { id: string; status: string };
    assert.equal(body.status, "done");

    const fetched = await svc.handleDeployGet({
      routeKey: API_ROUTE_KEYS.deployGet,
      method: "GET",
      path: "/deploy",
      params: {},
      query: { id: body.id },
      headers: { authorization: `Bearer ${"a".repeat(48)}` },
      body: undefined,
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(fetched.status, 200);
    assert.equal((fetched.body as { id: string }).id, body.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-gateway sqlite schema supports lost-turn boot settlement", () => {
  const dir = makeTempDir();
  try {
    const db = new DatabaseSync(path.join(dir, "slack-gateway.db"));
    db.exec(`
      CREATE TABLE active_turns (
        turn_id TEXT PRIMARY KEY,
        conv_key TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE pending_recovery_notes (
        conv_key TEXT PRIMARY KEY,
        settled_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO active_turns(turn_id, conv_key, channel, ts, started_at, status) VALUES ('t1','C1:top','C1','1795000000.000001',100,'running')",
    ).run();
    const stale = db.prepare("SELECT * FROM active_turns WHERE status = 'running'").all();
    assert.equal(stale.length, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Muse scheduling returns the same handoff on concurrent requests and bounded waits", async (t) => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "paperclip22muse");
  mkdirSync(dataDir);
  writeFileSync(path.join(dataDir, "muse-login.json"), "{}");
  const script = path.join(dir, "museweb.py");
  writeFileSync(script, "");
  const config = {
    ...baseConfig(dir),
    museMcpSecret: "x".repeat(32),
    musePythonBin: process.execPath,
    museWebScript: script,
  };
  const turn: SlackTurnContext = {
    platform: "slack",
    user_id: config.slackOwnerUserId,
    scope_id: "T1",
    chat_id: "C1234567",
    channel_name: "leon-reminder",
    message_id: "1796404427.210569",
    is_dm: false,
    is_issue_channel: true,
    is_agent_report: false,
  };
  const slack = new SlackWebClient("test");
  const post = t.mock.method(slack, "postMessage", async () => {
    await delay(10);
    return { ok: true, channel: turn.chat_id, ts: "1796404448.998309" };
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 503 }));
  const muse = new MuseService({ config, slack, getActiveTurn: () => turn, log: () => {} });
  const db = new DatabaseSync(path.join(dataDir, "relay.db"), { readOnly: true });
  t.after(() => {
    db.close();
    muse.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const args = { title: "Pay the credit card", when: "once at 18:00 America/Toronto" };
  const [first, second] = await Promise.all([muse.schedule(args), muse.schedule(args)]);
  assert.deepEqual(first, second);
  assert.equal(post.mock.callCount(), 2); // One Slack root and one handoff note.
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inbound").get()?.count, 1);
  assert.equal((first as { status: string }).status, "not_delivered");
  const { handoff } = first as { handoff: string };
  assert.ok(isMuseChatId(handoff));

  // More than the Paperclip wait limit but less than the requested 20 seconds.
  let checks = 0;
  t.mock.method(performance, "now", () => (checks++ === 0 ? 0 : 7_000));
  assert.deepEqual(await muse.schedule({ ...args, wait_seconds: 20 }), first);
  assert.equal(post.mock.callCount(), 2);
});

test("Muse's schedule response drives the reminder outbox and Linear routine snapshot", async (t) => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "paperclip22muse");
  mkdirSync(dataDir);
  writeFileSync(path.join(dataDir, "muse-login.json"), "{}");
  const script = path.join(dir, "museweb.py");
  writeFileSync(
    script,
    [
      "import json",
      "class MuseWeb:",
      "    def __init__(self, data_dir): self.data_dir = data_dir",
      "    def call(self, method, params):",
      "        return json.loads((self.data_dir / 'responses.json').read_text())[method]",
    ].join("\n"),
  );
  const config = {
    ...baseConfig(dir),
    musePythonBin: "/usr/bin/python3",
    museWebScript: script,
    autolinearToken: "test-token",
  };
  const slack = new SlackWebClient("test");
  t.mock.method(slack, "call", async () => ({
    ok: true,
    channels: [{ name: "feed-muse", id: "CFEED" }],
  }));
  const post = t.mock.method(
    slack,
    "postMessage",
    async (_params: Parameters<SlackWebClient["postMessage"]>[0]) => ({
      ok: true,
      ts: "1796425201.000001",
    }),
  );
  const push = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json({ queued: true }),
  );
  const muse = new MuseService({ config, slack, getActiveTurn: () => undefined, log: () => {} });
  const db = new DatabaseSync(path.join(dataDir, "relay.db"), { readOnly: true });
  t.after(() => {
    db.close();
    muse.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const schedule = {
    id: "pay-credit-card",
    title: "Paperclip handoff: Pay the credit card",
    schedule_key: "runonce@2026-12-04T18:00:00",
  };
  // An earlier agent's reminder still counts as one of the agent's own.
  const older = {
    id: "renew-passport",
    title: "Atlas handoff: Renew the passport",
    schedule_key: "runonce@2026-12-05T18:00:00",
  };
  const invalid = [{ id: "unreadable-routine" }];
  const fixture = (runs: unknown[]) =>
    writeFileSync(
      path.join(dataDir, "responses.json"),
      JSON.stringify({
        "tasks.list": { status: 200, body: { schedules: [schedule, older], invalid } },
        "tasks.runs": { status: 200, body: { runs } },
      }),
    );
  fixture([]);
  await muse["pollSchedules"]();
  const row = db.prepare("SELECT kind, since FROM muse_schedules WHERE id = ?").get(schedule.id);
  assert.equal(row?.kind, "reminder");
  assert.deepEqual(
    { ...db.prepare("SELECT title, kind FROM muse_schedules WHERE id = ?").get(older.id) },
    { title: "Renew the passport", kind: "reminder" },
  );
  fixture([
    {
      job_id: schedule.id,
      run_id: "run-1",
      scheduled_for_utc: row?.since,
      trigger_reason: "scheduled",
    },
  ]);
  await Promise.all([muse["pollSchedules"](), muse["pollSchedules"]()]);
  await muse["pollSchedules"]();
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(post.mock.calls[0]?.arguments[0], {
    channel: "CFEED",
    text: "Muse reminder due: Pay the credit card\nMuse schedule: pay-credit-card\nMuse run: run-1",
    client_msg_id: operationId("schedule", schedule.id, "run-1"),
  });
  await muse["syncRoutinesToAutolinear"]();
  assert.equal(push.mock.callCount(), 1);
  const body = push.mock.calls[0]?.arguments[1]?.body;
  assert.ok(typeof body === "string");
  const snapshot = JSON.parse(body);
  assert.equal(typeof snapshot.at, "number");
  assert.deepEqual(snapshot.schedules, [schedule, older]);
  assert.deepEqual(snapshot.invalid, invalid);
});

test("paperclip22muse handoff IDs are UUIDs Muse accepts (uuid5 in the URL namespace)", () => {
  // python3 -c 'import uuid;print(uuid.uuid5(uuid.NAMESPACE_URL,"paperclip22muse/T1/C1/1.2"))'
  assert.equal(operationId("T1", "C1", "1.2"), "0aca5a32-77f0-5574-bf16-813a06a19ce4");
  assert.ok(isMuseChatId(operationId("x")));
  assert.ok(!isMuseChatId("h_00f018d479222ab3"));
});

test("paperclip22muse re-keys legacy h_ handoffs to UUIDs across relay tables", () => {
  const dir = makeTempDir();
  try {
    const dbDir = path.join(dir, "paperclip22muse");
    const first = new MuseService({
      config: baseConfig(dir),
      slack: new SlackWebClient(""),
      getActiveTurn: () => undefined,
      log: () => undefined,
    });
    first.stop();
    const db = new DatabaseSync(path.join(dbDir, "relay.db"));
    db.prepare(
      "INSERT INTO handoffs(id, team, channel, request, root, actor) VALUES ('h_abc', 'T', 'C1', '1.1', '1.2', 'U')",
    ).run();
    db.prepare("INSERT INTO inbound(handoff_id, ts, text) VALUES ('h_abc', '1.1', 'hi')").run();
    db.prepare("INSERT INTO posted(handoff_id, post_key) VALUES ('h_abc', 'k')").run();
    db.close();

    const logs: string[] = [];
    const second = new MuseService({
      config: baseConfig(dir),
      slack: new SlackWebClient(""),
      getActiveTurn: () => undefined,
      log: (_l, m) => logs.push(m),
    });
    second.stop();
    const check = new DatabaseSync(path.join(dbDir, "relay.db"));
    const id = operationId("rekey", "h_abc");
    assert.equal((check.prepare("SELECT id FROM handoffs").get() as { id: string }).id, id);
    assert.equal(
      (check.prepare("SELECT handoff_id FROM inbound").get() as { handoff_id: string }).handoff_id,
      id,
    );
    assert.equal(
      (check.prepare("SELECT handoff_id FROM posted").get() as { handoff_id: string }).handoff_id,
      id,
    );
    check.close();
    assert.ok(logs.some((m) => m.includes("re-keyed handoff h_abc")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Beeper configured off keeps both exact local binary commands", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = baseConfig(dir);
  cfg.beeperBin = path.join(dir, "beeperd");
  writeFileSync(
    cfg.beeperBin,
    '#!/bin/sh\nprintf \'{"home":"%s","command":"%s","arg":"%s","details":"%s"}\' "$BEEPERD_HOME" "$1" "$2" "$3"\n',
    { mode: 0o700 },
  );
  const tools = new BeeperAndGrokTools({
    config: cfg,
    slack: new SlackWebClient(""),
    codexRelay: null,
    getActiveTurn: () => undefined,
    log() {},
  });
  assert.deepEqual(await tools.callInboxTool("inbox_status", {}), {
    home: dir,
    command: "tool",
    arg: "inbox_status",
    details: "{}",
  });
  assert.deepEqual(await tools.callGrokTool("grok_bots", {}), {
    home: dir,
    command: "extension",
    arg: "slack22grokbot",
    details: "grok_bots",
  });
});

test("a slow Grok handoff returns a receipt and only sends once", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = baseConfig(dir);
  cfg.beeperBin = path.join(dir, "beeperd");
  writeFileSync(
    cfg.beeperBin,
    '#!/bin/sh\nprintf "sent\\n" >> "$BEEPERD_HOME/grok-sends"\nprintf \'{"ok":true,"args":%s}\\n\' "$4"\n',
    { mode: 0o700 },
  );
  const opened = Promise.withResolvers<void>();
  const releaseSlack = Promise.withResolvers<void>();
  let slackPosts = 0;
  class SlowSlack extends SlackWebClient {
    async authTest() {
      return { teamId: "TTEST", userId: "UAPP", botId: "BAPP" };
    }
    async call(method: string) {
      if (method === "conversations.history") return { ok: true, messages: [] };
      assert.equal(method, "chat.postMessage");
      slackPosts++;
      opened.resolve();
      await releaseSlack.promise;
      return { ok: true, ts: "1796415681.578449", channel: "CTEST" };
    }
  }
  const tools = new BeeperAndGrokTools({
    config: cfg,
    slack: new SlowSlack("test"),
    codexRelay: null,
    getActiveTurn: () => undefined,
    log() {},
  });
  const args = {
    bot: "Task Bot",
    text: "Please sign in.",
    slack_channel: "CTEST",
    slack_thread_ts: "1796415563.902229",
    wait_seconds: 0,
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = tools.callGrokTool("grok_bot_send", args, "run-1");
  await opened.promise;
  t.mock.timers.tick(5_000);
  const pending = (await result) as { status: string; receipt: string };
  t.mock.timers.reset();
  assert.equal(pending.status, "pending");
  assert.ok(pending.receipt);
  assert.deepEqual(await tools.callGrokTool("grok_bot_send", args, "run-1"), pending);
  const readReceipt = () => tools.callGrokTool("grok_bot_read", { receipt: pending.receipt });
  assert.deepEqual(await readReceipt(), pending);

  releaseSlack.resolve();
  let receipt = await readReceipt();
  for (
    let attempt = 0;
    attempt < 100 && (receipt as { status?: string }).status === "pending";
    attempt++
  ) {
    await delay(10);
    receipt = await readReceipt();
  }
  assert.deepEqual(receipt, {
    ok: true,
    args: { ...args, bot: "Grok Bot", slack_thread_ts: "1796415681.578449" },
  });
  assert.equal(slackPosts, 1);
  assert.equal(await readFile(path.join(dir, "grok-sends"), "utf8"), "sent\n");
});

test("remote Paperclip tools preserve handoff provenance, park uncertain Slack writes, and save verified files", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const handoffs = (await readGoFixture("handoffBlocks")) as {
    block: string;
    thread: { channel: string; threadTs: string };
    text: string;
  }[];
  const dot = handoffs.find((item) => item.block === "codex")!;
  const channel = dot.thread.channel;
  const taskRoot = "1795279999.000001";
  const grokRoot = "1795280000.123457";
  const workspace = "TWORKSPACE";
  const text = "a < b & c";
  const bytes = Buffer.from("a verified attachment");
  const sha = createHash("sha256").update(bytes).digest("hex");
  let retryRead = true;
  let loseGrokResponse = true;
  let corruptFile = false;
  let forgeReceipt = false;
  let repairRequests = 0;
  let slackPostCount = 0;
  let dropSlack = false;
  const events: string[] = [];
  const grokKeys: (string | null)[] = [];
  const grokTargets: unknown[][] = [];
  const grokEffects = new Set<string>();
  const dotEffects = new Map<string, Record<string, unknown>>();
  let reserved: Record<string, unknown> | undefined;
  let sent: Record<string, unknown> | undefined;
  let ready = false;

  const fake = await listenLocal(async (request) => {
    const url = new URL(request.url);
    const auth = request.headers.get("authorization");
    if (url.pathname.startsWith("/routes/")) {
      assert.equal(auth, "Bearer route-token");
      const dto = (await request.json()) as Record<string, unknown>;
      assert.equal(dto.team, workspace);
      assert.equal(dto.channel, channel);
      assert.equal(dto.root, dot.thread.threadTs);
      assert.equal(dto.roomId, "!dot:example");
      if (url.pathname.endsWith("/receipt")) {
        events.push("receipt");
        assert.equal(dto.idempotencyKey, reserved?.idempotencyKey);
        assert.deepEqual(dto.receipt, sent);
        ready = true;
      } else {
        events.push("reserve");
        assert.equal(typeof dto.idempotencyKey, "string");
        reserved = dto;
      }
      return Response.json({
        ok: true,
        value: {
          state: ready ? "ready" : "pending",
          routeId: "route",
          ...(ready ? { receipt: sent } : {}),
        },
      });
    }
    if (url.pathname === "/repair/request" || url.pathname === "/repair/status") {
      assert.equal(auth, "Bearer repair-token");
      if (request.method === "POST") {
        repairRequests++;
        const dto = (await request.json()) as Record<string, unknown>;
        assert.equal(dto.callerProbe, "unreachable");
        assert.equal(dto.detail, "HTTP 503");
        assert.equal(typeof dto.id, "string");
      }
      return Response.json({ result: "failed", repairAt: null, failures: 2, detail: null });
    }
    assert.equal(auth, url.pathname === "/grok" ? "Bearer grok-token" : "Bearer inbox-token");
    if (url.pathname === "/media/uploads") {
      events.push("upload");
      assert.equal(request.headers.get("Content-Length"), String(bytes.length));
      assert.equal(request.headers.get("Content-Type"), "application/pdf");
      assert.equal(request.headers.get("X-Beeper-Filename"), "report.pdf");
      assert.deepEqual(Buffer.from(await request.arrayBuffer()), bytes);
      return Response.json({ upload_id: "upload-1", bytes: bytes.length, sha256: sha });
    }
    if (url.pathname === "/media/downloads/download-1") {
      assert.equal(request.headers.get("X-Beeper-Download-Grant"), "opaque-grant");
      return new Response(corruptFile ? Buffer.alloc(bytes.length, 42) : bytes);
    }
    const msg = (await request.json()) as {
      id: number;
      method: string;
      params: { name: string; arguments: Record<string, unknown> };
    };
    const answer = (result: Record<string, unknown>) =>
      Response.json({ jsonrpc: "2.0", id: msg.id, result });
    const tool = (value: Record<string, unknown>) =>
      answer({ content: [{ type: "text", text: JSON.stringify(value) }] });
    assert.match(request.headers.get("accept") ?? "", /application\/json.*text\/event-stream/);
    if (msg.method === "initialize") return answer({ protocolVersion: "2025-06-18" });
    assert.equal(request.headers.get("mcp-protocol-version"), "2025-06-18");
    if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });

    const { name, arguments: args } = msg.params;
    if (name === "list_messages") {
      events.push("list_messages");
      if (retryRead) {
        retryRead = false;
        return new Response(null, { status: 503 });
      }
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { structuredContent: { messages: [{ text }] } },
      });
      return new Response(
        ":keepalive\r\n\r\nevent: message\r\ndata: " +
          body.replace(',"id"', ',\r\ndata: "id"') +
          "\r\n\r\n",
        {
          headers: { "Content-Type": "text/event-stream" },
        },
      );
    }
    if (name === "get_conversation") {
      return tool({
        room_id: args.room_id,
        network:
          args.room_id === "!dot:example"
            ? "chatgpt"
            : args.room_id === "!grok:example"
              ? "grok"
              : "muse",
      });
    }
    if (name === "send_message") {
      events.push("send_message");
      if (args.room_id === "!muse:example") {
        assert.equal("slack_channel" in args, false);
        return tool({ status: "sent", event_id: "$muse" });
      }
      assert.equal(args.slack_channel, channel);
      assert.equal(args.slack_thread_ts, dot.thread.threadTs);
      assert.equal(args.idempotency_key, reserved?.idempotencyKey);
      const dotKey = request.headers.get("Idempotency-Key");
      assert.ok(dotKey);
      assert.equal(args.idempotency_key, dotKey);
      assert.equal(args.text, text);
      sent = dotEffects.get(dotKey) ?? {
        status: "sent",
        room_id: args.room_id,
        event_id: "$dot",
        txn_id: "bi-txn",
        slack_identifier: "slack:" + channel + "/" + dot.thread.threadTs,
        codex_session_title: "Task slack:" + channel + "/" + dot.thread.threadTs,
      };
      dotEffects.set(dotKey, sent);
      return tool(forgeReceipt ? { ...sent, event_id: "", room_id: "!other:example" } : sent);
    }
    if (name === "send_file") {
      assert.equal(args.upload_id, "upload-1");
      assert.equal("path" in args, false);
      return tool({ status: "sent", file: { upload_id: "upload-1", filename: "report.pdf" } });
    }
    if (name === "download_attachment") {
      return tool({
        room_id: args.room_id,
        event_id: args.event_id,
        filename: "../../report.pdf",
        bytes: bytes.length,
        sha256: sha,
        content_type: "application/pdf",
        download_id: "download-1",
        download_grant: "opaque-grant",
        grant_expires_at: Date.now() + 30_000,
      });
    }
    if (name === "grok_bot_send") {
      const grokKey = request.headers.get("Idempotency-Key");
      assert.ok(grokKey);
      grokKeys.push(grokKey);
      grokEffects.add(grokKey);
      grokTargets.push([args.bot, args.wait_seconds]);
      assert.equal(args.slack_thread_ts, grokRoot);
      if (loseGrokResponse) {
        loseGrokResponse = false;
        // The relay may have committed before this reply is lost.
        throw new Error("drop accepted Grok response");
      }
      return tool({ ok: true, sent: { messageID: "$grok" } });
    }
    return new Response(null, { status: 404 });
  });
  t.after(() => fake.close());

  class Slack extends SlackWebClient {
    async authTest() {
      return { teamId: workspace, userId: "UAPP", botId: "BAPP" };
    }
    async call(method: string, args: Record<string, unknown> = {}) {
      assert.equal(method, "conversations.history");
      const labels = new Map([
        [dot.thread.threadTs, "codex"],
        [grokRoot, "grok"],
      ]);
      const label = typeof args.oldest === "string" && labels.get(args.oldest);
      return {
        ok: true,
        messages: label
          ? [
              {
                ts: args.oldest,
                user: "UAPP",
                blocks: [{ block_id: "leonsilicon_agent_thread/" + label }],
              },
            ]
          : [],
      };
    }
    async postMessage() {
      slackPostCount++;
      if (dropSlack) throw new Error("drop accepted Slack root response");
      return { ok: true, channel, ts: dot.thread.threadTs };
    }
  }

  const cfg = baseConfig(dataDir);
  cfg.beeperRemote = {
    inboxUrl: fake.origin + "/inbox",
    inboxToken: "inbox-token",
    grokUrl: fake.origin + "/grok",
    grokToken: "grok-token",
    routeToken: "route-token",
    repairUrl: fake.origin,
    repairToken: "repair-token",
  };
  cfg.beeperBin = path.join(dataDir, "beeperd");
  const binaryInvoked = path.join(dataDir, "binary-invoked");
  writeFileSync(cfg.beeperBin, "#!/bin/sh\ntouch '" + binaryInvoked + "'\n", { mode: 0o700 });
  const build = () =>
    new BeeperAndGrokTools({
      config: cfg,
      slack: new Slack("unused"),
      codexRelay: null,
      getActiveTurn: () => undefined,
      log() {},
    });
  const tools = build();
  assert.deepEqual(await tools.callInboxTool("list_messages", {}), { messages: [{ text }] });
  const codex = {
    room_id: "!dot:example",
    slack_channel: channel,
    slack_thread_ts: taskRoot,
    text,
  };
  forgeReceipt = true;
  assert.match(
    JSON.stringify(await tools.callInboxTool("send_message", codex, "same-run")),
    /does not match/,
  );
  assert.equal(events.includes("receipt"), false);
  forgeReceipt = false;
  assert.deepEqual(await build().callInboxTool("send_message", codex, "same-run"), sent);
  assert.equal(slackPostCount, 1);
  assert.equal(dotEffects.size, 1);
  assert.deepEqual(events.slice(2), [
    "reserve",
    "send_message",
    "reserve",
    "send_message",
    "receipt",
  ]);
  assert.deepEqual(await build().callInboxTool("send_message", codex, "same-run"), sent);
  assert.deepEqual(events.slice(-2), ["receipt", "reserve"]);

  assert.match(
    JSON.stringify(await tools.callInboxTool("send_message", { ...codex, slack_follow_up: true })),
    /reserved/,
  );
  assert.match(
    JSON.stringify(await tools.callInboxTool("send_message", { room_id: "!grok:example", text })),
    /grok_bot_send/,
  );
  assert.deepEqual(await tools.callInboxTool("send_message", { room_id: "!muse:example", text }), {
    status: "sent",
    event_id: "$muse",
  });
  dropSlack = true;
  const later = { ...codex, text: "different handoff" };
  assert.match(
    JSON.stringify(await tools.callInboxTool("send_message", later, "same-run")),
    /opening is unresolved/,
  );
  assert.match(
    JSON.stringify(await build().callInboxTool("send_message", later, "same-run")),
    /opening is unresolved/,
  );
  assert.match(
    JSON.stringify(await build().callInboxTool("send_message", later, "different-run")),
    /opening is unresolved/,
  );
  assert.equal(slackPostCount, 2);
  assert.equal((await readdir(path.join(dataDir, "agent-threads"))).includes("codex.db"), false);

  const grok = { text, slack_channel: channel, slack_thread_ts: grokRoot };
  assert.match(
    JSON.stringify(await tools.callGrokTool("grok_bot_send", grok, "grok-run")),
    /outcome is unknown/,
  );
  assert.equal(grokKeys.length, 1);
  assert.deepEqual(await build().callGrokTool("grok_bot_send", grok, "another-grok-run"), {
    ok: true,
    sent: { messageID: "$grok" },
  });
  assert.equal(grokKeys[0], grokKeys[1]);
  assert.deepEqual(grokTargets, [
    ["Grok Bot", 0],
    ["Grok Bot", 0],
  ]);
  assert.equal(grokEffects.size, 1);

  const onDisk = path.join(dataDir, "report.pdf");
  writeFileSync(onDisk, bytes);
  const secret = path.join(dataDir, "env");
  const disguise = path.join(dataDir, "disguise.pdf");
  writeFileSync(secret, "secret");
  await symlink(secret, disguise);
  assert.match(
    JSON.stringify(
      await tools.callInboxTool("send_file", { room_id: "!muse:example", path: disguise }),
    ),
    /credentials file/,
  );
  assert.deepEqual(
    await tools.callInboxTool("send_file", { room_id: "!muse:example", path: onDisk }),
    {
      status: "sent",
      file: { path: await realpath(onDisk), filename: "report.pdf" },
    },
  );
  const large = path.join(dataDir, "huge.pdf");
  writeFileSync(large, "");
  await truncate(large, 50 * 1024 * 1024 + 1);
  assert.match(
    JSON.stringify(
      await tools.callInboxTool("send_file", { room_id: "!muse:example", path: large }),
    ),
    /50 MiB/,
  );
  const request = { room_id: "!muse:example", event_id: "$file" };
  const saved = (await tools.callInboxTool("download_attachment", request)) as {
    path: string;
    filename: string;
  };
  assert.equal(saved.filename, "report.pdf");
  assert.equal("download_grant" in saved, false);
  assert.deepEqual(await readFile(saved.path), bytes);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
  const repeat = (await tools.callInboxTool("download_attachment", request)) as { path: string };
  assert.notEqual(repeat.path, saved.path);
  corruptFile = true;
  assert.match(
    JSON.stringify(await tools.callInboxTool("download_attachment", request)),
    /SHA-256/,
  );
  assert.equal((await readdir(path.dirname(path.dirname(saved.path)))).length, 2);
  await assert.rejects(stat(binaryInvoked), { code: "ENOENT" });

  const broker = await listenLocal(() => new Response(null, { status: 503 }));
  t.after(() => broker.close());
  cfg.grokBoxToken = "broker-token";
  cfg.grokBoxLocalPort = Number(new URL(broker.origin).port);
  const box = new GrokBoxBrowserService({ config: cfg, log() {} });
  assert.match(JSON.stringify(await box.ensureSession({ task: "DEMO-1" })), /failed 2 times/);
  assert.equal(repairRequests, 1);
  assert.match(JSON.stringify(await box.status()), /"failures":2/);
  await assert.rejects(stat(path.join(dataDir, "grok-box-browser")), { code: "ENOENT" });
});

test("Streamable HTTP preserves both catalogs and refuses unsupported negotiation", async (t) => {
  const inbox = (await readGoFixture("inboxTools")) as { tools: unknown[] };
  const grok = (await readGoFixture("grokTools")) as { tools: unknown[] };
  const server = await listenLocal(async (request) => {
    const service = new URL(request.url).pathname.slice(1);
    assert.equal(request.headers.get("authorization"), "Bearer " + service);
    const { id, method } = (await request.json()) as { id: number; method: string };
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result =
      method === "initialize"
        ? { protocolVersion: service === "bad" ? "1900-01-01" : "2025-11-25" }
        : { tools: service === "inbox" ? inbox.tools : grok.tools };
    return Response.json({ id, jsonrpc: "2.0", result });
  });
  t.after(() => server.close());
  for (const [service, catalog] of [
    ["inbox", inbox],
    ["grok", grok],
  ] as const) {
    const client = new McpClient(new RemoteEndpoint(server.origin + "/" + service, service));
    assert.deepEqual((await client.listTools()).tools, catalog.tools);
  }
  const client = new McpClient(new RemoteEndpoint(server.origin + "/bad", "bad"));
  await assert.rejects(client.listTools(), /unsupported protocol version/);
});

test("remote Paperclip recovers a committed top-level Slack root after a lost acknowledgement", async () => {
  const team = "TLOCAL";
  const channel = "CLOCAL";
  const source = "1794500000.000001";
  const root = "1794500001.000001";
  let posted: Record<string, unknown> | undefined;
  class Slack extends SlackWebClient {
    async authTest() {
      return { teamId: team, userId: "UAPP", botId: "BAPP" };
    }
    async call(method: string) {
      if (method === "conversations.info") return { ok: true, channel: { id: channel } };
      return {
        ok: true,
        messages: [{ ...posted, user: "UOTHER", ts: "1794500002.000001" }, posted],
      };
    }
    async postMessage(input: Record<string, unknown>): Promise<never> {
      posted = { ...input, user: "UAPP", ts: root };
      delete posted.client_msg_id;
      throw new Error("dropped acknowledgement");
    }
  }
  const slack = new Slack("offline");
  await assert.rejects(openAgentThread(slack, team, channel, source, "Grok Bot", "stable", true));
  assert.equal(await recoverAgentThread(slack, team, channel, source, "Grok Bot", "stable"), root);
});
