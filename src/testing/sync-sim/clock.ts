/**
 * A device's private clock and timer queue.
 *
 * The sync engine arms real timers — the 1.2 s push debounce (onLocalChange),
 * the 400 ms persist debounce (schedulePersist), the 1 s re-run a queued
 * cycle schedules, the 30 s periodic tick — and reads `Date.now()` for every
 * updatedAt stamp. In the simulator each device owns ONE of these: the
 * engine's bare `setTimeout` calls land in this queue (see realm.ts — the
 * switchboard routes the global to the active device), and they fire only
 * when the test advances THIS device. Nothing fires on wall-clock time, so a
 * run is deterministic, and nothing fires under another device's globals.
 */

export interface SimTimer {
  readonly id: number;
  /** When the timer is due, on the device's clock. */
  at: number;
  fn: () => void;
  /** setInterval's period; null for a one-shot. */
  interval: number | null;
}

export class DeviceClock {
  /** The device's wall clock, epoch ms. */
  now: number;

  private nextId = 1;
  private readonly timers = new Map<number, SimTimer>();

  constructor(now: number) {
    this.now = now;
  }

  setTimeout(fn: () => void, ms = 0): number {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.now + Math.max(0, ms), fn, interval: null });
    return id;
  }

  clearTimeout(id: number | null | undefined): void {
    if (id !== null && id !== undefined) {
      this.timers.delete(id);
    }
  }

  setInterval(fn: () => void, ms = 0): number {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.now + Math.max(0, ms), fn, interval: Math.max(1, ms) });
    return id;
  }

  clearInterval(id: number | null | undefined): void {
    if (id !== null && id !== undefined) {
      this.timers.delete(id);
    }
  }

  /** How many timers are armed (the periodic tick counts). */
  pending(): number {
    return this.timers.size;
  }

  /** True when some timer comes due within `ms` on this clock. */
  dueWithin(ms: number): boolean {
    for (const timer of this.timers.values()) {
      if (timer.at <= this.now + ms) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fires every timer due within `ms`, in (due time, arm order) order,
   * advancing the clock to each due time as it fires (the engine's stamps
   * then read the moment the timer was meant to run, not the end of the
   * hop). Answers how many fired. Callers await the engine between fires
   * (see Device.settle) — a fired callback may re-arm or queue a cycle.
   */
  fireDue(ms: number): number {
    const horizon = this.now + ms;
    let fired = 0;
    // A guard, not a design point: a callback that re-arms itself at 0 ms
    // forever would otherwise spin here. The engine's quickest re-arm is
    // the queued cycle's 1 s; nothing legitimate comes near this ceiling.
    const ceiling = 10_000;
    for (;;) {
      let next: SimTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.at <= horizon && (next === null || timer.at < next.at)) {
          next = timer;
        }
      }
      if (next === null || fired >= ceiling) {
        break;
      }
      this.now = Math.max(this.now, next.at);
      if (next.interval === null) {
        this.timers.delete(next.id);
      } else {
        next.at += next.interval;
      }
      next.fn();
      fired += 1;
    }
    this.now = Math.max(this.now, horizon);
    return fired;
  }

  /** Moves the clock forward without firing anything due later than `ms`. */
  advance(ms: number): void {
    this.now += ms;
  }

  /** Disarms everything — a device teardown or a reload. */
  clear(): void {
    this.timers.clear();
  }
}
