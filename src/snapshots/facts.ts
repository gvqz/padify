/**
 * Snapshot FACTS — the pure per-snapshot readings the rows, the compare
 * cards and the callers' gates ask for: emptiness, identity, search
 * text, badges, timestamps, titles, previews, change deltas.
 *
 * Every function here is pure (strings in, strings/objects out — the
 * DOM never appears); the projections seam answers the per-kind
 * questions. Extracted from snapshots.ts so the decision layer stays
 * pinnable without the manager.
 */
import { normalizeNoteType, noteTypeLabel, type NoteType } from '../editor/note-types';
import { noteContentHasSubstance, notePlainText, noteUnitCount } from '../editor/note-projections';
import type { Snapshot, SnapshotState } from './db';
import { snapshotContentIdentity } from './db';

/**
 * Prefixes a kind's readable first line carries that are NOT part of its
 * meaning: markdown's leading hashes (the editor renders '# Trail log'
 * as the words 'Trail log') and a task row's checkbox ('- [x] call the
 * dentist' is the task 'call the dentist'). Stripped for titles only —
 * previews keep the syntax, the way the note's source reads.
 */
const SNAPSHOT_TITLE_PREFIX: Partial<Record<string, RegExp>> = {
  markdown: /^#{1,6}\s+/,
  tasks: /^- \[[ xX]\]\s+/,
};

/**
 * Whether a note's content is worth a snapshot, judged by its kind —
 * the substance reading behind the projection seam
 * (editor/note-projections.ts). Html notes read their TEXT PROJECTION
 * (the storage subset holds words and formatting only — images are
 * rendered as chips, never stored as <img> — see
 * editor/markdown/nodes.ts), so an html note without words is empty,
 * full stop. Drawings and task lists are JSON envelopes whose bytes are
 * never empty — their MEANING is: a scene with no visible elements (a
 * stroke undone away) and a list with no rows are nothing a safety copy
 * adds. Drawing bytes this build cannot parse (a newer build's scene)
 * stay real content — the app refuses to edit them but keeps them, and
 * a safety copy of exactly those bytes is the point.
 */
export function snapshotHasContent(content: string, noteType?: string): boolean {
  return noteContentHasSubstance(content, noteType);
}

/** Two captures are the same snapshot when their CONTENT IDENTITY and
 *  note type match — with the type NORMALIZED: 'standard' and absent are
 *  the same note. For drawings the identity is the canonical scene (the
 *  savedAt stamp never makes a drawing "new"), so the undo loop — draw,
 *  snapshot, undo, redo, snapshot — still files one row. */
export function isSameSnapshotState(a: SnapshotState, b: SnapshotState): boolean {
  return (
    snapshotContentIdentity(a.content, a.noteType) ===
      snapshotContentIdentity(b.content, b.noteType) &&
    normalizeNoteType(a.noteType) === normalizeNoteType(b.noteType)
  );
}

/** How much of the readable text is searchable. The cache holds one
 *  search string per row in memory, so the cap is a memory ceiling,
 *  not a philosophy: at 200 rows × 20KB the worst case is ~4MB of
 *  lowercase copies — cheap next to the alternative. 2000 proved too
 *  tight the day the WELCOME note itself outgrew it (2013 readable
 *  chars), and a note app whose pitch is "never lose your work"
 *  cannot ship an unsearchable tail: what you typed last is usually
 *  what you are looking for. Only pathological paste-bombs feel the
 *  cap, and those still match on their first 20,000 characters. */
export const SNAPSHOT_SEARCH_CAP = 20_000;

/**
 * What a row is searched by: the copy it shows — title, the source
 * note's NAME, preview, type label — plus the readable projection of the
 * note capped at a few thousand characters (see snapshotReadableText).
 * Computed once per load and cached on the row, so each keystroke
 * filters strings.
 */
export function snapshotSearchText(snapshot: Snapshot): string {
  const label = snapshot.noteType ? snapshotTypeBadgeLabel(snapshot.noteType) : '';
  // The readable projection — searching what a person would read, never
  // the storage bytes (searching 'div' must not answer every html row,
  // and a drawing's JSON braces are not its words).
  const text = snapshotReadableText(snapshot.content, snapshot.noteType).slice(
    0,
    SNAPSHOT_SEARCH_CAP,
  );
  return `${snapshot.title}\n${snapshot.noteName ?? ''}\n${snapshot.preview}\n${label}\n${text}`.toLowerCase();
}

/**
 * The short chip a row shows — 'Markdown', 'Rich Text' — matching the
 * shortcuts reference's badges. Unknown future types fall back to the
 * registry's full label; the chip matters when restoring switches the
 * note's type.
 */
export function snapshotTypeBadgeLabel(noteType: string): string {
  if (noteType === 'markdown') {
    return 'Markdown';
  }
  if (noteType === 'rich') {
    return 'Rich Text';
  }
  return noteTypeLabel(noteType as NoteType);
}

/**
 * The diff card's caption — when the version's predecessor was taken.
 * Same-day predecessors speak the clock alone (the day is the row
 * above); older ones name their date, with the year only when it is
 * not this one (the sheet-day rule, one glance over).
 */
export function snapshotDiffCaption(previousTimestamp: number, now: number = Date.now()): string {
  const time = new Date(previousTimestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
  const date = new Date(previousTimestamp);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) {
    return `Changed since ${time}`;
  }
  const sameYear = date.getFullYear() === today.getFullYear();
  const day = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  return `Changed since ${day}, ${time}`;
}

/** Render-time date — the row always speaks the user's current locale. */
export function formatSnapshotTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * What a row's expandable panel and the readable previews show — the
 * plain-text reading behind the projection seam. Html kinds read their
 * text projection; drawings read their text elements' plain projection;
 * task lists read their rows' titles. Markdown and unknown kinds are
 * their raw bytes — a markdown note's source IS its text. Unparseable
 * drawing/tasks bytes (corrupt or hand-edited) fall back to the raw
 * content rather than an empty panel.
 */
export function snapshotReadableText(content: string, noteType?: string): string {
  return notePlainText(content, noteType);
}

/**
 * Whether a snapshot is byte-identical to a note's current state — the
 * 'Current' chip. Types normalize 'standard' and absent to the same
 * thing: a legacy snapshot without a type and a plain note are the same
 * kind, and pretending otherwise would hide the chip on the one row it
 * matters most for (an unchanged note's newest snapshot).
 */
export function isCurrentSnapshotState(
  snapshot: { content: string; noteType?: string },
  active: { content: string; noteType?: string } | null,
): boolean {
  if (!active) {
    return false;
  }
  const normalize = (type: string | undefined) => (type === 'standard' ? undefined : type);
  return (
    snapshotContentIdentity(snapshot.content, snapshot.noteType) ===
      snapshotContentIdentity(active.content, active.noteType) &&
    normalize(snapshot.noteType) === normalize(active.noteType)
  );
}

/** Truncation that lands on a word boundary — a hard slice feeding a
 *  CSS ellipsis reads as a mid-word cut, and a title is a word thing.
 *  A boundary suspiciously early (a long single word) falls back to the
 *  hard cut; the cap holds either way. The ellipsis is the SINGLE
 *  character — the same one CSS text-overflow paints — so a derive-capped
 *  line and a container-clipped line end the same way in one list. */
export function capAtWordBoundary(text: string, cap: number): string {
  if (text.length <= cap) {
    return text;
  }
  const cut = text.slice(0, cap - 1);
  const boundary = cut.lastIndexOf(' ');
  const head = boundary > cap / 2 ? cut.slice(0, boundary) : cut;
  return `${head.trimEnd()}\u2026`;
}

/**
 * The row's title: the first meaningful line of the note's READABLE
 * projection — every kind, not just html ones. A title that quotes the
 * note names the version at a glance. Kinds whose projection answers
 * nothing (an empty scene, a blank source) fall back to the type's
 * label, then to the untitled default. Capped at 50 characters.
 */
export function deriveSnapshotTitle(content: string, noteType?: string): string {
  const readable = snapshotReadableText(content, noteType);
  let firstLine = readable.split('\n').find((line) => line.trim() !== '');
  if (firstLine) {
    firstLine = firstLine.trim().replace(SNAPSHOT_TITLE_PREFIX[noteType ?? ''] ?? /^/, '');
    if (firstLine.trim() === '') {
      firstLine = undefined;
    } else {
      firstLine = firstLine.trim();
    }
  }
  const title =
    firstLine || (noteType ? noteTypeLabel(noteType as NoteType) : '') || 'Untitled Snapshot';
  return capAtWordBoundary(title, 50);
}

/** 100 characters of what the row should show of the note. */
export function deriveSnapshotPreview(content: string, noteType?: string): string {
  const preview = snapshotReadableText(content, noteType).replace(/\s+\n/g, '\n').trim();
  return preview ? capAtWordBoundary(preview, 100) : 'No content';
}

/**
 * What a row says about its version — the signed change against the
 * PREVIOUS snapshot of the same note (the row below it on the
 * timeline), the way a commit carries its diffstat. Two snapshots of a
 * long note whose difference lives past the preview's 100 characters
 * are otherwise twins: same title, same preview, same clock minute.
 * Words for text kinds, tasks for task lists, shapes for drawings —
 * the unit each kind counts, not a byte size a person cannot read.
 * A note's FIRST snapshot is the baseline and carries no badge.
 */
export interface SnapshotChangeBadge {
  /** Signed change in the unit — +3, -2, 0 (a rewording, same size). */
  delta: number;
  /** The unit, already singular/plural: 'word', 'words', 'task', 'tasks', 'shape', 'shapes'. */
  unit: string;
}

export function snapshotUnitCount(
  content: string,
  noteType?: string,
): { count: number; unit: string } {
  return noteUnitCount(content, noteType);
}

export function snapshotChangeBadge(
  current: { content: string; noteType?: string },
  previous: { content: string; noteType?: string } | null,
): SnapshotChangeBadge | null {
  if (!previous) {
    return null;
  }
  const now = snapshotUnitCount(current.content, current.noteType);
  const then = snapshotUnitCount(previous.content, previous.noteType);
  const magnitude = Math.abs(now.count - then.count);
  return {
    delta: now.count - then.count,
    unit: `${now.unit}${magnitude === 1 ? '' : 's'}`,
  };
}
