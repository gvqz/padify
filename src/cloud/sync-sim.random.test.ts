import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { uninstallSwitchboard } from '../testing/sync-sim/realm';
import { formatSeed } from '../testing/sync-sim/prng';
import { runRandomScenario } from '../testing/sync-sim/sim';

// The seeded random run of the two-device sync simulator. Run it alone:
//   TZ=UTC npx vitest run src/cloud/sync-sim.random.test.ts
// Every run of a seed is the same run (src/cloud/sync-sim.determinism.test.ts
// pins that), so the seed lists below are stable facts about the engine at
// this commit, not flakes. A failure names its seed and prints the trace —
// every line is a DSL step; replay with runRandomScenario(seed, { steps }).
//
// Both invariants hold on every seed. The two that once did not — S1, a
// converged word dropped by a merge over a stale base after a reload, and
// S2, a rename overwritten without a park — are recorded with their repros
// in qa/findings-2026-12-31-sync-sim.md; the stories in sync-sim.test.ts
// keep their minimal repros as positive tests.

const SEEDS = 40;
const STEPS = 20;

/** Seeds where a typed word or name ends up nowhere on the device that
 *  typed it — live, trash, editor or a parked conflict record. */
const allSeeds = Array.from({ length: SEEDS }, (_v, index) => index + 1);

afterEach(() => {
  uninstallSwitchboard();
});

function describeRun(seed: number, violations: readonly string[]): string {
  return `${formatSeed(seed)}:\n    ${violations.join('\n    ')}`;
}

async function violationsOf(seed: number): Promise<{
  words: string[];
  monotone: string[];
  trace: string[];
}> {
  const { violations, trace } = await runRandomScenario(seed, {
    steps: STEPS,
    convergeAtEnd: false,
  });
  return {
    words: violations
      .filter((violation) => violation.invariant === 'NO LOST WORDS')
      .map((violation) => `${violation.message}\n      trace: ${trace.join(' | ')}`),
    monotone: violations
      .filter((violation) => violation.invariant === 'MONOTONE')
      .map((violation) => `${violation.message}\n      trace: ${trace.join(' | ')}`),
    trace,
  };
}

describe('the two-device sync simulator — seeded random scenarios', () => {
  it(`never loses a typed word on the device that typed it (${SEEDS} seeds × ${STEPS} steps)`, async () => {
    const failures: string[] = [];
    for (const seed of allSeeds) {
      const { words } = await violationsOf(seed);
      if (words.length > 0) {
        failures.push(describeRun(seed, words));
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  }, 120_000);

  it(`no device lands an older, different row than its own last landed row (MONOTONE, ${SEEDS} seeds)`, async () => {
    const offenders: string[] = [];
    for (const seed of allSeeds) {
      const { monotone } = await violationsOf(seed);
      if (monotone.length > 0) {
        offenders.push(describeRun(seed, monotone));
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  }, 120_000);
});
