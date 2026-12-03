import type { MatrixEnvelope } from "@-/ai.leonsilicon.services.beeper-contracts";

export interface HistoryPage {
  events: MatrixEnvelope[];
  start?: string;
  end?: string;
}

export interface GapRequest {
  roomId: string;
  /** The room's prev_batch on the first page, then the persisted end of the last page. */
  from: string;
  /** The previous account sync token. Opaque and used only as a /messages boundary. */
  to: string;
  /** Recorded page cursors for this gap, to detect cycles longer than one page. */
  seen?: ReadonlySet<string>;
  /** An event independently known to mark already-covered history, if available. */
  anchorEventId?: string;
  limit?: number;
  signal?: AbortSignal;
}

export type GapPage = {
  /** Wire order, newest first. Stage by page/event ordinal and replay in reverse. */
  events: MatrixEnvelope[];
} & (
  | { kind: "complete"; boundary: "token" | "anchor" }
  | { kind: "continue"; from: string }
  | { kind: "blocked"; reason: "missing_boundary" | "repeated_cursor" | "start_mismatch" }
);

export function assessGapPage(page: HistoryPage, gap: GapRequest): GapPage {
  if (page.start !== undefined && page.start !== gap.from)
    return { kind: "blocked", reason: "start_mismatch", events: [] };
  const events = page.events;
  const anchor = gap.anchorEventId
    ? events.findIndex(({ eventId }) => eventId === gap.anchorEventId)
    : -1;
  if (anchor >= 0) return { kind: "complete", boundary: "anchor", events: events.slice(0, anchor) };
  if (page.end === gap.to) return { kind: "complete", boundary: "token", events };
  if (!page.end) return { kind: "blocked", reason: "missing_boundary", events };
  if (page.end === gap.from || gap.seen?.has(page.end))
    return { kind: "blocked", reason: "repeated_cursor", events };
  return { kind: "continue", from: page.end, events };
}
