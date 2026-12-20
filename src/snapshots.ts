/**
 * History — the one sheet, answering the three questions a person
 * actually brings to it (src/snapshots.ts owns the versions; the trash
 * rides along from the tab model, TabManager.trashed). The DECISION
 * that this split is intentional — snapshots local, trash synced, cloud
 * the truth — and the shared vocabulary live in docs/NOTE-HISTORY.md.
 *
 * The structural contract:
 *
 *  • THREE VIEWS, one toolbar — “This note” (the default), “All notes”
 *    and “Trash”. The sheet is opened FROM a note, so its first answer
 *    is that note's chain: versions scoped by identity (noteId),
 *    newest first, the change badges reading like the note's own
 *    commit log — the Google-Docs history shape the 2026-12 rework
 *    made the whole sheet's center of gravity. “All notes” is the
 *    NOTE DIRECTORY (issue #182's answer to one mixed chronology being
 *    the confusing way to browse versions nobody came here to mix):
 *    one group row per note — name, count, latest time, the newest
 *    version's face — whose “Open history” focuses THAT note's chain,
 *    with the crumb as the way back. A trashed note never rides the
 *    directory beside its own grave (a deleted note is not a version
 *    of anything — it waits on the Trash view's own clock).
 *  • THE DELETE'S PROMISE — the trash flash on the History button
 *    (trash-flash.ts) says “it went in HERE”, and the next open honors
 *    it: a delete within HISTORY_TRASH_REDIRECT_MS lands the sheet on
 *    the Trash view once, then the promise is consumed. After that,
 *    every open starts on the note being written — the honest default,
 *    because the sheet cannot know which note you will be in tomorrow.
 *  • IDENTITY — a snapshot records the note it came from (noteId + the
 *    note's NAME). Restore uses that identity: it brings the SOURCE
 *    note on stage and restores THERE; when the note sits in the TRASH,
 *    restore un-deletes it first (same id — share links survive, no
 *    duplicate beside its own grave); when the note is gone entirely,
 *    it resurrects as its own note. A restore must never overwrite an
 *    unrelated note just because it happened to be open. Rows with no
 *    noteId (records from before attribution) still restore into the
 *    active note — the only target they can name.
 *  • DUPLICATES — an identical capture against ANY of that note's
 *    existing snapshots is declined, not just the latest: the restore
 *    loop (v1 → v2 → restore v1 → capture) used to file the same bytes
 *    twice. Identity is CONTENT identity — drawings compare their
 *    canonical scene, so the envelope's volatile savedAt stamp never
 *    makes the same drawing twice (snapshotContentIdentity). Captures
 *    serialize through a queue so two rapid Ctrl+Alt+S presses cannot both
 *    pass the check.
 *  • COMPARE — every version row's card carries a “Compare” action: it
 *    picks the row as the pair's A, the compare bar explains the pick,
 *    the reader clicks ANY other version (or “with the note as it is
 *    now”, when the base belongs to the note on stage), and the picked
 *    row's card becomes the A→B compare: both sides' headings, the
 *    drawings side-by-side when either side is one, the line diff of
 *    the readable texts, the commit-log delta — and restore/copy per
 *    side. Escape and the bar's Cancel end the pick.
 *  • TRUER FACES — a drawing's row wears its scene (the same thumb the
 *    trash gallery wears) instead of a “No content” preview wall, and
 *    an open version's card shows its KIND's face: markdown rendered by
 *    the owned renderer, rich text projected through the storage
 *    subset with math shells painted. Faces materialize for the OPEN
 *    row only — the per-render cost of building 200 of them is the
 *    math the rework refuses to pay (see rememberFace).
 *  • EMPTINESS — judged per content kind (see snapshotHasContent), so
 *    an image-bearing note is not "empty" because its text projection
 *    is blank.
 *  • THE CAP, FLOORED — the store keeps the newest 200 snapshots, but
 *    eviction defers each note's newest PER_NOTE_FLOOR_SNAPSHOTS
 *    (see snapshotEvictionPlan): a prolific note can still use the
 *    whole cap, only after every other note's floor is already safe —
 *    the starvation issue #182 named is closed, and the footer says
 *    the whole policy.
 *  • SEARCH — matches what a row shows (title, note name, preview,
 *    type label) plus the readable projection capped at a few thousand
 *    characters — never raw markup or JSON braces. The field carries
 *    its own trailing chrome: a live result count, a clear button
 *    (Escape works too), a "/" focus shortcut, and highlighted matches
 *    in the rows. The QUERY IS SCOPED to the view it filters — this
 *    note's words, all notes' words, the trash's words — and a miss
 *    offers the way OUT of the scope ("Search all notes" / "Search the
 *    trash"), because the words are usually somewhere. A capture that
 *    lands while ANY filter (text or view) would hide it clears that
 *    filter, so the flash the user is promised is a flash they can see.
 *  • DATES — formatted at render time from the timestamp; the stored
 *    formattedDate field is written for older builds only.
 *  • THE CURRENT CHIP is unique by fiat — several snapshots can hold
 *    the same bytes as the open note (a restore chain guarantees it),
 *    but only the NEWEST of them wears the chip; an older twin is just
 *    history. A trash row never wears it.
 *  • THE SHEET — right-side, docked, day-anchored rail (see
 *    11-snapshots.css for the frame). Entries expand in place into a
 *    detail card that owns the actions. The footer tells the VIEW's
 *    truth beside ONE destructive button whose scope is the view it
 *    stands in — this note's versions, all versions, or the trash —
 *    never two destructives from different scopes side by side.
 *  • RESTORE — one click, no confirmation dialog: the pre-restore
 *    safety copy (saved automatically right before the apply) is the
 *    undo path, so the ask would be theater. The sheet STAYS OPEN
 *    afterwards: the list re-renders, the restored row picks up the
 *    Current chip, and the next version is right there. Closing is the
 *    user's move.
 *  • DELETES — every destructive button is a two-step INLINE confirm
 *    (arm, then confirm) on the button itself (sheet-kit's
 *    TwoStepConfirm); nothing stacks a dialog over the sheet. Delete
 *    forever means forever: purging a trashed note sweeps that note's
 *    snapshots from the store too (deleteSnapshotsForNotes).
 */
import { $ } from './lib/q';
import { openModal } from './ui/behavior/modal';
import { getActiveNoteContent, getEditorText, getTabManager } from './tabs';
import {
  DEFAULT_NOTE_TYPE,
  normalizeNoteType,
  noteTypeLabel,
  type NoteType,
} from './editor/note-types';
import { drawingSceneThumb } from './editor/drawing/thumb';
import { isHtmlContent } from './editor/note-types';
import {
  ensureMarkdownRenderer,
  renderMarkdownToHtmlIfLoaded,
} from './editor/markdown/render-lazy';
import { renderMathIn } from './editor/math';
import { sanitizeNoteHtml } from './editor/storage-subset';
import {
  noteContentHasSubstance,
  noteContentIdentity,
  notePlainText,
  noteUnitCount,
} from './editor/note-projections';
import { showToast } from './ui/toast';
import { hydrateModifierKeyElements } from './ui/platform-hints';
import { updateWordCountPill } from './word-count-pill';
import { TRASH_RETENTION_MS } from '../shared/wire';
import type { TrashedNote } from './storage';
import {
  renderSheetTimeline,
  sheetDiff,
  wireSheetTimeline,
  type SheetCompareSide,
  type SheetDiff,
  type SheetRowCompare,
  type SheetRowModel,
  type SheetRowDiff,
  type SheetThumb,
  TwoStepConfirm,
} from './ui/sheet-kit';

/** The shape compared for a compare card — a stored snapshot or the
 *  synthetic “note as it is now”. */
interface CompareSubject {
  title: string;
  timestamp: number;
  content: string;
  noteType?: string;
  /** The thumb memo key (a stored version's v:<id>, or 'current'). */
  thumbKey: string;
}

interface Snapshot {
  id?: number;
  /** The source note's tab id — scopes duplicate detection and targets
   *  restores. Absent on records written before attribution; those
   *  restore into the active note. */
  noteId?: string;
  /** The source note's tab NAME at capture (unnamed notes store nothing).
   *  The row shows it; a resurrected note is reborn with it. */
  noteName?: string;
  title: string;
  content: string;
  /** The note's type at capture time; absent = html (the classic note). */
  noteType?: string;
  /** The theme the content's ink colors were written under; absent on
   *  records written before this field existed (treated as current). */
  colorTheme?: 'light' | 'dark';
  preview: string;
  timestamp: number;
  /** Legacy: written for older builds that still read it. Never read. */
  formattedDate: string;
}

/** The shape compared for duplicate detection. */
interface SnapshotState {
  content: string;
  noteType?: string;
}

/**
 * The CONTENT identity of a capture — what "the same snapshot twice"
 * compares. The per-kind identity lives behind the projection seam
 * (drawings canonicalize — their stored envelope carries a volatile
 * savedAt stamp that refreshes on every save, so byte-comparing two
 * saves of the SAME drawing answers "different"); every other kind is
 * its bytes, which its surface serializes deterministically. Normalizing
 * the note type here would be wrong — a content/type pair is the
 * identity, and the callers normalize types themselves
 * (isSameSnapshotState) or specialize (isCurrentSnapshotState).
 */
function snapshotContentIdentity(content: string, noteType?: string): string {
  return noteContentIdentity(content, noteType);
}

/**
 * Snapshots are safety copies, not an archive: every Ctrl+Alt+S, every
 * delete-safety capture adds one, and an unbounded store grows forever on
 * a long-lived install. The cap keeps the oldest history — the newest
 * MAX_SNAPSHOTS entries stay, older ones go (the timestamp index's
 * ascending order is the deletion order).
 */
export const MAX_SNAPSHOTS = 200;

/**
 * The PER-NOTE floor under the cap (issue #182's starvation answer): a
 * prolific note must never crowd another note's history out of the store
 * by sheer volume. Eviction prefers rows OUTSIDE their note's newest
 * floor — one note can still use the whole cap on its own, but only after
 * every other note's newest PER_NOTE_FLOOR_SNAPSHOTS are already safe.
 * When the floors alone exceed the cap (ten-plus notes with twenty-plus
 * versions each), the floor shrinks with the true oldest first — the cap
 * is a ceiling, not a promise that beats it.
 */
export const PER_NOTE_FLOOR_SNAPSHOTS = 20;

/** The store's schema version. 1 — the original (timestamp + title
 *  indexes); 2 adds the noteId index the per-note reads query. */
const SNAPSHOTS_DB_VERSION = 2;

/**
 * Opens (creating or upgrading as needed) the snapshots database — the
 * schema owner, extracted from the manager so the upgrade path is
 * testable against a raw database without the manager's DOM wiring.
 *
 * Upgrading an existing store adds the index IN PLACE: rows are never
 * touched. Records that predate the noteId field simply stay out of the
 * index — IndexedDB skips records lacking the key path — which is
 * exactly the attribution rule the readers want: a legacy row was never
 * attributed to any note.
 */
export function openSnapshotsDatabase(dbName: string, storeName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, SNAPSHOTS_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        const store = db.createObjectStore(storeName, {
          keyPath: 'id',
          autoIncrement: true,
        });
        // Create indexes for efficient querying
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('noteId', 'noteId', { unique: false });
        return;
      }
      const upgrade = request.transaction;
      if (!upgrade) {
        return;
      }
      const store = upgrade.objectStore(storeName);
      if (!store.indexNames.contains('noteId')) {
        store.createIndex('noteId', 'noteId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * One note's snapshots, NEWEST FIRST — the duplicate check's read.
 * Queries the noteId index (one note's rows, not the whole store);
 * legacy records without the field are invisible to it, which is the
 * attribution rule: they were never this note's. Exported so the
 * per-note read is pinned against a raw database.
 */
export function readSnapshotsForNote(
  db: IDBDatabase,
  storeName: string,
  noteId: string,
): Promise<Snapshot[]> {
  return new Promise((resolve, reject) => {
    const request = db
      .transaction([storeName], 'readonly')
      .objectStore(storeName)
      .index('noteId')
      .getAll(noteId);
    request.onsuccess = () => {
      const rows = (request.result as Snapshot[]).slice();
      // Index order is storage order; the callers want time order — and
      // on a tie the higher id is the later write and leads.
      rows.sort((a, b) => b.timestamp - a.timestamp || (b.id ?? 0) - (a.id ?? 0));
      resolve(rows);
    };
    request.onerror = () => reject(request.error);
  });
}

/**
 * The ids eviction should delete, as a pure decision over the store's rows
 * (exported so the floor policy is pinned without a database at all):
 *
 *  1. The cap holds: delete the (count − cap) OLDEST rows first, exactly
 *     as the pre-floor policy did — the floor never keeps a store over
 *     the cap.
 *  2. But a note's newest PER_NOTE_FLOOR_SNAPSHOTS rows are DEFERRED:
 *     within the same old-first order, rows outside their note's floor
 *     go before rows inside it. One prolific note can still use the whole
 *     cap — after every other note's floor is already safe.
 *  3. If the deferrals alone exceed what the cap can spare (ten-plus
 *     notes with full floors), the floor gives with the true oldest
 *     first: the cap is the ceiling, the floor is the preference.
 *
 * Ties keep the insertion order (a stable sort on timestamp, id ascending
 * — the same tie rule the read paths use, mirrored for eviction).
 */
export function snapshotEvictionPlan(
  rows: Pick<Snapshot, 'id' | 'noteId' | 'timestamp'>[],
  cap: number = MAX_SNAPSHOTS,
  floor: number = PER_NOTE_FLOOR_SNAPSHOTS,
): number[] {
  const excess = rows.length - cap;
  if (excess <= 0) {
    return [];
  }
  // Oldest first, ties by id (the later write sorts later).
  const ordered = rows
    .filter((row) => row.id !== undefined)
    .sort((a, b) => a.timestamp - b.timestamp || (a.id ?? 0) - (b.id ?? 0));
  // A row is inside its note's floor when fewer than `floor` of its note's
  // rows are NEWER — i.e. fewer than `floor` same-note rows still stand
  // after it in this ascending walk. Counted with per-note totals read
  // ahead, because the newest are only knowable at the walk's end.
  const noteKey = (row: (typeof ordered)[number]): string => row.noteId ?? '';
  const perNoteTotal = new Map<string, number>();
  for (const row of ordered) {
    perNoteTotal.set(noteKey(row), (perNoteTotal.get(noteKey(row)) ?? 0) + 1);
  }
  const seenPerNote = new Map<string, number>();
  const isWithinFloor = (row: (typeof ordered)[number]): boolean => {
    const note = noteKey(row);
    const seen = (seenPerNote.get(note) ?? 0) + 1;
    seenPerNote.set(note, seen);
    return (perNoteTotal.get(note) ?? 0) - seen < floor;
  };
  // Two passes, same order: the rows outside their note's floor go first
  // (oldest first); only when they are exhausted does the floor start
  // giving — and it gives its true oldest, still in walk order.
  const victims: number[] = [];
  const deferred: number[] = [];
  for (const row of ordered) {
    (isWithinFloor(row) ? deferred : victims).push(row.id!);
    if (victims.length === excess) {
      return victims;
    }
  }
  for (let i = 0; victims.length < excess && i < deferred.length; i += 1) {
    victims.push(deferred[i]!);
  }
  return victims.slice(0, excess);
}

/**
 * Deletes what the cap and the per-note floor agree on (see
 * snapshotEvictionPlan — the plan IS the policy). Resolves with the
 * number pruned once the transaction commits; 0 when under the cap.
 * Exported so the cap is testable against a raw database without the
 * manager's DOM dependencies.
 */
export function pruneSnapshots(
  db: IDBDatabase,
  storeName: string,
  cap: number = MAX_SNAPSHOTS,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let pruned = 0;
    const transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);
    const getAll = store.getAll();
    getAll.onsuccess = () => {
      const victims = snapshotEvictionPlan(
        (getAll.result as Snapshot[]).map((row) => ({
          id: row.id,
          noteId: row.noteId,
          timestamp: row.timestamp,
        })),
        cap,
      );
      pruned = victims.length;
      for (const id of victims) {
        store.delete(id);
      }
    };
    getAll.onerror = () => reject(getAll.error);
    transaction.oncomplete = () => resolve(pruned);
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

// ---------------------------------------------------------------------------
// Pure helpers — the decision layer, exported so tests pin it without the
// manager's DOM wiring.
// ---------------------------------------------------------------------------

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

/** How much of the readable text is searchable. The cache holds one
 *  search string per row in memory, so the cap is a memory ceiling,
 *  not a philosophy: at 200 rows × 20KB the worst case is ~4MB of
 *  lowercase copies — cheap next to the alternative. 2000 proved too
 *  tight the day the WELCOME note itself outgrew it (2013 readable
 *  chars), and a note app whose pitch is "never lose your work"
 *  cannot ship an unsearchable tail: what you typed last is usually
 *  what you are looking for. Only pathological paste-bombs feel the
 *  cap, and those still match on their first 20,000 characters. */
const SNAPSHOT_SEARCH_CAP = 20_000;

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

/** Truncation that lands on a word boundary — a hard slice feeding a
 *  CSS ellipsis reads as a mid-word cut, and a title is a word thing.
 *  A boundary suspiciously early (a long single word) falls back to the
 *  hard cut; the cap holds either way. The ellipsis is the SINGLE
 *  character — the same one CSS text-overflow paints — so a derive-capped
 *  line and a container-clipped line end the same way in one list. */
function capAtWordBoundary(text: string, cap: number): string {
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

function snapshotUnitCount(content: string, noteType?: string): { count: number; unit: string } {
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

// ---------------------------------------------------------------------------
// Pure helpers — the trash rows (exported so tests pin them without the
// manager's DOM wiring)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a grave still waits — trashRetentionChip and the footer's
 *  “next leaves in” share this clock so they can never disagree. */
export function trashDaysLeft(deletedAt: number, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((deletedAt + TRASH_RETENTION_MS - now) / DAY_MS));
}

/**
 * A trash row worth showing: words or a name. Tombstone-shaped entries
 * (migrated pre-trash deletes with no content) are invisible: they have
 * nothing to restore and nothing to show, and delete-forever chores for
 * them would be exactly the clutter the trash exists to remove.
 */
export function isRestorableGrave(grave: TrashedNote): boolean {
  return (
    !!(grave.name && grave.name.trim()) ||
    snapshotReadableText(grave.content, grave.noteType).trim() !== ''
  );
}

/** The trash row's retention countdown — how long the note still waits. */
export function trashRetentionChip(
  deletedAt: number,
  now: number = Date.now(),
): { text: string; danger: boolean; title: string } {
  const daysLeft = trashDaysLeft(deletedAt, now);
  if (daysLeft <= 0) {
    return {
      text: 'last day',
      danger: true,
      title: 'In the trash — its last day before it goes for good',
    };
  }
  const unit = daysLeft === 1 ? 'day' : 'days';
  return {
    text: `${daysLeft} ${unit}`,
    danger: daysLeft <= 3,
    title: `In the trash — ${daysLeft} ${unit} before it goes for good`,
  };
}

/**
 * A trashed note mapped onto the shared row model. The title is the
 * note's NAME when it has one (the strip the note returns to speaks
 * name-first); the chip counts the retention; the detail card offers
 * Restore (same id, share links survive) and Delete forever (which
 * sweeps this note's snapshots too — forever means forever).
 */
export function trashRowModel(grave: TrashedNote, now: number = Date.now()): SheetRowModel {
  const derived = deriveSnapshotTitle(grave.content, grave.noteType);
  const title = grave.name?.trim() || derived;
  const retention = trashRetentionChip(grave.deletedAt, now);
  const typeLabel = snapshotTypeBadgeLabel(normalizeNoteType(grave.noteType) ?? 'standard');
  return {
    key: `t:${grave.id}`,
    timestamp: grave.deletedAt,
    title,
    noteChip: grave.name?.trim() && grave.name.trim() !== title ? grave.name.trim() : undefined,
    preview: deriveSnapshotPreview(grave.content, grave.noteType),
    chip: retention,
    trash: true,
    detailText: snapshotReadableText(grave.content, grave.noteType),
    detailMeta: [`Trashed ${formatSnapshotTimestamp(grave.deletedAt)}`, typeLabel],
    hint: `Restores \u201c${title}\u201d to the end of your notes — same note, share links keep working.`,
    actions: [
      { kind: 'restore', label: 'Restore' },
      { kind: 'delete', label: 'Delete forever', title: `Delete ${title} for good` },
    ],
  };
}

/** What a trash row is searched by — the same fields a version row is. */
export function trashRowSearchText(grave: TrashedNote): string {
  const model = trashRowModel(grave);
  const label = model.detailMeta?.[1] ?? '';
  const text = snapshotReadableText(grave.content, grave.noteType).slice(0, SNAPSHOT_SEARCH_CAP);
  return `${model.title}\n${grave.name ?? ''}\n${model.preview ?? ''}\n${label}\n${text}`.toLowerCase();
}

// ---------------------------------------------------------------------------
// Pure helpers — the sheet's three views (exported so tests pin the
// decision layer without the manager's DOM wiring)
// ---------------------------------------------------------------------------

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
const TRASH_VIEW_KEY = 'padify-history-trash-view';

/** The stored value, or the default. Anything but 'cards' is the list:
 *  an unknown value (a future kind, a hand-edited one) degrades to the
 *  face every view shares, never to a broken one. */
export function normalizeTrashView(value: string | null): TrashViewLayout {
  return value === 'cards' ? 'cards' : 'list';
}

function loadTrashViewPref(): TrashViewLayout {
  try {
    return normalizeTrashView(localStorage.getItem(TRASH_VIEW_KEY));
  } catch {
    return 'list';
  }
}

function saveTrashViewPref(view: TrashViewLayout): void {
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

// ---------------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------------

/** What one sheet render's chrome paints from — the facts renderRows
 *  computes after its rows land (see renderSheetChrome). */
interface SheetChromeFacts {
  /** The query as typed (the miss face quotes it verbatim). */
  term: string;
  filtering: boolean;
  /** Rows the query kept (the hit counter, the empty/miss decision). */
  rowHits: number;
  graveCount: number;
  /** Soonest trash expiry, in days — the footer's "gone in N days". */
  graveDaysFloor: number | null;
  noteVersions: number;
  totalVersions: number;
  activeNoteName: string | null;
}

export class SnapshotsManager {
  dbName: string;
  storeName: string;
  db: IDBDatabase | null;

  /** The last read, with each row's search text precomputed — keystrokes
   *  filter this array instead of re-reading IndexedDB. */
  private cache: { snapshot: Snapshot; searchText: string }[] = [];

  /** The just-created snapshot's row key — the timeline flashes exactly
   *  this row (and scrolls it into view) once, then clears the flag. */
  private pendingFlashKey: string | null = null;

  /** Captures serialize through here: two rapid Ctrl+Alt+S presses must see
   *  each other's writes, or both pass the duplicate check and both
   *  land. The chain swallows errors so one failed write cannot wedge
   *  the next; the caller still observes its own capture's outcome. */
  private writeQueue: Promise<void> = Promise.resolve();

  /**
   * Resolves once the IndexedDB open completes (or rejects if it errors).
   * Callers that need a snapshot before boot finishes — like the Ctrl+Shift+
   * Delete safety snapshot in utils.deleteNotes — can `await` this so the
   * snapshot isn't silently dropped when the IDB open hasn't completed yet.
   */
  private readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;

  /** The toolbar's view. Every open resets it (see openSheet) — a stale
   *  view is a stale answer to a question nobody asked again. */
  private segment: HistorySegment = 'note';

  /** The trash view's face — timeline rows or the card gallery. A
   *  PREFERENCE, not a view: the segment resets on every open because
   *  each open answers a fresh question, but the layout answers “how
   *  do you like to browse the trash”, and yesterday's answer to that
   *  is still today's. Persists in localStorage; the list stays the
   *  default so the shared vocabulary is what a fresh visit meets. */
  private trashView: TrashViewLayout = 'list';

  /** When a note last moved to the trash — the delete's promise that the
   *  NEXT open lands on the Trash view. Consumed by that open; expires
   *  on HISTORY_TRASH_REDIRECT_MS. */
  private lastTrashedAt: number | null = null;

  /** The trash row's Delete forever — arm, then confirm, in place. */
  private purgeConfirm = new TwoStepConfirm();

  /** The footer's ONE destructive — same two-step contract, keyed by the
   *  scope it would sweep so switching views (or notes) disarms. */
  private scopeDeleteConfirm = new TwoStepConfirm();

  /** COMPARE, half one: the row whose detail card's “Compare” was
   *  clicked — the A of the A→B pair. While set, the sheet wears the
   *  compare bar and row clicks PICK the B side instead of toggling
   *  (wireSheetTimeline's onRowClick hook owns that decision). Escaping
   *  the sheet (or the bar's own Cancel) clears it. */
  private compareBase: { id: number; noteId?: string } | null = null;

  /** COMPARE, half two: the row the reader picked as B — its card
   *  renders as the compare card until the next pick or the cancel. */
  private compareTargetId: number | null = null;

  /** COMPARE against the note as it is NOW (not a stored version): the
   *  synthetic B — rendered as its own row at the head of the list,
   *  because the current note is not a row the chain holds. Null when
   *  the reader is picking between stored versions only. */
  private compareWithCurrent = false;

  /** The All-notes view's focused note — the directory's second face
   *  (issue #182's answer to the one-chronology confusion: notes group
   *  by NOTE, and a group opens into ITS chain, Google-Docs style). The
   *  empty string is the legacy bucket (rows with no noteId); null means
   *  the directory face. Reset with every open, like the segment. */
  private noteFocusId: string | null = null;

  /** The truer detail faces (rendered markdown / projected rich text),
   *  memoized by content — the materialization is the one expensive
   *  thing the rework adds to an open row, and a background persist
   *  rebuilding the SAME open row must not pay it twice. Bounded: the
   *  oldest entries fall away past the cap. */
  private faceMemo: Map<string, { content: string; markup: string }> = new Map();
  private static readonly FACE_MEMO_CAP = 8;

  /** Whether the tab model's persist listener is wired — the timeline
   *  refreshes when the trash moves underneath an open sheet (a sync
   *  merge, the delete toast's Undo). */
  private wiredTabsListener = false;

  /** Fingerprint of the row data the LAST renderRows painted (see
   *  rowsFingerprint). A persist that moves nothing the sheet shows
   *  must not rebuild the list — see wireTabsListener. */
  private renderedFingerprint: string | null = null;

  /** Line diffs by snapshot id — the LCS is fine once but wrong to pay
   *  per keystroke (renderRows runs on every search keypress; the rows
   *  are immutable, so the diff of a (row, predecessor) pair is too).
   *  Keyed by the row's id and validated against the predecessor's id
   *  the pairing last saw — a capture between renders can hand an
   *  older row a NEWER predecessor's slot? No: a capture only ever
   *  inserts at the head of a note's chain, so an existing pair's
   *  predecessor never changes. The validation is cheap insurance. */
  private diffMemo: Map<number, { prevId: number; diff: SheetDiff | null }> = new Map();

  /** Drawing pages by grave key — the thumbnail is the one row face
   *  that costs real work (parse and project the whole scene), and
   *  renderRows runs on every search keystroke. Keyed by the grave's
   *  key and validated against the content it last saw, so an edited-
   *  and-retrashed note repaints honestly. */
  private thumbMemo: Map<string, { content: string; dark: boolean; thumb: SheetThumb | null }> =
    new Map();

  /** Projects a drawing scene (version or grave) into an inline SVG
   *  honoring the live light/dark canvas paper rule. */
  private sceneThumb(key: string, content: string): SheetThumb | null {
    const dark = document.body.classList.contains('dark');
    const memo = this.thumbMemo.get(key);
    if (memo && memo.content === content && memo.dark === dark) {
      return memo.thumb;
    }
    const thumb = drawingSceneThumb(content, { dark });
    const sheet: SheetThumb | null = thumb
      ? {
          markup: thumb.markup,
          background: thumb.background ?? undefined,
          ...(thumb.darkPaper ? { darkPaper: true } : {}),
        }
      : null;
    this.thumbMemo.set(key, { content, dark, thumb: sheet });
    return sheet;
  }

  /** The diff a version's card shows against its predecessor — null
   *  when there is nothing to diff (no predecessor, no line changes,
   *  or a note too large to diff honestly; the card then shows the
   *  full text). */
  private rowDiff(snapshot: Snapshot, previous: Snapshot | undefined): SheetRowDiff | undefined {
    if (!previous || snapshot.id === undefined) {
      return undefined;
    }
    const memo = this.diffMemo.get(snapshot.id);
    if (memo && memo.prevId === previous.id) {
      return memo.diff
        ? { diff: memo.diff, caption: snapshotDiffCaption(previous.timestamp) }
        : undefined;
    }
    const diff = sheetDiff(
      snapshotReadableText(previous.content, previous.noteType),
      snapshotReadableText(snapshot.content, snapshot.noteType),
    );
    this.diffMemo.set(snapshot.id, { prevId: previous.id ?? -1, diff });
    return diff ? { diff, caption: snapshotDiffCaption(previous.timestamp) } : undefined;
  }

  constructor() {
    this.dbName = 'NotepadSnapshotsDB';
    this.storeName = 'snapshots';
    this.db = null;
    this.trashView = loadTrashViewPref();
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.initializeDB();
    this.setupEventListeners();
  }

  /** Resolves once the IndexedDB connection is open. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  // Initialize IndexedDB
  initializeDB(): void {
    // Same hardening the main storage layer uses (storage/idb.ts
    // openDatabase): in environments where `indexedDB` is undefined or
    // throws synchronously (Firefox with dom.indexedDB.enabled=false,
    // hardened WebViews), the constructor must not throw — it runs inside
    // bootPadify BEFORE initApp, and an uncaught throw there kills the
    // whole boot into a dead shell. Rejecting ready() is the tolerated
    // failure: every caller catches and the app boots without snapshots.
    if (typeof indexedDB === 'undefined') {
      // Mark the rejection handled BEFORE issuing it: until some caller
      // attaches .ready(), a rejected promise with no handler surfaces as
      // an uncaught page error — noise in exactly the degraded environments
      // (private mode, hardened browsers) this path exists for. Later
      // .ready() callers still receive the rejection.
      this.readyPromise.catch(() => undefined);
      this.rejectReady(new Error('IndexedDB unavailable in this environment'));
      return;
    }
    // The schema (version, indexes, upgrade path) lives in
    // openSnapshotsDatabase — the only place that owns it.
    openSnapshotsDatabase(this.dbName, this.storeName).then(
      (db) => {
        this.db = db;
        void this.loadSnapshots(this.currentSearchTerm());
        this.resolveReady();
      },
      (error) => {
        console.error('Error opening database', error);
        // Same unhandled-rejection guard as the unavailable path above.
        this.readyPromise.catch(() => undefined);
        this.rejectReady(error);
      },
    );
  }

  // Setup event listeners
  setupEventListeners(): void {
    // Open the History sheet — a fresh read every time, because the
    // store (and the trash) may have moved under a stale render.
    const openSheet = (event?: Event): void => {
      this.wireTabsListener();
      // Every open answers the note on stage — the default view is THIS
      // note's chain — unless a delete just made a promise: the flash on
      // this very button said "it went in here", and the first open
      // inside its window lands on the Trash view. The promise is
      // consumed by the open; a later open starts on the note again.
      this.segment = historyOpeningSegment(this.lastTrashedAt);
      this.lastTrashedAt = null;
      // Every open answers fresh: the All-notes directory starts
      // unfocused (its groups ARE the answer to "whose versions?"), and
      // no compare pick survives a close — a pick-flow is a visit-local
      // gesture, like the segment itself.
      this.noteFocusId = null;
      this.cancelCompare();
      // A leftover armed destructive from a previous visit must not
      // survive into a new one — the arm is a gesture, not a state.
      this.scopeDeleteConfirm.disarm();
      // The opener rides along so the sheet's close returns focus to
      // the button that opened it (the keyboard's way in deserves the
      // keyboard's way back; the modal layer owns the restore).
      const opener = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
      openModal($('#snapshotsModal').get(0), opener);
      // Paint from the cache the moment the sheet asks for it — the
      // reader's first clicks land on a list that is already there,
      // not on one an async re-read is about to replace (a rebuild
      // under an in-flight click can eat it: the delegated accordion
      // then reads the replaced row as never opened). A fresh open
      // also RESETS expansion: a row left open by the previous visit
      // must not come back pre-expanded — the reader's first click on
      // it would read as a toggle-to-CLOSE (expandRow is a toggle).
      // The store read below still owns the truth — if it moved, it
      // re-renders, with any row opened THIS visit carried over.
      this.renderRows(this.currentSearchTerm(), { resetOpen: true });
      // Honor the search field's leftover text — reopening used to show the
      // unfiltered list under a stale query.
      void this.loadSnapshots(this.currentSearchTerm());
    };
    document.getElementById('snapshotsButton')?.addEventListener('click', openSheet);

    // The timeline's one delegated pair — rows expand, actions dispatch
    // (see wireSheetTimeline). Renders come and go underneath it. The
    // row-click hook lets the compare pick own its clicks.
    const list = document.getElementById('snapshotsList');
    if (list) {
      wireSheetTimeline(list, {
        onAction: (key, kind, button, payload) =>
          this.handleSheetAction(key, kind, button, payload),
        onRowClick: (key) => this.handleRowClickWhileComparing(key),
        onRowOpen: (key) => this.handleRowOpened(key),
      });
    }

    // The compare bar's own controls: the current-note pick and the
    // cancel. The bar itself paints from renderSheetChrome.
    document.getElementById('snapCompareCurrent')?.addEventListener('click', () => {
      if (this.compareBase) {
        this.compareWithCurrent = true;
        this.compareTargetId = null;
        this.renderRows(this.currentSearchTerm());
      }
    });
    document.getElementById('snapCompareCancel')?.addEventListener('click', () => {
      this.cancelCompare();
      this.renderRows(this.currentSearchTerm());
    });

    // The All-notes directory's way back — the crumb's return to the
    // directory (the chain it leaves stays one click away again).
    document.getElementById('snapFocusBack')?.addEventListener('click', () => {
      if (this.noteFocusId !== null) {
        this.noteFocusId = null;
        this.renderRows(this.currentSearchTerm());
      }
    });

    // Create snapshot button
    document.getElementById('createSnapshotBtn')?.addEventListener('click', () => {
      void this.createSnapshot();
    });

    // The toolbar's views — one tap re-answers the sheet: this note's
    // chain, every note's versions, or the trash.
    document.querySelectorAll('#snapshotSegment .snap-seg-btn').forEach((button) => {
      button.addEventListener('click', () => {
        const seg = (button as HTMLElement).dataset.seg as HistorySegment | undefined;
        if (seg && seg !== this.segment) {
          this.setSegment(seg);
        }
      });
    });

    // The trash's layout — list rows or note cards. A preference, not
    // a view: it survives closes (the segment resets on every open;
    // the face chosen for browsing graves is the user's to keep), and
    // the toggle only stands in the trash, where there are graves to
    // browse either way.
    document.querySelectorAll('#trashViewToggle .snap-view-btn').forEach((button) => {
      button.addEventListener('click', () => {
        const view = (button as HTMLElement).dataset.view as TrashViewLayout | undefined;
        if (view && view !== this.trashView) {
          this.setTrashView(view);
        }
      });
    });

    // The footer's ONE destructive — its scope is whatever view it
    // stands in. Arm on the first press, commit on the second; the
    // button's own label carries the confirm, and the scope key keeps
    // an arm from leaking across a view (or note) switch. No dialog
    // ever stacks over the sheet.
    document.getElementById('historyScopeDeleteBtn')?.addEventListener('click', (event) => {
      const button = event.currentTarget as HTMLElement;
      const manager = getTabManager();
      if (!manager) {
        return;
      }
      const activeId = manager.getActive()?.id;
      const noteVersions = this.cache.filter(({ snapshot }) => snapshot.noteId === activeId).length;
      const labels = historyScopeDeleteLabels(this.segment, noteVersions);
      const scopeKey = this.segment === 'note' ? `note:${activeId ?? '-'}` : this.segment;
      if (!this.scopeDeleteConfirm.tap(scopeKey, button, labels.armed)) {
        return;
      }
      if (this.segment === 'note') {
        if (!activeId) {
          return;
        }
        void this.deleteSnapshotsForNotes([activeId]).then((deleted) => {
          showToast(
            deleted === 1
              ? 'Deleted 1 version of this note.'
              : `Deleted ${deleted} versions of this note.`,
          );
        });
      } else if (this.segment === 'all') {
        this.deleteAllSnapshots();
      } else {
        this.emptyTrashFromSheet();
      }
    });

    // Escape with a view beyond the default (and no text query — the
    // field owns that case) resets the view first, by the same muscle
    // memory the search field follows: the narrowest state gives way
    // before the sheet itself closes. The chain, widest first: a live
    // compare pick goes, then the All-notes focus, then the view.
    // Capture phase, so the modal layer's own Escape never sees this
    // press.
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape') {
          return;
        }
        const modal = document.getElementById('snapshotsModal');
        if (!modal?.classList.contains('in')) {
          return;
        }
        const search = document.getElementById('searchSnapshots') as HTMLInputElement | null;
        if (this.compareBase !== null) {
          e.stopPropagation();
          e.preventDefault();
          this.cancelCompare();
          this.renderRows(this.currentSearchTerm());
          return;
        }
        if (this.segment === 'all' && this.noteFocusId !== null) {
          e.stopPropagation();
          e.preventDefault();
          this.noteFocusId = null;
          this.renderRows(this.currentSearchTerm());
          return;
        }
        if (this.segment !== 'note' && (search?.value.trim() ?? '') === '') {
          e.stopPropagation();
          e.preventDefault();
          this.setSegment('note');
        }
      },
      true,
    );

    // Search history — filters the cached rows; no store read per keystroke.
    document.getElementById('searchSnapshots')?.addEventListener('input', (e) => {
      this.renderRows((e.target as HTMLInputElement).value);
    });

    // The search field's clear button — the visible twin of the Escape
    // shortcut. Hidden while the field is empty; clicking resets the list
    // and hands the focus back so typing continues where it left off.
    document.getElementById('clearSnapshotSearch')?.addEventListener('click', () => {
      const input = document.getElementById('searchSnapshots') as HTMLInputElement | null;
      if (!input) {
        return;
      }
      input.value = '';
      this.renderRows('');
      input.focus();
    });

    // Escape in the search field clears the filters first — the input has a
    // clear button now, but the reset muscle memory from every other search
    // box still applies. A text query goes first; an empty field on a
    // non-default view narrows THAT back to the note. stopPropagation keeps
    // the document-level Escape handler from closing the modal under the
    // same press (the capture listener above has already had its turn).
    document.getElementById('searchSnapshots')?.addEventListener('keydown', (e) => {
      const input = e.target as HTMLInputElement;
      if (e.key !== 'Escape') {
        return;
      }
      // The same narrowest-first chain the document handler walks —
      // compare, then focus, then query, then view — so the field
      // never strands the reader's own state.
      if (this.compareBase !== null) {
        e.stopPropagation();
        this.cancelCompare();
        this.renderRows(this.currentSearchTerm());
      } else if (this.segment === 'all' && this.noteFocusId !== null) {
        e.stopPropagation();
        this.noteFocusId = null;
        this.renderRows(this.currentSearchTerm());
      } else if (input.value !== '') {
        e.stopPropagation();
        input.value = '';
        this.renderRows('');
      } else if (this.segment !== 'note') {
        e.stopPropagation();
        this.setSegment('note');
      }
    });

    // "/" focuses the search — the list browsers' convention. The
    // listener rides on document because focus can sit on the body (the
    // dialog is open but nothing inside it holds focus); the guard keeps
    // the shortcut scoped to the open menu, and typing inside any field
    // must not loop back into the field.
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const modal = document.getElementById('snapshotsModal');
      if (!modal || !modal.classList.contains('in')) {
        return;
      }
      const target = e.target as HTMLElement;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      const input = document.getElementById('searchSnapshots') as HTMLInputElement | null;
      if (input) {
        e.preventDefault();
        input.focus();
      }
    });

    // The no-match state's two ways out. "Clear the filter" drops the
    // QUERY only — the view the user chose is theirs to keep (the old
    // behavior also reset the view, throwing a trash browser back to
    // versions for the crime of a bad query). "Search the trash" /
    // "Search all notes" carries the query INTO the other scope: the
    // words are usually somewhere, and a miss here is a strong hint the
    // somewhere is there.
    document.getElementById('clearSearchFromEmpty')?.addEventListener('click', () => {
      const input = document.getElementById('searchSnapshots') as HTMLInputElement | null;
      if (input) {
        input.value = '';
      }
      this.renderRows('');
    });
    document.getElementById('widenSearchFromEmpty')?.addEventListener('click', () => {
      this.setSegment(this.segment === 'all' ? 'trash' : 'all');
    });

    // Keyboard shortcut: the platform's primary modifier + Alt + S.
    // Ctrl+U belonged to the rich editor's underline (every editor the
    // user has ever used binds it); the snapshot moved off it, and the
    // chord is exclusive — the save handlers in app.ts match their
    // modifiers exactly, so Ctrl+S, Alt+S and Ctrl+Alt+S are three
    // different commands, never a double fire.
    document.addEventListener(
      'keydown',
      (e) => {
        if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyS') {
          e.preventDefault();
          e.stopPropagation();
          void this.createSnapshot();
        }
      },
      true,
    );
  }

  /** Wires the tab model's persist listener once — the timeline follows
   *  a trash that moves under an open sheet (a sync merge landing new
   *  graves, the delete toast's Undo, a purge from elsewhere). */
  private wireTabsListener(): void {
    if (this.wiredTabsListener) {
      return;
    }
    const manager = getTabManager();
    if (!manager) {
      return;
    }
    this.wiredTabsListener = true;
    manager.addPersistListener(() => {
      if (document.getElementById('snapshotsModal')?.classList.contains('in')) {
        // A persist that moved nothing the sheet shows must not rebuild
        // the list. The everyday case is typing's debounce landing under
        // an open sheet: the rows would come back byte-identical, and a
        // rebuild under an in-flight click replaces the very node the
        // click is landing on — the delegated accordion then reads the
        // replaced row as never opened (CI caught this as a Restore
        // click on a button that never became visible again). Graves
        // and versions are the only row inputs a persist can move; the
        // Current chip reads the note's LIVE content, which the open
        // already painted. Sync merges, the toast's Undo and purges all
        // move graves and DO re-render (with the open row carried over).
        if (this.rowsFingerprint() !== this.renderedFingerprint) {
          this.renderRows(this.currentSearchTerm());
        }
      }
    });
  }

  /** A compact fingerprint of everything the sheet's rows derive from:
   *  the ACTIVE NOTE (the note view's subject — the tab-cycle shortcuts
   *  can switch it under an open sheet without moving a single row of
   *  data, and a stale chain under "Versions of this note" is a lie),
   *  the graves (id + arrival time) and the version cache (id + capture
   *  time). Snapshots and graves are immutable once written, so presence
   *  and identity fully determine the rows; order is normalized away
   *  because renderRows sorts by its own rules anyway. */
  private rowsFingerprint(): string {
    const graves = getTabManager()?.getTrashed() ?? [];
    const gravePart = graves
      .map((grave) => `${grave.id}@${grave.deletedAt}`)
      .sort()
      .join(',');
    const cachePart = this.cache
      .map(({ snapshot }) => `${snapshot.id ?? '?'}@${snapshot.timestamp}`)
      .sort()
      .join(',');
    const activePart = getTabManager()?.getActive()?.id ?? '-';
    return `${activePart}#${gravePart}#${cachePart}`;
  }

  /** A note moved to the trash (app.ts wires the tab model's listener
   *  here — the manager constructs before the tab model exists). This is
   *  the flash's second half: the next open lands on the Trash view. */
  noteTrashed(): void {
    this.lastTrashedAt = Date.now();
  }

  /** The timeline's action dispatcher — one row, one gesture. `payload`
   *  is the action's own operand: the compare card's restore/copy reach
   *  THROUGH the row they ride on (the B row's button restoring A, say),
   *  and the directory's View carries the note id to focus. */
  private handleSheetAction(
    key: string,
    kind: string,
    button: HTMLElement,
    payload?: string,
  ): void {
    const split = key.indexOf(':');
    if (split === -1) {
      return;
    }
    const rowKind = key.slice(0, split);
    const id = key.slice(split + 1);

    // COMPARE — the base pick. The bar paints, the reader picks the B
    // side with a row click, and the compare card renders there.
    if (kind === 'compare' && rowKind === 'v') {
      const numeric = Number(id);
      if (!Number.isFinite(numeric)) {
        return;
      }
      const base = this.cache.find(({ snapshot }) => snapshot.id === numeric)?.snapshot;
      this.compareBase = { id: numeric, noteId: base?.noteId };
      this.compareTargetId = null;
      this.compareWithCurrent = false;
      this.renderRows(this.currentSearchTerm());
      return;
    }

    // COMPARE — done. The bar goes, the rows go back to their own cards.
    if (kind === 'compare-cancel') {
      this.cancelCompare();
      this.renderRows(this.currentSearchTerm());
      return;
    }

    // The directory's View — the group row opens its note's chain.
    if (kind === 'view' && rowKind === 'n') {
      this.noteFocusId = payload ?? '';
      this.compareTargetId = null;
      this.compareWithCurrent = false;
      this.renderRows(this.currentSearchTerm());
      return;
    }

    if (kind === 'restore' && rowKind === 't') {
      // A trash row's Restore: the note returns under its own id at the
      // end of the strip; the sheet stays open — closing is the user's
      // move. The grave is read BEFORE the restore: restoreNote fires
      // the persist listeners synchronously, the re-render drops the
      // row, and a DOM title lookup after it finds nothing — the toast
      // used to mourn an anonymous "The note".
      const manager = getTabManager();
      const grave = manager?.getTrashed().find((entry) => entry.id === id);
      if (manager?.restoreNote(id)) {
        // The same title the row wore (the note's name, or its first
        // line) — the toast says who came back.
        const title = grave ? trashRowModel(grave).title : null;
        showToast(
          title
            ? `\u201c${title}\u201d is back in the notes list.`
            : 'The note is back in the notes list.',
          'success',
        );
        this.renderRows(this.currentSearchTerm());
      }
      return;
    }

    if (kind === 'restore' && (rowKind === 'v' || payload !== undefined)) {
      // The compare card restores THROUGH the row it rides on — the
      // payload names the side; a plain row restores itself.
      const target = payload !== undefined ? Number(payload) : Number(id);
      this.restoreSnapshot(Number.isFinite(target) ? target : undefined);
      return;
    }

    if (kind === 'copy' && rowKind === 'v') {
      // A compare card's copy reaches through the same way; the
      // current-text copy has no stored id at all.
      if (payload === undefined) {
        this.copySnapshot(Number(id), button);
        return;
      }
      if (payload === 'now') {
        this.copyCurrentText(button);
        return;
      }
      this.copySnapshot(Number(payload), button);
      return;
    }

    if (kind === 'copy' && rowKind === 'compare-now' && payload === undefined) {
      this.copyCurrentText(button);
      return;
    }

    if (kind === 'delete' && rowKind === 't') {
      // Delete forever — arm, then confirm, on the button itself. The
      // commit sweeps the note's snapshots too (purgeNote).
      if (this.purgeConfirm.tap(key, button, 'Delete forever?')) {
        const manager = getTabManager();
        if (manager?.purgeNote(id)) {
          showToast('Deleted for good.');
          this.renderRows(this.currentSearchTerm());
        }
      }
    }
  }

  /** Applies a view choice and re-renders. Leaving All notes resets the
   *  directory focus — each entry into the view answers fresh. */
  private setSegment(segment: HistorySegment): void {
    this.segment = segment;
    if (segment !== 'all') {
      this.noteFocusId = null;
    }
    this.cancelCompare();
    this.renderSegment();
    this.renderRows(this.currentSearchTerm());
  }

  /**
   * A row's accordion OPENED: re-render with the open key carried —
   * the one door the truer face has. The face materializes only into
   * the open card (faces for every row per render is the math the
   * rework refuses), and the open state lives in the wire's accordion,
   * not in any render pass — so the open hook is the moment to pay
   * for it. Rebuilding the list under the reader's cursor is the same
   * rebuild a background persist already does; the open key carries,
   * focus restores, the reader keeps their place.
   */
  private handleRowOpened(key: string): void {
    if (this.compareBase || !key.startsWith('v:')) {
      return; // compare cards and directory rows carry no lazy faces
    }
    const snapshot = this.cache.find(({ snapshot }) => `v:${snapshot.id}` === key)?.snapshot;
    if (snapshot && this.detailFaceOf(snapshot) === undefined) {
      return; // text kinds and drawings read as text — nothing to build
    }
    this.renderRows(this.currentSearchTerm());
  }

  /** COMPARE — the exit every cancel path shares. */
  private cancelCompare(): void {
    this.compareBase = null;
    this.compareTargetId = null;
    this.compareWithCurrent = false;
  }

  /**
   * The wire's row-click hook: while a compare base is picked, a row
   * click on another VERSION picks it as the B side (the card renders
   * there, opened) instead of toggling the accordion. Clicking the base
   * row itself, a directory row, the synthetic current row, or anything
   * while no base is picked behaves exactly as before.
   */
  private handleRowClickWhileComparing(key: string): boolean {
    if (!this.compareBase || this.compareWithCurrent) {
      return false;
    }
    const split = key.indexOf(':');
    if (split === -1 || key.slice(0, split) !== 'v') {
      return false;
    }
    const numeric = Number(key.slice(split + 1));
    if (!Number.isFinite(numeric) || numeric === this.compareBase.id) {
      return false;
    }
    this.compareTargetId = numeric;
    this.renderRows(this.currentSearchTerm());
    return true;
  }

  /** Copies the ACTIVE note's readable text — the compare-vs-now card's
   *  copy of the side that has no stored row. */
  private copyCurrentText(button: HTMLElement): void {
    const current = getActiveNoteContent();
    if (!current) {
      showToast('The note is empty — nothing to copy.');
      return;
    }
    const readable = snapshotReadableText(current.content, current.noteType);
    navigator.clipboard
      .writeText(readable)
      .then(() => {
        this.showCopySuccess(button);
      })
      .catch(() => {
        showToast('The text could not be copied.');
      });
  }

  /** The view buttons mirror the state they own, and the Trash tab
   *  carries the count of what waits there — the signal a browser in
   * another view should not have to switch tabs to see. */
  private renderSegment(trashCount?: number): void {
    const graves =
      trashCount ?? (getTabManager()?.getTrashed() ?? []).filter(isRestorableGrave).length;
    document.querySelectorAll('#snapshotSegment .snap-seg-btn').forEach((node) => {
      const button = node as HTMLElement;
      const active = button.dataset.seg === this.segment;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      if (button.dataset.seg === 'trash') {
        const count = button.querySelector<HTMLElement>('.snap-seg-count');
        if (count) {
          count.textContent = graves > 0 ? String(graves) : '';
          count.toggleAttribute('hidden', graves === 0);
        }
      }
    });
  }

  /** Applies a layout choice to the trash and re-renders. The query
   *  survives the switch — the words mean the same thing in either
   *  face. */
  private setTrashView(view: TrashViewLayout): void {
    this.trashView = view;
    saveTrashViewPref(view);
    this.renderViewToggle();
    this.renderRows(this.currentSearchTerm());
  }

  /** The layout switch mirrors the state it owns, and stands only in
   *  the trash: the other views are timelines by nature (their rows
   *  are versions of one note, not documents), and a control with
   *  nothing to say in two of three views should not be seen there. */
  private renderViewToggle(): void {
    const group = document.getElementById('trashViewToggle');
    if (!group) {
      return;
    }
    group.hidden = this.segment !== 'trash';
    group.querySelectorAll('.snap-view-btn').forEach((node) => {
      const button = node as HTMLElement;
      const active = button.dataset.view === this.trashView;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  // Create a new snapshot of the ACTIVE note — or decline politely when
  // it adds nothing.
  async createSnapshot(): Promise<void> {
    // Capture from the note itself, not the editor DOM: a non-html note's
    // editor shows a placeholder card — its real content lives in the model.
    const captured = getActiveNoteContent();
    if (!captured) {
      return;
    }
    const activeTab = getTabManager()?.getActive();
    await this.createSnapshotFromCapture(
      captured.content,
      captured.noteType,
      activeTab?.id,
      undefined,
      { emptyToast: true, duplicateToast: true },
      activeTab?.colorTheme,
      activeTab?.name ?? undefined,
    );
  }

  /**
   * Safety snapshot of a note that is NOT (or no longer) the active one.
   * Content comes from the tab's model (the note is not mounted in the
   * editor), and declines stay silent: the caller promised "a snapshot
   * is saved first", which an identical existing snapshot already
   * satisfies.
   */
  async createSnapshotFromNote(
    content: string,
    noteType: NoteType | undefined,
    noteId: string,
    title: string,
    colorTheme?: 'light' | 'dark',
    noteName?: string,
  ): Promise<void> {
    await this.createSnapshotFromCapture(
      content,
      noteType,
      noteId,
      title,
      {
        emptyToast: false,
        duplicateToast: false,
        // Silent by contract — the caller already owns the confirmation
        // toast ("Note type changed", "Snapshot restored!"), and a
        // background "Snapshot created!" landing after it would replace
        // the user-facing message.
        successToast: false,
      },
      colorTheme,
      noteName,
    );
  }

  // The one writer — every path funnels here, QUEUED so concurrent
  // captures re-check duplicates against each other's writes.
  private async createSnapshotFromCapture(
    noteContent: string,
    noteType: NoteType | undefined,
    noteId: string | undefined,
    title: string | undefined,
    options: {
      emptyToast: boolean;
      duplicateToast: boolean;
      /** Success toast — silent safety copies opt out (default: show). */
      successToast?: boolean;
    },
    colorTheme?: 'light' | 'dark',
    noteName?: string,
  ): Promise<void> {
    const capture = this.writeQueue.then(() =>
      this.writeSnapshotFromCapture(
        noteContent,
        noteType,
        noteId,
        title,
        options,
        colorTheme,
        noteName,
      ),
    );
    // The chain itself never rejects — a failed write must not poison the
    // next capture. The caller still gets THIS capture's outcome.
    this.writeQueue = capture.then(
      () => undefined,
      () => undefined,
    );
    await capture;
  }

  // The queued capture body — runs strictly after the previous capture
  // landed, so the duplicate check sees every write before it.
  private async writeSnapshotFromCapture(
    noteContent: string,
    noteType: NoteType | undefined,
    noteId: string | undefined,
    title: string | undefined,
    options: {
      emptyToast: boolean;
      duplicateToast: boolean;
      /** Success toast — silent safety copies opt out (default: show). */
      successToast?: boolean;
    },
    colorTheme?: 'light' | 'dark',
    noteName?: string,
  ): Promise<void> {
    if (!this.db) {
      // Wait for the IDB open to finish instead of silently dropping the
      // snapshot. Previously the safety snapshot in utils.deleteNotes was
      // lost if the user hit Ctrl+Shift+Delete within the first ~50 ms of
      // boot — the note was deleted without a backup.
      try {
        await this.ready();
      } catch {
        console.error('Snapshots database unavailable — cannot create snapshot.');
        return;
      }
    }
    if (!this.db) {
      // ready() resolved but the DB is still null (defensive — should not happen).
      console.error('Snapshots database not initialized after ready().');
      return;
    }

    if (!snapshotHasContent(noteContent, noteType)) {
      if (options.emptyToast) {
        showToast('Note is empty. Nothing to save as snapshot.');
      }
      return;
    }

    // The same bytes as ANY of this note's snapshots add nothing —
    // decline. Comparing only the newest used to let the restore loop
    // (v1 → v2 → restore v1 → capture) file v1 twice; the whole history
    // of THIS note is the check, read through the noteId index (never
    // the whole store). Unattributed captures (no noteId — a legacy
    // caller) cannot be scoped, so they skip the check.
    if (noteId) {
      const rows = await readSnapshotsForNote(this.db, this.storeName, noteId);
      const duplicate = rows.find((row) =>
        isSameSnapshotState(row, { content: noteContent, noteType }),
      );
      if (duplicate) {
        if (options.duplicateToast) {
          // Two honest declines: nothing changed since the last one, or
          // this exact version already exists deeper in the history.
          const isLatest = rows[0] !== undefined && duplicate.id === rows[0].id;
          showToast(
            isLatest ? 'No changes since the last snapshot.' : 'This version is already saved.',
          );
        }
        return;
      }
    }

    // Generate a title from the first line of the note if not provided
    const noteTitle = title || deriveSnapshotTitle(noteContent, noteType);

    const timestamp = Date.now();
    const snapshot: Snapshot = {
      ...(noteId ? { noteId } : {}),
      ...(noteName ? { noteName } : {}),
      title: noteTitle,
      content: noteContent,
      ...(noteType ? { noteType } : {}),
      ...(colorTheme ? { colorTheme } : {}),
      preview: deriveSnapshotPreview(noteContent, noteType),
      timestamp: timestamp,
      // Written for older builds' sake; this module renders from timestamp.
      formattedDate: formatSnapshotTimestamp(timestamp),
    };

    const transaction = this.db.transaction([this.storeName], 'readwrite');
    const store = transaction.objectStore(this.storeName);
    // The prune call below needs a stable reference after this callback
    // returns — `this.db` narrowing does not survive into event callbacks.
    const database = this.db;
    const showCreatedToast = options.successToast !== false;

    // The function is async and callers await it to ORDER effects (the
    // restore path's "Snapshot restored!" must not be clobbered by this
    // write's own toast landing a microtask later) — so the promise must
    // settle when the WRITE settles, not when the handlers are attached.
    // Resolves on error too: a failed safety write must not wedge the
    // caller's flow (the restore/close already has the user's consent).
    await new Promise<void>((resolve) => {
      const request = store.add(snapshot);

      request.onsuccess = () => {
        // The new row flashes once when the list next renders — this is
        // that row's id (the store's auto-increment key).
        this.pendingFlashKey = `v:${request.result as number}`;
        if (showCreatedToast) {
          showToast('Snapshot created!', 'success');
        }

        // A filter that would hide the row the user JUST created is a
        // trap — the flash would land on a row the list refuses to show.
        // Clearing it is the least-surprise move: the new snapshot is the
        // thing the user asked for, the filter was yesterday's context.
        // (The text check reuses the row's own searchable text.)
        const term = this.currentSearchTerm().trim().toLowerCase();
        if (term !== '' && !snapshotSearchText(snapshot).includes(term)) {
          const input = document.getElementById('searchSnapshots') as HTMLInputElement | null;
          if (input) {
            input.value = '';
          }
        }
        // A capture is a version of the ACTIVE note — the note view is
        // exactly where it lands, and any other view that would hide it
        // (the trash) gives way: the new snapshot is the thing the user
        // asked for, the view was yesterday's context.
        if (this.segment === 'trash') {
          this.segment = 'note';
          this.renderSegment();
        }

        // A store that only ever grows is a slow leak: retire the oldest
        // snapshots beyond the cap so safety copies stay bounded.
        pruneSnapshots(database, this.storeName)
          .then((pruned) => {
            if (pruned > 0) {
              void this.loadSnapshots(this.currentSearchTerm());
            }
          })
          .catch((error) => {
            console.warn(
              '[snapshots] prune failed — the cap will retry on the next snapshot',
              error,
            );
          });

        void this.loadSnapshots(this.currentSearchTerm());
        resolve();
      };

      request.onerror = (event) => {
        console.error('Error creating snapshot', event);
        showToast('Error creating snapshot');
        resolve();
      };
    });
  }

  /** The search field's live value — what any re-render must honor. A
   *  capture or delete that refreshed the list while a filter was active
   *  used to re-render unfiltered, leaving rows that defy the query still
   *  sitting under it. */
  private currentSearchTerm(): string {
    return (document.getElementById('searchSnapshots') as HTMLInputElement | null)?.value ?? '';
  }

  /** Every snapshot, newest first (the read order the UI wants). Waits for
   *  the database open — a menu opened in the first moments of boot must
   *  not read a null database and declare an existing store empty. */
  private async readAllSnapshots(): Promise<Snapshot[]> {
    await this.ready().catch(() => undefined);
    return new Promise((resolve, reject) => {
      if (!this.db) {
        resolve([]);
        return;
      }
      const request = this.db
        .transaction([this.storeName], 'readonly')
        .objectStore(this.storeName)
        .getAll();
      request.onsuccess = () => {
        const rows = (request.result as Snapshot[]).slice();
        // getAll returns key order (insertion); the UI wants time order —
        // and on a timestamp tie (two captures in one millisecond, legacy
        // stores), the HIGHER id is the later write and leads.
        rows.sort((a, b) => b.timestamp - a.timestamp || (b.id ?? 0) - (a.id ?? 0));
        resolve(rows);
      };
      request.onerror = () => reject(request.error);
    });
  }

  // Load all snapshots into the cache, filtered by the search term. One
  // store read per load; keystrokes re-filter the cached rows.
  async loadSnapshots(searchTerm: string = ''): Promise<void> {
    const snapshots = await this.readAllSnapshots();
    this.cache = snapshots.map((snapshot) => ({
      snapshot,
      searchText: snapshotSearchText(snapshot),
    }));
    // The read is async; the sheet may already paint exactly what it
    // answers (openSheet's synchronous render, a refresh landing after
    // its own flash). Rows the rebuild would paint byte-identical must
    // not be rebuilt: a rebuild under the reader's cursor replaces the
    // very node an in-flight click is landing on. Render on movement
    // only — the fingerprint (graves + versions) is what the rows are.
    if (this.rowsFingerprint() !== this.renderedFingerprint) {
      this.renderRows(searchTerm);
    }
  }

  /** The badge AND the predecessor it was measured against, of every row
   *  that has one — computed against the UNFILTERED timeline, so a search
   *  that hides the previous snapshot of a note still reports the honest
   *  delta against the true previous version, not whichever neighbor
   *  survived the filter. Keyed by the row's store id. Rows group by their
   *  NOTE (the version chain lives inside a note) — cache order is already
   *  newest-first, so the first earlier row with the same noteId is the
   *  previous version. The predecessor is what the detail card's diff
   *  needs (one walk, two answers, the same pairing rule both read). */
  private computeChangeContext(): Map<number, { badge: SnapshotChangeBadge; previous: Snapshot }> {
    const context = new Map<number, { badge: SnapshotChangeBadge; previous: Snapshot }>();
    const rows = this.cache.map((row) => row.snapshot);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row.noteId || row.id === undefined) {
        continue;
      }
      const previous = rows.slice(i + 1).find((candidate) => candidate.noteId === row.noteId);
      if (!previous) {
        continue; // the note's first snapshot — the baseline, no badge
      }
      const badge = snapshotChangeBadge(row, previous);
      if (badge) {
        context.set(row.id, { badge, previous });
      }
    }
    return context;
  }

  /** Maps a snapshot onto the shared row model. Current is NOT set here —
   *  ONE Current ever is a decision about the whole view (the newest
   *  identical row wears it), which renderRows owns. The note chip is
   *  suppressed in the note view: every row on that rail is the same
   *  note, and a chip repeating it is noise, not information. */
  private versionRowModel(
    snapshot: Snapshot,
    change?: SnapshotChangeBadge,
    showNoteChip = true,
    previous?: Snapshot,
  ): SheetRowModel {
    // Where restore sends this version — the card says the target's
    // name before the click, not a dialog's after it.
    const manager = getTabManager();
    const source = snapshot.noteId
      ? manager?.allTabs.find((tab) => tab.id === snapshot.noteId)
      : undefined;
    const grave = snapshot.noteId
      ? manager?.getTrashed().find((entry) => entry.id === snapshot.noteId)
      : undefined;
    const resurrect = !!snapshot.noteId && !source && !grave;
    const targetName =
      snapshot.noteName ||
      snapshot.title ||
      deriveSnapshotTitle(snapshot.content, snapshot.noteType);
    const hint = resurrect
      ? `Recreates \u201c${targetName}\u201d as its own note \u2014 your current text is saved first.`
      : grave
        ? `Brings \u201c${targetName}\u201d back from the trash and restores this version.`
        : `Restores into \u201c${targetName}\u201d \u2014 your current text is saved first.`;

    const isDrawing = normalizeNoteType(snapshot.noteType) === 'drawing';
    const thumb =
      isDrawing && snapshot.id !== undefined
        ? (this.sceneThumb(`v:${snapshot.id}`, snapshot.content) ?? undefined)
        : undefined;

    return {
      key: `v:${snapshot.id ?? 'x'}`,
      timestamp: snapshot.timestamp,
      title: snapshot.title,
      noteChip: showNoteChip ? snapshot.noteName : undefined,
      preview: snapshot.preview,
      diff: this.rowDiff(snapshot, previous),
      ...(thumb ? { thumb, rowThumb: thumb } : {}),
      detailText: snapshotReadableText(snapshot.content, snapshot.noteType),
      detailMeta: [
        formatSnapshotTimestamp(snapshot.timestamp),
        snapshotTypeBadgeLabel(snapshot.noteType ?? 'standard'),
      ],
      hint,
      delta: change ? { delta: change.delta, unit: change.unit } : undefined,
      actions: [
        { kind: 'restore', label: 'Restore' },
        { kind: 'copy', label: 'Copy content', title: 'Copy content' },
        { kind: 'compare', label: 'Compare', title: 'Compare this version with another' },
      ],
    };
  }

  /** Renders the current view through the sheet kit: the active note's
   *  chain (note), the All-notes DIRECTORY and its focused chain (all),
   *  or the graves (trash). Day runs anchor the rail in every view; only
   *  the ROW SET changes.
   *
   *  `resetOpen` is the fresh-open contract: a new visit starts
   *  collapsed (the DOM keeps the last visit's expansion, and a
   *  carried-open row would make the reader's first click a
   *  toggle-to-CLOSE); every in-session re-render — a persist, a
   *  capture, the open's own async store read — carries the open row
   *  across instead, so a background refresh rebuilds the list around
   *  the reader. */
  private renderRows(searchTerm: string = '', opts: { resetOpen?: boolean } = {}): void {
    const list = document.getElementById('snapshotsList');
    const empty = document.getElementById('noSnapshots');
    if (!list || !empty) {
      return;
    }

    const term = searchTerm.trim().toLowerCase();
    const filtering = term !== '';
    const now = Date.now();
    const manager = getTabManager();
    const activeTab = manager?.getActive();
    const graves = (manager?.getTrashed() ?? []).filter(isRestorableGrave);

    // The 'Current' chip answers one question — is this row the note I
    // have open, byte for byte? Read once per render; typing can't race
    // it (the sheet covers the editor).
    const active = getActiveNoteContent();
    const changes = this.computeChangeContext();

    // The All-notes view's two faces: the DIRECTORY (one group row per
    // note — issue #182's answer to "one chronology of everything" being
    // the confusing way to browse versions nobody came here to mix), and
    // the FOCUSED chain a group opens into (a note's versions alone,
    // the exact same shape as the This-note view, with a way back).
    const allFocused = this.segment === 'all' && this.noteFocusId !== null;

    // The version set is SCOPED by the view: the active note's chain by
    // identity (legacy rows without a noteId belong to no note and ride
    // only in All notes), the focused note's chain under the directory,
    // or every note's. The query then filters inside the scope — the
    // field searches what the view shows, nothing else.
    const scoped = this.cache.filter(({ snapshot }) =>
      this.segment === 'note'
        ? snapshot.noteId !== undefined && snapshot.noteId === activeTab?.id
        : allFocused
          ? (snapshot.noteId ?? '') === this.noteFocusId
          : true,
    );
    const filtered = scoped.filter((row) => !filtering || row.searchText.includes(term));
    // The note chip repeats the row's own subject in the two focused
    // chains; it earns its line only where versions of MANY notes ride
    // together (the legacy flat browse is gone, so: nowhere, until a new
    // view mixes notes again — the chip stays for that day).
    const showNoteChip = false;
    const versionModels: SheetRowModel[] =
      this.segment === 'all' && !allFocused
        ? this.directoryModels(term)
        : filtered.map(({ snapshot }) => {
            const change = changes.get(snapshot.id ?? -1);
            return this.versionRowModel(snapshot, change?.badge, showNoteChip, change?.previous);
          });

    // ONE Current, ever. Several snapshots can hold the note's exact
    // bytes — a restore chain (restore → safety copy → capture) sees to
    // it — but a chip on each of them answers "which version am I in?"
    // twice, which is no answer. The newest identical row wears the
    // chip; its older twins stay plain history. Rows are newest-first,
    // so the first match IS the newest.
    if (this.segment !== 'all' || allFocused) {
      const currentSnapshot = filtered.find(({ snapshot }) =>
        isCurrentSnapshotState(snapshot, active),
      )?.snapshot;
      if (currentSnapshot?.id !== undefined) {
        const winner = versionModels.find((model) => model.key === `v:${currentSnapshot.id}`);
        if (winner) {
          winner.current = true;
        }
      }
    }

    // The trash view's rows — searched within themselves, like any view.
    // A drawing grave in the gallery wears the DRAWING as its page (the
    // scene projected whole; the memo makes the per-keystroke re-renders
    // free) — the timeline face stays text, the picture is the gallery's
    // alone.
    const cardGallery = this.segment === 'trash' && this.trashView === 'cards';
    const trashModels = graves
      .filter((grave) => !filtering || trashRowSearchText(grave).includes(term))
      .map((grave) => {
        const model = trashRowModel(grave, now);
        if (normalizeNoteType(grave.noteType) === 'drawing') {
          const thumb = this.sceneThumb(`t:${grave.id}`, grave.content);
          if (thumb) {
            model.thumb = thumb;
          }
        }
        return model;
      });

    let rows: SheetRowModel[] = this.segment === 'trash' ? trashModels : versionModels;

    // A re-render must not snap shut the row the user is reading: the
    // sheet re-renders when a save lands underneath it (wireTabsListener
    // — a sync merge, the delete toast's Undo, an in-flight debounce
    // from the typing that OPENED the sheet), and a rebuilt list used
    // to come back fully collapsed, mid-read. Carry the open row's key
    // across the rebuild; a key that no longer exists renders closed.
    const openRow = opts.resetOpen
      ? null
      : (list.querySelector<HTMLElement>('.snap-item.is-open') as HTMLElement | null);
    let openKey = openRow?.dataset.rowKey ?? null;

    // COMPARE. While a base is picked, the reader's row clicks pick the
    // B side (handleRowClickWhileComparing sets compareTargetId); the
    // picked row's card becomes the compare card, opened. The
    // note-as-it-is-now pick renders as a synthetic head row instead —
    // the current note is not a row any chain holds.
    if (this.compareBase && this.compareTargetId !== null) {
      const key = `v:${this.compareTargetId}`;
      const target = versionModels.find((model) => model.key === key);
      const payload = this.comparePayloadAgainstBase(this.compareTargetId);
      if (target && payload) {
        target.compare = payload;
        target.actions = [
          // 'this' is the row the card rides on (the second pick), 'the
          // other' the base — the payloads follow the READER's frame,
          // not the pick order.
          { kind: 'restore', label: 'Restore this', payload: String(this.compareTargetId) },
          { kind: 'restore', label: 'Restore the other', payload: String(this.compareBase.id) },
          {
            kind: 'copy',
            label: 'Copy this version',
            title: 'Copy the picked version',
            payload: String(this.compareTargetId),
          },
          {
            kind: 'copy',
            label: 'Copy the other version',
            title: 'Copy the version picked first',
            payload: String(this.compareBase.id),
          },
          { kind: 'compare-cancel', label: 'Done comparing' },
        ];
        openKey = key;
      }
    }
    if (this.compareBase && this.compareWithCurrent) {
      const payload = this.comparePayloadAgainstCurrent();
      if (payload) {
        rows = [
          {
            key: 'compare-now',
            timestamp: Date.now(),
            title: 'The note as it is now',
            compare: payload,
            actions: [
              {
                kind: 'restore',
                label: `Restore ${payload.a.label}`,
                payload: String(this.compareBase.id),
              },
              {
                kind: 'copy',
                label: 'Copy the stored version',
                title: 'Copy the picked version',
                payload: String(this.compareBase.id),
              },
              { kind: 'copy', label: 'Copy the current text', title: 'Copy the current text' },
              { kind: 'compare-cancel', label: 'Done comparing' },
            ],
          },
          ...rows,
        ];
        openKey = 'compare-now';
      }
    }

    // The truer face materializes for the OPEN row only (markdown
    // rendered, rich text projected) — the per-render cost of building
    // faces for every row is the blowup the rework refuses. Memoized by
    // content, so the background persist that rebuilds the same open
    // row pays it once.
    if (!this.compareBase) {
      const openModel = rows.find((model) => model.key === openKey);
      if (openModel && openModel.key.startsWith('v:')) {
        const snapshot = this.cache.find(
          ({ snapshot }) => `v:${snapshot.id}` === openModel.key,
        )?.snapshot;
        if (snapshot) {
          const face = this.detailFaceOf(snapshot);
          if (face) {
            openModel.detailFace = face;
          }
        }
      }
    }

    renderSheetTimeline(list, rows, {
      term: filtering ? term : '',
      flashKey: this.pendingFlashKey,
      openKey: cardGallery ? null : openKey,
      layout: cardGallery ? 'cards' : 'timeline',
    });
    this.pendingFlashKey = null;
    // What the rows now derive from — the persist listener compares
    // against this to skip rebuilds that would paint the same list.
    this.renderedFingerprint = this.rowsFingerprint();

    // Inline display stays OFF the list (a '' reset, not 'block'): the
    // card gallery is a CSS grid on .is-card-grid, and an inline block
    // would out-cascade it.
    const hasRows = rows.length > 0;
    list.style.display = hasRows ? '' : 'none';
    list.classList.toggle('is-card-grid', cardGallery);
    empty.style.display = hasRows ? 'none' : 'flex';

    this.renderSheetChrome({
      term: searchTerm.trim(),
      filtering,
      rowHits: rows.length,
      graveCount: graves.length,
      graveDaysFloor: graves.length
        ? Math.min(...graves.map((grave) => trashDaysLeft(grave.deletedAt, now)))
        : null,
      noteVersions: this.segment === 'note' ? scoped.length : 0,
      totalVersions: this.cache.length,
      activeNoteName: activeTab?.name ?? null,
    });
  }

  /**
   * The All-notes DIRECTORY: one row per note — the note's name (or its
   * newest version's derived title), how many versions it holds, when
   * the newest landed, and the newest version's face (a drawing's scene
   * rides the row the way it rides a trash card). The query matches a
   * group when ANY of its versions matches (or its name does) — the
   * question "which note had these words?" is the question the
   * directory exists to answer. `Open history` focuses the chain.
   */
  private directoryModels(term: string): SheetRowModel[] {
    const groups = new Map<
      string,
      { rows: { snapshot: Snapshot; searchText: string }[]; name?: string }
    >();
    for (const entry of this.cache) {
      const key = entry.snapshot.noteId ?? '';
      let group = groups.get(key);
      if (!group) {
        group = { rows: [], name: entry.snapshot.noteName };
        groups.set(key, group);
      }
      group.rows.push(entry);
    }
    const models: SheetRowModel[] = [];
    for (const [key, group] of groups) {
      // The cache is newest-first, so the group's first row is its
      // newest version — the face the directory shows.
      const latest = group.rows[0].snapshot;
      const name =
        group.name?.trim() || latest.title || deriveSnapshotTitle(latest.content, latest.noteType);
      const matches =
        term === '' ||
        name.toLowerCase().includes(term) ||
        group.rows.some((row) => row.searchText.includes(term));
      if (!matches) {
        continue;
      }
      const isDrawing = normalizeNoteType(latest.noteType) === 'drawing';
      const thumb =
        isDrawing && latest.id !== undefined
          ? (this.sceneThumb(`v:${latest.id}`, latest.content) ?? undefined)
          : undefined;
      models.push({
        key: `n:${key}`,
        timestamp: latest.timestamp,
        title: name,
        preview: `${group.rows.length} ${group.rows.length === 1 ? 'version' : 'versions'} \u00b7 latest ${formatSnapshotTimestamp(latest.timestamp)}`,
        ...(thumb ? { thumb, rowThumb: thumb } : {}),
        detailText: snapshotReadableText(latest.content, latest.noteType),
        detailMeta: [
          snapshotTypeBadgeLabel(latest.noteType ?? 'standard'),
          `${group.rows.length} ${group.rows.length === 1 ? 'version' : 'versions'} of this note`,
        ],
        hint: `Opens \u201c${name}\u201d\u2019s version chain \u2014 restore, compare, all of it.`,
        actions: [{ kind: 'view', label: 'Open history', payload: key }],
      });
    }
    models.sort((a, b) => b.timestamp - a.timestamp);
    return models;
  }

  /** The focused note's name — the crumb and the subtitle speak it. */
  private focusedNoteName(): string | null {
    if (this.noteFocusId === null) {
      return null;
    }
    const manager = getTabManager();
    if (this.noteFocusId !== '') {
      const live = manager?.allTabs.find((tab) => tab.id === this.noteFocusId);
      if (live?.name) {
        return live.name;
      }
    }
    const row = this.cache.find(({ snapshot }) => (snapshot.noteId ?? '') === this.noteFocusId);
    return row?.snapshot.noteName ?? row?.snapshot.title ?? null;
  }

  /** COMPARE — the payload for the stored A → stored B pair. */
  private comparePayloadAgainstBase(targetId: number): SheetRowCompare | null {
    if (!this.compareBase) {
      return null;
    }
    const a = this.cache.find(({ snapshot }) => snapshot.id === this.compareBase?.id)?.snapshot;
    const b = this.cache.find(({ snapshot }) => snapshot.id === targetId)?.snapshot;
    if (!a || !b) {
      return null;
    }
    return this.buildComparePayload(
      {
        title: a.title,
        timestamp: a.timestamp,
        content: a.content,
        noteType: a.noteType,
        thumbKey: `v:${a.id}`,
      },
      {
        title: b.title,
        timestamp: b.timestamp,
        content: b.content,
        noteType: b.noteType,
        thumbKey: `v:${b.id}`,
      },
    );
  }

  /** COMPARE — the payload for the stored A → the note as it is now. */
  private comparePayloadAgainstCurrent(): SheetRowCompare | null {
    if (!this.compareBase) {
      return null;
    }
    const a = this.cache.find(({ snapshot }) => snapshot.id === this.compareBase?.id)?.snapshot;
    const current = getActiveNoteContent();
    if (!a || !current) {
      return null;
    }
    return this.buildComparePayload(
      {
        title: a.title,
        timestamp: a.timestamp,
        content: a.content,
        noteType: a.noteType,
        thumbKey: `v:${a.id}`,
      },
      {
        title: 'The note as it is now',
        timestamp: Date.now(),
        content: current.content,
        noteType: current.noteType,
        thumbKey: 'current',
      },
    );
  }

  /** One side of a compare card, from a stored-or-synthetic subject. */
  private compareSideOf(subject: CompareSubject): SheetCompareSide {
    const isDrawing = normalizeNoteType(subject.noteType) === 'drawing';
    return {
      label: subject.title,
      kindLabel: `${snapshotTypeBadgeLabel(subject.noteType ?? 'standard')} \u00b7 ${formatSnapshotTimestamp(subject.timestamp)}`,
      text: snapshotReadableText(subject.content, subject.noteType),
      thumb: isDrawing
        ? (this.sceneThumb(`c:${subject.thumbKey}`, subject.content) ?? undefined)
        : undefined,
    };
  }

  /** The A→B compare card's payload: both sides, the line diff of their
   *  readable texts, and the commit-log delta (words/tasks/shapes). */
  private buildComparePayload(a: CompareSubject, b: CompareSubject): SheetRowCompare {
    const sideA = this.compareSideOf(a);
    const sideB = this.compareSideOf(b);
    const diff = sideA.text === '' && sideB.text === '' ? null : sheetDiff(sideA.text, sideB.text);
    const badge = snapshotChangeBadge(
      { content: b.content, noteType: b.noteType },
      { content: a.content, noteType: a.noteType },
    );
    return {
      a: sideA,
      b: sideB,
      diff,
      delta: badge ? { delta: badge.delta, unit: badge.unit } : undefined,
    };
  }

  /**
   * The truer face a version's detail card may wear — markdown rendered
   * by the owned renderer (the same HTML the editor shows), rich text
   * re-projected through the storage subset with math shells painted
   * (the same HTML the surface would). Text kinds read as text already;
   * drawings wear their thumb. Undefined = keep the readable text.
   */
  private detailFaceOf(
    snapshot: Snapshot,
  ): { kind: 'markdown' | 'html'; markup: string } | undefined {
    const type = normalizeNoteType(snapshot.noteType);
    if (type === 'markdown') {
      // The owned renderer rides its lazy chunk (editor/markdown/
      // render-lazy.ts). Loaded, the face is the rendered memo it always
      // was; still loading, the row keeps its readable TEXT (the note's
      // source — the same face every text kind shows) while the chunk
      // lands, and one re-render upgrades every waiting row. The memo
      // never records a degraded face.
      const rendered = renderMarkdownToHtmlIfLoaded(snapshot.content);
      if (rendered === null) {
        this.upgradeMarkdownFacesWhenReady();
        return undefined;
      }
      const memo = this.rememberFace('markdown', snapshot.content, () => rendered);
      return { kind: 'markdown', markup: memo };
    }
    if (isHtmlContent(type ?? DEFAULT_NOTE_TYPE)) {
      const memo = this.rememberFace('html', snapshot.content, (content) => {
        const canonical = sanitizeNoteHtml(content);
        const tpl = document.createElement('template');
        tpl.innerHTML = canonical;
        tpl.content.querySelectorAll('audio[src^="padify-att:"]').forEach((audio) => {
          audio.setAttribute('preload', 'none');
        });
        const host = document.createElement('div');
        host.append(tpl.content);
        renderMathIn(host);
        return host.innerHTML;
      });
      return { kind: 'html', markup: memo };
    }
    return undefined;
  }

  /** One memoized face build — the rework's cost ceiling stays at one
   *  render per open row per content change, nothing per keystroke. */
  private rememberFace(
    kind: 'markdown' | 'html',
    content: string,
    build: (content: string) => string,
  ): string {
    const key = `${kind}:${content}`;
    const memo = this.faceMemo.get(key);
    if (memo) {
      return memo.markup;
    }
    const markup = build(content);
    this.faceMemo.set(key, { content, markup });
    while (this.faceMemo.size > SnapshotsManager.FACE_MEMO_CAP) {
      const oldest = this.faceMemo.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.faceMemo.delete(oldest);
    }
    return markup;
  }

  /**
   * The one-shot markdown face upgrade: the renderer's chunk is landing
   * (a row asked for a rendered face it couldn't have yet); when it
   * arrives, one re-render gives every waiting row its rendered face.
   * Safe to call from any render pass — the memoized promise means the
   * re-render is requested exactly once per load, and a load that never
   * lands leaves the readable text standing.
   */
  private markdownFaceUpgrade: Promise<void> | null = null;
  private upgradeMarkdownFacesWhenReady(): void {
    this.markdownFaceUpgrade ??= ensureMarkdownRenderer()
      .then(() => {
        this.renderRows(this.currentSearchTerm());
      })
      .catch(() => {
        /* the chunk never landed — the text faces keep standing */
      });
  }

  /**
   * The sheet's chrome follows its rows — subtitle, field, toolbar, the
   * empty/miss faces, the hit counter, the footer's count and destructive.
   * One render's facts painted in one pass, so renderRows stays about
   * ROWS and this stays about everything else the sheet shows.
   */
  private renderSheetChrome(facts: SheetChromeFacts): void {
    const trashFace = this.segment === 'trash';
    const noteFace = this.segment === 'note';
    const allFocused = this.segment === 'all' && this.noteFocusId !== null;

    // The header's one line follows the view (and, in the note view, the
    // note itself — a restore that switches notes re-names the sheet).
    // The focused chain under All notes speaks the focused note's name
    // — the same promise the This-note view makes, for another note.
    const subtitle = document.getElementById('snapshotsSubtitle');
    if (subtitle) {
      subtitle.textContent = allFocused
        ? historySubtitle('note', this.focusedNoteName() ?? undefined)
        : historySubtitle(this.segment, facts.activeNoteName ?? undefined);
    }

    // The All-notes directory's second face carries its way back — the
    // crumb names the focused chain and returns to the directory.
    const crumb = document.getElementById('snapFocusCrumb');
    if (crumb) {
      crumb.toggleAttribute('hidden', !allFocused);
      if (allFocused) {
        const name = document.getElementById('snapFocusName');
        if (name) {
          name.textContent = this.focusedNoteName() ?? 'this note';
        }
      }
    }

    // The compare bar — the pick-flow's standing chrome. While a base
    // is picked, the bar names it and offers the two ways to finish:
    // pick another version (a row click), or compare against the note
    // as it is now (only when the base belongs to the note on stage —
    // comparing some OTHER note's version against this note's present
    // answers a question nobody asked).
    const compareBar = document.getElementById('snapCompareBar');
    const comparing = this.compareBase !== null;
    if (compareBar) {
      compareBar.toggleAttribute('hidden', !comparing);
    }
    if (comparing) {
      const base = this.cache.find(
        ({ snapshot }) => snapshot.id === this.compareBase?.id,
      )?.snapshot;
      const text = document.getElementById('snapCompareText');
      if (text) {
        text.textContent = `Comparing from “${base?.title ?? 'the version'}” — pick another version.`;
      }
      const activeId = getTabManager()?.getActive()?.id;
      const sameNote = base?.noteId !== undefined && base.noteId === activeId;
      document
        .getElementById('snapCompareCurrent')
        ?.toggleAttribute('hidden', !sameNote || this.compareWithCurrent);
    }

    // The field's promise follows the view it filters — "Filter
    // history" overstated the note view's scope and understated the
    // trash's (the query never crosses views on its own).
    const searchField = document.getElementById('searchSnapshots') as HTMLInputElement | null;
    if (searchField) {
      const placeholder =
        this.segment === 'trash'
          ? 'Filter the trash...'
          : this.segment === 'all'
            ? allFocused
              ? 'Filter this note...'
              : 'Find a note...'
            : 'Filter this note...';
      searchField.placeholder = placeholder;
      searchField.setAttribute('aria-label', placeholder);
    }

    // The toolbar's one action sits out the Trash view: there is no
    // note on stage to snapshot INTO it (the view browses graves), and
    // the row it would answer — the active note's — is not what the
    // eye is here for. The tab's own actions are Restore and Delete
    // forever, on the rows.
    const takeBtn = document.getElementById('createSnapshotBtn') as HTMLButtonElement | null;
    if (takeBtn) {
      takeBtn.hidden = trashFace;
    }

    // The empty state has faces, per view: the view's own emptiness (the
    // copy explains what would land here), or a query that matched
    // nothing IN it (the miss carries two ways out — drop the query, or
    // carry it into the other scope). They share the icon; the copy
    // must not lie.
    const scopeHasContent = trashFace
      ? facts.graveCount > 0
      : noteFace
        ? facts.noteVersions > 0
        : facts.totalVersions > 0;
    const hasRows = facts.rowHits > 0;
    // The miss face belongs to a QUERY that hid rows the view holds. An
    // empty view with a query is that view's empty face — there is
    // nothing for the query to have hidden, and offering to "clear the
    // filter" would claim otherwise.
    const showMiss = facts.filtering && scopeHasContent && !hasRows;
    if (showMiss) {
      const miss = document.getElementById('noSnapshotsMiss');
      if (miss) {
        // Name the query (in the case it was typed, not the case the
        // matcher lowercased to) — the miss is about THESE words, and
        // a bare "Nothing matches." reads as a system failure instead
        // of an answer.
        miss.textContent = `Nothing matches \u201c${facts.term}\u201d.`;
      }
    }
    document.getElementById('noSnapshotsEmpty')?.toggleAttribute('hidden', showMiss);
    document.getElementById('noSnapshotsHint')?.toggleAttribute('hidden', showMiss || trashFace);
    document.getElementById('noTrashHint')?.toggleAttribute('hidden', showMiss || !trashFace);
    document.getElementById('noSnapshotsMiss')?.toggleAttribute('hidden', !showMiss);
    document.getElementById('noSnapshotsEmptyActions')?.toggleAttribute('hidden', !showMiss);
    document.getElementById('clearSearchFromEmpty')?.toggleAttribute('hidden', !showMiss);
    // The miss's second way out: carry the query into the other scope.
    // From the note view the wider version scope is All notes; from All
    // notes the other dimension entirely — the trash.
    const widen = document.getElementById('widenSearchFromEmpty');
    if (widen) {
      widen.textContent = this.segment === 'all' ? 'Search the trash' : 'Search all notes';
      widen.toggleAttribute('hidden', !showMiss);
    }
    if (!showMiss) {
      const title = document.getElementById('noSnapshotsEmpty');
      if (title) {
        title.textContent = trashFace
          ? 'Nothing in the trash.'
          : noteFace
            ? 'No versions of this note yet.'
            : 'Nothing here yet.';
      }
      // The hint points at what would land here — the note view's CTA
      // is the note's own; All notes also names where the deleted
      // notes went (the wayfinding a first-time browser needs).
      const hint = document.getElementById('noSnapshotsHint');
      if (hint) {
        hint.innerHTML = noteFace
          ? 'Take one with the button above, or <span class="snap-kbd-inline"><kbd data-mod-key>Ctrl</kbd> + <kbd data-alt-key>Alt</kbd> + <kbd>S</kbd></span>.'
          : 'Take one with the button above, or <span class="snap-kbd-inline"><kbd data-mod-key>Ctrl</kbd> + <kbd data-alt-key>Alt</kbd> + <kbd>S</kbd></span>. Deleted notes wait in the trash.';
        hydrateModifierKeyElements(hint);
      }
    }

    // The search field's trailing chrome tracks the query: the live result
    // count sits beside the text it describes (the footer is a glance
    // away, the count is not), and the clear button appears only when
    // there is something to clear.
    const searchMeta = document.getElementById('snapshotSearchMeta');
    if (searchMeta) {
      searchMeta.textContent = facts.filtering
        ? `${facts.rowHits} ${facts.rowHits === 1 ? 'hit' : 'hits'}`
        : '';
      searchMeta.toggleAttribute('hidden', !facts.filtering);
    }
    const clearBtn = document.getElementById('clearSnapshotSearch');
    clearBtn?.toggleAttribute('hidden', !facts.filtering);
    // The "/" hint retires while a query runs — the × and the count own
    // the field's trailing edge then.
    document.querySelector('.snap-search')?.classList.toggle('has-query', facts.filtering);

    // The footer's count line tells the VIEW's truth (its own number
    // first, the store's beside it); the filtered story lives in the
    // field's own hit counter — one truth per place, never two numbers
    // disagreeing.
    const countElement = document.getElementById('snapshotsCount');
    if (countElement) {
      countElement.textContent = historyFooterText({
        segment: this.segment,
        noteVersions: facts.noteVersions,
        totalVersions: facts.totalVersions,
        trashCount: facts.graveCount,
        nextTrashDays: facts.graveDaysFloor,
        cap: MAX_SNAPSHOTS,
        floor: PER_NOTE_FLOOR_SNAPSHOTS,
      });
    }

    // The footer's ONE destructive: its label, armed question, and
    // availability follow the view it stands in. The label write is
    // skipped while an arm is live — the confirm owns the button's text
    // until it disarms (and disarm restores the label it captured).
    const scopeBtn = document.getElementById('historyScopeDeleteBtn') as HTMLButtonElement | null;
    if (scopeBtn) {
      const labels = historyScopeDeleteLabels(this.segment, facts.noteVersions);
      if (!scopeBtn.classList.contains('is-armed')) {
        const label = scopeBtn.querySelector('.snap-delete-all-label');
        if (label) {
          label.textContent = labels.quiet;
        }
      }
      // The trash view HIDES its destructive when there is nothing to
      // empty (a disabled “Empty trash” over an empty view is noise);
      // the version views keep theirs visible but disabled — the
      // affordance's existence is information even when gray.
      scopeBtn.toggleAttribute('hidden', trashFace && facts.graveCount === 0);
      scopeBtn.disabled =
        (noteFace && facts.noteVersions === 0) ||
        (this.segment === 'all' && facts.totalVersions === 0);
    }

    this.renderSegment(facts.graveCount);
    this.renderViewToggle();
  }

  // Restore a snapshot — into THE NOTE IT CAME FROM.
  //
  // A snapshot records its source note; restore honors that identity:
  //   • the note is open → bring it on stage and restore THERE;
  //   • the note is in the TRASH → un-delete it first (same id, end of
  //     the strip — share links survive) and restore THERE, never a
  //     duplicate beside its own grave;
  //   • the note is gone → resurrect it as its own note (its recorded
  //     name, the snapshot's type and content);
  //   • a legacy row with no noteId → the active note, the only target
  //     it can name.
  // A restore must never overwrite an unrelated note just because it
  // happened to be the one on screen — that was the old behavior, and
  // it ate notes.
  //
  // There is NO confirmation dialog: the safety copy taken right before
  // the apply preserves whatever the target held, so the destructive
  // part is undoable by construction and the ask would be theater. The
  // detail card already named the target before the click.
  restoreSnapshot(snapshotId: number | undefined): void {
    if (snapshotId === undefined || !this.db) {
      return;
    }

    const transaction = this.db.transaction([this.storeName], 'readonly');
    const store = transaction.objectStore(this.storeName);
    const request = store.get(snapshotId);

    request.onsuccess = async (event) => {
      const snapshot = (event.target as IDBRequest).result as Snapshot | undefined;
      const manager = getTabManager();
      if (!snapshot || !manager) {
        return;
      }
      const snapshotState = {
        content: snapshot.content,
        noteType: snapshot.noteType as NoteType | undefined,
      };

      // 1. Resolve the target: the note it came from — live, trashed,
      //    or gone.
      const legacy = !snapshot.noteId;
      const source = snapshot.noteId
        ? manager.allTabs.find((tab) => tab.id === snapshot.noteId)
        : undefined;
      const grave = snapshot.noteId
        ? manager.getTrashed().find((entry) => entry.id === snapshot.noteId)
        : undefined;
      const resurrect = !legacy && !source && !grave;

      // A trashed source comes back FIRST, under its own id — the
      // restore then lands on it, so no duplicate is ever born beside
      // the grave it just emptied.
      let cameFromTrash = false;
      if (grave && !source) {
        if (!manager.restoreNote(grave.id)) {
          showToast('Cannot restore — the note is no longer in the trash.');
          return;
        }
        cameFromTrash = true;
      }

      // 2. Bring the target on stage — both restore seams (the safety
      //    copy and applySnapshotToActive) speak "active note". A
      //    resurrected note is born empty: nothing to lose.
      if (!legacy) {
        const live = manager.allTabs.find((tab) => tab.id === snapshot.noteId);
        if (live && live.id !== manager.getActive()?.id) {
          manager.switchTo(live.id, false);
        }
      }
      if (resurrect) {
        const revived = manager.addBackgroundNote(
          snapshot.noteName ?? '',
          snapshot.noteType ?? DEFAULT_NOTE_TYPE,
          '',
        );
        if (!revived) {
          showToast('Cannot restore — the note could not be recreated.');
          return;
        }
        manager.switchTo(revived.id, false);
      }

      // 3. Safety copy of what the target holds RIGHT NOW (post-switch
      //    truth), attributed to the target note: this copy IS the undo
      //    path that makes the restore safe without a confirm dialog.
      //    Declines (empty / identical) are silent — an identical
      //    existing snapshot already satisfies the promise.
      const preRestore = getActiveNoteContent();
      if (
        preRestore &&
        snapshotHasContent(preRestore.content, preRestore.noteType) &&
        !isSameSnapshotState(preRestore, snapshotState)
      ) {
        const targetTab = manager.getActive();
        try {
          await this.createSnapshotFromCapture(
            preRestore.content,
            preRestore.noteType,
            targetTab?.id,
            `Before restoring "${snapshot.title}"`,
            // Silent: the restore toast below is the user-facing
            // message for this action — the safety copy is a background
            // detail and must not replace it.
            { emptyToast: false, duplicateToast: false, successToast: false },
            targetTab?.colorTheme,
            targetTab?.name ?? undefined,
          );
        } catch {
          /* the restore still proceeds — the safety copy is best-effort */
        }
      }

      // 4. The one restore path: it moves the note's type with the
      //    content and re-announces the active note so the chrome
      //    (toolbar, editor port, tab badge) follows the restored kind.
      //    Old snapshots hold plain text on the html path — the editor
      //    renders it faithfully, newlines and all.
      manager.applySnapshotToActive(
        snapshot.content,
        snapshot.noteType as NoteType | undefined,
        snapshot.colorTheme,
      );
      updateWordCountPill(getEditorText());

      showToast(
        cameFromTrash
          ? 'Snapshot restored — the note is back from the trash.'
          : resurrect
            ? 'Snapshot restored as a new note.'
            : 'Snapshot restored!',
        'success',
      );

      // The sheet STAYS OPEN — the restore is mid-conversation, not the
      // end of one: the next version to compare (or restore) is right
      // there, the row that now matches the note picks up the Current
      // chip as direct feedback, and the pre-restore copy lands on top
      // with its flash. Closing is the user's move.
      this.pendingFlashKey = null;
      void this.loadSnapshots(this.currentSearchTerm());
    };

    request.onerror = (event) => {
      console.error('Error restoring snapshot', event);
      showToast('Error restoring snapshot');
    };
  }

  // Copy a snapshot's content to the clipboard — the READABLE text, the
  // same projection the detail card above the button shows. The raw
  // content is a storage format (html markup for text notes, a JSON
  // envelope for drawings); pasting `<div>` tags or scene braces into
  // another app answers a question nobody asked.
  copySnapshot(snapshotId: number | undefined, buttonElement: Element): void {
    if (snapshotId === undefined || !this.db) return;

    const transaction = this.db.transaction([this.storeName], 'readonly');
    const store = transaction.objectStore(this.storeName);
    const request = store.get(snapshotId);

    request.onsuccess = (event) => {
      const snapshot = (event.target as IDBRequest).result as Snapshot | undefined;
      if (snapshot) {
        const readable = snapshotReadableText(snapshot.content, snapshot.noteType);
        // Use the Clipboard API
        navigator.clipboard
          .writeText(readable)
          .then(() => {
            this.showCopySuccess(buttonElement);
          })
          .catch((err) => {
            console.error('Failed to copy text: ', err);
            // Fallback for older browsers
            const textArea = document.createElement('textarea');
            textArea.value = readable;
            document.body.appendChild(textArea);
            textArea.select();
            document.execCommand('copy');
            document.body.removeChild(textArea);

            this.showCopySuccess(buttonElement);
          });
      }
    };

    request.onerror = (event) => {
      console.error('Error copying snapshot', event);
      showToast('Error copying snapshot');
    };
  }

  // Show copy success feedback
  /** The standing copy flash: its reset timer and the resting icon that
   * timer must restore. A second click inside the flash cancels the
   * first reset instead of letting it fire — the old per-click snapshot
   * adopted the checkmark as the "original" icon on a double click and
   * the button stayed a checkmark forever. */
  private copyFlash: { timer: ReturnType<typeof setTimeout>; icon: string } | null = null;

  showCopySuccess(button: Element): void {
    const standing = this.copyFlash;
    if (standing) {
      clearTimeout(standing.timer);
    }
    // Snapshot the resting icon only when the button is at rest — the
    // flash's own checkmark is never a valid "original".
    const icon = standing?.icon ?? button.innerHTML;
    button.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

    const timer = setTimeout(() => {
      button.innerHTML = icon;
      this.copyFlash = null;
    }, 700);
    this.copyFlash = { timer, icon };
  }

  /**
   * Sweeps every snapshot that belongs to the given notes — "delete
   * forever" means forever: a note purged from the trash must not keep
   * answering from the History sheet (restorable through the resurrect
   * path) after its toast said it was gone for good. Best-effort by
   * contract: a snapshots outage must not block the purge.
   */
  async deleteSnapshotsForNotes(noteIds: string[]): Promise<number> {
    if (noteIds.length === 0) {
      return 0;
    }
    await this.ready().catch(() => undefined);
    if (!this.db) {
      return 0;
    }
    return new Promise((resolve, reject) => {
      let deleted = 0;
      const transaction = this.db!.transaction([this.storeName], 'readwrite');
      const index = transaction.objectStore(this.storeName).index('noteId');
      for (const noteId of noteIds) {
        const cursorRequest = index.openCursor(IDBKeyRange.only(noteId));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor) {
            cursor.delete();
            deleted += 1;
            cursor.continue();
          }
        };
        cursorRequest.onerror = () => reject(cursorRequest.error);
      }
      transaction.oncomplete = () => {
        if (deleted > 0) {
          void this.loadSnapshots(this.currentSearchTerm());
        }
        resolve(deleted);
      };
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }

  /** The footer's Empty trash — every visible grave purged by the same
   *  sweeper-row mechanism (see TabManager.emptyTrash), each note's
   *  snapshots swept with it. */
  private emptyTrashFromSheet(): void {
    const manager = getTabManager();
    if (!manager) {
      return;
    }
    const purged = manager.emptyTrash();
    showToast(purged === 1 ? 'Deleted 1 note for good.' : `Deleted ${purged} notes for good.`);
    this.renderRows(this.currentSearchTerm());
  }

  // Delete all snapshots (the versions — the trash is the trash's own)
  deleteAllSnapshots(): void {
    if (!this.db) return;

    const transaction = this.db.transaction([this.storeName], 'readwrite');
    const store = transaction.objectStore(this.storeName);
    const request = store.clear();

    request.onsuccess = () => {
      void this.loadSnapshots(this.currentSearchTerm());
    };

    request.onerror = (event) => {
      console.error('Error deleting all snapshots', event);
      showToast('Error deleting snapshots');
    };
  }
}

/**
 * Wires the History feature: constructs the manager when the snapshots
 * button exists. Called by boot.ts; used to register itself on
 * DOMContentLoaded.
 */
export function initSnapshots(): void {
  // Only initialize if the snapshots button exists
  if (document.getElementById('snapshotsButton')) {
    window.snapshotsManager = new SnapshotsManager();
  }
}
