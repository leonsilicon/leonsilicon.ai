import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { feedNames, isRecord, type JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import { readGoFixture } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { schema } from "#schema";

export function row(event = "$first", fields: JsonObject = {}): JsonObject {
  return {
    seq: 1,
    rev: 1,
    room_id: "!whatsapp:example.test",
    event_id: event,
    sender: "@alice:example.test",
    is_me: 0,
    type: "m.text",
    text: "first: waits for Slack",
    html: null,
    ts: 1795294800000,
    received_at: 1795294800000,
    edited: 0,
    redacted: 0,
    pending: 0,
    attempts: 0,
    reply_to: null,
    attachments: 0,
    ...fields,
  };
}

export const setupMarkers = {
  token: "sensitive-legacy-broker-token",
  session: "sensitive-daemon-session-token",
  content: "fixture hidden body",
  settings: "sensitive-feed-token",
};

export async function setupGo(
  source: string,
  options: { unknown?: boolean; large?: boolean } = {},
) {
  await mkdir(join(source, "state"), { recursive: true });
  const db = new DatabaseSync(join(source, "state", "inbox.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  db.exec(schema);
  const insert = db.prepare("INSERT INTO journal VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const sourceRows = [
    row("$first", { rev: 58, edited: 1, text: setupMarkers.content }),
    row("$pending", { seq: 2, rev: 2, type: "", text: "", pending: 1, attempts: 4 }),
    row("$second", { seq: 3, rev: 6, text: "", redacted: 1 }),
    row("$unknown", {
      seq: 4,
      rev: 4,
      room_id: "!new:example.test",
      reply_to: "$first",
      attachments: 1,
    }),
    row("$legacy", {
      seq: 5,
      rev: 5,
      text:
        "/workspace/paperclip-browsers/box; umask 077; printf %s '" +
        setupMarkers.token +
        "' > ../token",
    }),
  ];
  if (options.large) {
    for (let i = 0; i < 4; i++)
      sourceRows.push(row(`$large${i}`, { seq: 60 + i, rev: 60 + i, text: "🪺".repeat(100_000) }));
  }
  for (const record of sourceRows)
    insert.run(...(Object.values(record) as (string | number | null)[]));
  db.exec(`INSERT INTO journal_meta VALUES ('head', ${options.large ? 63 : 59}), ('covered_since', 1795294800000), ('alive_at', 1795294900000);
    INSERT INTO rooms VALUES ('!whatsapp:example.test',NULL,'whatsapp','{"networkId":"team","channelId":"channel"}',1,3,1,NULL,1795294800000,'@alice:example.test','["m.favourite"]','["alice"]',1795294800001);
    INSERT INTO directory_meta VALUES ('refreshed_at', '1795294800001');
    INSERT INTO sends VALUES ('k:!test:receipt',0,'!test','text','hash','biTxn1','sent','$receipt',NULL,1,1000,2000);
    INSERT INTO sends VALUES ('k:!test:refused',0,'!test','text','hash','biTxn2','failed',NULL,'M_FORBIDDEN',1,1000,2000);`);
  if (options.unknown) {
    db.exec(
      "INSERT INTO sends VALUES ('k:!test:uncertain',0,'!test','text','hash','biTxn3','unknown',NULL,'network',2,1000,2000);",
    );
  }
  await writeFile(
    join(source, "state", "session.json"),
    JSON.stringify({
      deviceId: "DAEMON",
      accessToken: setupMarkers.session,
      next_batch: "forbidden-cursor",
    }),
  );
  await writeFile(join(source, "state", "pickle-key"), "forbidden-pickle-key");
  const feed = await readGoFixture("feedState");
  assert.ok(isRecord(feed));
  for (const name of feedNames) {
    const directory = join(source, name);
    await mkdir(directory);
    await writeFile(
      join(directory, "state.json"),
      JSON.stringify(
        name === "whatsapp2slack"
          ? {
              ...feed,
              threads: { "!whatsapp:example.test": { channel: "C024", ts: "1795280000.123456" } },
            }
          : feed,
      ),
    );
    if (name === "whatsapp2slack")
      await writeFile(
        join(directory, "env"),
        `SLACK_BOT_TOKEN=${setupMarkers.settings}\nBEEPER_ROOM_IDS=\x27!whatsapp:example.test\x27\nFEED_INVITE=U123\n`,
      );
  }
  const grok = join(source, "slack22grokbot");
  await mkdir(join(grok, "state"), { recursive: true });
  // TestTheBridgeReadsTheStateTheTypeScriptBridgeSaved in Go.
  await writeFile(
    join(grok, "slack22grokbot.json"),
    JSON.stringify({
      started: 1795280001000,
      journalStart: 41,
      routes: {
        "7": {
          name: "Task slack:C0TASKS001/1795280000.123456",
          chatID: "!grok:test",
          thread: { channel: "C0TASKS001", threadTs: "1795280000.123456" },
          fromMs: 1795280001000,
          beeperCursor: 57,
          slackCursor: "1795280002.004000",
          mirrors: {
            $grok: { started: "1795279941.000000", ts: "1795280002.123000", digest: "abc" },
          },
          closing: true,
        },
      },
      retired: ["!old:test"],
    }),
  );
  await writeFile(
    join(grok, "state", "outbox.json"),
    JSON.stringify({
      "!grok:test": {
        bot: "demo",
        items: [{ text: "queued fixture", at: "2026-11-21T00:00:00Z" }],
      },
    }),
  );
  await writeFile(
    join(grok, "state", "approvals.json"),
    JSON.stringify({
      cards: {
        "demo:card": {
          channel: "C0TASKS001",
          ts: "1795280002.123000",
          state: "open",
          digest: "test",
          at: 1795280002000,
        },
      },
    }),
  );
  await writeFile(
    join(grok, "state", "grok-box.json"),
    JSON.stringify({
      repairAt: 1795280001000,
      verifyAt: 1795280301000,
      failures: 1,
      result: "sent",
    }),
  );
  return db;
}
