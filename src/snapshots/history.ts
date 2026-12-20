/**
 * History SHEET VIEW-MODEL — the pure helpers behind the sheet's
 * three views: which segment an open lands on, the subtitle and
 * footer facts, the scope-delete labels, the trash layout preference.
 * Exported so tests pin the decision layer without the manager's DOM.
 */

/** The toolbar's views: which rows the sheet shows. 'note' is the
 *  default — the sheet is opened from a note and answers for it first. */
export type HistorySegment = 'note' | 'all' | 'trash';

/** The trash view's face: the shared timeline rows (the default — the
 *  vocabulary every view speaks) or a gallery of note cards (a page
 *  thumbnail per grave, Notability-style: the card IS its detail, the
 *  actions live on its face). */
export type TrashViewLayout = 'list' | 'cards';

/** Where the layout preference lives — the app's padify-* key family.
 *  Read once at boot, written on the toggle. */
export const TRASH_VIEW_KEY = 'padify-history-trash-view';

/** The stored value, or the default. Anything but 'cards' is the list:
 *  an unknown value (a future kind, a hand-edited one) degrades to the
 *  face every view shares, never to a broken one. */
export function normalizeTrashView(value: string | null): TrashViewLayout {
  return value === 'cards' ? 'cards' : 'list';
}

export function loadTrashViewPref(): TrashViewLayout {
  try {
    return normalizeTrashView(localStorage.getItem(TRASH_VIEW_KEY));
  } catch {
    return 'list';
  }
}

export function saveTrashViewPref(view: TrashViewLayout): void {
  try {
    localStorage.setItem(TRASH_VIEW_KEY, view);
  } catch {
    // Private mode, storage disabled — the preference is a nicety for
    // THIS visit, not a contract; the toggle still works in-session.
  }
}

/** How long a delete keeps its promise that History opens on the trash.
 *  The button's flash is 2.4s (trash-flash.ts); the door stays pointed
 *  at the trash a while longer — the eye needs time to decide to click —
 *  but not forever: an hour-old delete is no longer the open's context. */
export const HISTORY_TRASH_REDIRECT_MS = 30_000;

/**
 * The view a fresh open lands on. The default answers the question the
 * sheet is opened FROM — what does THIS note look like — but a recent
 * delete overrides it once: the flash on the button promised the trash,
 * and the first open inside the window keeps that promise. The promise
 * is consumed by the open itself (see openSheet).
 */
export function historyOpeningSegment(
  lastTrashedAt: number | null,
  now: number = Date.now(),
): HistorySegment {
  if (lastTrashedAt !== null && now - lastTrashedAt < HISTORY_TRASH_REDIRECT_MS) {
    return 'trash';
  }
  return 'note';
}

/** The header's one-line truth about the view it stands over. */
export function historySubtitle(segment: HistorySegment, noteName?: string): string {
  if (segment === 'trash') {
    return 'Deleted notes — kept for 30 days.';
  }
  if (segment === 'all') {
    // The directory's promise: one group per note, the note's own
    // history one click in — not "every version on one timeline" (the
    // mixed chronology the 2026-12 rework retired).
    return 'Every note’s saved versions.';
  }
  const name = noteName?.trim();
  return name ? `Versions of \u201c${name}\u201d.` : 'Versions of this note.';
}

/** The facts the footer's count line speaks from. */
export interface HistoryFooterFacts {
  segment: HistorySegment;
  /** Versions of the ACTIVE note — the 'note' view's subject. */
  noteVersions: number;
  /** The whole store's version count — what the cap caps. */
  totalVersions: number;
  /** Restorable graves. */
  trashCount: number;
  /** Days until the soonest grave goes for good; null when none. */
  nextTrashDays: number | null;
  /** The version cap, for the “of N” truth. */
  cap: number;
  /** The per-note floor the cap's eviction protects (issue #182). */
  floor: number;
}

/** The footer's count line, per view: the view's own truth first, the
 *  store's beside it. One number per question, never two numbers
 *  disagreeing about the same one. The floor rides the same line the
 *  cap does — the two are ONE policy, and a footer that says “of 200”
 *  without the floor lets the starvation the floor fixed read like it
 *  can still happen. */
export function historyFooterText(f: HistoryFooterFacts): string {
  if (f.segment === 'trash') {
    const base = `${f.trashCount} in trash`;
    if (f.nextTrashDays === null) {
      return base;
    }
    if (f.nextTrashDays <= 0) {
      return `${base} \u00b7 one leaves today`;
    }
    if (f.nextTrashDays === 1) {
      return `${base} \u00b7 next leaves tomorrow`;
    }
    return `${base} \u00b7 next leaves in ${f.nextTrashDays} days`;
  }
  const floorNote = `the newest ${f.floor} of any note always kept`;
  if (f.segment === 'note') {
    const own = `${f.noteVersions} ${f.noteVersions === 1 ? 'version' : 'versions'}`;
    return `${own} \u00b7 ${f.totalVersions} of ${f.cap} across all notes \u00b7 ${floorNote}`;
  }
  return `${f.totalVersions} of ${f.cap} \u00b7 ${floorNote}${f.trashCount > 0 ? ` \u00b7 ${f.trashCount} in trash` : ''}`;
}

/** The footer's ONE destructive, dressed for the view it stands in —
 *  the button's scope is always the view's scope, so its label and its
 *  armed question must follow the segment (and the note, for the note
 *  view: switching notes mid-arm is a different question). */
export function historyScopeDeleteLabels(
  segment: HistorySegment,
  noteVersions: number,
): { quiet: string; armed: string } {
  if (segment === 'trash') {
    return { quiet: 'Empty trash', armed: 'Really empty it?' };
  }
  if (segment === 'note') {
    return {
      quiet: "Delete this note's versions",
      armed: `Delete ${noteVersions} ${noteVersions === 1 ? 'version' : 'versions'}?`,
    };
  }
  return { quiet: 'Delete all versions', armed: 'Really delete all?' };
}
