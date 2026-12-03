export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface SweepCadence {
  ordinaryMs: number;
  activeGrokMs: number;
  afterSendMs: number;
}

export const defaultSweepCadence: Readonly<SweepCadence> = {
  ordinaryMs: 30_000,
  activeGrokMs: 3_000,
  afterSendMs: 1_000,
};

export const beeperDataRetention = {
  journalMs: 7 * 86_400_000,
  journalMaxRows: 100_000,
  sendLedgerMs: 30 * 86_400_000,
  stagedAttachmentsMs: 86_400_000,
  verifiedAttachmentsMs: 7 * 86_400_000,
} as const;

const maxDateMs = 8_640_000_000_000_000;

/** All persisted alarm deadlines are representable epoch milliseconds. */
export function isDeadline(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxDateMs
  );
}

export function boundedDelayMs(
  requestedMs: number | undefined,
  { fallbackMs, maxMs, minMs = 0 }: { fallbackMs: number; maxMs: number; minMs?: number },
): number {
  if (!isDeadline(fallbackMs) || !isDeadline(minMs) || !isDeadline(maxMs) || minMs > maxMs) {
    throw new RangeError("invalid delay policy");
  }
  const selected =
    requestedMs !== undefined && Number.isFinite(requestedMs) && requestedMs >= 0
      ? requestedMs
      : fallbackMs;
  return Math.max(minMs, Math.min(Math.ceil(selected), maxMs));
}

export function checkedSweepCadence(override: Partial<SweepCadence> = {}): SweepCadence {
  const delay = (key: keyof SweepCadence) =>
    boundedDelayMs(override[key], {
      fallbackMs: defaultSweepCadence[key],
      minMs: 1_000,
      maxMs: 300_000,
    });
  return {
    ordinaryMs: delay("ordinaryMs"),
    activeGrokMs: delay("activeGrokMs"),
    afterSendMs: delay("afterSendMs"),
  };
}

function retryAfterDelay(
  value: string | null | undefined,
  now: number,
  maxMs: number,
): number | undefined {
  const header = value?.trim();
  if (!header || header.length > 128) return undefined;
  if (/^\d+$/.test(header)) return Math.min(Number(header) * 1_000, maxMs);
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) {
    return undefined;
  }
  const parsed = Date.parse(header);
  return Number.isFinite(parsed) ? Math.max(0, parsed - now) : undefined;
}

export function boundedRetryAt(options: {
  now: number;
  retryAfter?: string | null;
  matrixRetryAfterMs?: number;
  fallbackMs: number;
  maxMs: number;
  minMs?: number;
}): number {
  if (!isDeadline(options.now)) throw new RangeError("invalid clock");
  const matrixDelay = options.matrixRetryAfterMs;
  const delay =
    matrixDelay !== undefined && Number.isFinite(matrixDelay) && matrixDelay >= 0
      ? matrixDelay
      : retryAfterDelay(options.retryAfter, options.now, options.maxMs);
  return Math.min(maxDateMs, options.now + boundedDelayMs(delay, options));
}

export interface Alarm {
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** Each object owns an independent schema. Migrate synchronously before allowing work. */
export interface VersionedSqlite<Sql> {
  version(): number;
  transactionSync<T>(run: (sql: Sql) => T extends PromiseLike<unknown> ? never : T): T;
  setVersion(sql: Sql, version: number): void;
}

export interface DueJob<Kind extends string = string> {
  kind: Kind;
  scope: string;
  dueAt: number;
  attempts: number;
  leaseUntil: number | null;
}

export interface WorkBudget {
  maxItems: number;
  maxBytes: number;
  deadlineAt: number;
}

export type AlarmOutcome = { kind: "scheduled"; at: number } | { kind: "idle" | "signed_out" };

export interface WorkOutcome {
  processed: number;
  madeProgress: boolean;
  nextAlarm: AlarmOutcome;
}

/** Stop at the budget and persist a continuation before returning. */
export interface DueWorkRunner {
  runDue(budget: WorkBudget): Promise<WorkOutcome>;
}

/** Only report a handled wake after scheduling succeeds or a terminal outcome is durable. */
export async function settleAlarm(alarm: Alarm, outcome: AlarmOutcome): Promise<void> {
  if (outcome.kind === "scheduled") {
    if (!isDeadline(outcome.at)) throw new RangeError("invalid alarm deadline");
    await alarm.setAlarm(outcome.at);
    return;
  }
  await alarm.deleteAlarm();
}
