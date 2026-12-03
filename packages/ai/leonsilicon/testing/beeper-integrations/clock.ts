import { isDeadline, type Alarm, type Clock } from "@-/ai.leonsilicon.services.beeper-contracts";

export class ManualClock implements Clock {
  #at: number;

  constructor(start = 1_800_000_000_000) {
    if (!isDeadline(start)) throw new RangeError("invalid clock start");
    this.#at = start;
  }

  now(): number {
    return this.#at;
  }

  advance(ms: number): void {
    if (!isDeadline(ms) || !isDeadline(this.#at + ms))
      throw new RangeError("invalid clock advance");
    this.#at += ms;
  }
}

/** One Durable Object alarm slot. A fired alarm is consumed before the handler starts. */
export class ManualAlarm implements Alarm {
  readonly #clock: Clock;
  #failNext = false;
  at: number | null = null;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  failNextSet(): void {
    this.#failNext = true;
  }

  setAlarm(at: number): Promise<void> {
    if (!isDeadline(at)) return Promise.reject(new RangeError("invalid alarm deadline"));
    if (this.#failNext) {
      this.#failNext = false;
      return Promise.reject(new Error("injected alarm scheduling failure"));
    }
    this.at = at;
    return Promise.resolve();
  }

  deleteAlarm(): Promise<void> {
    this.at = null;
    return Promise.resolve();
  }

  async fireDue(handle: () => Promise<void>): Promise<boolean> {
    if (this.at === null || this.at > this.#clock.now()) return false;
    this.at = null;
    await handle();
    return true;
  }
}
