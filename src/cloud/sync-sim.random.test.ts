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
// vitest 3.2 carries no test.failing, so an engine bug is pinned as an
// ASSERT-THE-BUG test: it is green while the bug exists and goes red the
// moment the engine fixes it. Each is named PINNED and says where the
// root cause is recorded (qa/findings-2026-12-31-sync-sim.md).

const SEEDS = 40;
const STEPS = 20;

/** Seeds where a typed word or name ends up nowhere on the device that
 *  typed it — live, trash, editor or a parked conflict record. */
const WORD_LOSS_SEEDS = [
  0x1, 0x7, 0x9, 0xb, 0xc, 0xd, 0xf, 0x10, 0x11, 0x15, 0x16, 0x17, 0x19, 0x1d, 0x1f, 0x23, 0x27,
];

const allSeeds = Array.from({ length: SEEDS }, (_v, index) => index + 1);
const cleanSeeds = allSeeds.filter((seed) => !WORD_LOSS_SEEDS.includes(seed));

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
  it(`never loses a typed word on the device that typed it (${cleanSeeds.length} clean seeds × ${STEPS} steps)`, async () => {
    const failures: string[] = [];
    for (const seed of cleanSeeds) {
      const { words } = await violationsOf(seed);
      if (words.length > 0) {
        failures.push(describeRun(seed, words));
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  }, 120_000);
});

describe('PINNED ENGINE BUGS (assert-the-bug: green while the bug exists, red once fixed)', () => {
  it(`${WORD_LOSS_SEEDS.length} seeds lose a typed word or name on the device that typed it`, async () => {
    const seedsThatLose: string[] = [];
    for (const seed of WORD_LOSS_SEEDS) {
      const { words } = await violationsOf(seed);
      if (words.length > 0) {
        seedsThatLose.push(describeRun(seed, words));
      }
    }
    // Findings S1 (a converged word dropped by a merge over a stale base
    // after a reload — src/cloud/sync.ts mergeRemote / mergeNoteVersions)
    // and S2 (a rename overwritten without a park — the mergeRemote gate
    // keys on content, so a rename-only divergence never parks).
    expect(
      seedsThatLose.length,
      `only ${seedsThatLose.length} seeds still lose a word:\n${seedsThatLose.join('\n')}`,
    ).toBe(WORD_LOSS_SEEDS.length);
  }, 120_000);

  it(`no device lands an older, different row than its own last landed row (MONOTONE, ${SEEDS} seeds)`, async () => {
    const offenders: string[] = [];
    for (const seed of allSeeds) {
      const { monotone } = await violationsOf(seed);
      if (monotone.length > 0) {
        offenders.push(describeRun(seed, monotone));
      }
    }
    // Withheld as a bug: the MONOTONE reports that first surfaced here were
    // an artifact of the harness starting both device clocks at the same
    // instant (equal updatedAt stamps). With skewed clocks no seed offends.
    expect(offenders, offenders.join('\n')).toEqual([]);
  }, 120_000);
});
