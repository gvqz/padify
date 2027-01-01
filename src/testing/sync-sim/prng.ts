/**
 * A seeded PRNG for the sync simulator — no Math.random anywhere in a run,
 * so a failing seed is a repro: the same seed walks the same steps, picks
 * the same notes, types the same words.
 *
 * mulberry32: 32 bits of state, a few integer ops, uniform enough for a
 * test generator and identical on every platform (no floating-point tricks
 * beyond one division). The engine's own id minting (createTabId reads
 * Math.random) is routed through the same stream by the simulator, so even
 * note ids replay.
 */

export class Rng {
  private state: number;
  /** How many values this stream has produced — the determinism probe's
   *  "which step consumed a different number of rolls" read. */
  calls = 0;

  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }

  /** The next uniform float in [0, 1). */
  next(): number {
    this.calls += 1;
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** An integer in [0, bound). */
  int(bound: number): number {
    return Math.floor(this.next() * bound);
  }

  /** True with probability p. */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** A uniform element (undefined when empty). */
  pick<T>(items: readonly T[]): T | undefined {
    return items.length === 0 ? undefined : items[this.int(items.length)];
  }

  /** A uniform element — throws when the pool is empty (a generator bug). */
  mustPick<T>(items: readonly T[], what: string): T {
    const picked = this.pick(items);
    if (picked === undefined) {
      throw new Error(`the generator wanted ${what} but the pool was empty`);
    }
    return picked;
  }

  /** One of the outcomes, by weight. */
  weighted<T>(outcomes: ReadonlyArray<readonly [T, number]>): T {
    const total = outcomes.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = this.next() * total;
    for (const [outcome, weight] of outcomes) {
      roll -= weight;
      if (roll < 0) {
        return outcome;
      }
    }
    return outcomes[outcomes.length - 1]![0];
  }

  /** A copy sharing nothing but the seed's beginning — for sub-streams. */
  fork(salt: number): Rng {
    return new Rng((this.seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0);
  }
}

/** A seed's printable spelling — the number a failing test names. */
export function formatSeed(seed: number): string {
  return `0x${(seed >>> 0).toString(16).padStart(8, '0')}`;
}
