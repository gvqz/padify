import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { uninstallSwitchboard } from '../testing/sync-sim/realm';
import { runRandomScenario, type RunState } from '../testing/sync-sim/sim';

// A seeded run must give the same result every time. This file runs a few
// seeds three times each and demands identical aliased traces, identical
// violations and identical end states — the guard against a timing leak
// (an async cycle settling late, a timer firing under the wrong device)
// quietly turning the random lane into a different scenario per run.

afterEach(() => {
  uninstallSwitchboard();
});

const STEPS = 20;

describe('the two-device sync simulator — determinism', () => {
  for (const seed of [0x1d, 0x08, 0x06]) {
    it(`seed 0x${seed.toString(16)} runs the same way three times`, async () => {
      const runs: Array<{
        trace: string[];
        states: RunState[];
        violations: string[];
        state: RunState;
      }> = [];
      for (let run = 0; run < 3; run += 1) {
        const { trace, states, violations, state } = await runRandomScenario(seed, {
          steps: STEPS,
          convergeAtEnd: false,
        });
        runs.push({ trace, states, violations: violations.map((v) => v.message), state });
      }
      const [first, second, third] = runs;
      // Direct comparisons: vitest's diff names the first differing step.
      expect(first.trace.join(' | '), 'the step sequence diverged between run 1 and run 2').toBe(
        second.trace.join(' | '),
      );
      expect(first.states, 'a step ended in a different state in run 2').toEqual(second.states);
      expect(first.violations).toEqual(second.violations);
      expect(second.trace).toEqual(third.trace);
      expect(second.states).toEqual(third.states);
      expect(second.violations).toEqual(third.violations);
    }, 120_000);
  }
});
