import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "#config";
import { issueWorkflow } from "#format";
import { IssueMetadata } from "#issue-metadata";
import type {
  IssueUpdate,
  LinearApi,
  LinearComment,
  LinearIssue,
  LinearProject,
  NewIssue,
  ProjectChannelSettings,
} from "#linear";
import { SlackError, type SlackCall, type SlackParams } from "#slack";
import { Store, type Sql, type SqlValue } from "#store";
import {
  ADOPT_WAIT_MS,
  autolinearIssueId,
  PROJECT_GRACE_MS,
  Sync,
  type Adoption,
  type CommandJob,
  watcherContentId,
} from "#sync";

const LEON = "U0LEON00001";
const HERMES = "U0HERMES001";
const BOT = "U0SYNCBOT1";
/** The retired AutoLinear bot, used to test that old commands are ignored. */
const AUTO = "U0AUTOLIN01";
/** Linear's own Slack app, which creates and owns project channels. */
const LINEAR_BOT = "U0LINEARBOT";

const STATES: LinearIssue["state"][] = [
  "Awaiting Init:unstarted",
  "Awaiting Clarification:backlog",
  "Awaiting Date:unstarted",
  "Awaiting Start:unstarted",
  "Executing:started",
  "Awaiting Hermes:started",
  "Awaiting Leon:started",
  "Watcher:backlog",
  "Routine:backlog",
  "Awaiting Trigger:started",
  "Done:completed",
  "Canceled:canceled",
].map((s) => {
  const [name, type] = s.split(":") as [string, string];
  return { id: `state-${name}`, name, type, color: type === "started" ? "#f2c94c" : "#5e6ad2" };
});
const state = (name: string) => STATES.find((s) => s.name === name)!;

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query: string, ...params: SqlValue[]) => db.prepare(query).all(...params) as never,
  };
}

/** Linear's side of a project channel: it creates a public channel and invites project members. */
type MakeChannel = (name: string) => { id: string };

function fakeLinear(makeChannel: MakeChannel, now: () => number = Date.now) {
  const issues = new Map<string, LinearIssue>();
  /** When each issue's status last changed, as Linear's history would say. */
  const statusChanged = new Map<string, number>();
  const projects = new Map<string, LinearProject>();
  const channelRequests: { projectId: string; name: string; integrationId: string }[] = [];
  const linearSide = {
    settings: { integrationId: "int-slack", prefix: "project-" } as ProjectChannelSettings | null,
    /** When true, Linear accepts a request but the channel doesn't appear until `finish`. */
    slow: false,
    pending: [] as { projectId: string; name: string }[],
  };
  const finish = () => {
    for (const { projectId, name } of linearSide.pending.splice(0))
      projects.get(projectId)!.slackChannelId = makeChannel(name).id;
  };
  const comments = new Map<string, LinearComment>();
  const created: { id: string; issueId: string; body: string; parentId?: string }[] = [];
  const updates: { id: string; input: IssueUpdate }[] = [];
  const newIssues: NewIssue[] = [];
  const archivedStates = new Set<string>();
  const api: LinearApi = {
    issue: async (id) =>
      issues.get(id) ?? [...issues.values()].find((i) => i.identifier === id) ?? null,
    comment: async (id) => comments.get(id) ?? null,
    openIssues: async () =>
      [...issues.values()].filter(
        (i) => !["completed", "canceled", "duplicate"].includes(i.state.type),
      ),
    issuesInState: async (team, name) =>
      [...issues.values()].filter((i) => i.teamKey === team && i.state.name === name),
    states: async () => STATES.filter((item) => !archivedStates.has(item.id)),
    archiveWorkflowState: async (id) => {
      assert.ok(![...issues.values()].some((issue) => issue.state.id === id && !issue.archivedAt));
      archivedStates.add(id);
    },
    createIssue: async (input) => {
      if (issues.has(input.id)) throw new Error("Entity already exists");
      newIssues.push(input);
      const number = Math.max(400, ...[...issues.values()].map((i) => i.number)) + 1;
      const issue: LinearIssue = {
        id: input.id,
        identifier: `LEON-${number}`,
        number,
        title: input.title,
        url: `https://linear.app/leonsilicon/issue/LEON-${number}`,
        description: input.description,
        priority: 0,
        state: STATES.find((s) => s.id === input.stateId)!,
        teamKey: "LEON",
        dueDate: null,
      };
      issues.set(issue.id, issue);
      return { ...issue };
    },
    createComment: async (input) => {
      created.push(input);
      comments.set(input.id, {
        id: input.id,
        body: input.body,
        issueId: input.issueId,
        parentId: input.parentId ?? null,
        authorName: "Hermes",
        authorAvatar: null,
      });
    },
    updateComment: async (id, body) => {
      comments.get(id)!.body = body;
    },
    lastStatusChange: async (id) => statusChanged.get(id) ?? null,
    updateIssue: async (id, input) => {
      updates.push({ id, input });
      const issue = issues.get(id)!;
      if (input.stateId) {
        issue.state = STATES.find((s) => s.id === input.stateId)!;
        statusChanged.set(id, now());
      }
      if ("dueDate" in input) issue.dueDate = input.dueDate ?? null;
      if ("description" in input) issue.description = input.description ?? null;
    },
    project: async (id) => projects.get(id) ?? null,
    openProjects: async (team, closed) =>
      [...projects.values()].filter(
        (p) => p.teamKeys.includes(team) && !p.gone && !closed.includes(p.status.type),
      ),
    closedProjectChannels: async (team, closed) =>
      [...projects.values()].flatMap((p) =>
        p.slackChannelId && p.teamKeys.includes(team) && (p.gone || closed.includes(p.status.type))
          ? [p.slackChannelId]
          : [],
      ),
    projectChannelSettings: async () => linearSide.settings,
    createProjectChannel: async (input) => {
      channelRequests.push(input);
      linearSide.pending.push({ projectId: input.projectId, name: input.name });
      if (!linearSide.slow) finish();
    },
  };
  const addProject = (
    name: string,
    status = "Backlog:backlog",
    createdAt = Date.UTC(2026, 10, 1),
  ) => {
    const [statusName, type] = status.split(":") as [string, string];
    const project: LinearProject = {
      id: `project-${projects.size + 1}`,
      name,
      url: `https://linear.app/leonsilicon/project/${projects.size + 1}`,
      status: { name: statusName, type },
      slackChannelId: null,
      teamKeys: ["LEON"],
      createdAt,
      gone: false,
    };
    projects.set(project.id, project);
    return project;
  };
  const addIssue = (
    number: number,
    title: string,
    status: string,
    description = "",
    id = `issue-${number}`,
  ) => {
    const issue: LinearIssue = {
      id,
      identifier: `LEON-${number}`,
      number,
      title,
      url: `https://linear.app/leonsilicon/issue/LEON-${number}`,
      description,
      priority: 0,
      state: state(status),
      teamKey: "LEON",
      dueDate: null,
    };
    issues.set(issue.id, issue);
    return issue;
  };
  return {
    api,
    issues,
    comments,
    created,
    updates,
    newIssues,
    addIssue,
    projects,
    addProject,
    channelRequests,
    linearSide,
    finish,
  };
}

interface Channel {
  id: string;
  name: string;
  private: boolean;
  archived: boolean;
  members: Set<string>;
  topic: string;
  /** A DM's other person, seen from Leon's side. */
  im?: string;
}

interface Post {
  channel: string;
  ts: string;
  text: string;
  username?: string;
  thread_ts?: string;
  by: string;
  /** The author's user ID. */
  user: string;
  client_msg_id?: string;
  blocks?: unknown[];
  files?: { name?: string; title?: string; permalink?: string }[];
}

/** One Slack seen two ways: the sync's bot and Leon's web session. */
function fakeSlack() {
  const channels: Channel[] = [];
  const sections: { id: string; name: string; type: string; channelIds: string[] }[] = [
    { id: "L-stars", name: "", type: "stars", channelIds: [] },
    { id: "L-channels", name: "Channels", type: "channels", channelIds: [] },
  ];
  const posts: Post[] = [];
  const reactions: { channel: string; ts: string; name: string; by: string }[] = [];
  const calls: { who: string; method: string; params: SlackParams }[] = [];
  /** Makes the next matching call fail with a Slack error, once. */
  const failures: { who: string; method: string; code: string }[] = [];
  /** Leon's starred channels. Slack keeps them apart from custom sections: a channel can be in both. */
  const stars = new Set<string>();
  let seq = 0;
  const find = (id: unknown) => {
    const c = channels.find((ch) => ch.id === id);
    if (!c) throw new SlackError("x", "channel_not_found");
    return c;
  };
  const client =
    (who: "bot" | "leon" | "autolinear"): SlackCall =>
    async (method, params = {}) => {
      calls.push({ who, method, params });
      const failure = failures.findIndex((f) => f.who === who && f.method === method);
      if (failure >= 0) throw new SlackError(method, failures.splice(failure, 1)[0]!.code);
      const me = who === "bot" ? BOT : who === "autolinear" ? AUTO : LEON;
      const member = (c: Channel) => {
        if (!c.members.has(me)) throw new SlackError(method, "not_in_channel");
      };
      switch (method) {
        case "auth.test":
          return { ok: true, user_id: me };
        case "users.info":
          return {
            ok: true,
            user: {
              name: "leon",
              profile: {
                display_name:
                  params.user === LEON ? "Leon" : params.user === HERMES ? "Hermes" : "Someone",
              },
            },
          };
        case "conversations.create": {
          if (channels.some((c) => c.name === params.name))
            throw new SlackError(method, "name_taken");
          const c: Channel = {
            id: `C${++seq}`,
            name: String(params.name),
            private: params.is_private === true,
            archived: false,
            members: new Set([me]),
            topic: "",
          };
          channels.push(c);
          return { ok: true, channel: { id: c.id } };
        }
        case "conversations.invite": {
          const c = find(params.channel);
          member(c);
          const users = String(params.users).split(",");
          if (users.some((u) => c.members.has(u)))
            throw new SlackError(method, "already_in_channel");
          for (const u of users) c.members.add(u);
          return { ok: true };
        }
        case "conversations.join": {
          const c = find(params.channel);
          if (c.private) throw new SlackError(method, "method_not_supported_for_channel_type");
          if (c.archived) throw new SlackError(method, "is_archived");
          c.members.add(me);
          return { ok: true };
        }
        case "conversations.list":
          return {
            ok: true,
            channels: channels
              .filter((c) => !c.private || c.members.has(me))
              .map((c) => ({
                id: c.id,
                name: c.name,
                is_archived: c.archived,
                is_private: c.private,
              })),
          };
        case "conversations.setPurpose":
          member(find(params.channel));
          return { ok: true };
        case "conversations.setTopic": {
          const c = find(params.channel);
          member(c);
          c.topic = String(params.topic);
          return { ok: true };
        }
        case "conversations.archive": {
          const c = find(params.channel);
          member(c);
          if (c.archived) throw new SlackError(method, "already_archived");
          c.archived = true;
          return { ok: true };
        }
        case "conversations.unarchive":
          find(params.channel).archived = false;
          return { ok: true };
        case "conversations.rename":
          find(params.channel).name = String(params.name);
          return { ok: true };
        case "stars.add":
          if (stars.has(String(params.channel))) throw new SlackError(method, "already_starred");
          stars.add(String(params.channel));
          return { ok: true };
        case "stars.remove":
          if (!stars.delete(String(params.channel))) throw new SlackError(method, "not_starred");
          return { ok: true };
        case "chat.postMessage": {
          const c = find(params.channel);
          member(c);
          if (c.archived) throw new SlackError(method, "is_archived");
          const ts = `1794000000.${String(++seq).padStart(6, "0")}`;
          posts.push({
            channel: c.id,
            ts,
            text: String(params.text),
            username: params.username as string | undefined,
            thread_ts: params.thread_ts as string | undefined,
            by: who,
            user: me,
            client_msg_id: params.client_msg_id as string | undefined,
          });
          return { ok: true, ts };
        }
        case "chat.update": {
          const p = posts.find((m) => m.ts === params.ts && m.channel === params.channel);
          if (!p) throw new SlackError(method, "message_not_found");
          if (p.user !== me) throw new SlackError(method, "cant_update_message");
          p.text = String(params.text);
          if (params.blocks) p.blocks = JSON.parse(String(params.blocks)) as unknown[];
          return { ok: true };
        }
        case "reactions.get": {
          const c = find(params.channel);
          member(c);
          const message = posts.find((p) => p.channel === c.id && p.ts === params.timestamp);
          if (!message) throw new SlackError(method, "message_not_found");
          return { ok: true, message: structuredClone(message) };
        }
        case "reactions.add": {
          const c = find(params.channel);
          member(c);
          if (c.archived) throw new SlackError(method, "is_archived");
          const reaction = {
            channel: c.id,
            ts: String(params.timestamp),
            name: String(params.name),
          };
          if (
            reactions.some(
              (r) => JSON.stringify({ ...r, by: who }) === JSON.stringify({ ...reaction, by: who }),
            )
          )
            throw new SlackError(method, "already_reacted");
          reactions.push({ ...reaction, by: who });
          return { ok: true };
        }
        case "chat.getPermalink":
          return {
            ok: true,
            permalink: `https://leonsilicon.slack.com/archives/${params.channel}/p${String(params.message_ts).replace(".", "")}`,
          };
        case "conversations.info": {
          const c = find(params.channel);
          return {
            ok: true,
            channel: c.im
              ? { id: c.id, is_im: true, user: c.im }
              : { id: c.id, name: c.name, is_private: c.private, topic: { value: c.topic } },
          };
        }
        case "conversations.history": {
          const c = find(params.channel);
          member(c);
          const within = (m: Post) =>
            m.channel === c.id &&
            (!m.thread_ts || m.thread_ts === m.ts) &&
            (!params.oldest || m.ts >= String(params.oldest)) &&
            (!params.latest || m.ts <= String(params.latest));
          return { ok: true, messages: structuredClone(posts.filter(within).reverse()) };
        }
        case "conversations.replies": {
          const c = find(params.channel);
          member(c);
          const root = posts.find((m) => m.channel === c.id && m.ts === params.ts);
          if (!root) throw new SlackError(method, "thread_not_found");
          const replies = posts.filter(
            (m) =>
              m.channel === c.id &&
              m.thread_ts === root.ts &&
              m.ts !== root.ts &&
              (!params.oldest || m.ts >= String(params.oldest)) &&
              (!params.latest || m.ts <= String(params.latest)),
          );
          return {
            ok: true,
            messages: structuredClone([root, ...replies].slice(0, Number(params.limit ?? 100))),
          };
        }
        case "users.channelSections.list": {
          return {
            ok: true,
            channel_sections: sections.map((s, i) => ({
              channel_section_id: s.id,
              name: s.name,
              type: s.type,
              next_channel_section_id: sections[i + 1]?.id ?? null,
              channel_ids_page: { channel_ids: [...s.channelIds] },
            })),
          };
        }
        case "users.channelSections.create": {
          const s = {
            id: `L${++seq}`,
            name: String(params.name),
            type: "standard",
            channelIds: [] as string[],
          };
          // Like Slack: `create` can't insert above the topmost section, so it lands below it.
          const at = params.next_channel_section_id
            ? sections.findIndex((x) => x.id === params.next_channel_section_id)
            : sections.length;
          sections.splice(Math.max(at, 1), 0, s);
          return { ok: true, channel_section_id: s.id };
        }
        case "users.channelSections.set": {
          const at = sections.findIndex((x) => x.id === params.channel_section_id);
          const [moved] = sections.splice(at, 1);
          sections.splice(
            sections.findIndex((x) => x.id === params.next_channel_section_id),
            0,
            moved!,
          );
          return { ok: true };
        }
        case "users.channelSections.delete": {
          sections.splice(
            sections.findIndex((s) => s.id === params.channel_section_id),
            1,
          );
          return { ok: true };
        }
        case "users.channelSections.channels.bulkUpdate": {
          for (const r of JSON.parse(String(params.remove ?? "[]")) as {
            channel_section_id: string;
            channel_ids: string[];
          }[]) {
            const s = sections.find((x) => x.id === r.channel_section_id)!;
            s.channelIds = s.channelIds.filter((id) => !r.channel_ids.includes(id));
          }
          for (const r of JSON.parse(String(params.insert ?? "[]")) as {
            channel_section_id: string;
            channel_ids: string[];
          }[])
            sections.find((x) => x.id === r.channel_section_id)!.channelIds.push(...r.channel_ids);
          return { ok: true };
        }
        default:
          throw new Error(`fake Slack has no ${method}`);
      }
    };
  const sectionOf = (channelId: string) =>
    sections.find((s) => s.type === "standard" && s.channelIds.includes(channelId))?.name ?? null;
  const order = () => sections.filter((s) => s.type === "standard").map((s) => s.name);
  const addLeonChannel = (name: string) => {
    const c: Channel = {
      id: `C${++seq}`,
      name,
      private: true,
      archived: false,
      members: new Set([LEON, HERMES]),
      topic: "",
    };
    channels.push(c);
    return c;
  };
  /** Leon's DM with someone, as his session sees it. */
  const addDm = (with_: string) => {
    const c: Channel = {
      id: `D${++seq}`,
      name: "",
      private: true,
      archived: false,
      members: new Set([LEON, with_]),
      topic: "",
      im: with_,
    };
    channels.push(c);
    return c;
  };
  /** A message someone wrote, as it sits in Slack. */
  const say = (channel: string, user: string, text: string, extra: Partial<Post> = {}) => {
    const post: Post = {
      channel,
      ts: `1794000000.${String(++seq).padStart(6, "0")}`,
      text,
      by: user === LEON ? "leon" : user,
      user,
      ...extra,
    };
    posts.push(post);
    return post;
  };
  /** A public channel made by Linear's Slack app, with the members Linear invited. */
  const addLinearChannel = (name: string, members = [LEON]) => {
    if (channels.some((c) => c.name === name)) throw new SlackError("x", "name_taken");
    const c: Channel = {
      id: `C${++seq}`,
      name,
      private: false,
      archived: false,
      members: new Set([LINEAR_BOT, ...members]),
      topic: "",
    };
    channels.push(c);
    return c;
  };
  return {
    bot: client("bot"),
    session: client("leon"),
    autolinear: client("autolinear"),
    channels,
    sections,
    stars,
    posts,
    reactions,
    calls,
    sectionOf,
    order,
    addLeonChannel,
    addLinearChannel,
    addDm,
    say,
    failures,
  };
}

function setup(now = Date.UTC(2026, 10, 18, 20, 0)) {
  const slack = fakeSlack();
  const clock = { now };
  const linear = fakeLinear(
    (name) => slack.addLinearChannel(name),
    () => clock.now,
  );
  const sql = memorySql();
  const store = new Store(sql);
  const issueMetadata = new IssueMetadata(sql);
  /** What the sync logged, as [event, fields]. */
  const logs: [string, Record<string, unknown> | undefined][] = [];
  const sync = new Sync({
    config: loadConfig({
      SLACK_LEON_USER_ID: LEON,
      SLACK_HERMES_USER_ID: HERMES,
    }),
    store,
    issueMetadata,
    linear: linear.api,
    bot: slack.bot,
    session: slack.session,
    now: () => clock.now,
    sleep: async () => {},
    log: (event, fields) => logs.push([event, fields]),
  });
  /** Runs every queued job that is due by the clock, as the Durable Object's alarm does. */
  const drain = async () => {
    for (let round = 0; round < 20; round++) {
      const jobs = store.dueJobs(clock.now, 50);
      if (!jobs.length) return;
      for (const job of jobs) {
        await sync.run(job.kind, JSON.parse(job.payload));
        store.finish(job.id);
      }
    }
    throw new Error("the queue never settled");
  };
  return { linear, slack, store, sync, clock, drain, issueMetadata, logs };
}

const issueHook = (id: string, action = "update") => ({ action, type: "Issue", data: { id } });
const commentHook = (id: string, action = "create") => ({ action, type: "Comment", data: { id } });
const projectHook = (id: string, action = "update") => ({ action, type: "Project", data: { id } });

test("a new issue gets a public channel, an intro and its status section", async () => {
  const { linear, slack, sync } = setup();
  linear.addIssue(
    380,
    "Stop San Francisco Optometry email reminders",
    "Awaiting Start",
    "## Goal\n**Stop** them.",
  );
  await sync.run("linear", issueHook("issue-380", "create"));

  const channel = slack.channels[0]!;
  assert.equal(channel.name, "leon-380-stop-san-francisco-optometry-email-reminders");
  assert.equal(channel.private, false);
  assert.deepEqual([...channel.members].sort(), [BOT, HERMES, LEON].sort());
  assert.equal(channel.topic, "");
  assert.equal(slack.sectionOf(channel.id), "Awaiting Start");
  const intro = slack.posts[0]!;
  assert.match(
    intro.text,
    /^\*<https:\/\/linear\.app\/leonsilicon\/issue\/LEON-380\|LEON-380: Stop San Francisco Optometry email reminders>\* · Awaiting Start/,
  );
  assert.match(intro.text, /\*Goal\*\n\*Stop\* them\./);
  assert.match(
    intro.text,
    new RegExp(`<@${HERMES}> LEON-380 is now Awaiting Start: please pick it up\\.`),
  );

  // A redelivered webhook changes nothing.
  await sync.run("linear", issueHook("issue-380"));
  assert.equal(slack.channels.length, 1);
  assert.equal(slack.posts.length, 1);
});

test("status moves post a message, mention the right party and move the section", async () => {
  const { linear, slack, sync } = setup();
  const issue = linear.addIssue(205, "switch to rogers", "Executing");
  await sync.run("linear", issueHook(issue.id, "create"));
  const channel = slack.channels[0]!;
  channel.topic = "Notes from Slack";

  issue.state = state("Awaiting Leon");
  await sync.run("linear", issueHook(issue.id));
  assert.equal(slack.posts.at(-1)!.text, `*Executing* → *Awaiting Leon*\n<@${LEON}>`);
  assert.equal(slack.sectionOf(channel.id), "Awaiting Leon");
  assert.deepEqual(slack.order(), ["Awaiting Leon"], "the emptied Executing section is removed");

  issue.state = state("Awaiting Trigger");
  issue.title = "switch to rogers `{event: Rogers unlimited BYOD deal, stop: 2026-12-01}`";
  await sync.run("linear", issueHook(issue.id));
  assert.equal(slack.posts.at(-1)!.text, "*Awaiting Leon* → *Awaiting Trigger*");
  assert.equal(channel.topic, "Notes from Slack");
  assert.equal(
    channel.name,
    "leon-205-switch-to-rogers",
    "metadata alone doesn't rename the channel",
  );

  issue.state = state("Done");
  await sync.run("linear", issueHook(issue.id));
  assert.equal(slack.posts.at(-1)!.text, "*Awaiting Trigger* → *Done*");
  assert.equal(channel.topic, "Notes from Slack");
  assert.equal(channel.archived, true);
  assert.equal(slack.sectionOf(channel.id), null);
  assert.deepEqual(slack.order(), ["Watchers"], "the dedicated Watchers section stays available");

  // Reopening brings the same channel back.
  issue.state = state("Executing");
  await sync.run("linear", issueHook(issue.id));
  assert.equal(channel.archived, false);
  assert.equal(slack.channels.length, 1);
  assert.equal(slack.posts.at(-1)!.text, "*Done* → *Executing*");
  assert.equal(slack.sectionOf(channel.id), "Executing");
});

test("title edits keep the original channel and a new follow-up gets its own channel", async () => {
  const { linear, slack, store, sync } = setup();
  const original = linear.addIssue(55, "Apply for Wispr Flow student discount", "Executing");
  await sync.run("linear", issueHook(original.id, "create"));
  const originalChannel = store.issue(original.id)!.channelId;

  original.title =
    "[AWAITING: Grok Bot Slack delivery configuration] Apply for Wispr Flow student discount";
  await sync.run("linear", issueHook(original.id));
  original.title = "[AWAITING: Wispr support ticket 281896] Apply for Wispr Flow student discount";
  await sync.run("linear", issueHook(original.id));

  const followUp = linear.addIssue(
    56,
    "Follow up on Wispr support ticket 281896",
    "Awaiting Trigger",
  );
  await sync.run("linear", issueHook(followUp.id, "create"));

  assert.equal(
    slack.calls.some(({ method }) => method === "conversations.rename"),
    false,
  );
  assert.equal(store.issue(original.id)!.channelId, originalChannel);
  assert.equal(slack.channels[0]!.name, "leon-55-apply-for-wispr-flow-student-discount");
  assert.equal(slack.channels[1]!.name, "leon-56-follow-up-on-wispr-support-ticket-281896");
});

test("sections are created in the configured order", async () => {
  const { linear, slack, sync } = setup();
  for (const [n, s] of [
    [1, "Executing"],
    [2, "Awaiting Date"],
    [3, "Awaiting Leon"],
    [4, "Watcher"],
    [5, "Routine"],
  ] as const) {
    linear.addIssue(n, `task ${n}`, s);
    await sync.run("linear", issueHook(`issue-${n}`, "create"));
  }
  assert.deepEqual(slack.order(), [
    "Awaiting Leon",
    "Watchers",
    "Routines",
    "Executing",
    "Awaiting Date",
  ]);
  assert.equal(slack.sections[0]!.name, "Awaiting Leon", "the managed block sits at the top");
});

test("comments mirror both ways, threads included, without echoing", async () => {
  const { linear, slack, sync, store } = setup();
  const issue = linear.addIssue(
    330,
    "Get UofT Creators Club recognized at St. George",
    "Awaiting Leon",
  );
  await sync.run("linear", issueHook(issue.id, "create"));
  const channel = slack.channels[0]!;

  // Linear → Slack, as the comment's author.
  linear.comments.set("c1", {
    id: "c1",
    body: "Need a **St. George** lead.",
    issueId: issue.id,
    parentId: null,
    authorName: "Hermes",
    authorAvatar: "https://a/h.png",
  });
  await sync.run("linear", commentHook("c1"));
  const mirrored = slack.posts.at(-1)!;
  assert.deepEqual(
    [mirrored.text, mirrored.username, mirrored.thread_ts],
    ["Need a *St. George* lead.", "Hermes", undefined],
  );

  // Slack → Linear: Leon answers in that message's thread.
  await sync.run("slack", {
    type: "message",
    channel: channel.id,
    user: LEON,
    text: "*Parth* can do it",
    ts: "1794100000.000001",
    thread_ts: mirrored.ts,
  });
  const reply = linear.created.at(-1)!;
  assert.equal(reply.body, "**Leon in Slack:** **Parth** can do it");
  assert.equal(reply.parentId, "c1");
  assert.equal(store.comment(reply.id)!.origin, "slack");

  // Linear's webhook for that comment isn't posted back to Slack.
  const before = slack.posts.length;
  await sync.run("linear", commentHook(reply.id));
  assert.equal(slack.posts.length, before);

  // A Linear reply lands in the Slack thread.
  linear.comments.set("c2", {
    id: "c2",
    body: "Thanks, updating.",
    issueId: issue.id,
    parentId: "c1",
    authorName: "Hermes",
    authorAvatar: null,
  });
  await sync.run("linear", commentHook("c2"));
  assert.equal(slack.posts.at(-1)!.thread_ts, mirrored.ts);

  // Edits follow in both directions.
  linear.comments.get("c1")!.body = "Need a *St. George* lead by Friday.";
  await sync.run("linear", commentHook("c1", "update"));
  assert.equal(
    slack.posts.find((p) => p.ts === mirrored.ts)!.text,
    "Need a _St. George_ lead by Friday.",
  );
  await sync.run("slack", {
    type: "message",
    subtype: "message_changed",
    channel: channel.id,
    ts: "1794100000.000009",
    message: { ts: "1794100000.000001", user: LEON, text: "*Parth* or Jad can do it" },
  });
  assert.equal(
    linear.comments.get(reply.id)!.body,
    "**Leon in Slack:** **Parth** or Jad can do it",
  );

  // A retried Slack event doesn't create a second comment.
  const count = linear.created.length;
  await sync.run("slack", {
    type: "message",
    channel: channel.id,
    user: LEON,
    text: "*Parth* can do it",
    ts: "1794100000.000001",
    thread_ts: mirrored.ts,
  });
  assert.equal(linear.created.length, count);
});

test("bots, system messages and unmapped channels stay out of Linear", async () => {
  const { linear, slack, sync } = setup();
  linear.addIssue(9, "x", "Executing");
  await sync.run("linear", issueHook("issue-9", "create"));
  const channel = slack.channels[0]!.id;
  for (const event of [
    { type: "message", channel, ts: "1.1", bot_id: "B1", text: "[FROM HERMES] update" },
    { type: "message", channel, ts: "1.2", user: LEON, subtype: "channel_join", text: "joined" },
    {
      type: "message",
      channel,
      ts: "1.3",
      user: LEON,
      text: "as Leon",
      client_msg_id: "de1e6a7e-0000-4000-8000-000000000000",
    },
    { type: "message", channel: "C-unmapped", ts: "1.4", user: LEON, text: "elsewhere" },
  ])
    await sync.run("slack", event);
  assert.equal(linear.created.length, 0);
});

const statusReaction = (channel: string, reaction: string, overrides = {}) => ({
  type: "reaction_added",
  user: HERMES,
  reaction,
  event_ts: "1794100001.000001",
  item_user: LEON,
  item: { type: "message", channel, ts: "1794100000.000001" },
  ...overrides,
});

/** Hermes's own post, as its Slack app sends it: a bot message under its user, often in a thread. */
const hermesSays = (channel: string, text: string, overrides: Record<string, unknown> = {}) => ({
  type: "message",
  channel,
  user: HERMES,
  bot_id: "B0HERMES01",
  text,
  ts: "1794100100.000001",
  thread_ts: "1794100000.000001",
  ...overrides,
});

test("a Linear comment that pings Leon pings him in Slack and moves nothing", async () => {
  const { linear, slack, sync } = setup();
  const issue = linear.addIssue(9, "x", "Executing");
  await sync.run("linear", issueHook(issue.id, "create"));
  const comment = (id: string, body: string) =>
    linear.comments.set(id, {
      id,
      body,
      issueId: issue.id,
      parentId: null,
      authorName: "Hermes",
      authorAvatar: null,
    });

  comment("c1", `<@${LEON}> can you approve the **draft**?`);
  await sync.run("linear", commentHook("c1"));
  assert.equal(slack.posts.at(-1)!.text, `<@${LEON}> can you approve the *draft*?`);
  comment("c1", `<@${LEON}> can you approve the draft? (typo fixed)`);
  await sync.run("linear", commentHook("c1", "update"));
  assert.equal(slack.posts.at(-1)!.text, `<@${LEON}> can you approve the draft? (typo fixed)`);
  assert.equal(issue.state.name, "Executing");
  assert.equal(linear.updates.length, 0);
});

test("Hermes's posts and edits cannot move or archive the issue", async () => {
  const { linear, slack, sync, drain } = setup();
  const issue = linear.addIssue(9, "x", "Executing");
  await sync.run("linear", issueHook(issue.id, "create"));
  const channel = slack.channels[0]!.id;
  for (const event of [
    hermesSays(channel, "Working on it."),
    hermesSays(channel, `<@${LEON}> please reauthorize the connector`),
    hermesSays(channel, `Done on my side. <@${LEON}|leon>, can you confirm?`, {
      ts: "3.3",
      subtype: "thread_broadcast",
    }),
    {
      type: "message",
      subtype: "message_changed",
      channel,
      ts: "5.9",
      message: { ts: "5.1", user: HERMES, bot_id: "B0HERMES01", text: `<@${LEON}> look` },
    },
    hermesSays(channel, `<@${HERMES}> note to self`),
    hermesSays(channel, `I'll tell <@${AUTO}> later`),
    hermesSays(channel, `Done.\n<@${AUTO}> move done`),
    hermesSays("C-unmapped", `<@${AUTO}> move done`),
    {
      type: "message",
      channel,
      ts: "4.1",
      user: BOT,
      bot_id: "B0SYNC",
      text: `<@${AUTO}> move done`,
    },
    {
      type: "message",
      channel,
      ts: "4.2",
      user: LEON,
      text: `<@${AUTO}> move done`,
      client_msg_id: "de1e6a7e-0000-4000-8000-000000000000",
    },
  ])
    await sync.run("slack", event);
  await drain();
  assert.equal(issue.state.name, "Executing");
  assert.equal(linear.updates.length, 0);
  assert.equal(linear.created.length, 0, "Hermes's posts aren't mirrored to Linear");
  assert.equal(slack.reactions.length, 0);
});

test("backfill adopts existing issue channels quietly and archives closed ones", async () => {
  const { linear, slack, sync, store } = setup();
  const open = slack.addLeonChannel("leon-315-migrate-instagram-payout-setup-from-us-to");
  const closed = slack.addLeonChannel("leon-5-get-uoft-creators-recognized-at-utsc");
  const other = slack.addLeonChannel("general");
  open.topic = "Notes from Slack";
  linear.addIssue(315, "Migrate Instagram payout setup from US to Canada", "Awaiting Leon");
  linear.addIssue(5, "Get UofT Creators recognized at UTSC", "Done");
  linear.addIssue(379, "Create UofT Creators Club membership signup form", "Awaiting Start");

  await sync.run("backfill", {});
  assert.equal(store.issue("issue-315")!.channelId, open.id);
  assert.ok(open.members.has(BOT));
  assert.equal(slack.sectionOf(open.id), "Awaiting Leon");
  assert.equal(open.topic, "Notes from Slack");
  assert.equal(closed.archived, true);
  assert.equal(other.archived, false);
  const created = slack.channels.find((c) => c.name.startsWith("leon-379-"))!;
  assert.equal(slack.sectionOf(created.id), "Awaiting Start");
  assert.ok(
    slack.posts.every(({ channel }) => ![open.id, closed.id, created.id].includes(channel)),
  );
});

const updateHook = (id: string, updatedFrom: Record<string, unknown>) => ({
  ...issueHook(id),
  updatedFrom,
});

/** 00:00 Toronto on 2026-12-01. */
const DEC_1 = Date.UTC(2026, 11, 1, 5, 0);

test("an Awaiting Date issue starts when its timer goes off, not before", async () => {
  const { linear, slack, sync, clock, store, drain } = setup(DEC_1 - 3600_000);
  const dated = linear.addIssue(10, "File taxes `{start: 2026-12-01}`", "Awaiting Date");
  await sync.run("linear", issueHook(dated.id, "create"));
  assert.equal(store.timer(`timer:${dated.id}`), DEC_1, "midnight in Toronto");

  clock.now = DEC_1 - 1;
  await drain();
  assert.equal(dated.state.name, "Awaiting Date");

  clock.now = DEC_1;
  await drain();
  assert.equal(dated.state.name, "Awaiting Start");
  assert.equal(dated.title, "File taxes `{start: 2026-12-01}`");
  assert.deepEqual(issueWorkflow(dated), {});
  assert.equal(store.timer(`timer:${dated.id}`), null, "nothing left to wait for");
  // Linear's webhook for the move then files the channel.
  await sync.run("linear", issueHook(dated.id));
  assert.equal(slack.sectionOf(store.issue(dated.id)!.channelId), "Awaiting Start");
});

test("an expired listener goes back to Leon with a comment, on its timer", async () => {
  const { linear, sync, clock, store, drain } = setup(DEC_1 - 60_000);
  const listener = linear.addIssue(
    205,
    "switch to rogers `{event: Rogers deal, stop: 2026-12-01T09:00:00-05:00}`",
    "Watcher",
  );
  await sync.run("linear", issueHook(listener.id, "create"));
  assert.equal(store.timer(`timer:${listener.id}`), Date.UTC(2026, 11, 1, 14, 0));

  clock.now = Date.UTC(2026, 11, 1, 14, 0);
  await drain();
  assert.equal(listener.state.name, "Awaiting Leon");
  assert.equal(
    listener.title,
    "switch to rogers `{event: Rogers deal, stop: 2026-12-01T09:00:00-05:00}`",
  );
  assert.deepEqual(issueWorkflow(listener), {});
  assert.match(
    linear.created.at(-1)!.body,
    /stop date \(2026-12-01T09:00:00-05:00\) passed .* Rogers deal/,
  );
});

test("a changed time replaces the timer, and leaving the status or closing clears it", async () => {
  const { linear, sync, clock, store, drain } = setup(DEC_1 - 86_400_000);
  const dated = linear.addIssue(10, "File taxes `{start: 2026-12-01}`", "Awaiting Date");
  await sync.run("linear", issueHook(dated.id, "create"));

  dated.title = "File taxes `{start: 2026-12-03}`";
  await sync.run("linear", issueHook(dated.id));
  assert.equal(store.timer(`timer:${dated.id}`), DEC_1 + 2 * 86_400_000);
  clock.now = DEC_1;
  await drain();
  assert.equal(dated.state.name, "Awaiting Date", "the old time no longer counts");

  dated.state = state("Executing");
  await sync.run("linear", issueHook(dated.id));
  assert.equal(store.timer(`timer:${dated.id}`), null, "a start only counts in Awaiting Date");

  dated.state = state("Awaiting Date");
  await sync.run("linear", issueHook(dated.id));
  dated.state = state("Done");
  await sync.run("linear", issueHook(dated.id));
  assert.equal(store.timer(`timer:${dated.id}`), null);
});

test("a due time in the title sets Linear's due date and posts in #feed-linear once, on time", async () => {
  const at = Date.UTC(2026, 11, 1, 22, 0); // 17:00 Toronto
  const { linear, slack, sync, clock, store, drain } = setup(at - 3600_000);
  const issue = linear.addIssue(
    401,
    "Send the invoice `{due: 2026-12-01T17:00:00-05:00}`",
    "Awaiting Leon",
  );
  await sync.run("linear", issueHook(issue.id, "create"));
  assert.equal(issue.dueDate, "2026-12-01", "Linear shows the day");
  assert.equal(store.timer(`timer:${issue.id}`), at);
  assert.ok(!slack.channels.some((c) => c.name === "feed-linear"), "made when first needed");

  clock.now = at;
  await drain();
  const feed = slack.channels.find((c) => c.name === "feed-linear")!;
  assert.equal(feed.private, false);
  assert.deepEqual([...feed.members].sort(), [BOT, HERMES, LEON].sort());
  const post = slack.posts.find((m) => m.channel === feed.id)!;
  assert.equal(
    post.text,
    `:date: Due: *<${issue.url}|LEON-401: Send the invoice>* · due Tue, Dec 1, 5:00 PM · Awaiting Leon · <#${store.issue(issue.id)!.channelId}>`,
  );
  assert.equal(store.timer(`timer:${issue.id}`), null);

  // Announced once: webhooks, the daily tick and another drain post nothing more.
  await sync.run("linear", issueHook(issue.id));
  await sync.run("tick", {});
  await drain();
  assert.equal(slack.posts.filter((m) => m.channel === feed.id).length, 1);
});

test("Linear's own due date alone goes off at midnight starting that day", async () => {
  const { linear, slack, sync, clock, store, drain } = setup(DEC_1 - 3600_000);
  const issue = linear.addIssue(402, "Renew passport", "Awaiting Leon");
  issue.dueDate = "2026-12-01";
  await sync.run("linear", updateHook(issue.id, { dueDate: null }));
  assert.equal(store.timer(`timer:${issue.id}`), DEC_1);
  assert.equal(issue.title, "Renew passport", "the title is left alone");

  clock.now = DEC_1;
  await drain();
  assert.match(
    slack.posts.at(-1)!.text,
    /^:date: Due: .*LEON-402: Renew passport.* · due Tue, Dec 1 · Awaiting Leon/,
  );
});

test("changing Linear's due date preserves the title and time of day; clearing it drops the timer", async () => {
  const { linear, sync, store } = setup(DEC_1 - 86_400_000);
  const title = "Pay rent `{due: 2026-12-01T17:00:00-05:00}`";
  const issue = linear.addIssue(403, title, "Executing", "Use the usual payment method.");
  await sync.run("linear", issueHook(issue.id, "create"));
  assert.equal(issue.dueDate, "2026-12-01");

  // Leon picks Dec 3 in Linear's date picker.
  issue.dueDate = "2026-12-03";
  await sync.run("linear", updateHook(issue.id, { dueDate: "2026-12-01" }));
  assert.equal(issue.title, title);
  assert.match(issue.description!, /^Use the usual payment method\./);
  assert.equal(issueWorkflow(issue).due, "2026-12-03T17:00:00-05:00");
  assert.equal(store.timer(`timer:${issue.id}`), Date.UTC(2026, 11, 3, 22, 0));
  // Its own webhook then finds the two agree.
  const writes = linear.updates.length;
  await sync.run("linear", updateHook(issue.id, { description: "Use the usual payment method." }));
  assert.equal(linear.updates.length, writes);

  issue.dueDate = null;
  await sync.run("linear", updateHook(issue.id, { dueDate: "2026-12-03" }));
  assert.equal(issue.title, title);
  assert.equal(issueWorkflow(issue).due, undefined);
  assert.equal(store.timer(`timer:${issue.id}`), null);
});

test("an issue first seen past its due day or time says Overdue; earlier the same day, Due", async () => {
  const { linear, slack, sync, clock, drain } = setup(DEC_1 + 12 * 3600_000); // noon, Dec 1
  linear.addIssue(404, "Return library books `{due: 2026-12-01}`", "Awaiting Leon");
  linear.addIssue(405, "Call the bank `{due: 2026-12-01T09:00:00-05:00}`", "Awaiting Leon");
  await sync.run("tick", {});
  await drain();
  const text = (n: number) =>
    slack.posts.find((m) => m.text.startsWith(":date:") && m.text.includes(`LEON-${n}:`))!.text;
  assert.match(text(404), /^:date: Due: /, "still its day");
  assert.match(text(405), /^:date: Overdue: /, "three hours late");

  clock.now += 2 * 86_400_000;
  linear.addIssue(406, "Renew permit `{due: 2026-12-02}`", "Awaiting Leon");
  await sync.run("tick", {});
  await drain();
  assert.match(text(406), /^:date: Overdue: /);
});

test("the daily tick sets lost timers, repairs drift and creates #feed-linear", async () => {
  const { linear, slack, sync, clock, store, drain } = setup(DEC_1 + 60_000);
  const dated = linear.addIssue(10, "File taxes `{start: 2026-12-01}`", "Awaiting Date");
  const later = linear.addIssue(11, "Renew `{start: 2026-12-02}`", "Awaiting Date");
  await sync.run("backfill", {});
  // Timers lost (say, the queue was cleared): the tick sets them again.
  store.setTimer(`timer:${dated.id}`, "timer", null, null, clock.now);
  store.setTimer(`timer:${later.id}`, "timer", null, null, clock.now);

  await sync.run("tick", {});
  assert.ok(slack.channels.some((c) => c.name === "feed-linear"));
  assert.equal(store.timer(`timer:${later.id}`), DEC_1 + 86_400_000);
  await drain();
  assert.equal(dated.state.name, "Awaiting Start", "a time already past goes off at once");
  assert.equal(later.state.name, "Awaiting Date");

  // The move's webhook was missed: the next tick files the channel anyway.
  await sync.run("tick", {});
  assert.equal(slack.sectionOf(store.issue(dated.id)!.channelId), "Awaiting Start");
});

test("the daily tick refreshes issue metadata without rewriting a legacy topic or posting", async () => {
  const { linear, slack, sync, store, issueMetadata } = setup();
  const issue = linear.addIssue(381, "File taxes `{start: 2026-12-01}`", "Awaiting Date");
  issue.priority = 2;
  await sync.run("backfill", {});
  const rec = store.issue(issue.id)!;
  const channel = slack.channels.find(({ id }) => id === rec.channelId)!;
  const legacyTopic = `Awaiting Date · linear:v1 unstarted #5e6ad2 p2 · ${issue.url} · ${issue.title}`;
  channel.topic = legacyTopic;
  store.putIssue({ ...rec, topic: legacyTopic });

  issue.state = { ...issue.state, color: "#123456" };
  await sync.run("tick", {});
  assert.equal(JSON.parse(issueMetadata.snapshot())[0].statusColor, "#123456");
  issue.priority = 4;
  await sync.run("linear", issueHook(issue.id));
  assert.equal(JSON.parse(issueMetadata.snapshot())[0].priority, 4);
  issue.priority = 0;
  await sync.run("tick", {});
  assert.equal(JSON.parse(issueMetadata.snapshot())[0].priority, 0);

  assert.equal(channel.topic, legacyTopic);
  assert.equal(slack.posts.filter((post) => post.channel === channel.id).length, 0);
  assert.ok(!slack.calls.some(({ method }) => method === "conversations.setTopic"));
});

test("Matrix publishing backfills and updates the full issue record without changing Slack topics", async () => {
  const { linear, slack, sync, store, issueMetadata } = setup();
  const longTitle = "Full title ".repeat(35).trim();
  const issue = linear.addIssue(381, longTitle + " `{due: 2026-12-01}`", "Awaiting Leon");
  issue.dueDate = "2026-12-01";
  await sync.run("backfill", {});
  const { channelId } = store.issue(issue.id)!;
  const snapshot = () => JSON.parse(issueMetadata.snapshot());
  assert.deepEqual(snapshot(), [
    {
      version: 1,
      channelId,
      identifier: "LEON-381",
      title: longTitle,
      statusName: "Awaiting Leon",
      statusType: "started",
      statusColor: issue.state.color,
      priority: issue.priority,
      url: issue.url,
      dueDate: "2026-12-01",
      meta: { due: "2026-12-01" },
    },
  ]);

  issue.priority = 2;
  await sync.run("tick", {});
  assert.equal(snapshot()[0].priority, 2);
  issue.state = state("Done");
  await sync.run("linear", issueHook(issue.id));
  assert.equal(snapshot()[0].statusType, "completed");
  assert.equal(store.issue(issue.id)?.archived, true);
  await sync.run("linear", issueHook(issue.id, "remove"));
  assert.deepEqual(snapshot(), [{ version: 1, channelId, identifier: "LEON-381", deleted: true }]);
  assert.equal(slack.calls.filter(({ method }) => method === "conversations.setTopic").length, 0);
});

test("an open project gets a channel from Linear's Slack app, filed under Projects", async () => {
  const { linear, slack, sync, store } = setup();
  const project = linear.addProject("UofT Creators Club");
  await sync.run("linear", projectHook(project.id));

  assert.deepEqual(linear.channelRequests, [
    { projectId: project.id, name: "project-uoft-creators-club", integrationId: "int-slack" },
  ]);
  const channel = slack.channels.find((c) => c.id === project.slackChannelId)!;
  assert.equal(channel.name, "project-uoft-creators-club");
  assert.equal(channel.private, false);
  assert.deepEqual(
    [...channel.members].sort(),
    [LINEAR_BOT, LEON, HERMES].sort(),
    "Hermes is invited; the sync's own bot stays out",
  );
  assert.equal(slack.sectionOf(channel.id), "Projects");
  assert.equal(store.project(project.id)!.channelId, channel.id);
  assert.equal(slack.posts.filter((post) => post.channel === channel.id).length, 0);

  // A redelivered webhook changes nothing.
  await sync.run("linear", projectHook(project.id));
  assert.equal(linear.channelRequests.length, 1);
  assert.equal(slack.channels.filter(({ name }) => name.startsWith("project-")).length, 1);
});

test("a project that already has a Linear channel is adopted, and Leon joins it", async () => {
  const { linear, slack, sync } = setup();
  const channel = slack.addLinearChannel("project-agent-operations", []);
  const project = linear.addProject("Agent operations");
  project.slackChannelId = channel.id;
  await sync.run("linear", projectHook(project.id));

  assert.equal(linear.channelRequests.length, 0);
  assert.deepEqual([...channel.members].sort(), [LINEAR_BOT, LEON, HERMES].sort());
  assert.equal(slack.sectionOf(channel.id), "Projects");
});

test("project webhooks and daily reconciliation save appearance for Matrix without writing Slack topics", async () => {
  const { linear, slack, sync, store } = setup();
  const channel = slack.addLinearChannel("project-university");
  channel.topic = "Course planning";
  const project = linear.addProject("University");
  project.slackChannelId = channel.id;
  project.color = "#E99B51";
  project.icon = null;

  await sync.run("linear", projectHook(project.id));
  assert.deepEqual(store.projectAppearances(), [
    { channelId: channel.id, color: "#e99b51", icon: null },
  ]);
  assert.equal(channel.topic, "Course planning");

  // Linear's Slack app can update the summary independently of our webhook.
  channel.topic = "Fall semester planning";
  project.icon = "IconBook";
  project.color = "#5e6ad2";
  await sync.run("tick", {});
  assert.deepEqual(store.projectAppearances(), [
    { channelId: channel.id, color: "#5e6ad2", icon: "IconBook" },
  ]);

  const replacement = slack.addLinearChannel("project-university-2");
  project.slackChannelId = replacement.id;
  await sync.run("linear", projectHook(project.id));
  assert.deepEqual(store.projectAppearances(), [
    { channelId: channel.id, color: null, icon: null },
    { channelId: replacement.id, color: "#5e6ad2", icon: "IconBook" },
  ]);
  project.icon = null;
  project.color = undefined;
  await sync.run("tick", {});
  assert.deepEqual(store.projectAppearances(), [
    { channelId: channel.id, color: null, icon: null },
    { channelId: replacement.id, color: null, icon: null },
  ]);
  assert.equal(channel.topic, "Fall semester planning");
  assert.ok(!slack.calls.some(({ method }) => method === "conversations.setTopic"));
  assert.equal(slack.posts.filter((post) => post.channel === channel.id).length, 0);
});

test("project channels sit below the status sections", async () => {
  const { linear, slack, sync } = setup();
  await sync.run("linear", projectHook(linear.addProject("unduo.me").id));
  linear.addIssue(1, "task", "Executing");
  await sync.run("linear", issueHook("issue-1", "create"));
  linear.addIssue(2, "task", "Awaiting Leon");
  await sync.run("linear", issueHook("issue-2", "create"));
  assert.deepEqual(slack.order(), ["Awaiting Leon", "Executing", "Projects"]);
});

test("a new project waits for Linear's own channel before asking for one", async () => {
  const { linear, slack, sync, store, clock } = setup();
  const project = linear.addProject("Launch", "Backlog:backlog", clock.now - 60_000);
  await sync.run("linear", projectHook(project.id, "create"));
  assert.equal(linear.channelRequests.length, 0);
  assert.equal(store.dueJobs(clock.now, 10).length, 0, "nothing runs during the grace period");
  const [job] = store.dueJobs(project.createdAt + PROJECT_GRACE_MS, 10);
  assert.equal(job!.kind, "project");

  // Linear's "Create channel for new projects" made one meanwhile: the delayed check adopts it.
  const auto = slack.addLinearChannel("project-launch");
  project.slackChannelId = auto.id;
  clock.now = project.createdAt + PROJECT_GRACE_MS;
  await sync.run(job!.kind, JSON.parse(job!.payload));
  assert.equal(linear.channelRequests.length, 0);
  assert.equal(slack.sectionOf(auto.id), "Projects");

  // A project made through the API gets none from Linear, so the delayed check asks for it.
  const api = linear.addProject("From the API", "Planned:planned", clock.now);
  await sync.run("linear", projectHook(api.id, "create"));
  clock.now += PROJECT_GRACE_MS;
  await sync.run("project", { id: api.id });
  assert.equal(linear.channelRequests.at(-1)!.name, "project-from-the-api");
  assert.equal(slack.sectionOf(api.slackChannelId!), "Projects");
});

test("a taken name gets a suffix, and a slow channel is picked up later without asking twice", async () => {
  const { linear, slack, sync, store, clock } = setup();
  slack.addLeonChannel("project-unduo-me");
  linear.linearSide.slow = true;
  const project = linear.addProject("unduo.me");
  await sync.run("linear", projectHook(project.id));
  assert.equal(linear.channelRequests[0]!.name, "project-unduo-me-2");
  assert.equal(store.project(project.id)!.channelId, null);
  assert.equal(store.project(project.id)!.requestedAt, clock.now);

  await sync.run("tick", {});
  assert.equal(linear.channelRequests.length, 1, "no second request while the first is fresh");

  linear.finish();
  clock.now += 15 * 60_000;
  await sync.run("tick", {});
  assert.equal(linear.channelRequests.length, 1);
  assert.equal(slack.sectionOf(project.slackChannelId!), "Projects");
});

test("closing a project archives its channel; reopening unarchives it; deleting archives it", async () => {
  const { linear, slack, sync } = setup();
  const project = linear.addProject("Creator accounts and payouts");
  await sync.run("linear", projectHook(project.id));
  const channel = slack.channels.find((c) => c.id === project.slackChannelId)!;

  project.status = { name: "Completed", type: "completed" };
  await sync.run("linear", projectHook(project.id));
  assert.equal(channel.archived, true);
  assert.equal(slack.sectionOf(channel.id), null);
  assert.deepEqual(slack.order(), [], "the emptied Projects section is removed");

  project.status = { name: "In Progress", type: "started" };
  await sync.run("linear", projectHook(project.id));
  assert.equal(channel.archived, false);
  assert.equal(slack.sectionOf(channel.id), "Projects");
  assert.equal(linear.channelRequests.length, 1, "the same channel comes back");

  await sync.run("linear", projectHook(project.id, "remove"));
  assert.equal(channel.archived, true);
});

test("project visibility syncs existing archives, completed projects, and reopened channels", async () => {
  const { linear, slack, store, sync } = setup();
  assert.equal(store.projectVisibility(), null);
  const archived = slack.addLinearChannel("project-manually-archived");
  archived.archived = true;
  const unrelated = slack.addLeonChannel("general-old");
  unrelated.archived = true;
  const completed = slack.addLinearChannel("project-completed");
  const project = linear.addProject("Completed project", "Done:completed");
  project.slackChannelId = completed.id;

  await sync.run("project-visibility", {});
  assert.deepEqual(store.projectVisibility(), [archived.id, completed.id].sort());
  assert.equal(completed.archived, false, "The snapshot reads Linear even before Slack archives");
  assert.equal(slack.posts.length, 0);

  archived.archived = false;
  project.status = { name: "Started", type: "started" };
  await sync.run("linear", projectHook(project.id));
  assert.deepEqual(store.projectVisibility(), []);
});

test("projects of other teams, and closed projects without a channel, are left alone", async () => {
  const { linear, slack, sync } = setup();
  const other = linear.addProject("Elsewhere");
  other.teamKeys = ["OTHER"];
  const closed = linear.addProject("School", "Canceled:canceled");
  await sync.run("linear", projectHook(other.id));
  await sync.run("linear", projectHook(closed.id));
  await sync.run("backfill", {});
  assert.equal(linear.channelRequests.length, 0);
  assert.equal(slack.channels.filter(({ name }) => name.startsWith("project-")).length, 0);
});

test("with project channels off in Linear, nothing is requested", async () => {
  const { linear, sync } = setup();
  linear.linearSide.settings = null;
  await sync.run("linear", projectHook(linear.addProject("Agent operations").id));
  assert.equal(linear.channelRequests.length, 0);
});

test("tick gives open projects channels and archives the ones that closed or vanished", async () => {
  const { linear, slack, sync } = setup();
  const a = linear.addProject("Agent operations");
  const b = linear.addProject("UofT Creators Club");
  await sync.run("tick", {});
  assert.equal(linear.channelRequests.length, 2);

  const channelB = slack.channels.find((c) => c.id === b.slackChannelId)!;
  linear.projects.delete(b.id);
  a.status = { name: "Canceled", type: "canceled" };
  await sync.run("tick", {});
  assert.equal(slack.channels.find((c) => c.id === a.slackChannelId)!.archived, true);
  assert.equal(channelB.archived, true);
});

/** 17:30 Toronto on 2026-11-19. */
const NOV_19_EVENING = Date.UTC(2026, 10, 19, 22, 30);

test("a day's project is left to dailylinear: no channel request, no section, no star", async () => {
  const { linear, slack, sync, store, clock } = setup(NOV_19_EVENING);
  const day = linear.addProject("20261119", "Backlog:backlog", NOV_19_EVENING - PROJECT_GRACE_MS);
  await sync.run("linear", projectHook(day.id));
  clock.now += PROJECT_GRACE_MS;
  await sync.run("project", { id: day.id });
  await sync.run("tick", {});
  assert.equal(linear.channelRequests.length, 0, "dailylinear asks for the day's channel");
  assert.equal(day.slackChannelId, null);

  // Once dailylinear's channel exists, the sync only makes sure Leon and Hermes are in it.
  const channel = slack.addLinearChannel("project-2026-11-19", []);
  day.slackChannelId = channel.id;
  day.color = "#f2c94c";
  slack.stars.add(channel.id);
  await sync.run("linear", projectHook(day.id));
  assert.deepEqual([...channel.members].sort(), [LINEAR_BOT, LEON, HERMES].sort());
  assert.equal(store.project(day.id)!.channelId, channel.id);
  assert.deepEqual(store.projectAppearances(), [
    { channelId: channel.id, color: "#f2c94c", icon: null },
  ]);
  assert.ok(!slack.calls.some(({ method }) => method === "conversations.setTopic"));
  assert.equal(slack.sectionOf(channel.id), null, "not filed under Projects");
  assert.ok(slack.stars.has(channel.id), "dailylinear's star stays");
  assert.equal(channel.name, "project-2026-11-19");

  const before = slack.calls.length;
  await sync.run("tick", {});
  assert.ok(
    !slack.calls
      .slice(before)
      .some((c) =>
        /^(stars\.|conversations\.rename|users\.channelSections\.channels)/.test(c.method),
      ),
    "settled: the tick leaves it alone",
  );
});

test("closing a day's project archives its channel", async () => {
  const { linear, slack, sync } = setup(NOV_19_EVENING);
  const channel = slack.addLinearChannel("project-2026-11-19");
  const day = linear.addProject("20261119");
  day.slackChannelId = channel.id;
  await sync.run("linear", projectHook(day.id));

  day.status = { name: "Completed", type: "completed" };
  await sync.run("linear", projectHook(day.id));
  assert.equal(channel.archived, true);
});

test("loadConfig needs both Slack user IDs, which have no built-in defaults", () => {
  assert.throws(
    () => loadConfig({ SLACK_HERMES_USER_ID: HERMES }),
    /SLACK_LEON_USER_ID is required/,
  );
  assert.throws(() => loadConfig({ SLACK_LEON_USER_ID: LEON }), /SLACK_HERMES_USER_ID is required/);
  const config = loadConfig({ SLACK_LEON_USER_ID: LEON, SLACK_HERMES_USER_ID: HERMES });
  assert.equal(config.leonUserId, LEON);
  assert.equal(config.hermesUserId, HERMES);
});

// ── autolinear's issues ──────────────────────────────────────────────────────

/** An issue autolinear made from a message, and the private channel it opened as Leon. */
async function autolinearIssue(t: ReturnType<typeof setup>, number = 401, title = "check rogers") {
  const id = await autolinearIssueId(`D0DM:1794000000.${number}`);
  const issue = t.linear.addIssue(
    number,
    title,
    "Awaiting Init",
    "**Leon in Slack** (a DM): hi",
    id,
  );
  const channel = t.slack.addLeonChannel(`leon-${number}-${title.replaceAll(" ", "-")}`);
  channel.members = new Set([LEON]);
  const adoption: Adoption = {
    issueId: id,
    identifier: issue.identifier,
    title,
    stateName: "Awaiting Init",
    channelId: channel.id,
    channelName: channel.name,
    sourceChannel: "D0DM",
    sourceTs: `1794000000.${number}`,
  };
  return { issue, channel, adoption };
}

test("autolinear's issue waits for its channel's hand-over instead of getting a second one", async () => {
  const t = setup();
  const { slack, store, sync, drain } = t;
  const { issue, channel, adoption } = await autolinearIssue(t);

  // Linear's webhook for the new issue can come first: nothing is made.
  await sync.run("linear", issueHook(issue.id, "create"));
  assert.equal(slack.channels.length, 1);
  assert.equal(store.issue(issue.id), null);
  assert.ok(store.timer(`adopt-wait:${issue.id}`) === null, "a queued job, not a timer");

  await sync.adopt(adoption);
  assert.deepEqual([...channel.members].sort(), [BOT, HERMES, LEON].sort());
  const invites = slack.calls.filter((c) => c.method === "conversations.invite");
  assert.equal(invites.length, 1, "one invite for both bots");
  assert.equal(store.issueByChannel(channel.id)?.issueId, issue.id);

  await drain();
  assert.equal(slack.posts.filter((p) => p.channel === channel.id).length, 0);
  assert.equal(channel.topic, "");
  assert.equal(slack.sectionOf(channel.id), "Awaiting Init");

  // The webhook's second look, two minutes on, finds the channel adopted.
  t.clock.now += ADOPT_WAIT_MS;
  const posts = slack.posts.length;
  await drain();
  assert.equal(slack.channels.length, 1);
  assert.equal(slack.posts.length, posts);

  // Handing it over again changes nothing.
  await sync.adopt(adoption);
  await drain();
  assert.equal(slack.posts.length, posts);
});

test("if the hand-over never comes, the issue gets a channel two minutes on, adopting autolinear's", async () => {
  const t = setup();
  const { slack, store, sync, drain } = t;
  const { issue, channel } = await autolinearIssue(t);
  await sync.run("linear", issueHook(issue.id, "create"));
  await drain();
  assert.equal(store.issue(issue.id), null);

  t.clock.now += ADOPT_WAIT_MS;
  await drain();
  assert.equal(store.issue(issue.id)?.channelId, channel.id, "adopted by its number");
  assert.equal(slack.channels.length, 1);
});

test("an adopted reply brings its thread's first message; a project channel's message joins the project", async () => {
  const t = setup();
  const { linear, slack, sync, drain } = t;
  const project = linear.addProject("Taxes 2026", "In Progress:started");
  await sync.run("linear", projectHook(project.id, "create"));
  const projectChannel = slack.channels.find((c) => c.id === project.slackChannelId)!;
  const root = slack.say(projectChannel.id, HERMES, "File the T4 *now* or wait for the slip?");
  const { issue, channel, adoption } = await autolinearIssue(t);

  await sync.adopt({
    ...adoption,
    sourceChannel: projectChannel.id,
    sourceTs: "1794999999.000001",
    sourceThreadTs: root.ts,
  });
  await drain();
  const update = linear.updates.find((u) => u.id === issue.id)!.input;
  assert.equal(update.projectId, project.id);
  assert.equal(
    update.description,
    "**Leon in Slack** (a DM): hi\n\n" +
      `In reply to **Hermes** ([thread](https://leonsilicon.slack.com/archives/${projectChannel.id}/p${root.ts.replace(".", "")})):\n\n` +
      "> File the T4 **now** or wait for the slip?",
  );
  assert.equal(slack.posts.filter((p) => p.channel === channel.id).length, 0);
});

// ── AutoLinear status reactions ────────────────────────────────────────────

async function issueChannel(t: ReturnType<typeof setup>, status = "Awaiting Init") {
  const issue = t.linear.addIssue(427, "testing autolinear", status);
  await t.sync.run("linear", issueHook(issue.id, "create"));
  return { issue, channel: t.slack.channels[0]! };
}

test("Hermes's status reactions move the issue and sidebar silently", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  const posts = t.slack.posts.length;
  const transitions = [
    ["gear", "Executing"],
    ["question", "Awaiting Clarification"],
    ["bust_in_silhouette", "Awaiting Leon"],
  ] as const;
  for (const [index, [reaction, target]] of transitions.entries()) {
    const event = statusReaction(channel.id, reaction, { event_ts: `179410001${index}.000001` });
    await t.sync.run("slack", event);
    await t.sync.run("linear", issueHook(issue.id));
    await t.sync.run("slack", event);
    assert.equal(issue.state.name, target);
    assert.equal(t.slack.sectionOf(channel.id), target);
    assert.equal(t.linear.updates.length, index + 1);
  }
  assert.equal(t.slack.posts.length, posts);
  assert.equal(channel.archived, false);
});

test("a late status reaction cannot undo a newer one", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  await t.sync.run(
    "slack",
    statusReaction(channel.id, "bust_in_silhouette", {
      event_ts: "1794100001.000002",
    }),
  );
  await t.sync.run("slack", statusReaction(channel.id, "gear"));
  assert.equal(issue.state.name, "Awaiting Leon");
});

test("the Linear webhook can finish an interrupted reaction move in silence", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  const posts = t.slack.posts.length;
  const event = statusReaction(channel.id, "question");
  const read = t.linear.api.issue.bind(t.linear.api);
  let reads = 0;
  t.linear.api.issue = async (id) => {
    if (++reads === 2) throw new Error("connection dropped after Linear updated the issue");
    return read(id);
  };
  await assert.rejects(t.sync.run("slack", event), /connection dropped/);
  assert.equal(issue.state.name, "Awaiting Clarification");
  await t.sync.run("linear", issueHook(issue.id));
  await t.sync.run("slack", event);
  assert.equal(t.slack.sectionOf(channel.id), "Awaiting Clarification");
  assert.equal(t.linear.updates.length, 1);
  assert.equal(t.slack.posts.length, posts);
});

test("first-reply receipts, old commands and other actors cannot close or move an issue", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  const posts = t.slack.posts.length;
  await t.sync.run("slack", hermesSays(channel.id, "Here is the answer.\n@Autolinear move done"));
  for (const event of [
    statusReaction(channel.id, "eyes"),
    statusReaction(channel.id, "hourglass_flowing_sand"),
    statusReaction(channel.id, "white_check_mark"),
    statusReaction(channel.id, "x"),
    statusReaction(channel.id, "gear", { user: LEON }),
    statusReaction("C-unmapped", "gear"),
    statusReaction(channel.id, "gear", { item: { type: "file", channel: channel.id } }),
  ])
    await t.sync.run("slack", event);
  await t.sync.run("command", {
    by: "hermes",
    channel: channel.id,
    ts: "1794100002.000001",
    text: "move done",
  });

  assert.equal(issue.state.name, "Awaiting Init");
  assert.equal(channel.archived, false);
  assert.equal(t.linear.updates.length, 0);
  assert.equal(t.slack.posts.length, posts);
});

test("a reaction never reopens a closed issue or moves to a closed status", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  const states = t.linear.api.states.bind(t.linear.api);
  t.linear.api.states = async (team) =>
    (await states(team)).map((entry) =>
      entry.name === "Executing" ? { ...entry, type: "completed" } : entry,
    );
  await t.sync.run("slack", statusReaction(channel.id, "gear"));
  assert.equal(issue.state.name, "Awaiting Init");
  issue.state = state("Done");
  await t.sync.run("slack", statusReaction(channel.id, "question"));
  assert.equal(issue.state.name, "Done");
  assert.equal(t.linear.updates.length, 0);
});

test("retired reminders and leases leave an inactive Executing issue alone", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t, "Executing");
  const posts = t.slack.posts.length;
  t.clock.now += 30 * 60_000;
  for (const kind of [
    "answered",
    "stuck",
    "unseen",
    "lease",
    "turns",
    "muse-answer",
    "resume-hermes",
  ])
    await t.sync.run(kind, { id: issue.id, channel: channel.id });
  await t.sync.run("tick", {});
  await t.drain();
  assert.equal(issue.state.name, "Executing");
  assert.equal(t.store.timer(`lease:${issue.id}`), null);
  assert.equal(t.linear.updates.length, 0);
  assert.equal(t.slack.posts.length, posts);
});

test("unanswered messages in Awaiting Leon never produce an Autolinear reminder", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t, "Awaiting Leon");
  const posts = t.slack.posts.length;
  const reminderDelay = 3 * 60_000;
  const legacyTs = `${Math.floor(t.clock.now / 1000)}.000001`;
  const legacyKey = `unseen:${channel.id}:${legacyTs}`;
  t.store.setTimer(
    legacyKey,
    "unseen",
    { channel: channel.id, ts: legacyTs, text: "Can you check resale prices?" },
    t.clock.now + reminderDelay,
    t.clock.now,
  );

  t.clock.now += 1000;
  const ts = `${Math.floor(t.clock.now / 1000)}.000001`;
  await t.sync.run("slack", {
    type: "message",
    channel: channel.id,
    user: LEON,
    ts,
    text: "What about my microphones?",
  });
  assert.equal(t.store.timer(`unseen:${channel.id}:${ts}`), null);

  t.clock.now += reminderDelay;
  await t.drain();
  assert.equal(t.store.timer(legacyKey), null);
  assert.equal(issue.state.name, "Awaiting Leon");
  assert.equal(t.slack.posts.length, posts);
});

test("a move in Linear still pings Hermes, who can pick it up with a gear reaction", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t, "Awaiting Leon");
  issue.state = state("Awaiting Hermes");
  await t.sync.run("linear", issueHook(issue.id));
  const ping = t.slack.posts.at(-1)!;
  assert.ok(ping.text.includes(`<@${HERMES}>`));
  await t.sync.run(
    "slack",
    statusReaction(channel.id, "gear", {
      item: { type: "message", channel: channel.id, ts: ping.ts },
    }),
  );
  assert.equal(issue.state.name, "Executing");
  assert.equal(t.slack.posts.at(-1), ping);
});

test("Leon's slash commands can set workflow details and close an issue silently", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t);
  const posts = t.slack.posts.length;
  const slash = (text: string, n: number): CommandJob => ({
    channel: channel.id,
    ts: `slash-${n}`,
    text,
    by: "leon",
  });
  await t.sync.run("command", slash("move trigger --who Rogers", 1));
  assert.equal(issue.state.name, "Awaiting Init");
  await t.sync.run("command", slash("move watcher", 2));
  assert.equal(issue.state.name, "Watcher");
  assert.equal(t.slack.sectionOf(channel.id), "Watchers");
  await t.sync.run("slack", statusReaction(channel.id, "gear"));
  assert.equal(issue.state.name, "Watcher");
  await t.sync.run("command", slash("move date --start 2026-12-01", 3));
  assert.equal(issue.state.name, "Awaiting Date");
  assert.deepEqual(issueWorkflow(issue), { start: "2026-12-01" });
  await t.sync.run("command", slash("move done", 4));
  await t.sync.run("command", slash("move done", 4));
  assert.equal(issue.state.name, "Done");
  assert.equal(channel.archived, true);
  assert.equal(t.slack.posts.length, posts);
});

test("a feed trigger reactivates the same task and links the event in its Slack channel", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t, "Watcher");
  issue.description = "Watch for the reply from Meta.";
  const payload = {
    issueId: issue.id,
    issueContentId: await watcherContentId(issue),
    source: "feed-gmail",
    permalink: "https://example.slack.com/archives/C0123456789/p1795521000000002",
  };
  await t.sync.run("reactivate-watcher", payload);
  await t.sync.run("reactivate-watcher", payload);
  assert.equal(t.linear.updates.length, 1);
  assert.equal(issue.state.name, "Awaiting Hermes");
  assert.match(issue.description, /Watch for the reply from Meta/);
  issue.description = issue.description!.replace(payload.permalink, `<${payload.permalink}>`);
  await t.sync.run("linear", issueHook(issue.id));
  assert.match(t.slack.posts.at(-1)!.text, /Message in #feed-gmail/);
  assert.ok(t.slack.posts.at(-1)!.text.includes(`<${payload.permalink}|Message in #feed-gmail>`));
  assert.ok(t.slack.posts.at(-1)!.text.includes(`<@${HERMES}>`));
  assert.equal(t.slack.sectionOf(channel.id), "Awaiting Hermes");
  await t.sync.run("slack", statusReaction(channel.id, "satellite_antenna"));
  assert.equal(issue.state.name, "Watcher");
  assert.equal(t.slack.sectionOf(channel.id), "Watchers");
  await t.sync.run("reactivate-watcher", payload);
  assert.equal(issue.state.name, "Watcher", "a replay cannot undo a re-armed wait");
  const next = {
    ...payload,
    issueContentId: await watcherContentId(issue),
    permalink: payload.permalink + "3",
  };
  await t.sync.run("reactivate-watcher", next);
  assert.equal(issue.state.name, "Awaiting Hermes");
  assert.equal(issue.description?.split("### Latest feed trigger").length, 2);
  assert.ok(issue.description?.includes(next.permalink));
});

test("backfill moves retired waits to Watcher and removes the legacy section", async () => {
  const t = setup();
  const { issue, channel } = await issueChannel(t, "Awaiting Trigger");
  issue.title = "[AWAITING: Meta Support] Check the reply";
  const old = t.slack.sections.find((section) => section.name === "Watchers")!;
  old.name = "Awaiting Trigger";
  t.store.putIssue({ ...t.store.issue(issue.id)!, section: "Awaiting Trigger" });
  await t.sync.backfill();
  assert.equal(issue.state.name, "Watcher");
  assert.equal(issueWorkflow(issue).who, "Meta Support");
  assert.equal(t.slack.sectionOf(channel.id), "Watchers");
  assert.ok(!t.slack.order().includes("Awaiting Trigger"));
  assert.ok(!(await t.linear.api.states("LEON")).some((item) => item.name === "Awaiting Trigger"));
});
