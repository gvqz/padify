/**
 * diff3 — the three-way merge over token sequences.
 *
 * The recipe git taught everyone, at note scale: diff base→mine and
 * base→theirs as replacement HUNKS over base's coordinates, then splice
 * both hunk lists back into one sequence. Hunks that touch different
 * parts of the base apply together (the auto-merge — the whole point);
 * identical hunks apply once; hunks that touch the SAME words differently
 * are a conflict, and the caller routes the note to review.
 */

import { diffSequences } from './myers';
import { detokenize, tokenEquals, type Token } from './tokens';

/** base[start, end) was replaced by `replacement` on one side. */
interface Hunk {
  start: number;
  end: number;
  replacement: Token[];
}

/**
 * Appends a token array in argument-safe windows. Call-site spread
 * (`merged.push(...slice)`) turns the whole slice into one argument
 * list, and past the engines' argument-count limit that is a raw
 * `RangeError: Maximum call stack size exceeded` — the sync cycle dying
 * on an exception instead of its designed conflict/budget answers.
 * The diff step budget currently caps sequences far below the limit
 * (measured: 100k-token sides answer `reason: 'budget'`, never reach
 * these pushes), but the cap is one constant away from the crash, and
 * the merge must not depend on a number it does not own. Chunked, the
 * pattern is safe at any size.
 */
function pushTokens(target: Token[], items: readonly Token[]): void {
  const WINDOW = 1_024;
  for (let at = 0; at < items.length; at += WINDOW) {
    const window = items.slice(at, at + WINDOW);
    for (let i = 0; i < window.length; i += 1) {
      target.push(window[i]!);
    }
  }
}

/** Diff ops → hunks over base coordinates. */
function hunksOf(base: readonly Token[], other: readonly Token[]): Hunk[] | null {
  const ops = diffSequences(base, other, tokenEquals);
  if (ops === null) {
    return null;
  }
  const hunks: Hunk[] = [];
  let cursor = 0;
  for (const op of ops) {
    if (op.op === 'equal') {
      cursor += op.items.length;
      continue;
    }
    if (op.op === 'delete') {
      // A delete immediately followed by an insert on the same boundary
      // (coalescing never mixes ops) is one replacement — the insert arm
      // below attaches to this hunk; nothing to do here beyond the push.
      hunks.push({ start: cursor, end: cursor + op.items.length, replacement: [] });
      cursor += op.items.length;
      continue;
    }
    // insert: attaches to a hunk at this boundary, or stands alone.
    const last = hunks[hunks.length - 1];
    if (last && last.end === cursor && last.replacement.length === 0) {
      // A delete ending exactly here just preceded this insert — same
      // replacement site. (The coalescer emits delete before insert.)
      last.replacement = op.items;
    } else if (last && last.end === cursor) {
      pushTokens(last.replacement, op.items);
    } else {
      hunks.push({ start: cursor, end: cursor, replacement: op.items });
    }
  }
  return hunks;
}

function sameTokens(a: readonly Token[], b: readonly Token[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((token, index) => tokenEquals(token, b[index]!));
}

export interface ThreeWayResult {
  /** The merged sequence — meaningful only when `conflict` is false. */
  merged: Token[];
  /** True when at least one hunk pair could not be reconciled. */
  conflict: boolean;
  /**
   * Set when the conflict is an admission, not a computation: the sides
   * sat past the diff step budget, so no hunks were ever built. The
   * caller can say so honestly instead of reporting a collision it
   * never found (a heavily-rewritten big note parks every time it
   * diverges — that deserves a log line, not silence).
   */
  reason?: 'budget';
}

/**
 * Merges `theirs` and `mine` over their common ancestor `base`. Both sides
 * "win" wherever they are the only one that changed; both-changed-same
 * wins once; both-changed-differently flags a conflict (the merged output
 * then carries MINE's version of the conflicting region — callers park the
 * note for review rather than trust a half-merge).
 *
 * Returns conflict: true (not null) when the sides are too far apart to
 * diff — "cannot merge" and "merged with conflicts" both end at review.
 */
export function mergeThreeWay(
  base: readonly Token[],
  mine: readonly Token[],
  theirs: readonly Token[],
): ThreeWayResult {
  if (sameTokens(mine, theirs)) {
    return { merged: [...mine], conflict: false };
  }
  if (sameTokens(base, mine)) {
    return { merged: [...theirs], conflict: false };
  }
  if (sameTokens(base, theirs)) {
    return { merged: [...mine], conflict: false };
  }

  const mineHunks = hunksOf(base, mine);
  const theirHunks = hunksOf(base, theirs);
  if (mineHunks === null || theirHunks === null) {
    return { merged: [...mine], conflict: true, reason: 'budget' };
  }

  const merged: Token[] = [];
  let conflict = false;
  let cursor = 0; // position in base, also the high-water mark of applied hunks
  let mi = 0;
  let ti = 0;

  const overlaps = (a: Hunk, b: Hunk): boolean =>
    // Intervals that share words…
    (a.start < b.end && b.start < a.end) ||
    // …or two insertions landing on the SAME anchor — zero-width spans
    // the interval test cannot see, but two different words inserted at
    // one spot is exactly the ambiguity review exists for.
    (a.start === b.start && a.end === b.end);
  /**
   * Two PURE insertions at one anchor are a union, never a conflict.
   * "Both offline, both add a line at the end" is the commonest
   * two-device shape there is, and it used to park a review for two
   * runs of words that never touched each other. The two runs land in a
   * STABLE order keyed by their own text — never by which side is
   * "mine" — so every device computes the same bytes from the same three
   * versions and no park is needed. An insertion inside a run the other
   * side deleted or rewrote is not two insertions: that stays a conflict.
   */
  const samePointInsertions = (a: Hunk, b: Hunk): boolean =>
    a.start === a.end && b.start === b.end && a.start === b.start && a.replacement.length > 0;
  const runKey = (hunk: Hunk): string => detokenize(hunk.replacement);
  const unionOrder = (a: Hunk, b: Hunk): [Hunk, Hunk] => (runKey(a) <= runKey(b) ? [a, b] : [b, a]);

  const sameHunk = (a: Hunk, b: Hunk): boolean =>
    a.start === b.start && a.end === b.end && sameTokens(a.replacement, b.replacement);

  /** Applies a hunk, flagging a conflict when it reaches back into a
   *  region another hunk already claimed (hunk.start < cursor). */
  const apply = (hunk: Hunk): void => {
    if (hunk.start < cursor) {
      conflict = true;
    }
    pushTokens(merged, base.slice(Math.min(cursor, hunk.start), hunk.start));
    pushTokens(merged, hunk.replacement);
    cursor = Math.max(cursor, hunk.end);
  };

  while (mi < mineHunks.length || ti < theirHunks.length) {
    const mineHunk = mineHunks[mi];
    const theirHunk = theirHunks[ti];
    // Pick the hunk that starts first (mine wins ties — order between
    // non-overlapping hunks does not matter to the output).
    const useMine =
      theirHunk === undefined || (mineHunk !== undefined && mineHunk.start <= theirHunk.start);

    if (useMine) {
      if (theirHunk !== undefined && overlaps(mineHunk!, theirHunk)) {
        if (sameHunk(mineHunk!, theirHunk)) {
          // Both sides made the identical change — apply it once.
          apply(mineHunk!);
        } else if (samePointInsertions(mineHunk!, theirHunk)) {
          // Two runs added at one spot: both land, in the stable order.
          const [first, second] = unionOrder(mineHunk!, theirHunk);
          apply(first);
          apply(second);
        } else {
          // The true collision: same words, different edits. The merged
          // output carries MINE here (the caller parks theirs for
          // review); the base words between the hunks are dropped with
          // the region — a review resolves the whole span at once.
          const regionEnd = Math.max(mineHunk!.end, theirHunk.end);
          pushTokens(merged, base.slice(Math.min(cursor, mineHunk!.start), mineHunk!.start));
          pushTokens(merged, mineHunk!.replacement);
          cursor = Math.max(cursor, regionEnd);
          conflict = true;
        }
        mi += 1;
        ti += 1;
      } else {
        apply(mineHunk!);
        mi += 1;
      }
      continue;
    }

    // Theirs starts strictly earlier — it cannot overlap any unapplied
    // mine hunk (that one starts later); the applied-region guard inside
    // apply() catches the consumed-overlap case.
    apply(theirHunk);
    ti += 1;
  }

  pushTokens(merged, base.slice(cursor));
  return { merged, conflict };
}
