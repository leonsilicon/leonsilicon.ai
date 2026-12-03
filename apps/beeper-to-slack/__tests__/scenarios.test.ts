import assert from "node:assert/strict";
import { test } from "node:test";
import { isRecord, type JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  readFakeObject,
  readGoFixture,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { networks } from "#networks";
import { localFeed, room, settings, testNow } from "#test-feed-harness";

type Post = { channel: string; text: string; thread_ts: string };
interface ScenarioStep {
  op: string;
  id: string;
  target: string;
  room: string;
  sender: string;
  isMe: boolean;
  type: string;
  text: string;
  tsOffset: number;
  attachments: number;
  replyTo: string | null;
  html: string | null;
  ms: number;
  failing: boolean;
  known: boolean;
  roomIds?: string[];
  result: {
    failed: boolean;
    status: { pending: number; posted: number; expired: number };
    posts: Post[];
    screened: string[];
    refreshes: number;
    state: string | null;
  };
}

const scenarioRoom = (id: string) =>
  room(
    ["instagram", "telegram"].includes(id) ? id : "whatsapp",
    id === "family" ? null : id + " contact",
    id,
  );
const scenarioNames = ["whatsapp", "family", "instagram", "telegram", "late"];

function scenarioDecision(content: string): JsonObject {
  const outcomes: Record<string, Record<string, number>> = {
    spam: { ok: 0.1, promotion: 0.85, other: 0.05 },
    unsafe: { ok: 0.65, scam_or_fraud: 0.35 },
    rule: { prompt_injection: 1 },
    safe: { ok: 0.875, other: 0.125 },
  };
  const probabilities = outcomes[content.split(":", 1)[0]!] ?? outcomes.safe!;
  return {
    answers: [
      {
        name: "safety",
        type: "choice",
        probabilities: Object.entries(probabilities).map(([value, probability]) => ({
          value,
          probability,
        })),
      },
    ],
  };
}

test("plays the two Go feed recordings through SQLite with their exact 50 Slack copies and roots", async () => {
  const fixture = await readGoFixture("feedScenarios");
  assert.ok(Array.isArray(fixture));
  let posts = 0;
  for (const [index, raw] of fixture.entries()) {
    assert.ok(
      Array.isArray(raw) && raw.every((step) => isRecord(step) && typeof step.op === "string"),
    );
    const steps = raw as ScenarioStep[];
    const upstreams = createFakeUpstreams();
    let slackFailing = false;
    let screenerFailing = false;
    let refreshFailing = false;
    let from = 0;
    const world = localFeed(networks.whatsapp2slack, {
      upstreams,
      async transport(input, init) {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (path === "/api/chat.postMessage" && slackFailing)
          return Response.json({ ok: false, error: "channel_not_found" });
        if (path === "/v1/decisions") {
          if (screenerFailing) return Response.json({}, { status: 400 });
          const body = await readFakeObject(request.clone());
          const json = body.input as { content: { data: { messages: { text: string }[] } }[] }[];
          upstreams.openai.responses.push(
            scenarioDecision(json[1]!.content[0]!.data.messages[0]!.text),
          );
        }
        return upstreams.fetch(request);
      },
    });
    try {
      await world.feed.setEnabled(true);
      const { inbox, clock } = world;
      for (const id of scenarioNames.slice(0, 4)) inbox.addRoom(scenarioRoom(id));
      inbox.refreshDirectory = () => {
        if (refreshFailing) return false;
        for (const id of scenarioNames) inbox.addRoom(scenarioRoom(id));
        return true;
      };
      for (const [offset, step] of steps.entries()) {
        const now = clock.now();
        switch (step.op) {
          case "record":
            inbox.record({
              id: step.id,
              room: scenarioRoom(step.room),
              now,
              text: step.text,
              sender: step.sender,
              isMe: step.isMe,
              type: step.type,
              ts: now + step.tsOffset,
              attachments: step.attachments,
              replyTo: step.replyTo,
              html: step.html,
            });
            break;
          case "edit": {
            const prior = inbox.entries.get("$" + step.target);
            if (prior)
              inbox.revision(step.target, {
                edited: true,
                text: step.text,
                sender: step.sender,
                isMe: false,
                type: "m.text",
                attachments: 0,
                html: null,
              });
            else
              inbox.record({
                id: step.target,
                room: scenarioRoom(step.room),
                now,
                edited: true,
                text: step.text,
                sender: step.sender,
              });
            break;
          }
          case "redact":
            inbox.revision(step.target, { text: "", redacted: true });
            break;
          case "advance":
            clock.advance(step.ms);
            break;
          case "slack":
            slackFailing = step.failing;
            break;
          case "screener":
            screenerFailing = step.failing;
            break;
          case "directory":
            inbox.roomFailure = step.failing;
            break;
          case "names":
            inbox.nameFailure = step.failing;
            break;
          case "refresh":
            refreshFailing = step.failing;
            break;
          case "room":
            if (step.known) inbox.addRoom(scenarioRoom(step.room));
            else inbox.directory.delete(scenarioRoom(step.room).roomId);
            break;
          case "restart":
            world.restart({ ...settings, roomIds: step.roomIds ?? null });
            break;
          case "tick": {
            // The Go scenario calls tick directly, independently of its outer retry scheduler.
            world.sql.exec("UPDATE feed SET cycle_at = 0, wake_at = 0");
            await world.feed.alarm();
            const destination = world.destination!;
            const actual = upstreams.slack.messages.slice(from).map((message) => {
              assert.equal(message.channel, destination.id);
              return {
                channel: "id-feed-whatsapp",
                text: message.text,
                thread_ts: message.thread_ts
                  ? testNow / 1000 + "." + message.thread_ts.split(".")[1]
                  : "",
              };
            });
            assert.deepEqual(
              actual,
              step.result.posts,
              `Go scenario ${index}, step ${offset}: Slack posts`,
            );
            assert.equal(
              world.feed.status().posted,
              step.result.status.posted,
              `Go scenario ${index}, step ${offset}: posted`,
            );
            if (step.result.state) {
              const expected = JSON.parse(step.result.state) as { cursor: number };
              assert.equal(
                world.feed.status().cursor,
                expected.cursor,
                `Go scenario ${index}, step ${offset}: cursor`,
              );
            }
            posts += actual.length;
            from = upstreams.slack.messages.length;
            break;
          }
          default:
            assert.fail("unrecognized Go scenario step");
        }
      }
    } finally {
      world.sql.close();
    }
  }
  assert.equal(posts, 50);
});
