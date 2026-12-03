import {
  boundedRetryAt,
  grokApprovalDigest,
  isRecord,
  type Clock,
  type GrokCard,
  type SlackMarker,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { cardMessage, maxCardAge, readCard, slackChannel, slackTs, validKey } from "#cards";
import { closedCard, type ApprovalStatePort, type CardRecord } from "#state";
import { HttpStatus, digest, within, type approvalRoster, type approvalSlack } from "#wire";

export const approvalMarkerType = "grok_card_approval";
export const approvalMarker = (key: string) => digest([approvalMarkerType, key]);

export interface ApprovalMarker extends SlackMarker {
  appId: string;
  eventType: typeof approvalMarkerType;
}

export interface ApprovalMarkerReader {
  findMarker(
    marker: ApprovalMarker,
  ): Promise<{ ts: string } | { missing: true } | { uncertain: true }>;
}

export interface ApprovalDependencies {
  clock: Clock;
  state: ApprovalStatePort;
  roster: ReturnType<typeof approvalRoster>;
  slack: ReturnType<typeof approvalSlack>;
  markers: ApprovalMarkerReader;
  /** Take the current relay and account fence immediately before each external effect. */
  canWrite(): Promise<boolean>;
  /** Read the exact task root using a workspace-scoped Slack identity. */
  taskDestination?(channel: string, root: string): Promise<boolean>;
  requireActionVersion?: boolean;
  report?: (reason: string, fields?: { key?: string; count?: number }) => void;
}

const dmRejected = new Set(["channel_not_found", "not_in_channel", "is_archived", "no_permission"]);
const permanentEdit = new Set([
  "message_not_found",
  "cant_update_message",
  "channel_not_found",
  "is_archived",
]);
const definiteNoPost = new Set([
  ...dmRejected,
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "missing_scope",
  "restricted_action",
  "invalid_arguments",
  "invalid_blocks",
  "invalid_metadata",
  "msg_too_long",
  "no_text",
  "ratelimited",
]);

export const freshWrite = async (deps: ApprovalDependencies) => {
  try {
    return (await within(800, () => deps.canWrite())) === true;
  } catch {
    return false;
  }
};

export function shownAfterTyping(current: GrokCard, latest: GrokCard): GrokCard {
  // The transcript can echo form data. Keep the pre-submit presentation and only remove
  // choices/fields that the roster no longer offers (partial steps can leave a form open).
  return {
    ...current,
    fields: current.fields?.filter((field) => latest.fields?.some(({ key }) => key === field.key)),
    options: current.options?.filter((option) =>
      latest.options?.some(({ id }) => id === option.id),
    ),
  };
}

export { grokApprovalDigest as shownDigest };

function retryAt(now: number, error?: unknown, fallbackMs = 4_000): number {
  return boundedRetryAt({
    now,
    retryAfter: error instanceof HttpStatus ? error.retryAfter : undefined,
    fallbackMs,
    maxMs: 300_000,
    minMs: 1_000,
  });
}

function discovered(card: GrokCard, now: number): boolean {
  return (
    card.state === "pending" &&
    (!card.asked_at || now - card.asked_at <= maxCardAge) &&
    (!card.expires_at || card.expires_at > now)
  );
}

export class CardSweep {
  private readonly deps: ApprovalDependencies;
  private readonly owner: string;
  private readonly app: string;

  constructor(deps: ApprovalDependencies, owner: string, app: string) {
    this.deps = deps;
    this.owner = owner;
    this.app = app;
  }

  async tick({ activeUntil }: { activeUntil: number }): Promise<{ hot: boolean }> {
    const { clock, state, roster, report } = this.deps;
    const now = clock.now();
    if (!(await freshWrite(this.deps))) return { hot: false };
    const id = crypto.randomUUID();
    if (!(await state.claimSweep(id, now))) return { hot: true };
    const until = performance.now() + 8_000;
    try {
      const rows = await state.snapshot(now);
      const track = rows.filter((row) => row.phase !== "closed").map((row) => row.key);
      const requestedAt = clock.now();
      let list: Awaited<ReturnType<typeof roster.cards>> | undefined;
      try {
        list = await within(3_200, (signal) => roster.cards(track, signal));
      } catch {
        report?.("card_read_failed");
      }
      if (list?.ok !== true || !Array.isArray(list.cards) || !Array.isArray(list.gone)) {
        if (list) report?.("card_read_failed");
        // Deliver previously confirmed closures even during a roster read outage.
        await this.deliver(
          rows.filter((row) => row.phase === "closed"),
          until,
        );
        return { hot: rows.length > 0 || activeUntil > now };
      }
      const source: readonly unknown[] = list.cards;
      const gone = new Set(list.gone.filter(validKey));
      const unavailable = new Set(
        Array.isArray(list.unavailable) ? list.unavailable.filter(validKey) : [],
      );
      const found = new Map<string, GrokCard>();
      const delegated = new Set<string>();
      for (const value of source.slice(0, 512)) {
        if (isRecord(value) && validKey(value.key) && value.onepassword != null)
          delegated.add(value.key);
        else {
          const card = readCard(value);
          if (card && !found.has(card.key)) {
            if (card.state === "pending" && this.deps.requireActionVersion && !card.actionVersion)
              unavailable.add(card.key);
            else found.set(card.key, card);
          }
        }
      }
      const ready: CardRecord[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (performance.now() >= until) break;
        seen.add(row.key);
        if (unavailable.has(row.key)) continue;
        const latest = found.get(row.key);
        const adjusted = await this.observe(
          row,
          latest,
          gone.has(row.key),
          delegated.has(row.key),
          requestedAt,
        );
        if (adjusted) ready.push(adjusted);
      }
      let discoveredCount = 0;
      for (const card of found.values()) {
        if (performance.now() >= until || discoveredCount >= 8) break;
        if (seen.has(card.key) || !discovered(card, now)) continue;
        const row = await state.replace({
          key: card.key,
          card,
          revision: 0,
          channel: card.slack?.channel ?? "",
          ts: "",
          digest: await grokApprovalDigest(card),
          phase: "ready",
          startedAt: 0,
          expiresAt: card.expires_at,
          dueAt: now,
        });
        if (row) {
          ready.push(row);
          discoveredCount++;
        }
      }
      await this.deliver(ready, until);
      return {
        hot:
          list.hot === true ||
          activeUntil > now ||
          rows.some((row) => row.phase !== "closed" || row.dirty) ||
          ready.some((row) => row.phase !== "closed" || row.dirty),
      };
    } finally {
      await state.releaseSweep(id);
    }
  }

  private async observe(
    row: CardRecord,
    latest: GrokCard | undefined,
    gone: boolean,
    delegated: boolean,
    requestedAt: number,
  ): Promise<CardRecord | null> {
    if (row.closedAt !== undefined || !row.card) return row;
    const now = this.deps.clock.now();
    let outcome: string | undefined;
    if (delegated) outcome = "Continue in Zami";
    else if (latest?.state === "done") {
      outcome = row.typed ? "No longer waiting" : latest.outcome || "No longer waiting";
    } else if (!latest && gone) outcome = "The bot was deleted";
    else if (!latest && row.expiresAt && now > row.expiresAt + 60_000) outcome = "Expired";
    if (outcome) {
      const closed = closedCard(row, now, outcome);
      if (row.phase === "ready") {
        closed.phase = "closed";
        closed.card = null;
        closed.dirty = false;
      }
      return this.deps.state.replace(closed);
    }
    if (latest?.state !== "pending")
      return row.phase === "ready" || (row.phase === "posted" && row.dirty) ? null : row;
    const next = row.typed ? shownAfterTyping(row.card, latest) : latest;
    const nextDigest = await grokApprovalDigest(next);
    const changed = row.digest !== nextDigest;
    const unlocked = row.lock?.refresh && row.lock.until <= requestedAt;
    const rerender = row.phase === "posted" && (changed || row.renderedDigest !== nextDigest);
    if (!changed && !unlocked && (!rerender || row.dirty)) return row;
    return this.deps.state.replace({
      ...row,
      card: next,
      digest: nextDigest,
      expiresAt: next.expires_at ?? row.expiresAt,
      lock: unlocked ? undefined : row.lock,
      dirty: row.dirty || rerender,
      dueAt: rerender && !row.dirty ? now : row.dueAt,
    });
  }

  private async deliver(rows: CardRecord[], until: number): Promise<void> {
    const now = this.deps.clock.now();
    const due = rows
      .filter(
        (row) =>
          row.dueAt <= now &&
          (row.dirty || row.phase === "ready" || row.phase === "posting" || row.phase === "parked"),
      )
      .sort((a, b) => a.dueAt - b.dueAt);
    for (const row of due.slice(0, 6)) {
      if (performance.now() >= until - 1_500) break;
      try {
        if (row.phase === "posting" || row.phase === "parked") await this.reconcilePost(row);
        else if (row.phase === "ready") await this.sendPost(row, until);
        else await this.update(row, until);
      } catch (error) {
        await this.deps.state.replace({ ...row, dueAt: retryAt(this.deps.clock.now(), error) });
        this.deps.report?.("card_delivery_failed", { key: row.key });
      }
    }
  }

  private remaining(until: number) {
    return Math.max(0, Math.min(1_400, until - performance.now()));
  }

  private async dm(until: number): Promise<string> {
    const { state, slack } = this.deps;
    const cached = await state.getDm();
    if (cached && !this.deps.taskDestination) return cached;
    // conversations.open is get-or-create for this exact app/user conversation.
    if (!(await freshWrite(this.deps))) return "";
    const opened = await within(this.remaining(until), (signal) =>
      slack("conversations.open", { users: this.owner }, signal),
    );
    if (
      opened?.ok !== true ||
      !isRecord(opened.channel) ||
      !slackChannel(opened.channel.id) ||
      !opened.channel.id.startsWith("D")
    )
      return "";
    await state.setDm(opened.channel.id);
    return opened.channel.id;
  }

  private async sendPost(row: CardRecord, until: number): Promise<void> {
    if (!row.card || row.closedAt !== undefined) return;
    const { clock, state, slack, report } = this.deps;
    let channel = row.channel;
    let threadTs = row.card.slack?.channel === channel ? row.card.slack.thread_ts : undefined;
    try {
      if (
        channel &&
        this.deps.taskDestination &&
        (!threadTs || !(await this.taskDestination(channel, threadTs, until)))
      ) {
        channel = "";
        threadTs = undefined;
      }
      if (!channel) channel = await this.dm(until);
    } catch (error) {
      await state.replace({ ...row, dueAt: retryAt(clock.now(), error) });
      return;
    }
    if (!channel) {
      await state.replace({ ...row, dueAt: retryAt(clock.now()) });
      return;
    }
    const key = await approvalMarker(row.key);
    const message = cardMessage(row.card, this.owner, undefined, row.digest);
    const now = clock.now();
    if (this.remaining(until) <= 0) return;
    const attempt = await state.replace({
      ...row,
      channel,
      threadTs,
      phase: "posting",
      startedAt: now,
      dueAt: retryAt(now),
    });
    if (!attempt) return;
    if (!(await freshWrite(this.deps)) || this.remaining(until) <= 0) {
      await state.replace({ ...attempt, phase: "ready" });
      return;
    }
    try {
      const posted = await within(this.remaining(until), (signal) =>
        slack(
          "chat.postMessage",
          {
            channel,
            ...message,
            unfurl_links: false,
            unfurl_media: false,
            parse: "none",
            metadata: { event_type: approvalMarkerType, event_payload: { key } },
          },
          signal,
        ),
      );
      if (posted?.ok === true && posted.channel === channel && slackTs(posted.ts)) {
        await state.replace({
          ...attempt,
          ts: posted.ts,
          phase: "posted",
          renderedDigest: row.digest,
        });
        return;
      }
      if (
        posted?.ok === false &&
        typeof posted.error === "string" &&
        dmRejected.has(posted.error) &&
        !channel.startsWith("D")
      ) {
        const fallback = await state.replace({
          ...attempt,
          phase: "ready",
          channel: "",
          dueAt: now,
        });
        if (fallback && this.remaining(until) > 0) await this.sendPost(fallback, until);
        return;
      }
      if (
        posted?.ok === false &&
        typeof posted.error === "string" &&
        definiteNoPost.has(posted.error)
      ) {
        await state.replace({
          ...attempt,
          channel: row.channel,
          phase: "ready",
          dueAt: retryAt(clock.now()),
        });
        return;
      }
    } catch (error) {
      if (error instanceof HttpStatus && error.status === 429) {
        await state.replace({ ...attempt, phase: "ready", dueAt: retryAt(clock.now(), error) });
        return;
      }
    }
    await state.replace({ ...attempt, phase: "parked" });
    report?.("card_post_unconfirmed", { key: row.key });
  }

  private async taskDestination(channel: string, root: string, until: number): Promise<boolean> {
    const result = await within(this.remaining(until), () =>
      this.deps.taskDestination!(channel, root),
    );
    if (result === undefined) throw new Error("Approval destination verification timed out");
    return result;
  }

  private async reconcilePost(row: CardRecord): Promise<void> {
    const { state, clock, markers, report } = this.deps;
    const since = (row.startedAt / 1_000).toFixed(6);
    const key = await approvalMarker(row.key);
    const result = await within(1_400, () =>
      markers.findMarker({
        channel: row.channel,
        key,
        since,
        appId: this.app,
        eventType: approvalMarkerType,
      }),
    ).catch(() => undefined);
    if (result && "ts" in result && slackTs(result.ts)) {
      await state.replace({
        ...row,
        ts: result.ts,
        phase: row.closedAt === undefined ? "posted" : "closed",
        // The intended card may have changed while its post was ambiguous.
        dirty: true,
        dueAt: clock.now(),
      });
    } else {
      await state.replace({
        ...row,
        phase: "parked",
        dueAt: retryAt(clock.now(), undefined, 60_000),
      });
      report?.("card_marker_unresolved", { key: row.key });
    }
  }

  private async update(row: CardRecord, until: number): Promise<void> {
    const { clock, state, slack, report } = this.deps;
    if (!row.card || !row.ts || !row.dirty || row.lock) return;
    if (this.deps.taskDestination) {
      const dm = row.channel.startsWith("D");
      const root =
        row.threadTs ??
        (row.card.slack?.channel === row.channel ? row.card.slack.thread_ts : undefined);
      const trusted = dm
        ? (await this.dm(until)) === row.channel
        : Boolean(root && (await this.taskDestination(row.channel, root, until)));
      if (!trusted) {
        await state.replace(
          row.phase === "closed"
            ? { ...row, card: null, dirty: false, renderedDigest: undefined }
            : {
                ...row,
                channel: "",
                ts: "",
                threadTs: undefined,
                phase: "ready",
                dirty: false,
                renderedDigest: undefined,
                dueAt: clock.now(),
              },
        );
        return;
      }
    }
    const message = cardMessage(row.card, "", row.outcome, row.digest);
    const attempt = await state.replace({ ...row, dueAt: retryAt(clock.now()) });
    if (!attempt || !(await freshWrite(this.deps))) return;
    try {
      const result = await within(this.remaining(until), (signal) =>
        slack(
          "chat.update",
          { ...message, channel: row.channel, ts: row.ts, parse: "none" },
          signal,
        ),
      );
      if (
        result?.ok === true ||
        (result?.ok === false &&
          typeof result.error === "string" &&
          permanentEdit.has(result.error))
      ) {
        if (result.ok === false) report?.("card_message_unavailable", { key: row.key });
        await state.replace({
          ...attempt,
          dirty: false,
          renderedDigest: result.ok === true ? row.digest : undefined,
          card: row.phase === "closed" ? null : row.card,
        });
      }
    } catch (error) {
      if (error instanceof HttpStatus && error.status === 429)
        await state.replace({ ...attempt, dueAt: retryAt(clock.now(), error) });
    }
  }
}
