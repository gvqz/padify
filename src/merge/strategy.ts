/**
 * The merge-strategy seam — a note kind answers "how do two versions of
 * me merge?" for itself.
 *
 * The three-way merge in notes.ts knows prose: html (tags stay atomic)
 * and text. Every other kind used to answer the same thing —
 * `unmergeable`, park both versions for review — because a text diff
 * over a task list's JSON or a drawing's scene envelope produces soup.
 * That was honest for the merge module and wrong for the user: two
 * devices that touched the same drawing at opposite corners were asked
 * to arbitrate a wall of JSON.
 *
 * A kind that CAN merge itself registers a strategy here, under its note
 * type, and mergeNoteVersions consults the registry before the prose
 * guard. The strategy answers the same result shape the prose path does,
 * so the sync layer's handling — clean → push the merged bytes; conflict
 * → park the loser for review — never learns which kind answered.
 *
 * The border: this module imports nothing. The per-kind strategy lives
 * with the kind (editor/drawing/merge.ts registers the drawing's), the
 * same discipline the projection and surface registries follow, so
 * src/merge never reaches into a kind's model and the architecture test's
 * "the shell reads content through seams" rule holds for merging too.
 *
 * A strategy must be PURE, DETERMINISTIC and IDEMPOTENT over its inputs:
 * every device runs the same function over the same three versions and
 * must compute byte-identical output, or the devices disagree about what
 * the merged note is and the next cycle manufactures the very conflict
 * the strategy existed to prevent.
 */

import type { NoteType } from '../editor/note-types';

/** One version of a note — the three-way merge's input shape. */
export interface NoteVersion {
  name: string | null;
  content: string;
  noteType?: NoteType;
}

export interface NoteMergeResult {
  /**
   * 'clean' — both sides' edits live in `content`/`name`; push it.
   * 'conflict' — the sides overlap (or a guard tripped); the caller keeps
   * mine canonical and parks theirs for review.
   * 'unmergeable' — the note's kind never merges (opaque formats); the
   * caller treats it exactly like a conflict.
   */
  status: 'clean' | 'conflict' | 'unmergeable';
  content: string;
  name: string | null;
  /**
   * True when `content` carries BOTH sides' words — and on a 'conflict'
   * that means only the names collided: the spliced body is safe to keep
   * as canonical while the title goes to review (the review record still
   * parks mine's whole version, so no rename is ever silently dropped).
   */
  wordsMerged?: boolean;
  /**
   * Why a 'conflict' never computed a merge: 'size' (a side sat past the
   * size budget) or 'budget' (the sides sat past the diff step budget).
   * Undefined means a real overlap was found — the words genuinely
   * collide.
   */
  bail?: 'size' | 'budget';
}

/** A kind's own three-way merge. See the module doc for the contract. */
export interface MergeStrategy {
  merge(base: NoteVersion, mine: NoteVersion, theirs: NoteVersion): NoteMergeResult;
}

/** Registered strategies by note type id. */
const strategies = new Map<string, MergeStrategy>();

/**
 * Registers (or replaces) a kind's merge strategy. Called once, at module
 * evaluation, by the kind's own module — never from a feature's runtime
 * path. An explicit `null` unregisters (a test's throwaway kind, a kind
 * that retires its merge). There is deliberately no "clear everything":
 * the registrations are the boot state every other test file reads.
 */
export function registerMergeStrategy(type: string, strategy: MergeStrategy | null): void {
  if (strategy === null) {
    strategies.delete(type);
    return;
  }
  strategies.set(type, strategy);
}

/** The strategy registered for a note type, when the kind can merge itself. */
export function mergeStrategyFor(type: NoteType | undefined): MergeStrategy | undefined {
  return type === undefined ? undefined : strategies.get(type);
}
