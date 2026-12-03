import type { JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import { encodeLine, position, requireMigration, sha256 } from "#format";
import { checkRow } from "#state";

export interface JournalOverlay {
  head: number;
  rows: JsonObject[];
  lastOrder?: number;
  /** Persist alongside head and rows. Prune only when the interval can no longer be replayed. */
  applied: Record<string, string>;
}

export interface ShadowChange {
  sourceEventId: string;
  order: number;
  kind: "message" | "edit" | "redaction" | "decryption";
  /** Canonical row after the ordered operation, from the validated Matrix journal producer. */
  row: JsonObject;
  /** A pre-fence operation is eligible only after its delivery markers were reconciled. */
  delivery: "after-fence" | "reconciled" | "unresolved";
}

const contentFields = [
  "room_id",
  "event_id",
  "sender",
  "is_me",
  "type",
  "text",
  "html",
  "edited",
  "redacted",
  "pending",
  "reply_to",
  "attachments",
] as const;

/** Compute a replayable overlay. Commit the rows, head and source operation index together. */
export async function overlayJournal(base: JournalOverlay, changes: Iterable<ShadowChange>) {
  let head = base.head;
  let order = -1;
  let lastOrder = base.lastOrder ?? -1;
  const sequences = new Set<number>();
  const revisions = new Set<number>();
  let unchanged = 0;
  let appended = 0;
  let revised = 0;
  const applied = new Map(Object.entries(base.applied));
  const rows = new Map<string, JsonObject>();
  requireMigration(position(head), "Invalid overlay head.");
  for (const value of base.rows) {
    const row = checkRow("journal", value);
    requireMigration(
      typeof row.rev === "number" &&
        row.rev <= head &&
        typeof row.seq === "number" &&
        !sequences.has(row.seq) &&
        !revisions.has(row.rev) &&
        typeof row.event_id === "string" &&
        !rows.has(row.event_id),
      "Invalid overlay baseline.",
    );
    sequences.add(row.seq);
    revisions.add(row.rev);
    rows.set(row.event_id, row);
  }
  for (const change of changes) {
    requireMigration(
      position(change.order) && change.order > order && /^\$[^\s]+$/.test(change.sourceEventId),
      "Invalid shadow operation order or identity.",
    );
    order = change.order;
    const incoming = checkRow("journal", change.row);
    const fingerprint = await sha256(encodeLine(contentFields.map((key) => incoming[key])));
    const operation = `${change.kind}:${change.sourceEventId}`;
    const previous = applied.get(operation);
    if (previous === fingerprint) {
      unchanged++;
      continue;
    }
    requireMigration(previous === undefined, "Conflicting replay of a shadow operation.");
    requireMigration(change.order > lastOrder, "Shadow operation precedes the durable checkpoint.");
    lastOrder = change.order;
    const eventId = incoming.event_id;
    requireMigration(typeof eventId === "string", "Invalid shadow event ID.");
    const old = rows.get(eventId);
    requireMigration(
      !old || old.room_id === incoming.room_id,
      "Shadow room conflicts with canonical journal.",
    );
    requireMigration(
      change.kind !== "redaction" || incoming.redacted === 1,
      "Invalid shadow redaction.",
    );
    requireMigration(change.kind !== "edit" || incoming.edited === 1, "Invalid shadow edit.");
    requireMigration(
      (change.sourceEventId === eventId) ===
        (change.kind === "message" || change.kind === "decryption"),
      "Shadow operation has an inconsistent source event ID.",
    );
    let canonical = incoming;
    if (old) {
      if (
        old.redacted === 1 ||
        ((change.kind === "message" || change.kind === "decryption") && old.pending === 0)
      ) {
        canonical = old;
      } else if (change.kind === "redaction") {
        canonical = { ...old, text: "", html: null, redacted: 1, pending: 0 };
      } else {
        canonical = {
          ...incoming,
          edited: old.edited === 1 ? 1 : incoming.edited!,
          reply_to: incoming.reply_to ?? old.reply_to!,
          attempts: Math.max(old.attempts as number, incoming.attempts as number),
        };
      }
    }
    if (old && contentFields.every((key) => old[key] === canonical[key])) {
      if (old.attempts !== canonical.attempts)
        rows.set(eventId, { ...old, attempts: canonical.attempts! });
      unchanged++;
    } else {
      requireMigration(
        change.delivery !== "unresolved",
        "Shadow change requires delivery reconciliation.",
      );
      requireMigration(position(head + 1), "Journal positions exceed the supported integer range.");
      head++;
      rows.set(eventId, {
        ...canonical,
        seq: old?.seq ?? head,
        rev: head,
        received_at: old?.received_at ?? canonical.received_at!,
        ts:
          old?.pending === 0 || change.kind === "redaction"
            ? (old?.ts ?? canonical.ts!)
            : canonical.ts!,
      });
      if (old) revised++;
      else appended++;
    }
    applied.set(operation, fingerprint);
  }
  return {
    head,
    rows: [...rows.values()],
    applied: Object.fromEntries(applied),
    lastOrder,
    appended,
    revised,
    unchanged,
  };
}
