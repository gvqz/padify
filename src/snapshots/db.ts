/**
 * The snapshots STORE — the IndexedDB layer under SnapshotsManager.
 *
 * Extracted from snapshots.ts so the schema, the reads and the
 * eviction policy are pinnable (and auditable) without the sheet's
 * DOM wiring: openSnapshotsDatabase owns the upgrade path,
 * readSnapshotsForNote the per-note queries, snapshotEvictionPlan the
 * cap-with-floors decision, pruneSnapshots the write-back. The
 * manager composes these; nothing in here imports the manager.
 */

import { noteContentIdentity } from '../editor/note-projections';

export interface Snapshot {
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
  /** Legacy, read-only now: rows written before the render went
   *  timestamp-only still carry one. New rows stopped writing it —
   *  nothing in the codebase ever read it (slop ledger), and the
   *  downgrade audience it guarded (an old build reading new rows)
   *  is the PWA update flow's rollback window, which renders dates
   *  from its own formatter anyway. */
  formattedDate?: string;
}

/** The shape compared for duplicate detection. */
export interface SnapshotState {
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
export function snapshotContentIdentity(content: string, noteType?: string): string {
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

/**
 * The store's BYTE budget (issue #182's other half). The count cap alone
 * let a store of two-megabyte notes grow toward 200 x 2 MB — the count
 * held, the bytes did not. The budget is the backstop the floor yields
 * to, exactly like the count cap: oldest-first, floor-deferred. 48 MiB
 * keeps a heavy-but-honest history (a couple dozen voice-note-bearing
 * snapshots) while capping the pathological case eightfold.
 */
export const MAX_SNAPSHOT_BYTES = 48 * 1024 * 1024;

/**
 * A string's UTF-8 byte size, allocation-free — the plan walks every
 * row's content on every add, and TextEncoder would copy megabytes per
 * pass. Surrogate pairs count 4 (2 per half), which matches UTF-8's
 * 4-byte encodings for astral characters; ASCII stays 1, the BMP stays
 * 2-3 — the sizes that matter for the budget.
 */
export function snapshotBytesOf(content: string): number {
  let bytes = 0;
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 || code >= 0xd800 ? 2 : 3;
  }
  return bytes;
}

/** The store's schema version. 1 — the original (timestamp + title
 *  indexes); 2 adds the noteId index the per-note reads query. */
export const SNAPSHOTS_DB_VERSION = 2;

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
    request.onblocked = () => {
      // A second tab still holds the OLD database version open, so the
      // upgrade cannot proceed. Without this handler the versionchange
      // request simply never settles — boot hung silently, no word, no
      // degraded surface (COR-11). Rejecting hands the caller its
      // existing degraded-boot path, with a message that names the fix.
      reject(
        new Error(
          'The snapshots store is blocked by another open Padify tab — close it and reload.',
        ),
      );
    };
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
 *     the cap. The BYTE budget holds the same way: rows go oldest-first
 *     until the store is under BOTH the count cap and MAX_SNAPSHOT_BYTES
 *     — whichever budget is breached drives the eviction, and both must
 *     be satisfied before the walk stops.
 *  2. But a note's newest PER_NOTE_FLOOR_SNAPSHOTS rows are DEFERRED:
 *     within the same old-first order, rows outside their note's floor
 *     go before rows inside it. One prolific note can still use the whole
 *     cap — after every other note's floor is already safe.
 *  3. If the deferrals alone exceed what the cap can spare (ten-plus
 *     notes with full floors — or one note's floor alone breaches the
 *     byte budget), the floor gives with the true oldest first: the cap
 *     is the ceiling, the floor is the preference.
 *
 * Ties keep the insertion order (a stable sort on timestamp, id ascending
 * — the same tie rule the read paths use, mirrored for eviction).
 */
export function snapshotEvictionPlan(
  rows: Pick<Snapshot, 'id' | 'noteId' | 'timestamp' | 'content'>[],
  cap: number = MAX_SNAPSHOTS,
  floor: number = PER_NOTE_FLOOR_SNAPSHOTS,
  byteCap: number = MAX_SNAPSHOT_BYTES,
): number[] {
  const countExcess = rows.length - cap;
  let totalBytes = 0;
  for (const row of rows) {
    totalBytes += snapshotBytesOf(row.content);
  }
  const byteExcess = totalBytes - byteCap;
  if (countExcess <= 0 && byteExcess <= 0) {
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
  // giving — and it gives its true oldest, still in walk order. The walk
  // stops only under BOTH budgets (count and bytes).
  const victims: number[] = [];
  const deferred: number[] = [];
  let freedBytes = 0;
  const underBudgets = (): boolean => victims.length >= countExcess && freedBytes >= byteExcess;
  for (const row of ordered) {
    // isWithinFloor is stateful (it walks seenPerNote as it answers) —
    // one call per row, the answer reused for both the bin and the sum.
    const withinFloor = isWithinFloor(row);
    (withinFloor ? deferred : victims).push(row.id!);
    if (!withinFloor) {
      freedBytes += snapshotBytesOf(row.content);
    }
    if (underBudgets()) {
      return victims;
    }
  }
  const bytesById = new Map<number, string>();
  for (const row of ordered) {
    if (row.id !== undefined) {
      bytesById.set(row.id, row.content);
    }
  }
  for (let i = 0; !underBudgets() && i < deferred.length; i += 1) {
    const id = deferred[i]!;
    victims.push(id);
    freedBytes += snapshotBytesOf(bytesById.get(id) ?? '');
  }
  return victims;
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
          content: row.content,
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
