import assert from "node:assert/strict";
import { test } from "node:test";
import { GrokBotApi, memorySessionStore } from "#api";
import { CardRefused, Cards, onePasswordAppUrl, onePasswordWebUrl } from "#cards";
import { createHandler } from "#mcp";
import { Roster } from "#roster";

const NOW = Date.UTC(2026, 10, 30, 12);
const MINUTE = 60_000;
const MAIN = "9bd27980-0000-4000-8000-000000000001";
const TASK = "517c4b91-0000-4000-8000-000000000002";
const QUIET = "252227e2-0000-4000-8000-000000000003";
const TOKEN = "t".repeat(48);

type Row = Record<string, unknown>;

function sessionToken(): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor((NOW + 50 * 86_400_000) / 1000) }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}

const card = (id: string, message: Row, extra: Row = {}): Row => ({
  kind: "send-message",
  id,
  message,
  timestampMs: NOW - 5 * MINUTE,
  ...extra,
});
const fromLeon = (id: string, content: string): Row => ({
  kind: "message",
  id,
  role: "user",
  content,
  timestampMs: NOW - 6 * MINUTE,
});
const question = (options: string[], more: Row = {}): Row => ({
  type: "widget",
  widget: {
    prompt: "How should I sign in to Google?",
    options: options.map((label, index) => ({
      label,
      value: `${label} (value)`,
      ...(index === 0 ? { style: "primary" } : {}),
    })),
    ...more,
  },
});
const APP_LINK = `onepassword://grant-brokered-access?access_request_reference=${"r".repeat(40)}`;
const brokered = (expiresAtMs: number): Row => ({
  type: "credential-request",
  credentialRequest: {
    kind: "brokered-login",
    accessRequestId: "request-1",
    goal: "Sign in to Google Cloud Billing",
    entries: [{ entryId: "e1", website: "https://accounts.google.com", reason: "Billing" }],
    appLink: APP_LINK,
    expiresAtMs,
  },
});
const approval = (status: string, more: Row = {}): Row => ({
  type: "auto-review-approval",
  approval: {
    requestId: "approval-1",
    status,
    summary: "Run a 1-line script in Grok Bot's browser",
    reason: "Blocked by your Auto-review settings.",
    command: "async (page) => page.goto('https://example.com')",
    ...more,
  },
});

interface Setup {
  /** Each bot's transcript, oldest first. */
  transcripts?: Record<string, Row[]>;
  /** Minutes since each bot last worked (default: 1 for MAIN and TASK, a day for QUIET). */
  idleMinutes?: Record<string, number>;
  /** What an answering call returns, by method: a body, or a function for one that changes things. */
  answers?: Record<string, Row | ((init?: RequestInit) => Response | Row | Promise<Response>)>;
  vault?: Row[];
  onePasswordItems?: Row[];
}

function setup(options: Setup = {}) {
  const bots = [
    { id: "1", agentId: MAIN, name: "Grok Bot", harness: "temporal" },
    {
      id: "2",
      agentId: TASK,
      name: "Task slack:C0TASK00001/1796010676.617399",
      harness: "temporal",
    },
    { id: "3", agentId: QUIET, name: "Instagram Bot", harness: "box" },
  ];
  const idle: Record<string, number> = {
    [MAIN]: 1,
    [TASK]: 1,
    [QUIET]: 24 * 60,
    ...options.idleMinutes,
  };
  const calls: { method: string; service: string; body: Row }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const address =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const [, service, method] = new URL(address).pathname.split("/");
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Row;
    calls.push({ method: method!, service: service!, body });
    switch (method) {
      case "ListGrokBotAgents":
        return Response.json({ agents: bots });
      case "ListGrokBotAgentStatuses":
        return Response.json({
          statuses: bots.map((bot) => ({
            agentId: bot.agentId,
            client: { lastActivityAtMs: String(NOW - idle[bot.agentId]! * MINUTE) },
          })),
        });
      case "ListGrokBotTranscriptEntries": {
        const rows = options.transcripts?.[String(body.agentId)] ?? [];
        const before = body.beforeSeq ? Number(body.beforeSeq) : Infinity;
        const entries = rows
          .map((row, index) => ({
            seq: String(index + 1),
            body: Buffer.from(JSON.stringify(row)).toString("base64"),
          }))
          .filter((entry) => Number(entry.seq) < before)
          .reverse()
          .slice(0, Number(body.limit));
        return Response.json({ entries });
      }
      case "ListGrokBotVaultCredentials":
        return Response.json({ credentials: options.vault ?? [] });
      case "GetOnePasswordState":
        return Response.json({ items: options.onePasswordItems ?? [] });
      default: {
        const answer = options.answers?.[method!];
        const given = typeof answer === "function" ? await answer(init) : answer;
        return given instanceof Response
          ? given
          : Response.json(given ?? { accepted: true, ok: true, dispatched: true });
      }
    }
  }) as typeof fetch;
  const store = memorySessionStore({ accessToken: sessionToken(), refreshToken: sessionToken() });
  const api = new GrokBotApi(store, { fetch: fetchImpl, now: () => NOW });
  const logs: Row[] = [];
  let now = NOW;
  const slept: number[] = [];
  const cards = new Cards(api, {
    now: () => now,
    origin: "https://grokbot-admin.test",
    log: (event, fields) => logs.push({ event, ...fields }),
    sleep: async (ms) => {
      slept.push(ms);
    },
    answerTimeoutMs: 30,
  });
  const made = (method: string) => calls.filter((call) => call.method === method);
  return { cards, api, calls, made, logs, slept, advance: (ms: number) => (now += ms) };
}

test("a waiting question is listed with its choices and the Slack thread its bot is named for", async () => {
  const { cards, made } = setup({
    transcripts: { [TASK]: [card("t1s1", question(["Ask 1Password again", "Type it"]))] },
  });
  const listed = await cards.list();
  assert.equal(listed.hot, true);
  assert.equal(listed.cards.length, 1);
  const [found] = listed.cards;
  assert.equal(found!.key, `${TASK}/t1s1`);
  assert.equal(found!.state, "pending");
  assert.equal(found!.title, "How should I sign in to Google?");
  assert.deepEqual(found!.slack, { channel: "C0TASK00001", thread_ts: "1796010676.617399" });
  assert.deepEqual(
    found!.options.map((option) => [option.id, option.label, option.style]),
    [
      ["o0", "Ask 1Password again", "primary"],
      ["o1", "Type it", undefined],
      ["dismiss", "Skip", undefined],
    ],
  );
  // A bot that hasn't worked for a day isn't read at all.
  assert.deepEqual(
    new Set(made("ListGrokBotTranscriptEntries").map((call) => call.body.agentId)),
    new Set([TASK, MAIN]),
  );
});

test("the primary bot's card goes to the thread its last handoff named", async () => {
  const { cards } = setup({
    transcripts: {
      [MAIN]: [
        fromLeon(
          "t1u",
          "Sign me in.\nSlack thread for this task: slack:C0FIRST0001/1796000000.000100",
        ),
        fromLeon(
          "t2u",
          "Another.\nSlack thread for this task: slack:C0SECOND001/1796010676.617399",
        ),
        card("ar-1", approval("pending")),
      ],
    },
  });
  const [found] = (await cards.list()).cards;
  assert.deepEqual(found!.slack, { channel: "C0SECOND001", thread_ts: "1796010676.617399" });
  assert.equal(found!.code, "async (page) => page.goto('https://example.com')");
});

test("only waiting cards are listed, plus the cards Hermes has on screen", async () => {
  const { cards } = setup({
    transcripts: {
      [TASK]: [
        card("t1s1", question(["A", "B"]), { respondedValue: "A (value)" }),
        card("t1s2", approval("expired")),
        card("t1s3", question(["C"])),
      ],
    },
  });
  assert.deepEqual(
    (await cards.list()).cards.map((found) => found.entry_id),
    ["t1s3"],
  );
  const tracked = await cards.list([`${TASK}/t1s1`, `${TASK}/t1s2`, "gone-bot/t9"]);
  assert.deepEqual(
    tracked.cards.map((found) => [found.entry_id, found.state, found.outcome]),
    [
      ["t1s1", "done", "Answered: A (value)"],
      ["t1s2", "done", "Expired"],
      ["t1s3", "pending", undefined],
    ],
  );
  assert.deepEqual(tracked.gone, ["gone-bot/t9"]);
});

test("a question Leon wrote past is skipped, as in the app", async () => {
  const { cards } = setup({
    transcripts: { [TASK]: [card("t1s1", question(["A"])), fromLeon("t2u", "never mind")] },
  });
  const listed = await cards.list([`${TASK}/t1s1`]);
  assert.deepEqual(
    listed.cards.map((found) => [found.state, found.outcome]),
    [["done", "Skipped"]],
  );
  await assert.rejects(cards.answer({ key: `${TASK}/t1s1`, option: "o0" }), CardRefused);
});

test("a tracked card is found further back than the transcript's tail, for a quiet bot too", async () => {
  const old = card("t1s1", question(["A"]));
  const filler = Array.from({ length: 150 }, (_, index) => ({
    kind: "tool-call",
    id: `x${index}`,
    name: "browser",
  }));
  const { cards, made } = setup({ transcripts: { [QUIET]: [old, ...filler] } });
  assert.deepEqual((await cards.list()).cards, []);
  const listed = await cards.list([`${QUIET}/t1s1`]);
  assert.equal(listed.cards[0]!.entry_id, "t1s1");
  assert.equal(made("ListGrokBotTranscriptEntries").at(-1)!.body.beforeSeq, "92");
});

test("answering a question sends the choice's value, a typed answer, or a skip", async () => {
  const transcripts = { [TASK]: [card("t1s1", question(["A", "B"], { allowCustom: true }))] };
  const key = `${TASK}/t1s1`;
  const first = setup({ transcripts });
  const answered = await first.cards.answer({ key, option: "o1" });
  assert.deepEqual(answered, { ok: true, done: true, outcome: "Answered: B" });
  assert.deepEqual(first.made("RespondGrokBotWidget")[0]!.body, {
    agentId: TASK,
    entryId: "t1s1",
    value: "B (value)",
  });

  const typed = setup({ transcripts });
  await typed.cards.answer({ key, option: "submit", values: { custom: "  the third way " } });
  assert.equal(typed.made("RespondGrokBotWidget")[0]!.body.value, "the third way");

  const skipped = setup({ transcripts });
  await skipped.cards.answer({ key, option: "dismiss" });
  assert.deepEqual(skipped.made("DismissGrokBotWidget")[0]!.body, {
    agentId: TASK,
    entryId: "t1s1",
  });
  assert.equal(skipped.made("RespondGrokBotWidget").length, 0);
});

test("a pick-any question and a several-step question are answered the way the app writes them", async () => {
  const many = setup({
    transcripts: {
      [TASK]: [card("t1s1", question(["A", "B", "C"], { multiSelect: true, allowCustom: true }))],
    },
  });
  const [found] = (await many.cards.list()).cards;
  assert.deepEqual(
    found!.fields.map((field) => [field.key, field.multiple, field.choices?.length]),
    [
      ["pick", true, 3],
      ["custom", undefined, undefined],
    ],
  );
  await many.cards.answer({
    key: found!.key,
    option: "submit",
    values: { pick: "0\n2", custom: "and  D" },
  });
  assert.equal(many.made("RespondGrokBotWidget")[0]!.body.value, "A (value)\nC (value)\nand D");

  const steps = setup({
    transcripts: {
      [TASK]: [
        card("t1s1", {
          type: "widget",
          widget: {
            prompt: "Two things",
            steps: [
              { prompt: "Which  account?", options: [{ label: "Work" }, { label: "Home" }] },
              { prompt: "When?", options: [{ label: "Now" }], allowCustom: true },
            ],
          },
        }),
      ],
    },
  });
  await steps.cards.answer({
    key: `${TASK}/t1s1`,
    option: "submit",
    values: { s0: "1", c1: "Tomorrow" },
  });
  assert.equal(
    steps.made("RespondGrokBotWidget")[0]!.body.value,
    "Which account?\nHome\n\nWhen?\nTomorrow",
  );
  await assert.rejects(
    steps.cards.answer({ key: `${TASK}/t1s1`, option: "submit", values: { s0: "1" } }),
    /every question/,
  );
});

test("a secret goes to Grok Bot as typed and is never logged", async () => {
  const { cards, made, logs } = setup({
    transcripts: {
      [TASK]: [
        card("t1s1", {
          type: "secret-request",
          secretRequest: {
            label: "Stripe API key",
            description: "For the billing export",
            target: { kind: "bot-secret", name: "STRIPE_KEY" },
          },
        }),
      ],
    },
  });
  const [found] = (await cards.list()).cards;
  assert.equal(found!.title, "Stripe API key");
  assert.deepEqual(found!.lines, [
    "For the billing export",
    "Saved as the bot's secret STRIPE_KEY",
  ]);
  assert.deepEqual(found!.fields, [
    { key: "value", label: "Stripe API key", secret: true, multiline: true },
  ]);
  await cards.answer({ key: found!.key, option: "submit", values: { value: " sk_live_123\n" } });
  assert.deepEqual(made("SubmitGrokBotSecret")[0]!.body, {
    agentId: TASK,
    entryId: "t1s1",
    value: " sk_live_123\n",
  });
  assert.doesNotMatch(JSON.stringify(logs), /sk_live/);
  await assert.rejects(
    cards.answer({ key: found!.key, option: "submit", values: { value: "  " } }),
    /Type the value/,
  );
});

test("a secret for the cloud computer wakes it first, and a dropped answer that landed still counts", async () => {
  const secret = (extra: Row = {}) =>
    card(
      "t1s1",
      {
        type: "secret-request",
        secretRequest: { label: "DEMO_TOKEN", target: { kind: "box-env", name: "DEMO_TOKEN" } },
      },
      extra,
    );
  const key = `${TASK}/t1s1`;
  const args = { key, option: "submit", values: { value: "sk_live_123" } };

  // Grok Bot saves it but answers HTTP 502; a moment later the card says it was provided.
  const transcripts = { [TASK]: [secret()] };
  const dropped = setup({
    transcripts,
    answers: {
      EnsureSandBox: () => new Response("error code: 502", { status: 502 }),
      SubmitGrokBotSecret: () => {
        transcripts[TASK] = [secret({ secretProvided: true })];
        return new Response("error code: 502", { status: 502 });
      },
    },
  });
  assert.deepEqual(await dropped.cards.answer(args), { ok: true, done: true });
  assert.deepEqual(
    dropped.calls.filter((call) => /^(Ensure|Submit)/.test(call.method)).map((call) => call.method),
    ["EnsureSandBox", "SubmitGrokBotSecret"],
  );
  assert.deepEqual(dropped.slept, [2000]);
  assert.doesNotMatch(JSON.stringify(dropped.logs), /sk_live/);

  // Still saving when the wait runs out: the card stays open and Leon is told why.
  const slow = setup({
    transcripts: { [TASK]: [secret()] },
    answers: {
      SubmitGrokBotSecret: {
        refusal: { message: "This secret is still being saved. Try again in a moment." },
      },
    },
  });
  const waiting = await slow.cards.answer(args);
  assert.deepEqual([waiting.ok, waiting.done], [true, false]);
  assert.match(waiting.note!, /closes by itself once it has/);
  assert.equal(slow.slept.length, 6);

  // Grok Bot never answers: the call is given up at its deadline, and the card is watched instead.
  const silent = setup({
    transcripts: { [TASK]: [secret()] },
    answers: {
      SubmitGrokBotSecret: (init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
        }),
    },
  });
  const unanswered = await silent.cards.answer(args);
  assert.deepEqual([unanswered.ok, unanswered.done], [true, false]);
  assert.deepEqual(
    silent.logs.map((entry) => [entry.event, entry.status]),
    [["card_unconfirmed", 504]],
  );

  // A plain refusal is still a refusal.
  const refused = setup({
    transcripts: { [TASK]: [secret()] },
    answers: {
      SubmitGrokBotSecret: () =>
        Response.json({ code: "invalid_argument", message: "no" }, { status: 400 }),
    },
  });
  await assert.rejects(refused.cards.answer(args), /HTTP 400/);
});

test("a form's values are keyed by field, with a pick list's choice mapped back", async () => {
  const { cards, made } = setup({
    transcripts: {
      [TASK]: [
        card("t1s1", {
          type: "user-form",
          formRequest: {
            title: "Sign in to Acme",
            instruction: "Use the admin account",
            fields: [
              { id: "user", label: "Username", type: "text", required: true, defaultValue: "leon" },
              { id: "pass", label: "Password", type: "password", required: true },
              { id: "region", label: "Region", type: "select", options: ["US", "EU"] },
              { id: "remember", label: "Remember me", type: "checkbox" },
            ],
          },
        }),
      ],
    },
  });
  const [found] = (await cards.list()).cards;
  assert.equal(found!.input_label, "Fill in");
  assert.deepEqual(
    found!.fields.map((field) => [
      field.key,
      field.secret,
      field.optional,
      field.initial,
      field.choices?.length,
    ]),
    [
      ["user", undefined, false, "leon", undefined],
      ["pass", true, false, undefined, undefined],
      ["region", undefined, true, undefined, 2],
      ["remember", undefined, true, undefined, 1],
    ],
  );
  await cards.answer({
    key: found!.key,
    option: "submit",
    values: { user: "leon", pass: "hunter2", region: "1", remember: "true" },
  });
  assert.deepEqual(made("SubmitGrokBotUserForm")[0]!.body, {
    agentId: TASK,
    entryId: "t1s1",
    values: { user: "leon", pass: "hunter2", region: "EU", remember: "true" },
  });
  await assert.rejects(
    cards.answer({ key: found!.key, option: "submit", values: { user: "leon" } }),
    /"Password" is required/,
  );
});

test("a 1Password request carries links to approve it, and Grok Bot is asked to look again", async () => {
  const { cards, made, advance } = setup({
    transcripts: { [TASK]: [card("t1s1", brokered(NOW + 5 * MINUTE))] },
  });
  const [found] = (await cards.list()).cards;
  assert.equal(found!.state, "pending");
  assert.equal(found!.expires_at, NOW + 5 * MINUTE);
  assert.deepEqual(found!.lines, [
    "It asks 1Password for:",
    "• https://accounts.google.com: Billing",
  ]);
  assert.deepEqual(
    found!.links.map((link) => link.label),
    ["Approve in 1Password", "Approve in a browser"],
  );
  assert.equal(found!.links[0]!.url, onePasswordAppUrl("https://grokbot-admin.test", APP_LINK));
  assert.equal(found!.links[1]!.url, onePasswordWebUrl(APP_LINK, "request-1"));
  // Nothing is asked of 1Password until Leon has the card in front of him.
  assert.equal(made("NudgeOnePasswordAccessRequest").length, 0);
  await cards.list([found!.key]);
  await cards.list([found!.key]);
  assert.equal(made("NudgeOnePasswordAccessRequest").length, 1);
  assert.deepEqual(made("NudgeOnePasswordAccessRequest")[0]!.body, {
    accessRequestId: "request-1",
    agentId: TASK,
    entryId: "t1s1",
  });
  advance(10_000);
  await cards.list([found!.key]);
  assert.equal(made("NudgeOnePasswordAccessRequest").length, 2);
  await assert.rejects(
    cards.answer({ key: found!.key, option: "approve" }),
    /can't be answered here/,
  );
});

test("a 1Password request that ran out, or was decided, is over", async () => {
  const expired = setup({ transcripts: { [TASK]: [card("t1s1", brokered(NOW - MINUTE))] } });
  const key = `${TASK}/t1s1`;
  assert.equal((await expired.cards.list([key])).cards[0]!.outcome, "Expired");
  const approved = setup({
    transcripts: {
      [TASK]: [card("t1s1", brokered(NOW + MINUTE), { credentialResolution: "approved" })],
    },
  });
  assert.equal((await approved.cards.list([key])).cards[0]!.outcome, "Approved");
  assert.equal(approved.made("NudgeOnePasswordAccessRequest").length, 0);
  // Grok Bot calls a request nobody answered in time "failed": that is "Expired" to Leon.
  const lapsed = setup({
    transcripts: {
      [TASK]: [card("t1s1", brokered(NOW - MINUTE), { credentialResolution: "failed" })],
    },
  });
  assert.equal((await lapsed.cards.list([key])).cards[0]!.outcome, "Expired");
  const failed = setup({
    transcripts: {
      [TASK]: [card("t1s1", brokered(NOW + MINUTE), { credentialResolution: "failed" })],
    },
  });
  assert.equal((await failed.cards.list([key])).cards[0]!.outcome, "Failed");
});

test("the 1Password links only ever open an access request", () => {
  const app = onePasswordAppUrl("https://grokbot-admin.test", APP_LINK)!;
  assert.match(
    app,
    /^https:\/\/grokbot-admin\.test\/1password#l=onepassword%3A%2F%2Fgrant-brokered-access/,
  );
  assert.equal(onePasswordAppUrl("https://grokbot-admin.test", "https://evil.test/"), null);
  assert.equal(
    onePasswordAppUrl("https://grokbot-admin.test", "onepassword://view-item?x=1"),
    null,
  );
  const web = new URL(onePasswordWebUrl(APP_LINK, "request-1")!);
  assert.equal(`${web.origin}${web.pathname}`, "https://cursor.com/bot/1password/approve");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(web.hash.slice(1))), {
    access_request_reference: "r".repeat(40),
    access_request_id: "request-1",
  });
  assert.equal(
    onePasswordWebUrl("https://evil.test/?access_request_reference=x", "request-1"),
    null,
  );
});

test("a saved login is allowed or denied with what the card names", async () => {
  const login = (more: Row = {}): Row => ({
    type: "credential-request",
    credentialRequest: {
      kind: "browser-login",
      credentialId: "cred-1",
      connectionId: "grok-bot-vault",
      catalogRevision: "1796000000000",
      targetSite: "https://acme.test",
      purpose: "Download the invoice",
      ...more,
    },
  });
  const vault = [
    { id: "cred-1", title: "Acme admin", username: "leon", updatedAtMs: "1796000000000" },
  ];
  const known = setup({
    vault,
    transcripts: {
      [TASK]: [
        card(
          "t1s1",
          login({ addSite: { registrableDomain: "acme.test", savedDomains: ["acme.com"] } }),
        ),
      ],
    },
  });
  const [found] = (await known.cards.list()).cards;
  assert.equal(found!.title, "Grok Bot wants to sign in to https://acme.test");
  assert.match(found!.lines.join("\n"), /With the login "Acme admin" \(leon\) from Vault/);
  assert.match(found!.lines.join("\n"), /saved for acme\.com, not acme\.test/);
  assert.deepEqual(
    found!.options.map((option) => option.id),
    ["approve", "deny"],
  );
  await known.cards.answer({ key: found!.key, option: "approve" });
  assert.deepEqual(known.made("ApproveOnePasswordCredentialRequest")[0]!.body, {
    entryId: "t1s1",
    agentId: TASK,
    harness: 2,
    credentialId: "cred-1",
    connectionId: "grok-bot-vault",
    catalogRevision: "1796000000000",
    targetSite: "https://acme.test",
    confirmedAddSite: "acme.test",
  });

  // A login the vault no longer lists can only be denied, as the app greys out Allow.
  const unknown = setup({ transcripts: { [TASK]: [card("t1s1", login())] } });
  const [stale] = (await unknown.cards.list()).cards;
  assert.deepEqual(
    stale!.options.map((option) => option.id),
    ["deny"],
  );
  await unknown.cards.answer({ key: stale!.key, option: "approve" });
  assert.equal(unknown.made("ApproveOnePasswordCredentialRequest").length, 0);
  assert.deepEqual(unknown.made("DenyOnePasswordCredentialRequest")[0]!.body, {
    entryId: "t1s1",
    agentId: TASK,
    harness: 2,
  });
  // A login Grok Bot fills in by itself asks nothing.
  const auto = setup({ vault, transcripts: { [TASK]: [card("t1s1", login({ autoFill: true }))] } });
  assert.deepEqual((await auto.cards.list()).cards, []);
});

test("an approval is approved or denied by its request ID", async () => {
  const transcripts = { [TASK]: [card("ar-1", approval("pending"))] };
  const key = `${TASK}/ar-1`;
  const approved = setup({ transcripts });
  assert.deepEqual(await approved.cards.answer({ key, option: "approve" }), {
    ok: true,
    done: true,
    outcome: "Approved (from Slack)",
  });
  assert.deepEqual(approved.made("ResolveGrokBotAutoReviewApproval")[0]!.body, {
    agentId: TASK,
    requestId: "approval-1",
    resolution: 1,
    approvalPlatform: "desktop",
  });
  const denied = setup({ transcripts });
  await denied.cards.answer({ key, option: "deny" });
  assert.equal(denied.made("ResolveGrokBotAutoReviewApproval")[0]!.body.resolution, 2);
});

test("an answer Grok Bot doesn't take is refused with its reason", async () => {
  const transcripts = {
    [TASK]: [card("t1s1", question(["A"])), card("ar-1", approval("pending"))],
  };
  const refused = setup({
    transcripts,
    answers: {
      RespondGrokBotWidget: {
        refusal: { failureCode: "widget/stale", message: "That question is closed." },
      },
      ResolveGrokBotAutoReviewApproval: {},
    },
  });
  await assert.rejects(
    refused.cards.answer({ key: `${TASK}/t1s1`, option: "o0" }),
    /That question is closed\./,
  );
  await assert.rejects(
    refused.cards.answer({ key: `${TASK}/ar-1`, option: "approve" }),
    /didn't accept/,
  );
  await assert.rejects(
    refused.cards.answer({ key: `${TASK}/nope`, option: "o0" }),
    /recent history/,
  );
  await assert.rejects(
    refused.cards.answer({ key: "gone-bot/t1", option: "o0" }),
    /That bot is gone/,
  );
  assert.deepEqual(refused.logs, []);
});

test("cards that need the app say so, and a payment can only be denied", async () => {
  const { cards, made } = setup({
    transcripts: {
      [TASK]: [
        card("t1s1", {
          type: "virtual-card-approval",
          approval: {
            requestId: "pay-1",
            status: "pending",
            merchantName: "Acme",
            amountCents: 1999,
            currency: "usd",
          },
        }),
        card("t1s2", {
          type: "widget",
          widget: { prompt: "Buy it?", order: { total: 5 }, options: [{ label: "Buy" }] },
        }),
        card("t1s3", {
          type: "connector-grant",
          ask: { requestId: "grant-1", serverName: "Linear", status: "pending" },
        }),
        card("t1s4", { type: "text", content: "Just a message" }),
      ],
    },
  });
  const listed = (await cards.list()).cards;
  assert.deepEqual(
    listed.map((found) => [found.type, found.title, found.options.map((option) => option.id)]),
    [
      ["virtual-card-approval", "Pay Acme 19.99 USD?", ["deny"]],
      ["widget", "Buy it?", []],
      ["connector-grant", "Let the bot use Linear?", ["allow", "always", "skip"]],
    ],
  );
  assert.match(listed[0]!.unsupported!, /passkey/);
  assert.match(listed[1]!.unsupported!, /purchase/);
  await assert.rejects(cards.answer({ key: listed[1]!.key, option: "o0" }), /purchase/);
  await cards.answer({ key: listed[0]!.key, option: "approve" });
  assert.equal(made("ResolveGrokBotVirtualCardApproval")[0]!.body.resolution, 2);
  await cards.answer({ key: listed[2]!.key, option: "always" });
  assert.deepEqual(made("ResolveGrokBotConnectorGrant")[0]!.body, {
    agentId: TASK,
    requestId: "grant-1",
    resolution: 3,
    entryId: "t1s3",
  });
});

test("the card endpoints need the token; the 1Password page doesn't, and holds no link", async () => {
  const { cards, api } = setup({ transcripts: { [TASK]: [card("t1s1", question(["A"]))] } });
  const handler = createHandler(
    { token: TOKEN, publicOrigin: "https://grokbot-admin.test" },
    new Roster(api, { log: () => {} }),
    api,
    cards,
  );
  const post = (path: string, body: unknown, token = TOKEN) =>
    handler(
      new Request(`https://grokbot-admin.test${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  assert.equal((await post("/cards", {}, "wrong")).status, 401);
  assert.equal((await post("/cards/answer", {}, "wrong")).status, 401);

  const listed = (await (await post("/cards", { track: ["gone-bot/t1", 7] })).json()) as {
    ok: boolean;
    cards: { key: string }[];
    gone: string[];
    hot: boolean;
  };
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.gone, ["gone-bot/t1"]);
  assert.equal(listed.cards[0]!.key, `${TASK}/t1s1`);

  const answered = await post("/cards/answer", { key: `${TASK}/t1s1`, option: "o0" });
  assert.deepEqual(await answered.json(), { ok: true, done: true, outcome: "Answered: A" });
  const refused = await post("/cards/answer", { key: `${TASK}/missing`, option: "o0" });
  assert.equal(refused.status, 200);
  assert.equal(((await refused.json()) as { ok: boolean }).ok, false);
  assert.equal((await post("/cards", "not json{")).status, 200);

  const page = await handler(new Request("https://grokbot-admin.test/1password"));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const html = await page.text();
  assert.match(html, /onepassword:\/\/grant-brokered-access\?/);
  assert.doesNotMatch(html, /access_request_reference/);

  // Without a Cards, the endpoints don't exist.
  const bare = createHandler(
    { token: TOKEN, publicOrigin: "https://grokbot-admin.test" },
    new Roster(api),
    api,
  );
  const missing = await bare(
    new Request("https://grokbot-admin.test/cards", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{}",
    }),
  );
  assert.equal(missing.status, 404);
});
