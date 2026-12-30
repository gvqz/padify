import { afterEach, describe, expect, it } from 'vitest';
import { mergeStrategyFor, registerMergeStrategy, type NoteMergeResult } from './strategy';
import { mergeNoteVersions } from './notes';
// The drawing registers at evaluation — the one production strategy. The
// seam tests below run against a throwaway kind so the registry's own
// rules (register, replace, unregister, reset) are pinned in isolation.
import '../editor/drawing/merge';

const clean = (content: string): NoteMergeResult => ({ status: 'clean', content, name: null });

describe('the merge-strategy seam', () => {
  afterEach(() => {
    // Only the throwaway kind leaves — the drawing's registration is the
    // production state the later tests read.
    registerMergeStrategy('made-up-kind', null);
  });

  it('starts empty for a kind nobody registered', () => {
    expect(mergeStrategyFor('tasks')).toBeUndefined();
    expect(mergeStrategyFor(undefined)).toBeUndefined();
  });

  it('registers, replaces and unregisters under the note type', () => {
    const first = { merge: () => clean('one') };
    const second = { merge: () => clean('two') };
    registerMergeStrategy('made-up-kind', first);
    expect(mergeStrategyFor('made-up-kind')).toBe(first);
    registerMergeStrategy('made-up-kind', second);
    expect(mergeStrategyFor('made-up-kind')).toBe(second);
    registerMergeStrategy('made-up-kind', null);
    expect(mergeStrategyFor('made-up-kind')).toBeUndefined();
  });

  it('mergeNoteVersions consults the registry before the prose guard', () => {
    const seen: string[] = [];
    registerMergeStrategy('made-up-kind', {
      merge: (base, mine, theirs) => {
        seen.push(`${base.content}|${mine.content}|${theirs.content}`);
        return clean('merged-by-strategy');
      },
    });
    const result = mergeNoteVersions(
      { name: null, content: 'b', noteType: 'made-up-kind' },
      { name: null, content: 'm', noteType: 'made-up-kind' },
      { name: null, content: 't', noteType: 'made-up-kind' },
    );
    expect(result).toEqual({ status: 'clean', content: 'merged-by-strategy', name: null });
    expect(seen).toEqual(['b|m|t']);
  });

  it('a kind change between the sides never reaches the strategy', () => {
    let calls = 0;
    registerMergeStrategy('made-up-kind', {
      merge: () => {
        calls += 1;
        return clean('x');
      },
    });
    const result = mergeNoteVersions(
      { name: null, content: 'b', noteType: 'made-up-kind' },
      { name: null, content: 'm', noteType: 'made-up-kind' },
      { name: null, content: 't', noteType: 'markdown' },
    );
    expect(calls).toBe(0);
    expect(result.status).toBe('unmergeable');
  });

  it('the drawing is registered by its own module', () => {
    expect(mergeStrategyFor('drawing')).toBeDefined();
  });
});
