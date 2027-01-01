import { describe, expect, it } from 'vitest';
import { mergeThreeWay } from './diff3';
import { tokenizeHtml, tokenizeText, detokenize } from './tokens';

const words = (source: string) => tokenizeText(source);
const mergeWords = (base: string, mine: string, theirs: string) => {
  const result = mergeThreeWay(words(base), words(mine), words(theirs));
  return { ...result, text: detokenize(result.merged) };
};

describe('mergeThreeWay — the cheap wins', () => {
  it('both sides identical: that version wins', () => {
    const merge = mergeWords('buy milk', 'buy oat milk', 'buy oat milk');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('buy oat milk');
  });

  it('mine never moved: theirs wins wholesale', () => {
    const merge = mergeWords('buy milk', 'buy milk', 'buy milk and eggs');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('buy milk and eggs');
  });

  it('theirs never moved: mine wins wholesale', () => {
    const merge = mergeWords('buy milk', 'buy milk and eggs', 'buy milk');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('buy milk and eggs');
  });
});

describe('mergeThreeWay — the auto-merge', () => {
  it('edits at opposite ends of the list merge — the grocery story', () => {
    const merge = mergeWords(
      'milk\nbread\neggs\nrice\ncoffee', // base
      'oat milk\nbread\neggs\nrice\ncoffee', // here: renamed the top item
      'milk\nbread\neggs\nrice\ndecaf coffee', // there: fixed the bottom
    );
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('oat milk\nbread\neggs\nrice\ndecaf coffee');
  });

  it('an insertion and a deletion at different spots merge', () => {
    const merge = mergeWords('one two three four', 'one two three four five', 'one three four');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('one three four five');
  });

  it('both sides made the SAME change: it applies once', () => {
    const merge = mergeWords('buy milk', 'buy oat milk', 'buy oat milk');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('buy oat milk');
  });

  it('interleaved but non-overlapping edits merge', () => {
    const base = 'a b c d e f g h';
    const mine = 'a B c d e f g h'; // capitalized b
    const theirs = 'a b c d e f G h'; // capitalized g
    const merge = mergeWords(base, mine, theirs);
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('a B c d e f G h');
  });
});

describe('mergeThreeWay — the conflicts', () => {
  it('both sides REWROTE the same words differently', () => {
    const merge = mergeWords('buy milk today', 'buy red coffee today', 'buy blue tea today');
    expect(merge.conflict).toBe(true);
  });

  it('two insertions at one point are a union — both runs land, in a stable order', () => {
    // Changed 2026-12-31 (the sync-engine audit): this case used to pin
    // 'buy red milk' vs 'buy blue milk' as a conflict. Those are two pure
    // insertions at one anchor — the shape of "both offline, both add a
    // line at the end" — and two runs that never touched each other are
    // not a review. They merge as a union now, ordered by their own text
    // so the result does not depend on which device computes it.
    const merge = mergeWords('buy milk', 'buy red milk', 'buy blue milk');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('buy blue red milk');
  });

  it('the union is symmetric — the same bytes whichever side is mine', () => {
    const ab = mergeWords('a b', 'a b one', 'a b two');
    const ba = mergeWords('a b', 'a b two', 'a b one');
    expect(ab.conflict).toBe(false);
    expect(ab.text).toBe('a b one two');
    expect(ba.text).toBe(ab.text);
  });

  it('an insertion inside a run the other side deleted still conflicts', () => {
    // theirs deletes b c in one run; mine inserts between them — the
    // insertion lands inside a span that is gone, not at a shared point.
    const merge = mergeWords('a b c d', 'a b new c d', 'a d');
    expect(merge.conflict).toBe(true);
  });

  it('one deleted the words the other edited', () => {
    const merge = mergeWords('keep this line', 'keep THIS line', '');
    expect(merge.conflict).toBe(true);
  });

  it('overlapping replacements conflict even when the starts differ', () => {
    const merge = mergeWords('a b c d', 'a X c d', 'a Y c d');
    expect(merge.conflict).toBe(true);
  });

  it('a hunk that reaches back into an applied region conflicts', () => {
    // theirs rewrites b c (base [1,3)); mine rewrites c d (base [2,4)) —
    // theirs applies first, mine then reaches back into the consumed
    // region [1,3).
    const merge = mergeWords('a b c d e', 'a b Q R e', 'a X Y d e');
    expect(merge.conflict).toBe(true);
  });

  it('identical overlapping hunks apply once without conflict', () => {
    const merge = mergeWords('a b c d e', 'a X Y d e', 'a X Y d e');
    expect(merge.conflict).toBe(false);
    expect(merge.text).toBe('a X Y d e');
  });
});

describe('mergeThreeWay — html safety', () => {
  it('tags stay atomic: formatting edits merge without slicing tags', () => {
    const base = '<p>plain words here</p>';
    const mine = '<p><b>plain words</b> here</p>'; // bolded the first two
    const theirs = '<p>plain words there</p>'; // changed the last word
    const result = mergeThreeWay(tokenizeHtml(base), tokenizeHtml(mine), tokenizeHtml(theirs));
    expect(result.conflict).toBe(false);
    expect(detokenize(result.merged)).toBe('<p><b>plain words</b> there</p>');
  });

  it('a tag inserted by one side and words by the other merge', () => {
    const base = '<div>alpha beta</div>';
    const mine = '<div><i>alpha</i> beta</div>';
    const theirs = '<div>alpha beta gamma</div>';
    const result = mergeThreeWay(tokenizeHtml(base), tokenizeHtml(mine), tokenizeHtml(theirs));
    expect(result.conflict).toBe(false);
    expect(detokenize(result.merged)).toBe('<div><i>alpha</i> beta gamma</div>');
  });

  it('both sides wrapping the same words in different tags — the union nests by text order', () => {
    // Changed 2026-12-31 (the sync-engine audit): the two opening tags and
    // the two closing tags are same-point insertions, so they union in
    // text order — which nests the pair wrongly. The diff itself no
    // longer calls that a conflict; the html balance guard above it does
    // (see notes.test.ts), so the user still gets a review, never soup.
    const result = mergeThreeWay(
      tokenizeHtml('<p>words</p>'),
      tokenizeHtml('<p><b>words</b></p>'),
      tokenizeHtml('<p><i>words</i></p>'),
    );
    expect(result.conflict).toBe(false);
    expect(detokenize(result.merged)).toBe('<p><b><i>words</b></i></p>');
  });
});

describe('mergeThreeWay — the boundedness contract', () => {
  it('a near-cap note merges or answers the designed budget verdict — never a RangeError', () => {
    // COR-2: the merge's pushes used call-site spread, one argument list
    // per slice — past the engines' argument-count limit that is a raw
    // RangeError, the sync cycle dying on an exception instead of its
    // designed answers. The pushes are chunked now; this test holds at
    // the diff budget's own ceiling (the largest input the budget can
    // still diff) and at the wire's near-cap size, either merging or
    // answering `reason: 'budget'` — never throwing.
    const token = (v: string) => ({ kind: 'text' as const, value: v });
    const atBudget = Array.from({ length: 20_000 }, (_, i) => token('w' + i));
    const mineAtBudget = [...atBudget.slice(0, 8), token('mine edit'), ...atBudget.slice(8)];
    const theirsAtBudget = [...atBudget.slice(0, 8), token('their edit'), ...atBudget.slice(8)];
    const budgetMerge = mergeThreeWay(atBudget, mineAtBudget, theirsAtBudget);
    expect(budgetMerge.conflict).toBe(true);
    expect(budgetMerge.reason).toBe('budget'); // the designed answer at the ceiling

    // Just under the ceiling: real hunks, a real auto-merge, and the
    // ~10k-token tail push that used to be one call-site spread.
    const base = Array.from({ length: 10_000 }, (_, i) => token('word' + i));
    const mine = [...base.slice(0, 8), token('mine edit'), ...base.slice(8)];
    const theirs = [...base.slice(0, 8), token('their edit'), ...base.slice(8)];
    const merge = mergeThreeWay(base, mine, theirs);
    expect(merge.conflict).toBe(true); // same anchor, different words
    expect(merge.merged).toHaveLength(10_001);
    expect(merge.merged[8]).toEqual(token('mine edit'));
    expect(merge.merged[10_000]).toEqual(base[9_999]); // the tail survived intact
  });

  it('a whole-tail push at the cap builds the merged array the same way', () => {
    // Both sides edit only the opening; the tail push is the ENTIRE
    // remainder of the note (the audit's final-tail case).
    const token = (v: string) => ({ kind: 'text' as const, value: v });
    const base = Array.from({ length: 12_000 }, (_, i) => token('t' + i));
    const mine = [token('a1'), token('a2'), ...base.slice(2)];
    const theirs = [token('b1'), token('b2'), ...base.slice(2)];
    const merge = mergeThreeWay(base, mine, theirs);
    expect(merge.conflict).toBe(true);
    expect(merge.merged.slice(0, 2)).toEqual([token('a1'), token('a2')]);
    expect(merge.merged).toHaveLength(12_000);
  });
});
