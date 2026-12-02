import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bridgeReceipt,
  checkDecryptedMessage,
  checkMatrixEnvelope,
  hasConfirmedRedaction,
  isEncryptedEnvelope,
  type JsonObject,
} from "@-/ai.leonsilicon.services.beeper-contracts";

const room = "!room:example.test";
const sender = "@sender:example.test";
const fromSync = { source: "room_bucket", roomId: room } as const;
const base = { event_id: "$event", sender, origin_server_ts: 100, content: {} };

test("room scopes reject contradictory buckets and wrong IDs on reads", () => {
  const wire = { ...base, type: "m.room.member", state_key: sender };
  assert.equal(checkMatrixEnvelope(wire, fromSync)?.stateKey, sender);
  assert.equal(checkMatrixEnvelope({ ...wire, room_id: "!other:example.test" }, fromSync), null);
  const read = { source: "event_read", roomId: room, eventId: base.event_id } as const;
  assert.equal(checkMatrixEnvelope(wire, read), null);
  assert.equal(checkMatrixEnvelope({ ...wire, room_id: room, event_id: "$other" }, read), null);
  assert.equal(checkMatrixEnvelope({ ...wire, room_id: room }, read)?.outerType, "m.room.member");
});

test("an encrypted inner control event cannot become a redaction or receipt", () => {
  const encrypted = checkMatrixEnvelope({ ...base, type: "m.room.encrypted" }, fromSync);
  assert(encrypted && isEncryptedEnvelope(encrypted));
  for (const type of [
    "m.room.redaction",
    "com.beeper.message_send_status",
    "m.room.power_levels",
  ]) {
    assert.deepEqual(
      checkDecryptedMessage(encrypted, { room_id: room, type, content: {} }, false),
      {
        kind: "ignored",
        reason: "unsupported_inner_type",
      },
    );
  }
  const message = { room_id: room, type: "m.room.message", content: { body: "test" } };
  assert.equal(checkDecryptedMessage(encrypted, message, false).kind, "message");
  assert.deepEqual(checkDecryptedMessage(encrypted, message, true), {
    kind: "invalid",
    reason: "sender_mismatch",
  });
  assert.deepEqual(
    checkDecryptedMessage(encrypted, { ...message, sender: "@other:example.test" }, false),
    {
      kind: "invalid",
      reason: "sender_mismatch",
    },
  );
  assert.deepEqual(
    checkDecryptedMessage(encrypted, { ...message, room_id: "!other:example.test" }, false),
    {
      kind: "invalid",
      reason: "room_mismatch",
    },
  );
});

test("raw redaction and receipt still require verified target, room, and sender", () => {
  const redactionWire = { ...base, type: "m.room.redaction", content: { redacts: "$target" } };
  const redaction = checkMatrixEnvelope(redactionWire, fromSync);
  assert(redaction);
  const targetWire: JsonObject = {
    ...base,
    event_id: "$target",
    type: "m.room.message",
    room_id: room,
  };
  const targetScope = { source: "event_read", roomId: room, eventId: "$target" } as const;
  const intact = checkMatrixEnvelope(targetWire, targetScope);
  const applied = checkMatrixEnvelope(
    { ...targetWire, unsigned: { redacted_because: redactionWire } },
    targetScope,
  );
  assert(intact && applied);
  assert(!hasConfirmedRedaction(redaction, intact));
  assert(hasConfirmedRedaction(redaction, applied));

  const raw = checkMatrixEnvelope(
    {
      ...base,
      type: "com.beeper.message_send_status",
      content: { status: "SUCCESS", "m.relates_to": { event_id: "$target" } },
    },
    fromSync,
  );
  assert(raw);
  const context = { roomId: room, bridgeSender: sender, sentEventId: "$target" };
  assert.equal(bridgeReceipt(raw, context)?.status, "SUCCESS");
  assert.equal(bridgeReceipt(raw, { ...context, bridgeSender: "@bridge:example.test" }), null);
  assert.equal(bridgeReceipt(raw, { ...context, sentEventId: "$other" }), null);
});
