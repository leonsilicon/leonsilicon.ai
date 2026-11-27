import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionsClient } from "@-/ai.leonsilicon.services.feed-common";
import type {
  LinearIssue,
  LinearProjectText,
  NewIssue,
  SlackCall,
  WatcherTrigger,
} from "@-/ai.leonsilicon.services.slack22linear";
import {
  Autotrigger,
  caseTitle,
  feedEvent,
  feedMessage,
  museRun,
  type FeedMessage,
} from "@-/ai.leonsilicon.services.autotrigger";

const SOURCE = "C01234567";
const TS = "1795521000.000002";
const ROOT_TS = "1795521000.000001";
const LINK = "https://example.slack.com/archives/C01234567/p1795521000000002";
const HERMES = "U01234567";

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
  assert.deepEqual(await feedMessage(parsed, slack("feed-gmail"), new Map(), []), message);
  assert.equal(await feedMessage(parsed, slack("general"), new Map(), []), null);
  assert.equal(await feedMessage(parsed, slack("feed-flagged"), new Map(), []), null);
  assert.equal(await feedMessage(parsed, slack("feed-gmail"), new Map(), [SOURCE]), null);
  assert.equal(
    await feedMessage(parsed, slack("feed-gmail", { is_ext_shared: true }), new Map(), []),
    null,
  );
});

const WATCHER: LinearIssue = {
  ...issue,
  id: "watcher-sponsorships",
  identifier: "LEON-2",
  title: "Content Sponsorships",
  url: "https://linear.app/example/issue/LEON-2",
  projectId: "project-sponsorships",
  state: { id: "watcher", name: "Watcher", type: "backlog" },
  description:
    "New sponsorship or paid collaboration inquiries in #feed-gmail. Reply with the standard quote: US$1,000 per TikTok. Never offer Instagram.",
};

const ROUTINE: LinearProjectText = {
  id: "routine-tripod",
  name: "Prep camera gear",
  url: "https://linear.app/example/project/prep-camera-gear",
  status: { name: "Routine", type: "backlog" },
  slackChannelId: null,
  teamKeys: ["LEON"],
  createdAt: 0,
  gone: false,
  summary: "Set up camera gear",
  content: "Muse routine: tripod\n\nPack the tripod and camera.",
};

const inquiry: FeedMessage = {
  channel: SOURCE,
  name: "feed-gmail",
  ts: TS,
  threadTs: null,
  text: `<@${HERMES}> *New email* from Brand Partnerships <deals@brand.example>\n*Paid collab with Brand for your TikTok*\nto leon · Nov 25, 4:10 PM EST · <https://mail.google.com/x|open in Gmail>\n\nHi Leon, we'd love to sponsor a TikTok. What are your rates?`,
  files: [],
};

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

function setup({
  answer = "LEON-2",
  confidence = 0.98,
  watchers = [WATCHER],
  routines = [] as LinearProjectText[],
} = {}) {
  const asked: unknown[] = [];
  const created = new Map<string, NewIssue>();
  const reactivated: WatcherTrigger[] = [];
  const client: DecisionsClient = {
    decisions: {
      async create(body) {
        asked.push(body);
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
  const slack: SlackCall = async (method) => {
    if (method === "chat.getPermalink") return { ok: true, permalink: LINK };
    if (method === "conversations.replies")
      return {
        ok: true,
        messages: [
          { ts: ROOT_TS, text: "Any news on the application?" },
          { ts: TS, text: message.text },
        ],
      };
    throw new Error(`unexpected ${method}`);
  };
  const issueFromInput = (input: NewIssue): LinearIssue => ({
    ...issue,
    id: input.id,
    title: input.title,
    description: input.description,
    projectId: input.projectId,
    parentId: input.parentId,
    state: { id: input.stateId, name: input.stateId, type: "backlog" },
  });
  const trigger = new Autotrigger({
    apiKey: "",
    client,
    slack,
    status: "Watcher",
    legacyState: "Awaiting Trigger",
    routineStatus: "Routine",
    routineState: "Routine",
    hermesState: "Awaiting Hermes",
    teamKey: "LEON",
    timeZone: "America/Toronto",
    reactivate: async (_, request) => {
      reactivated.push(request);
    },
    linear: {
      issuesInState: async (_, state) => watchers.filter((item) => item.state.name === state),
      issue: async (id) => {
        const input = created.get(id);
        return input ? issueFromInput(input) : (watchers.find((item) => item.id === id) ?? null);
      },
      updateIssue: async () => {
        throw new Error("unexpected issue update");
      },
      projectsInStatus: async (_, status) => routines.filter((item) => item.status.name === status),
      projectText: async (id) => routines.find((item) => item.id === id) ?? null,
      team: async () => ({
        id: "team-leon",
        states: [
          { id: "Routine", name: "Routine", type: "backlog" },
          { id: "Awaiting Hermes", name: "Awaiting Hermes", type: "started" },
        ],
      }),
      createIssue: async (input) => {
        if (created.has(input.id)) throw new Error("Entity already exists");
        created.set(input.id, input);
        return issueFromInput(input);
      },
    },
  });
  return { trigger, asked, created, reactivated };
}

test("a matching feed event queues reactivation of the same Watcher issue", async () => {
  const { trigger, asked, created, reactivated } = setup();
  const delivery = await trigger.select(inquiry);
  assert.ok(delivery?.kind === "reactivate");
  assert.equal(delivery.issueId, WATCHER.id);
  assert.match(JSON.stringify(asked), /New sponsorship or paid collaboration inquiries/);
  await trigger.deliver(inquiry, delivery);
  assert.equal(reactivated[0]?.issueId, WATCHER.id);
  assert.equal(reactivated[0]?.permalink, LINK);
  assert.equal(created.size, 0);
});

test("an existing wait still matches through cutover and uses earlier reply context", async () => {
  const { trigger, asked } = setup({ watchers: [issue], answer: "LEON-1" });
  const delivery = await trigger.select(message);
  assert.ok(delivery?.kind === "reactivate");
  assert.equal(delivery.issueId, issue.id);
  assert.match(JSON.stringify(asked), /Any news on the application/);
  assert.match(JSON.stringify(asked), /App Review/);
});

test("no match, low confidence, archived, expired and active issues do not reactivate", async () => {
  for (const options of [
    { answer: "no_match" },
    { confidence: 0.4 },
    { watchers: [{ ...WATCHER, archivedAt: "2026-11-27" }] },
    {
      watchers: [
        {
          ...WATCHER,
          description: '### AutoLinear workflow\n\n```json\n{"stop":"2020-01-01"}\n```',
        },
      ],
    },
    { watchers: [{ ...WATCHER, state: { id: "Executing", name: "Executing", type: "started" } }] },
  ])
    assert.equal(await setup(options).trigger.select(inquiry), null);
});

const museMessage = {
  ...inquiry,
  name: "feed-muse",
  text: "Muse reminder due: Bring the tripod\nMuse schedule: tripod\nMuse run: run-1",
};

test("only a top-level #feed-muse post from Hermes carries a scheduled run", async () => {
  const bot = { user: HERMES, bot_id: "B01234567" };
  assert.deepEqual(museRun(museMessage, bot, HERMES), { scheduleId: "tripod", runId: "run-1" });
  assert.equal(museRun(museMessage, { user: HERMES }, HERMES), undefined);
  assert.equal(museRun({ ...museMessage, threadTs: ROOT_TS }, bot, HERMES), undefined);
  assert.equal(await setup().trigger.select(museMessage), null);
});

test("a specifically linked one-time reminder reactivates its Watcher", async () => {
  const linked = { ...WATCHER, description: "Muse schedule: tripod" };
  const { trigger, reactivated, created } = setup({ watchers: [linked] });
  const source = { ...museMessage, museRun: { scheduleId: "tripod", runId: "run-1" } };
  const delivery = await trigger.select(source);
  assert.ok(delivery?.kind === "reactivate");
  await trigger.deliver(source, delivery);
  assert.equal(reactivated[0]?.issueId, linked.id);
  assert.equal(created.size, 0);
});

test("the fallback Watcher opens one issue per otherwise unlinked one-time reminder", async () => {
  const fallback = { ...WATCHER, description: "Muse schedule: \\*" };
  const { trigger, created } = setup({ watchers: [fallback] });
  const source = { ...museMessage, museRun: { scheduleId: "tripod", runId: "run-1" } };
  const delivery = await trigger.select(source);
  assert.ok(delivery?.kind === "spawn");
  await trigger.deliver(source, delivery);
  await trigger.deliver(source, delivery);
  assert.equal(created.size, 1);
  assert.equal(created.get(delivery.issueId)?.parentId, fallback.id);
});

test("a recurring run files work under the persistent Routine task", async () => {
  const source = {
    ...museMessage,
    text: museMessage.text.replace("reminder", "routine"),
    museRun: { scheduleId: "tripod", runId: "run-1" },
  };
  await assert.rejects(setup().trigger.select(source), /no linked Routine project/);
  const { trigger, created } = setup({ routines: [ROUTINE] });
  const delivery = await trigger.select(source);
  assert.ok(delivery?.kind === "spawn");
  assert.match(delivery.description, /Pack the tripod and camera/);
  await trigger.deliver(source, delivery);
  await trigger.deliver(source, delivery);
  assert.equal(created.size, 2);
  const run = created.get(delivery.issueId);
  assert.equal(run?.projectId, ROUTINE.id);
  assert.equal(run?.stateId, "Awaiting Hermes");
  const tracker = created.get(run!.parentId!);
  assert.equal(tracker?.stateId, "Routine");
  assert.equal(tracker?.projectId, ROUTINE.id);
  assert.match(tracker!.description, /Muse routine: `tripod`/);
});
