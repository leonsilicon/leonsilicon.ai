import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionsClient } from "@-/ai.leonsilicon.services.feed-common";
import type {
  LinearIssue,
  LinearProjectText,
  NewIssue,
  SlackCall,
  SlackParams,
} from "@-/ai.leonsilicon.services.slack22linear";
import {
  caseTitle,
  feedEvent,
  feedMessage,
  museRun,
  Waker,
  type FeedMessage,
  type WatcherAsk,
} from "@-/ai.leonsilicon.services.waker";

const SOURCE = "C01234567";
const DESTINATION = "C34567890";
const TS = "1795521000.000002";
const ROOT_TS = "1795521000.000001";
const LINK = "https://example.slack.com/archives/C01234567/p1795521000000002";
const PAPERCLIP = "U01234567";

const message: FeedMessage = {
  channel: SOURCE,
  name: "feed-gmail",
  ts: TS,
  threadTs: ROOT_TS,
  text: "Yes, we approved the application and it is live.",
  files: [],
};

const issue: LinearIssue = {
  id: "issue-one",
  identifier: "LEON-1",
  title: "Release the mobile app",
  description:
    'Waiting on store review.\n\n### AutoLinear workflow\n\n```json\n{"who":"App Review"}\n```',
  number: 1,
  priority: 0,
  url: "https://linear.app/example/issue/LEON-1",
  state: { id: "trigger", name: "Awaiting Trigger", type: "unstarted" },
  teamKey: "LEON",
  dueDate: null,
};

function setup(answer = "LEON-1", confidence = 0.98, candidates = [issue]) {
  const calls: Record<string, unknown>[] = [];
  const posts: SlackParams[] = [];
  let current: LinearIssue | null = issue;
  let priorPost: SlackParams | undefined;
  let failPost = false;
  const client: DecisionsClient = {
    decisions: {
      async create(body) {
        calls.push(body as unknown as Record<string, unknown>);
        return {
          model: "gpt-6-luna",
          answers: [
            {
              name: "trigger",
              type: "choice",
              choice: answer,
              confidence,
              probabilities: [{ value: answer, probability: confidence }],
            },
          ],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens: 1,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 2,
          },
        };
      },
    },
  };
  const session: SlackCall = async (method, params) => {
    assert.equal(params?.channel, SOURCE);
    if (method === "chat.getPermalink") {
      assert.equal(params?.message_ts, TS);
      return { ok: true, permalink: LINK };
    }
    assert.equal(method, "conversations.replies");
    assert.equal(params?.ts, ROOT_TS);
    return {
      ok: true,
      messages: [
        { ts: ROOT_TS, text: "App Review, did the mobile app pass review?" },
        { ts: TS, text: message.text },
        { ts: "1795521000.000003", text: "A later reply" },
      ],
    };
  };
  const bot: SlackCall = async (method, params = {}) => {
    assert.equal(params.channel, DESTINATION);
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: priorPost ? [{ metadata: JSON.parse(String(priorPost.metadata)) }] : [],
      };
    }
    assert.equal(method, "chat.postMessage");
    posts.push(params);
    priorPost = params;
    if (failPost) throw new Error("response lost");
    return { ok: true };
  };
  const trigger = new Waker({
    apiKey: "",
    client,
    linear: {
      issuesInState: async (team, state) => {
        assert.equal(team, "LEON");
        assert.equal(state, "Awaiting Trigger");
        return candidates;
      },
      issue: async () => current,
    },
    channelFor: async (id) => (id === issue.id ? DESTINATION : null),
    session,
    bot,
    teamKey: "LEON",
    state: "Awaiting Trigger",
    timeZone: "America/Toronto",
    paperclipUserId: PAPERCLIP,
  });
  return {
    trigger,
    calls,
    posts,
    setCurrent: (value: LinearIssue | null) => {
      current = value;
    },
    loseSlackResponse: () => {
      failPost = true;
    },
  };
}

test("accepts new bot messages and replies, and skips edits and held channels", async () => {
  const event = {
    type: "message",
    subtype: "bot_message",
    channel_type: "channel",
    channel: SOURCE,
    ts: TS,
    thread_ts: ROOT_TS,
    text: message.text,
  };
  const parsed = feedEvent(event);
  assert.ok(parsed);
  assert.equal(parsed.threadTs, ROOT_TS);
  assert.equal(feedEvent({ ...event, subtype: "message_changed" }), null);
  assert.equal(feedEvent({ ...event, channel_type: "im" }), null);
  const slack =
    (name: string, extra = {}): SlackCall =>
    async () => ({ ok: true, channel: { name, ...extra } });
  assert.deepEqual(await feedMessage(parsed, slack("feed-gmail"), new Map()), message);
  assert.equal(await feedMessage(parsed, slack("general"), new Map()), null);
  assert.equal(await feedMessage(parsed, slack("feed-flagged"), new Map()), null);
  assert.equal(
    await feedMessage(parsed, slack("feed-gmail", { is_ext_shared: true }), new Map()),
    null,
  );
  for (const text of [
    "🚫 *Flagged unsafe* (scam, by screener) · from someone",
    ":wastebasket: *Spam* (promotion, by screener) · from someone",
    "[Spam · promotion] WhatsApp contact · whatsapp · Alice",
    "_Continued (2 of 3)_\n> continued email text",
    "*New email* from someone · _copied late, Paperclip not woken_",
  ])
    assert.equal(feedEvent({ ...event, text }), null);
});

test("matches a fresh reply using its thread and posts one link to the mapped issue channel", async () => {
  const { trigger, calls, posts } = setup();
  const [delivery, ...rest] = await trigger.select(message);
  assert.deepEqual(rest, []);
  assert.ok(delivery && !delivery.kind);
  assert.equal(delivery.issueId, issue.id);
  assert.equal(delivery.channel, DESTINATION);
  assert.equal(delivery.permalink, LINK);
  const input = JSON.stringify(calls[0]);
  assert.match(input, /did the mobile app pass review/);
  assert.match(input, /"waiting_for":\{"who":"App Review"/);
  assert.doesNotMatch(input, /A later reply/);
  await trigger.deliver(message, delivery, false);
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), new RegExp(`<@${PAPERCLIP}> I found a possible match`));
  assert.equal(posts[0]!.username, "Waker");
  assert.ok(String(posts[0]!.text).includes(`<${LINK}|#feed-gmail>`));
  assert.ok(!String(posts[0]!.text).includes(message.text));
  assert.equal(posts[0]!.unfurl_links, false);
});

test("does not post for low confidence, no match, archived or expired issues, or a status change", async () => {
  for (const testCase of [setup("LEON-1", 0.89), setup("no_match")]) {
    assert.deepEqual(await testCase.trigger.select(message), []);
    assert.deepEqual(testCase.posts, []);
  }
  const { trigger, calls } = setup("LEON-1", 0.98, [
    { ...issue, archivedAt: "2026-11-23" },
    { ...issue, title: "Wait for news `{stop: 2001-01-01}`" },
  ]);
  assert.deepEqual(await trigger.select(message), []);
  assert.deepEqual(calls, []);

  const moved = setup();
  const [delivery] = await moved.trigger.select(message);
  assert.ok(delivery);
  moved.setCurrent({ ...issue, state: { ...issue.state, name: "Executing" } });
  await moved.trigger.deliver(message, delivery, false);
  assert.deepEqual(moved.posts, []);
  moved.setCurrent({ ...issue, description: "Now waiting for a different decision." });
  await moved.trigger.deliver(message, delivery, false);
  assert.deepEqual(moved.posts, []);
});

test("does not post twice when Slack saved a notification before its response was lost", async () => {
  const { trigger, loseSlackResponse, posts } = setup();
  const [delivery] = await trigger.select(message);
  assert.ok(delivery && !delivery.kind);
  delivery.startedAt = Date.now();
  loseSlackResponse();
  await assert.rejects(trigger.deliver(message, delivery, false), /response lost/);
  await trigger.deliver(message, delivery, true);
  assert.equal(posts.length, 1);
});

// ── Watchers ─────────────────────────────────────────────────────────────────

const WATCHER: LinearProjectText = {
  id: "project-sponsorships",
  name: "Content Sponsorships",
  url: "https://linear.app/example/project/content-sponsorships",
  status: { name: "Watcher", type: "backlog" },
  slackChannelId: "C0WATCHER1",
  teamKeys: ["LEON"],
  createdAt: 0,
  gone: false,
  summary: "Brands asking Leon for sponsorships or paid collaborations.",
  content: "Reply with the standard quote: US$1,000 per TikTok. Never offer Instagram.",
};

const PAYOUTS: LinearProjectText = {
  ...WATCHER,
  id: "project-payouts",
  name: "Meta payout migration",
  slackChannelId: "C0WATCHER2",
  summary: "Leon's Instagram payout account is moving to a new Meta payout setup.",
  content: "Support case 123456. Waiting on Meta to confirm the new bank account.",
};

const inquiry: FeedMessage = {
  channel: SOURCE,
  name: "feed-gmail",
  ts: TS,
  threadTs: null,
  text: `<@${PAPERCLIP}> *New email* from Brand Partnerships <deals@brand.example>\n*Paid collab with Brand for your TikTok*\nto leon · Nov 25, 4:10 PM EST · <https://mail.google.com/x|open in Gmail>\n\nHi Leon, we'd love to sponsor a TikTok. What are your rates?`,
  files: [],
};

type Probabilities = Record<string, number>;

/** One answer per watcher question: its probabilities, top first. A string is that choice at 0.97. */
function watcherSetup(
  answers: (string | Probabilities)[],
  options: {
    cases?: LinearIssue[];
    watcher?: LinearProjectText | null;
    otherWatchers?: LinearProjectText[];
    watching?: string;
    ask?: boolean;
  } = {},
) {
  const decisions: Record<string, unknown>[] = [];
  const created: NewIssue[] = [];
  const posts: SlackParams[] = [];
  const asked: WatcherAsk[] = [];
  let watcher = options.watcher === undefined ? WATCHER : options.watcher;
  const cases = options.cases ?? [];
  const usage = {
    input_tokens: 1,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 1,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2,
  };
  const client: DecisionsClient = {
    decisions: {
      async create(body) {
        decisions.push(body as unknown as Record<string, unknown>);
        const questions = body.questions.map((question) => question.name!);
        if (questions[0] === "trigger") {
          const choice = options.watching ?? "no_match";
          return {
            model: "gpt-6-luna",
            answers: [
              {
                name: "trigger",
                type: "choice",
                choice,
                confidence: 0.97,
                probabilities: [{ value: choice, probability: 0.97 }],
              },
            ],
            usage,
          };
        }
        return {
          model: "gpt-6-luna",
          answers: questions.map((name, index) => {
            const given = answers[index] ?? "skip";
            const chances: Probabilities =
              typeof given === "string" ? { [given]: 0.97, skip: 0.03 } : given;
            const [choice, confidence] = Object.entries(chances).sort((a, b) => b[1] - a[1])[0]!;
            return {
              name,
              type: "choice" as const,
              choice,
              confidence,
              probabilities: Object.entries(chances).map(([value, probability]) => ({
                value,
                probability,
              })),
            };
          }),
          usage,
        };
      },
    },
  };
  const slack: SlackCall = async (method, params = {}) => {
    if (method === "chat.getPermalink") return { ok: true, permalink: LINK };
    if (method === "chat.postMessage") {
      posts.push(params);
      return { ok: true };
    }
    throw new Error(`unexpected ${method}`);
  };
  const all = () => [...(watcher ? [watcher] : []), ...(options.otherWatchers ?? [])];
  const trigger = new Waker({
    apiKey: "",
    client,
    linear: {
      issuesInState: async () => [issue],
      issue: async (id: string) => cases.find((c) => c.id === id || c.identifier === id) ?? null,
    },
    channelFor: async (id: string) => (cases.some((c) => c.id === id) ? DESTINATION : null),
    session: slack,
    bot: slack,
    teamKey: "LEON",
    state: "Awaiting Trigger",
    timeZone: "America/Toronto",
    paperclipUserId: PAPERCLIP,
    watchers: {
      status: "Watcher",
      paperclipState: "Awaiting Paperclip",
      closedStateTypes: ["completed", "canceled", "duplicate"],
      ...(options.ask === false
        ? {}
        : {
            ask: async (ask: WatcherAsk) => {
              asked.push(ask);
            },
          }),
      linear: {
        projectsInStatus: async (team: string, status: string) => {
          assert.equal(team, "LEON");
          assert.equal(status, "Watcher");
          return all();
        },
        openIssuesInProjects: async (ids: string[]) => {
          assert.deepEqual(
            ids,
            all().map((w) => w.id),
          );
          return cases;
        },
        projectText: async (id: string) => all().find((w) => w.id === id) ?? null,
        team: async () => ({
          id: "team-leon",
          states: [{ id: "state-paperclip", name: "Awaiting Paperclip", type: "started" }],
        }),
        createIssue: async (input: NewIssue) => {
          if (created.some((c) => c.id === input.id)) throw new Error("Entity already exists");
          created.push(input);
          return { ...issue, id: input.id, title: input.title };
        },
      },
    },
  });
  return {
    trigger,
    decisions,
    created,
    posts,
    asked,
    setWatcher: (value: LinearProjectText | null) => {
      watcher = value;
    },
  };
}

test("a message a watcher is clearly for opens a new Awaiting Paperclip issue in the watcher's project", async () => {
  const { trigger, decisions, created, posts } = watcherSetup(["wake"]);
  const [delivery, ...rest] = await trigger.select(inquiry);
  assert.deepEqual(rest, []);
  assert.ok(delivery && delivery.kind === "spawn");
  assert.equal(decisions.length, 2);
  const asked = JSON.stringify(decisions[1]);
  assert.match(asked, /Content Sponsorships/);
  assert.match(asked, /Brands asking Leon for sponsorships/);
  assert.equal(delivery.title, "Paid collab with Brand for your TikTok");
  assert.match(delivery.description, /\[Content Sponsorships\]\(https:\/\/linear\.app/);
  assert.match(delivery.description, /the Waker found/);
  assert.match(delivery.description, /> Hi Leon, we'd love to sponsor a TikTok/);
  assert.match(delivery.description, /Never offer Instagram/);
  assert.ok(delivery.description.includes(`(${LINK})`));
  assert.doesNotMatch(delivery.description, new RegExp(PAPERCLIP));

  await trigger.deliver(inquiry, delivery, false);
  await trigger.deliver(inquiry, delivery, true);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.projectId, WATCHER.id);
  assert.equal(created[0]!.stateId, "state-paperclip");
  assert.equal(created[0]!.id, delivery.issueId);
  assert.deepEqual(posts, []);
});

test("the Waker judges each watcher on its own, with no watcher limited to a feed", async () => {
  const { trigger, decisions } = watcherSetup(["wake", "wake"], { otherWatchers: [PAYOUTS] });
  const deliveries = await trigger.select({ ...inquiry, name: "feed-beeper" });
  assert.deepEqual(
    deliveries.map((d) => d.kind === "spawn" && d.watcherId),
    [WATCHER.id, PAYOUTS.id],
  );
  const body = decisions[1] as {
    questions: { name: string; choices: { value: string }[] }[];
    input: { role: string; content: unknown }[];
    prompt_cache_key?: string;
  };
  assert.deepEqual(
    body.questions.map((q) => q.name),
    ["W1", "W2"],
  );
  assert.deepEqual(
    body.questions[0]!.choices.map((c) => c.value),
    ["skip", "wake", "unsure"],
  );
  assert.equal(body.prompt_cache_key, "waker-watchers");
  // The watchers come before the message, so their part of the prompt can be cached.
  assert.match(JSON.stringify(body.input[1]), /Support case 123456/);
  assert.match(JSON.stringify(body.input[2]), /feed-beeper/);
  assert.match(JSON.stringify(body.input[0]), /never limits where its cases come from/);
});

test("an Awaiting Trigger issue that matches wins over the watchers", async () => {
  const { trigger, decisions } = watcherSetup(["wake"], { watching: "LEON-1" });
  const deliveries = await trigger.select(inquiry);
  assert.equal(decisions.length, 1);
  assert.deepEqual(deliveries, []); // LEON-1 has no channel in this setup
});

test("a watcher the Waker isn't sure about is asked, with the Waker's best guess", async () => {
  const open: LinearIssue = {
    ...issue,
    id: "case-1",
    identifier: "LEON-700",
    title: "Paid collab with Brand",
    state: { id: "state-leon", name: "Awaiting Leon", type: "started" },
    projectId: WATCHER.id,
  };
  const { trigger, created, asked } = watcherSetup(
    [
      { skip: 0.4, "LEON-700": 0.35, unsure: 0.25 },
      { skip: 0.8, unsure: 0.2 },
    ],
    { cases: [open], otherWatchers: [PAYOUTS] },
  );
  const [delivery, ...rest] = await trigger.select(inquiry);
  assert.deepEqual(rest, []);
  assert.ok(delivery && delivery.kind === "ask");
  assert.equal(delivery.watcherId, WATCHER.id);
  assert.equal(delivery.watcherName, "Content Sponsorships");
  assert.equal(delivery.guess, "LEON-700");
  assert.equal(delivery.permalink, LINK);
  assert.equal(delivery.source.name, "feed-gmail");
  await trigger.deliver(inquiry, delivery, false);
  assert.deepEqual(asked, [delivery]);
  assert.equal(created.length, 0);

  const retry = await watcherSetup([{ skip: 0.5, wake: 0.5 }]).trigger.select(inquiry);
  assert.equal(retry[0]?.kind === "ask" && retry[0].id, delivery.id);
  assert.equal(retry[0]?.kind === "ask" && retry[0].guess, "new");

  const quiet = watcherSetup([{ skip: 0.5, wake: 0.5 }], { ask: false });
  assert.deepEqual(await quiet.trigger.select(inquiry), []);
});

test("a watcher's `@Waker wake` opens the case with what it said, or pings the open case it named", async () => {
  const open: LinearIssue = {
    ...issue,
    id: "case-1",
    identifier: "LEON-700",
    title: "Paid collab with Brand",
    state: { id: "state-leon", name: "Awaiting Leon", type: "started" },
    projectId: WATCHER.id,
  };
  const { trigger, created, posts } = watcherSetup([], { cases: [open] });
  const [ask] = await watcherSetup([{ skip: 0.5, wake: 0.5 }]).trigger.select(inquiry);
  assert.ok(ask?.kind === "ask");

  assert.equal(
    await trigger.answer(ask, {
      case: null,
      note: "Yes: Brand is a new sponsor asking for rates.",
    }),
    null,
  );
  assert.equal(created.length, 1);
  assert.equal(created[0]!.projectId, WATCHER.id);
  assert.match(
    created[0]!.description,
    /### What the watcher told the Waker\n\n> Yes: Brand is a new sponsor/,
  );
  // The same issue ID a clear wake would have used, so it opens once.
  const [clear] = await watcherSetup(["wake"]).trigger.select(inquiry);
  assert.equal(clear?.kind === "spawn" && clear.issueId, created[0]!.id);

  assert.equal(await trigger.answer(ask, { case: "LEON-700", note: "Brand again." }), null);
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /The watcher sent you a follow-up for this case/);
  assert.match(String(posts[0]!.text), /> Brand again\./);
  assert.equal(posts[0]!.channel, DESTINATION);

  assert.equal(
    await trigger.answer(ask, { case: "LEON-9", note: "" }),
    "LEON-9 isn't an open case of this watcher",
  );
});

test("adding a Muse schedule link preserves a Watcher's other cases", async () => {
  const watcher = { ...WATCHER, content: `${WATCHER.content}\n\nMuse schedule: tripod` };
  const { trigger, decisions } = watcherSetup(["wake"], { watcher });
  const imitation = {
    ...inquiry,
    name: "feed-muse",
    text: "Muse reminder due: Bring the tripod\nMuse schedule: tripod\nMuse run: run-1",
  };
  assert.deepEqual(await trigger.select(imitation), []);
  assert.equal(decisions.length, 0);
  const [delivery] = await trigger.select(inquiry);
  assert.ok(delivery?.kind === "spawn");
  assert.equal(delivery.watcherId, watcher.id);
});

test("only a top-level #feed-muse run from Paperclip can select a scheduled Watcher", () => {
  const source = {
    ...inquiry,
    name: "feed-muse",
    text: "Muse reminder due: Bring the tripod\nMuse schedule: tripod\nMuse run: run-1",
  };
  const bot = { user: PAPERCLIP, bot_id: "B01234567" };
  assert.deepEqual(museRun(source, bot, PAPERCLIP), { scheduleId: "tripod", runId: "run-1" });
  assert.equal(museRun(source, { user: PAPERCLIP }, PAPERCLIP), undefined);
  assert.equal(museRun(source, { ...bot, user: "U98765432" }, PAPERCLIP), undefined);
  assert.equal(museRun({ ...source, threadTs: ROOT_TS }, bot, PAPERCLIP), undefined);
  assert.equal(museRun({ ...source, name: "feed-gmail" }, bot, PAPERCLIP), undefined);
});

test("a Muse run prefers its linked Watcher and opens one Paperclip case across Slack retries", async () => {
  const linked = {
    ...WATCHER,
    content: "Muse schedule: `tripod`\n\nRemind Leon to bring the tripod.",
  };
  // Linear stores the fallback's line escaped, as Markdown.
  const fallback = { ...WATCHER, id: "fallback", content: "Muse schedule: \\*" };
  const { trigger, decisions, created } = watcherSetup([], {
    watcher: linked,
    otherWatchers: [fallback],
  });
  const source: FeedMessage = {
    ...inquiry,
    name: "feed-muse",
    text: "Muse reminder due: Bring the tripod\nMuse schedule: tripod\nMuse run: run-1",
    museRun: { scheduleId: "tripod", runId: "run-1" },
  };
  const [delivery] = await trigger.select(source);
  assert.ok(delivery && delivery.kind === "spawn");
  assert.equal(delivery.watcherId, linked.id);
  assert.match(delivery.description, /Remind Leon to bring the tripod/);
  assert.match(delivery.description, /#feed-muse/);
  const [retry] = await trigger.select({ ...source, ts: "1795521001.000002" });
  assert.ok(retry && retry.kind === "spawn");
  assert.equal(retry.issueId, delivery.issueId);
  await trigger.deliver(source, delivery, false);
  await trigger.deliver(source, retry, true);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.stateId, "state-paperclip");
  assert.equal(decisions.length, 0);

  const [unmatched] = await trigger.select({
    ...source,
    museRun: { scheduleId: "other", runId: "run-2" },
  });
  assert.ok(unmatched?.kind === "spawn");
  assert.equal(unmatched.watcherId, fallback.id);

  const conflicting = watcherSetup([], {
    watcher: linked,
    otherWatchers: [{ ...linked, id: "dupe" }, fallback],
  });
  await assert.rejects(conflicting.trigger.select(source), /one matching Watcher/);
});

test("a follow-up in a watcher's open case goes to that case, not a new issue", async () => {
  const open: LinearIssue = {
    ...issue,
    id: "case-1",
    identifier: "LEON-700",
    title: "Paid collab with Brand",
    state: { id: "state-leon", name: "Awaiting Leon", type: "started" },
    projectId: WATCHER.id,
  };
  const { trigger, decisions, created, posts } = watcherSetup(["LEON-700"], { cases: [open] });
  const [delivery] = await trigger.select(inquiry);
  assert.ok(delivery && !delivery.kind);
  assert.equal(delivery.watcherId, WATCHER.id);
  assert.match(JSON.stringify(decisions[1]), /"open_cases":\[\{"id":"LEON-700"/);
  await trigger.deliver(inquiry, delivery, false);
  assert.equal(created.length, 0);
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /a possible follow-up for this case/);
});

test("nothing is opened when no watcher is for the message, or the watcher closed", async () => {
  const none = watcherSetup([{ skip: 0.9, unsure: 0.1 }]);
  assert.deepEqual(await none.trigger.select(inquiry), []);
  assert.deepEqual(none.asked, []);

  const closed = watcherSetup(["wake"]);
  const [delivery] = await closed.trigger.select(inquiry);
  assert.ok(delivery);
  closed.setWatcher({ ...WATCHER, status: { name: "Completed", type: "completed" } });
  await closed.trigger.deliver(inquiry, delivery, false);
  assert.equal(closed.created.length, 0);

  const without = watcherSetup([], { watcher: null });
  assert.deepEqual(await without.trigger.select({ ...inquiry, text: "Unrelated" }), []);
  assert.equal(without.decisions.length, 1);
});

test("a case title is the email's subject, else the first line", () => {
  assert.equal(caseTitle(inquiry.text, "x"), "Paid collab with Brand for your TikTok");
  assert.equal(
    caseTitle("Just one line about <https://a.example|a link>", "x"),
    "Just one line about a link",
  );
  assert.equal(
    caseTitle("", "New case for Content Sponsorships"),
    "New case for Content Sponsorships",
  );
});
