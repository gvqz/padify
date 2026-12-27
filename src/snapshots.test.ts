import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TRASH_RETENTION_MS } from '../shared/wire';
import {
  HISTORY_TRASH_REDIRECT_MS,
  MAX_SNAPSHOTS,
  PER_NOTE_FLOOR_SNAPSHOTS,
  deriveSnapshotPreview,
  deriveSnapshotTitle,
  formatSnapshotTimestamp,
  historyFooterText,
  historyOpeningSegment,
  historyScopeDeleteLabels,
  historySubtitle,
  isCurrentSnapshotState,
  isRestorableGrave,
  isSameSnapshotState,
  normalizeTrashView,
  openSnapshotsDatabase,
  pruneSnapshots,
  readSnapshotsForNote,
  snapshotChangeBadge,
  snapshotDiffCaption,
  snapshotEvictionPlan,
  snapshotHasContent,
  snapshotReadableText,
  snapshotSearchText,
  snapshotTypeBadgeLabel,
  trashDaysLeft,
  trashRetentionChip,
  trashRowModel,
  trashRowSearchText,
} from './snapshots';
// The tasks kind registers its content readings (empty list, checklist
// prose, row counting) with the projection seam at import time — the
// wiring the app's import graph gives the snapshot gates for free.
import './features/tasks/note/projection';

/**
 * Three contracts live here:
 *
 *  • the STORE — the schema (openSnapshotsDatabase owns the version and
 *    the upgrade path, including pre-attribution databases), the cap
 *    (pruneSnapshots) and the per-note read (readSnapshotsForNote), all
 *    pinned against raw databases with fake-indexeddb.
 *
 *  • the decision layer — the pure helpers that make the History sheet
 *    behave the same across note types and row kinds: what counts as
 *    content, what counts as a duplicate, how titles, previews and
 *    search text are derived per kind, and how a trashed note maps onto
 *    the shared row model (retention chip, restore hint, search text).
 *
 *  • the manager's DOM wiring is not under test; e2e/snapshots.spec.ts
 *    drives the whole menu instead.
 */

const DB_NAME = 'padify-snapshots-cap-test';
const STORE = 'snapshots';

let db: IDBDatabase;

function openSnapshotsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        const store = database.createObjectStore(STORE, {
          keyPath: 'id',
          autoIncrement: true,
        });
        store.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function addSnapshot(timestamp: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE], 'readwrite');
    const request = transaction.objectStore(STORE).add({
      title: `snap-${timestamp}`,
      content: 'x',
      preview: 'x',
      timestamp,
      formattedDate: String(timestamp),
    });
    request.onsuccess = () => resolve(request.result as number);
    transaction.onabort = () => reject(transaction.error);
  });
}

function allTimestamps(): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE], 'readonly');
    const request = transaction.objectStore(STORE).getAll();
    request.onsuccess = () =>
      resolve((request.result as { timestamp: number }[]).map((row) => row.timestamp));
    request.onerror = () => reject(request.error);
  });
}

beforeEach(async () => {
  db = await openSnapshotsDb();
});

afterEach(async () => {
  db.close();
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
});

describe('pruneSnapshots — the capped history', () => {
  it('retires the OLDEST entries beyond the cap, keeps the newest', async () => {
    for (let i = 0; i < MAX_SNAPSHOTS + 5; i++) {
      await addSnapshot(1000 + i); // ascending = later
    }

    const pruned = await pruneSnapshots(db, STORE);

    expect(pruned).toBe(5);
    const remaining = await allTimestamps();
    expect(remaining.length).toBe(MAX_SNAPSHOTS);
    // The first five (oldest) timestamps are gone; the newest MAX stay.
    expect(remaining).not.toContain(1000);
    expect(remaining).not.toContain(1004);
    expect(remaining).toContain(1005);
    expect(remaining).toContain(1000 + MAX_SNAPSHOTS + 4);
  });

  it('a store under the cap is untouched', async () => {
    for (let i = 0; i < 3; i++) {
      await addSnapshot(2000 + i);
    }

    const pruned = await pruneSnapshots(db, STORE);

    expect(pruned).toBe(0);
    expect((await allTimestamps()).length).toBe(3);
  });

  it('an empty store resolves 0 without touching anything', async () => {
    expect(await pruneSnapshots(db, STORE)).toBe(0);
  });

  it('prunes repeatedly under a smaller cap (the manager can tighten it)', async () => {
    for (let i = 0; i < 8; i++) {
      await addSnapshot(3000 + i);
    }
    expect(await pruneSnapshots(db, STORE, 5)).toBe(3);
    expect((await allTimestamps()).length).toBe(5);
    // Idempotent at the cap.
    expect(await pruneSnapshots(db, STORE, 5)).toBe(0);
  });
});

describe('snapshotEvictionPlan — the per-note floor under the cap', () => {
  /** Rows for the plan: id i, note n, time t (content sized per test). */
  const rows = (
    spec: [id: number, noteId: string, timestamp: number, content?: string][],
  ): { id: number; noteId: string; timestamp: number; content: string }[] =>
    spec.map(([id, noteId, timestamp, content]) => ({
      id,
      noteId,
      timestamp,
      content: content ?? 'x',
    }));

  it('a prolific note cannot starve a small note history (issue #182)', () => {
    // 30 versions of note A, 3 of note B, cap 12, floor 4: eviction
    // deletes A's oldest first — B's whole (newest-floor) history
    // survives even though every B row is older than most of A's.
    const spec: [number, string, number][] = [];
    for (let i = 0; i < 30; i++) {
      spec.push([100 + i, 'a', 2000 + i]); // A: older block, 30 rows
    }
    for (let i = 0; i < 3; i++) {
      spec.push([300 + i, 'b', 1000 + i]); // B: the oldest rows in the store
    }
    const victims = snapshotEvictionPlan(rows(spec), 12, 4);
    // 33 - 12 = 21 rows must go, all of them A's (A holds 26 outside
    // its floor: 30 minus its newest 4).
    expect(victims).toHaveLength(21);
    expect(victims.every((id) => id >= 100 && id < 130)).toBe(true);
    // B keeps every row it had — the starvation the floor exists for.
    expect(victims.some((id) => id >= 300)).toBe(false);
  });

  it('when the floors alone exceed the cap, the floor gives oldest-first', () => {
    // Three notes with 4 rows each (floor 4), cap 10: the floor
    // protects 12 but the cap holds 10 — the two oldest rows go, from
    // whichever notes hold the true oldest.
    const spec: [number, string, number][] = [];
    for (let i = 0; i < 4; i++) {
      spec.push([10 + i, 'a', 100 + i]);
      spec.push([20 + i, 'b', 200 + i]);
      spec.push([30 + i, 'c', 300 + i]);
    }
    const victims = snapshotEvictionPlan(rows(spec), 10, 4);
    expect(victims).toEqual([10, 11]);
  });

  it('legacy rows (no note id) share one floor as a bucket', () => {
    const spec: [number, string, number][] = [];
    for (let i = 0; i < 6; i++) {
      spec.push([i, '', 50 + i]); // six legacy rows, oldest block
    }
    for (let i = 0; i < 8; i++) {
      spec.push([100 + i, 'a', 500 + i]);
    }
    // Cap 10, floor 3: 4 rows go — the legacy rows outside their
    // bucket's newest 3 lead (ids 0,1,2), then A's oldest.
    const victims = snapshotEvictionPlan(rows(spec), 10, 3);
    expect(victims).toEqual([0, 1, 2, 100]);
  });

  it('under the cap nothing goes; ties keep the later id', () => {
    expect(
      snapshotEvictionPlan(
        rows([
          [1, 'a', 5],
          [2, 'a', 5],
        ]),
        2,
        PER_NOTE_FLOOR_SNAPSHOTS,
      ),
    ).toEqual([]);
    // Two same-timestamp rows over a cap of 1: the lower id (the
    // earlier write) is the older row and goes.
    expect(
      snapshotEvictionPlan(
        rows([
          [1, 'a', 5],
          [2, 'a', 5],
        ]),
        1,
        1,
      ),
    ).toEqual([1]);
  });

  it('the byte budget holds alone — a fat store under the count cap still evicts', () => {
    // Three rows of 4 KB each, a byte cap of 8 KB: the count cap is
    // nowhere near, but the bytes are — the oldest goes.
    const fat = 'x'.repeat(4096);
    const victims = snapshotEvictionPlan(
      rows([
        [1, 'a', 100, fat],
        [2, 'a', 200, fat],
        [3, 'a', 300, fat],
      ]),
      200,
      20,
      8192,
    );
    expect(victims).toEqual([1]);
  });

  it('the floor defers under byte pressure too — but yields when it must', () => {
    // Note A holds 3 rows of 4 KB (all inside a floor of 3), note B one
    // 6 KB row: 18.4 KB over an 8 KB budget needs 10.2 KB freed. There
    // are no outside-floor rows to go first, so A's floor gives — its
    // true oldest first, until the budget is actually met (two rows
    // free 8 KB, still short; the third closes it).
    const fat = 'x'.repeat(4096);
    const victims = snapshotEvictionPlan(
      rows([
        [1, 'a', 100, fat],
        [2, 'a', 200, fat],
        [3, 'a', 300, fat],
        [4, 'b', 400, 'x'.repeat(6144)],
      ]),
      200,
      3,
      8192,
    );
    expect(victims).toEqual([1, 2, 3]);
  });

  it('both budgets satisfied together — the walk stops late, not early', () => {
    // Six rows over a count cap of 4 AND a byte cap that needs two of
    // them: the two oldest go, count and bytes agree.
    const fat = 'x'.repeat(2048);
    const victims = snapshotEvictionPlan(
      rows([
        [1, 'a', 100, fat],
        [2, 'a', 200, fat],
        [3, 'a', 300, fat],
        [4, 'a', 400, fat],
        [5, 'a', 500, fat],
        [6, 'a', 600, fat],
      ]),
      4,
      1,
      8192,
    );
    expect(victims).toEqual([1, 2]);
  });
});

describe('openSnapshotsDatabase — the schema owner', () => {
  const UPGRADE_DB = 'padify-snapshots-upgrade-test';

  /** The version-1 schema the original build shipped: store + timestamp
   *  index, NO noteId index — what a long-lived install still holds. */
  function openLegacyDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(UPGRADE_DB, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE)) {
          const store = database.createObjectStore(STORE, {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function put(db: IDBDatabase, value: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([STORE], 'readwrite');
      transaction.objectStore(STORE).add(value);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  }

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(UPGRADE_DB);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it('a fresh open creates the store with both indexes', async () => {
    const db = await openSnapshotsDatabase(UPGRADE_DB, STORE);
    const store = db.transaction([STORE], 'readonly').objectStore(STORE);
    expect(store.indexNames.contains('timestamp')).toBe(true);
    expect(store.indexNames.contains('noteId')).toBe(true);
    db.close();
  });

  it('a version-1 store upgrades in place — rows survive, the noteId index appears', async () => {
    const legacy = await openLegacyDatabase();
    await put(legacy, {
      noteId: 'tab-1',
      title: 'attributed',
      content: 'a',
      preview: 'a',
      timestamp: 1,
      formattedDate: '',
    });
    await put(legacy, {
      title: 'legacy row',
      content: 'b',
      preview: 'b',
      timestamp: 2,
      formattedDate: '',
    });
    legacy.close();

    const db = await openSnapshotsDatabase(UPGRADE_DB, STORE);
    const store = db.transaction([STORE], 'readonly').objectStore(STORE);
    expect(store.indexNames.contains('noteId')).toBe(true);

    // The pre-upgrade rows are intact — upgrading never touches data.
    const allRows = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction([STORE], 'readonly').objectStore(STORE).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(allRows).toHaveLength(2);
    // The per-note read sees the attributed row and only it — the legacy
    // row was never this note's.
    const rows = await readSnapshotsForNote(db, STORE, 'tab-1');
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('attributed');
    db.close();
  });
});

describe('readSnapshotsForNote — the per-note read', () => {
  const READ_DB = 'padify-snapshots-read-test';
  let db: IDBDatabase;

  function add(value: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([STORE], 'readwrite');
      transaction.objectStore(STORE).add(value);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  }

  beforeEach(async () => {
    db = await openSnapshotsDatabase(READ_DB, STORE);
  });

  afterEach(async () => {
    db.close();
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(READ_DB);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it("returns only the note's rows, newest first", async () => {
    await add({
      noteId: 'tab-a',
      title: 'older',
      content: 'x',
      preview: 'x',
      timestamp: 100,
      formattedDate: '',
    });
    await add({
      noteId: 'tab-b',
      title: 'other',
      content: 'x',
      preview: 'x',
      timestamp: 150,
      formattedDate: '',
    });
    await add({
      noteId: 'tab-a',
      title: 'newer',
      content: 'y',
      preview: 'y',
      timestamp: 200,
      formattedDate: '',
    });

    const rows = await readSnapshotsForNote(db, STORE, 'tab-a');
    expect(rows.map((entry) => entry.timestamp)).toEqual([200, 100]);
  });

  it('a note with no snapshots answers an empty list, never other notes', async () => {
    await add({
      noteId: 'tab-b',
      title: 'other',
      content: 'x',
      preview: 'x',
      timestamp: 150,
      formattedDate: '',
    });
    expect(await readSnapshotsForNote(db, STORE, 'tab-none')).toEqual([]);
  });

  it('legacy rows (no noteId) are invisible to the per-note read', async () => {
    await add({ title: 'legacy', content: 'x', preview: 'x', timestamp: 100, formattedDate: '' });
    expect(await readSnapshotsForNote(db, STORE, 'tab-a')).toEqual([]);
  });
});

describe('snapshotHasContent — emptiness per note kind', () => {
  it('html notes count their text', () => {
    expect(snapshotHasContent('<div>hello</div>')).toBe(true);
    expect(snapshotHasContent('plain words')).toBe(true);
  });

  it('markup without words is empty — the storage subset holds words and formatting only', () => {
    // No <img> can ever be stored (the renderer's chips policy), so
    // formatting-only markup is the emptiest an html note can be.
    expect(snapshotHasContent('')).toBe(false);
    expect(snapshotHasContent('<br>')).toBe(false);
    expect(snapshotHasContent('<div></div>')).toBe(false);
    expect(snapshotHasContent('<div><b></b><u></u></div>')).toBe(false);
  });

  it('text kinds judge their raw bytes', () => {
    expect(snapshotHasContent('# Heading\n\ntext', 'markdown')).toBe(true);
    expect(snapshotHasContent('   ', 'markdown')).toBe(false);
    expect(snapshotHasContent('', 'markdown')).toBe(false);
    expect(snapshotHasContent('{"board":[]}', 'some-future-json-type')).toBe(true);
  });

  it('drawings judge their ELEMENTS — an undone-away scene is empty', () => {
    // A scene's JSON bytes are never empty; its meaning is its elements.
    // A stroke drawn then undone leaves an empty scene — nothing a
    // safety copy adds.
    expect(snapshotHasContent('{"version":1,"elements":[],"appState":{}}', 'drawing')).toBe(false);
    expect(snapshotHasContent('', 'drawing')).toBe(false);
    expect(
      snapshotHasContent(
        '{"version":1,"elements":[{"id":"a","type":"rectangle"}],"appState":{}}',
        'drawing',
      ),
    ).toBe(true);
    // The undo ghost trail is not content either.
    expect(
      snapshotHasContent(
        '{"version":1,"elements":[{"id":"g","type":"rectangle","isDeleted":true}],"appState":{}}',
        'drawing',
      ),
    ).toBe(false);
  });

  it('unparseable drawing bytes stay real content — the safety copy is the point', () => {
    // A newer build's scene: this build refuses to edit it but keeps the
    // bytes; a snapshot of exactly those bytes is what safety means.
    expect(snapshotHasContent('{"version":9,"elements":[/* opaque */]}', 'drawing')).toBe(true);
    expect(snapshotHasContent('junk bytes', 'drawing')).toBe(true);
  });

  it('task lists judge their rows — an emptied list is empty', () => {
    expect(snapshotHasContent('{"version":1,"color":"default","tasks":[]}', 'tasks')).toBe(false);
    expect(snapshotHasContent('', 'tasks')).toBe(false);
    expect(
      snapshotHasContent(
        '{"version":1,"color":"default","tasks":[{"id":"t1","title":"one thing","done":false,"sortOrder":0}]}',
        'tasks',
      ),
    ).toBe(true);
  });
});

describe('isSameSnapshotState — duplicate detection', () => {
  it('content and type must both match', () => {
    expect(
      isSameSnapshotState(
        { content: 'a', noteType: undefined },
        { content: 'a', noteType: undefined },
      ),
    ).toBe(true);
    expect(
      isSameSnapshotState(
        { content: 'a', noteType: 'markdown' },
        { content: 'a', noteType: 'markdown' },
      ),
    ).toBe(true);
    expect(
      isSameSnapshotState(
        { content: 'a', noteType: undefined },
        { content: 'b', noteType: undefined },
      ),
    ).toBe(false);
    // Same bytes, different kinds: restoring either is a different act.
    expect(
      isSameSnapshotState(
        { content: 'a', noteType: undefined },
        { content: 'a', noteType: 'markdown' },
      ),
    ).toBe(false);
  });

  it("normalizes the type — 'standard' and absent are the same note", () => {
    // The capture paths hand 'standard' and undefined around depending on
    // where the note came from; the duplicate check must not file the
    // same bytes twice over a spelling difference. Same rule as the
    // Current chip (isCurrentSnapshotState).
    expect(isSameSnapshotState({ content: 'a', noteType: 'standard' }, { content: 'a' })).toBe(
      true,
    );
    expect(isSameSnapshotState({ content: 'a' }, { content: 'a', noteType: 'standard' })).toBe(
      true,
    );
  });

  it('drawings compare CONTENT, not bytes — savedAt never makes a new version', () => {
    // The scene envelope re-stamps savedAt on every save. The undo loop
    // (draw → snapshot → undo → redo → snapshot) used to file the same
    // drawing twice, because the second save's bytes differed by the
    // stamp alone. Identity canonicalizes through the scene module.
    const scene = (savedAt: number) =>
      JSON.stringify({
        version: 1,
        savedAt,
        elements: [
          { id: 'a', type: 'rectangle' },
          { id: 'b', type: 'text', text: 'architecture sketch' },
        ],
        appState: { viewBackgroundColor: '#ffffff' },
      });
    expect(
      isSameSnapshotState(
        { content: scene(1700000000000), noteType: 'drawing' },
        { content: scene(1790000000000), noteType: 'drawing' },
      ),
    ).toBe(true);
    // A real change — one more element — is a new version.
    const bigger = JSON.stringify({
      version: 1,
      savedAt: 1790000000000,
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'text', text: 'architecture sketch' },
        { id: 'c', type: 'ellipse' },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
    });
    expect(
      isSameSnapshotState(
        { content: scene(1700000000000), noteType: 'drawing' },
        {
          content: bigger,
          noteType: 'drawing',
        },
      ),
    ).toBe(false);
  });

  it('the undo ghost trail never counts — deleted elements are not content', () => {
    const withGhost = JSON.stringify({
      version: 1,
      savedAt: 1700000000000,
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'ghost', type: 'ellipse', isDeleted: true },
      ],
      appState: {},
    });
    const withoutGhost = JSON.stringify({
      version: 1,
      savedAt: 1790000000000,
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: {},
    });
    expect(
      isSameSnapshotState(
        { content: withGhost, noteType: 'drawing' },
        { content: withoutGhost, noteType: 'drawing' },
      ),
    ).toBe(true);
  });

  it('unparseable drawing bytes stay opaque — only byte-equal junk matches', () => {
    expect(
      isSameSnapshotState(
        { content: 'not json at all', noteType: 'drawing' },
        { content: 'not json at all', noteType: 'drawing' },
      ),
    ).toBe(true);
    expect(
      isSameSnapshotState(
        { content: 'not json at all', noteType: 'drawing' },
        { content: 'other junk', noteType: 'drawing' },
      ),
    ).toBe(false);
  });
});

describe('snapshotSearchText — what a row answers to', () => {
  const row = (overrides: Partial<Parameters<typeof snapshotSearchText>[0]> = {}) =>
    ({
      id: 1,
      noteId: 'tab-a',
      title: 'Grocery list',
      content: '<div>milk &amp; eggs</div>',
      noteType: undefined,
      preview: 'milk & eggs',
      timestamp: 100,
      formattedDate: '',
      ...overrides,
    }) as Parameters<typeof snapshotSearchText>[0];

  it('matches the copy the row shows — title, preview, badge label, full text', () => {
    expect(snapshotSearchText(row())).toContain('grocery list');
    expect(snapshotSearchText(row())).toContain('milk & eggs');
    expect(snapshotSearchText(row({ noteType: 'markdown' }))).toContain('markdown');
  });

  it('html rows search the note\u2019s FULL text, not just the 100-char preview', () => {
    const long = row({
      title: 'Welcome! Padify',
      preview: 'Welcome! Padify is an offline…',
      content: `<div>Welcome! Padify</div><div>a grocery run deep in the note</div>`,
    });
    expect(snapshotSearchText(long)).toContain('grocery run');
  });

  it('html markup is NOT searched — asking for tags must not answer', () => {
    expect(snapshotSearchText(row())).not.toContain('<div>');
    expect(snapshotSearchText(row())).not.toContain('div');
  });

  it('text kinds search their raw source — the bytes are the text', () => {
    const markdown = row({
      noteType: 'markdown',
      title: 'Notes',
      content: 'a **bold** statement deep in the source',
      preview: 'a **bold** statement…',
    });
    expect(snapshotSearchText(markdown)).toContain('deep in the source');
  });

  it('matching is case-insensitive', () => {
    expect(snapshotSearchText(row({ title: 'GROCERY' })).includes('grocery')).toBe(true);
  });

  it('the source note\u2019s NAME answers the search', () => {
    expect(snapshotSearchText(row({ noteName: 'Groceries' }))).toContain('groceries');
  });

  it('deep text past the search cap is not cached — 20,000 characters deep is enough', () => {
    // The cache holds one search string per row in memory; the readable
    // projection is capped so a giant note does not become a giant
    // lowercase copy of itself. The cap sits high enough that a real
    // note never feels it (the WELCOME note is ~2,000 readable chars) —
    // only paste-bombs do.
    const deep = `x`.repeat(20_500) + 'needle deep in the note';
    expect(snapshotSearchText(row({ content: deep })).includes('needle')).toBe(false);
    // …while anything within the cap is fair game — including the whole
    // of any honest note.
    const near = `${'x'.repeat(1000)}needle closer to the top`;
    expect(snapshotSearchText(row({ content: near })).includes('needle')).toBe(true);
    // A note the size of the welcome note is searchable to its LAST
    // word — the tail is where fresh writing lives.
    const tail = `${'x'.repeat(1900)}needle at the end of a welcome-sized note`;
    expect(snapshotSearchText(row({ content: tail })).includes('needle')).toBe(true);
  });
});

describe('snapshotTypeBadgeLabel — the row chip', () => {
  it('known non-default types use the short chip spelling', () => {
    expect(snapshotTypeBadgeLabel('markdown')).toBe('Markdown');
    expect(snapshotTypeBadgeLabel('rich')).toBe('Rich Text');
  });

  it('unknown future types fall back to the registry label', () => {
    expect(snapshotTypeBadgeLabel('board')).toBe('board');
  });
});

describe('deriveSnapshotTitle / deriveSnapshotPreview — per-kind copy', () => {
  it('html titles come from the first meaningful line', () => {
    expect(deriveSnapshotTitle('<div>first</div><div>second</div>')).toBe('first');
    expect(deriveSnapshotTitle('<div></div><br>after a blank')).toBe('after a blank');
  });

  it('long titles cap at 50 characters', () => {
    const long = 'x'.repeat(80);
    const title = deriveSnapshotTitle(`<div>${long}</div>`);
    expect(title.length).toBe(50);
    expect(title.endsWith('\u2026')).toBe(true);
  });

  it('the cap lands on a word boundary — a mid-word cut reads as a rendering bug', () => {
    const title = deriveSnapshotTitle(`<div>${'word '.repeat(20)}</div>`);
    expect(title.endsWith('\u2026')).toBe(true);
    // Nine whole words, not nine and a fraction. The single-character
    // ellipsis matches what CSS text-overflow paints — one list, one
    // truncation glyph.
    expect(title).toBe('word word word word word word word word word\u2026');
  });

  it('non-html kinds title from their readable first line — a section of type labels is a section of twins', () => {
    // Markdown: the source is the text; the leading hashes render away.
    expect(deriveSnapshotTitle('# Trail log', 'markdown')).toBe('Trail log');
    expect(deriveSnapshotTitle('## deep heading', 'markdown')).toBe('deep heading');
    expect(deriveSnapshotTitle('plain first line\nsecond', 'markdown')).toBe('plain first line');
    // Task lists: the checkbox is chrome, not the task's name.
    expect(
      deriveSnapshotTitle(
        JSON.stringify({
          version: 1,
          color: 'default',
          tasks: [{ id: 't1', title: 'call the dentist', done: false, sortOrder: 0 }],
        }),
        'tasks',
      ),
    ).toBe('call the dentist');
    // Drawings: a text element is the drawing's name; a shapes-only
    // scene answers its element count; an empty scene falls back to the
    // type's label.
    expect(
      deriveSnapshotTitle(
        JSON.stringify({
          version: 1,
          elements: [
            { id: 'a', type: 'text', text: 'architecture sketch' },
            { id: 'b', type: 'rectangle' },
          ],
          appState: {},
        }),
        'drawing',
      ),
    ).toBe('architecture sketch');
    expect(
      deriveSnapshotTitle(
        JSON.stringify({ version: 1, elements: [{ id: 'a' }, { id: 'b' }], appState: {} }),
        'drawing',
      ),
    ).toBe('Drawing — 2 elements');
    expect(deriveSnapshotTitle('{"version":1,"elements":[],"appState":{}}', 'drawing')).toBe(
      'Drawing',
    );
  });

  it('a kind whose projection is only syntax falls back to its type label', () => {
    // '- [ ]' alone grooms to nothing — the label names the row.
    expect(
      deriveSnapshotTitle(JSON.stringify({ version: 1, color: 'default', tasks: [] }), 'tasks'),
    ).toBe('Task list');
  });

  it('empty notes fall back to the untitled default', () => {
    expect(deriveSnapshotTitle('')).toBe('Untitled Snapshot');
  });

  it('html previews read as rendered text', () => {
    expect(deriveSnapshotPreview('<div>milk &amp; eggs</div>')).toBe('milk & eggs');
  });

  it('previews cap at 100 characters', () => {
    const preview = deriveSnapshotPreview(`<div>${'y'.repeat(150)}</div>`);
    expect(preview.length).toBe(100);
    expect(preview.endsWith('\u2026')).toBe(true);
  });

  it('markdown previews its raw source; empties say so', () => {
    expect(deriveSnapshotPreview('# Heading', 'markdown')).toBe('# Heading');
    expect(deriveSnapshotPreview('')).toBe('No content');
  });
});

describe('formatSnapshotTimestamp — dates at render time', () => {
  it('renders a non-empty, digit-bearing string for any timestamp', () => {
    const text = formatSnapshotTimestamp(1696598400000);
    expect(text.length).toBeGreaterThan(4);
    expect(text).toMatch(/\d/);
  });

  it('is derived from the timestamp — the same moment renders the same twice', () => {
    const ts = 1696598400000;
    expect(formatSnapshotTimestamp(ts)).toBe(formatSnapshotTimestamp(ts));
  });
});

describe('snapshotChangeBadge — the version\u2019s diffstat', () => {
  it('text kinds count words — signed, pluralized', () => {
    expect(snapshotChangeBadge({ content: 'one two three four' }, { content: 'one two' })).toEqual({
      delta: 2,
      unit: 'words',
    });
    expect(snapshotChangeBadge({ content: 'one' }, { content: 'one two three' })).toEqual({
      delta: -2,
      unit: 'words',
    });
    // A rewording that keeps the count is an honest zero, not a pass.
    expect(
      snapshotChangeBadge({ content: 'swap the words' }, { content: 'the words swap' }),
    ).toEqual({ delta: 0, unit: 'words' });
    // Singular when the magnitude is one.
    expect(snapshotChangeBadge({ content: 'one two' }, { content: 'one' })).toEqual({
      delta: 1,
      unit: 'word',
    });
  });

  it('html kinds count the words of their text projection', () => {
    expect(
      snapshotChangeBadge(
        { content: '<div>alpha beta gamma</div>', noteType: 'rich' },
        { content: '<div>alpha</div>', noteType: 'rich' },
      ),
    ).toEqual({ delta: 2, unit: 'words' });
  });

  it('task lists count tasks', () => {
    const list = (n: number) =>
      JSON.stringify({
        version: 1,
        color: 'default',
        tasks: Array.from({ length: n }, (_, i) => ({
          id: `t${i}`,
          title: `task ${i}`,
          done: false,
          sortOrder: i,
        })),
      });
    expect(
      snapshotChangeBadge(
        { content: list(3), noteType: 'tasks' },
        { content: list(5), noteType: 'tasks' },
      ),
    ).toEqual({
      delta: -2,
      unit: 'tasks',
    });
  });

  it('drawings count shapes, ghosts and all', () => {
    const scene = (elements: unknown[]) =>
      JSON.stringify({ version: 1, savedAt: 0, elements, appState: {} });
    expect(
      snapshotChangeBadge(
        { content: scene([{ id: 'a' }, { id: 'b', isDeleted: true }]), noteType: 'drawing' },
        { content: scene([{ id: 'a' }]), noteType: 'drawing' },
      ),
    ).toEqual({ delta: 0, unit: 'shapes' });
    expect(
      snapshotChangeBadge(
        { content: scene([{ id: 'a' }, { id: 'b' }, { id: 'c' }]), noteType: 'drawing' },
        { content: scene([{ id: 'a' }]), noteType: 'drawing' },
      ),
    ).toEqual({ delta: 2, unit: 'shapes' });
  });

  it('the baseline — a note\u2019s first snapshot — carries no badge', () => {
    expect(snapshotChangeBadge({ content: 'anything' }, null)).toBeNull();
  });
});

describe('snapshotReadableText — per-kind projections', () => {
  it('html kinds read their rendered text', () => {
    expect(snapshotReadableText('<div>milk &amp; eggs</div>')).toBe('milk & eggs');
  });

  it('markdown and unknown kinds are their raw bytes', () => {
    expect(snapshotReadableText('# Heading', 'markdown')).toBe('# Heading');
    expect(snapshotReadableText('opaque bytes', 'future-kind')).toBe('opaque bytes');
  });

  it('drawings read their text elements, not their JSON', () => {
    const scene = JSON.stringify({
      version: 1,
      elements: [{ id: 'a', type: 'text', text: 'grocery list' }],
      appState: {},
    });
    expect(snapshotReadableText(scene, 'drawing')).toBe('grocery list');
    // A shapes-only scene answers the element count, never raw braces.
    const shapes = JSON.stringify({
      version: 1,
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'ellipse' },
      ],
      appState: {},
    });
    expect(snapshotReadableText(shapes, 'drawing')).toBe('Drawing — 2 elements');
    // An empty scene is empty, not '{}'.
    expect(snapshotReadableText('{"version":1,"elements":[],"appState":{}}', 'drawing')).toBe('');
  });

  it('task lists read their rows', () => {
    const list = JSON.stringify({
      version: 1,
      color: 'blue',
      tasks: [{ id: 't1', title: 'call the dentist', done: false, sortOrder: 0 }],
    });
    const text = snapshotReadableText(list, 'tasks');
    expect(text).toContain('call the dentist');
    expect(text).not.toContain('"tasks"');
  });
});

describe('isCurrentSnapshotState — the Current chip', () => {
  it('matches on identical bytes and a normalized type', () => {
    expect(
      isCurrentSnapshotState({ content: 'abc' }, { content: 'abc', noteType: 'standard' }),
    ).toBe(true);
    expect(
      isCurrentSnapshotState(
        { content: 'abc', noteType: 'markdown' },
        {
          content: 'abc',
          noteType: 'markdown',
        },
      ),
    ).toBe(true);
  });

  it('differs on bytes or on kind', () => {
    expect(isCurrentSnapshotState({ content: 'abc' }, { content: 'abcd' })).toBe(false);
    expect(
      isCurrentSnapshotState({ content: 'abc', noteType: 'markdown' }, { content: 'abc' }),
    ).toBe(false);
  });

  it('no active note answers false', () => {
    expect(isCurrentSnapshotState({ content: 'abc' }, null)).toBe(false);
  });

  it('a drawing row wears the chip across a savedAt re-stamp', () => {
    // The note's bytes carry the stamp of their last save; the snapshot's
    // carry the stamp of ITS capture. Same drawing, different stamps —
    // the chip must still say Current (same rule as duplicate detection).
    const scene = (savedAt: number) =>
      JSON.stringify({
        version: 1,
        savedAt,
        elements: [{ id: 'a', type: 'text', text: 'architecture sketch' }],
        appState: {},
      });
    expect(
      isCurrentSnapshotState(
        { content: scene(1700000000000), noteType: 'drawing' },
        { content: scene(1790000000000), noteType: 'drawing' },
      ),
    ).toBe(true);
  });
});

describe('isRestorableGrave — what the trash shows', () => {
  const grave = (overrides: Record<string, unknown> = {}) =>
    ({
      id: 'tab-gone',
      name: null,
      content: '',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: 3,
      ...overrides,
    }) as Parameters<typeof isRestorableGrave>[0];

  it('a grave with words is restorable', () => {
    expect(isRestorableGrave(grave({ content: '<div>the words</div>' }))).toBe(true);
  });

  it('a grave with only a name is restorable — the strip spoke that name', () => {
    expect(isRestorableGrave(grave({ name: 'Phoenix' }))).toBe(true);
  });

  it('a tombstone-shaped grave (no words, no name) is invisible', () => {
    expect(isRestorableGrave(grave())).toBe(false);
    expect(isRestorableGrave(grave({ content: '<div></div>' }))).toBe(false);
  });

  it('emptiness is judged per kind — a task list with no rows is nothing to show', () => {
    const emptied = JSON.stringify({ version: 1, color: 'blue', tasks: [] });
    expect(isRestorableGrave(grave({ content: emptied, noteType: 'tasks' }))).toBe(false);
  });
});

describe('trashRetentionChip — the countdown', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1_000_000_000_000;
  const trashedDaysAgo = (days: number) => now - days * DAY;

  it('counts the days left, pluralized', () => {
    expect(trashRetentionChip(trashedDaysAgo(3), now)).toMatchObject({ text: '27 days' });
    expect(trashRetentionChip(trashedDaysAgo(29), now)).toMatchObject({ text: '1 day' });
  });

  it('the last three days left dress danger', () => {
    expect(trashRetentionChip(trashedDaysAgo(27), now)).toMatchObject({ danger: true });
    expect(trashRetentionChip(trashedDaysAgo(28), now)).toMatchObject({ danger: true });
    expect(trashRetentionChip(trashedDaysAgo(26), now)).toMatchObject({ danger: false });
    expect(trashRetentionChip(trashedDaysAgo(3), now)).toMatchObject({ danger: false });
  });

  it('a lapsed stamp reads as its last day — never negative, never zero', () => {
    const chip = trashRetentionChip(now - 31 * DAY, now);
    expect(chip.text).toBe('last day');
    expect(chip.danger).toBe(true);
  });
});

describe('trashRowModel — a trashed note on the shared timeline', () => {
  it('a named note titles by its name, the way the strip spoke it', () => {
    const model = trashRowModel({
      id: 'tab-x',
      name: 'Phoenix',
      content: '<div>Phoenix rises</div>',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: Date.now() - 1000,
    });
    expect(model.title).toBe('Phoenix');
    expect(model.trash).toBe(true);
    expect(model.current).toBeUndefined();
    expect(model.key).toBe('t:tab-x');
    // The detail card owns the actions: restore, and delete forever.
    expect(model.actions?.map((action) => action.kind)).toEqual(['restore', 'delete']);
    expect(model.hint).toContain('share links keep working');
  });

  it('an unnamed note titles from its content, like every version row', () => {
    const model = trashRowModel({
      id: 'tab-y',
      name: null,
      content: '<div>grocery run</div>',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: Date.now() - 1000,
    });
    expect(model.title).toBe('grocery run');
    expect(model.noteChip).toBeUndefined();
  });

  it('the detail card says when it was trashed and what kind it is', () => {
    const model = trashRowModel({
      id: 'tab-z',
      name: null,
      content: '# Trail log',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: Date.now() - 1000,
      noteType: 'markdown',
    });
    expect(model.detailMeta?.[0]).toMatch(/^Trashed /);
    expect(model.detailMeta?.[1]).toBe('Markdown');
    expect(model.detailText).toBe('# Trail log');
  });
});

describe('trashRowSearchText — the trash answers the same field', () => {
  it('matches the name, the content and the preview', () => {
    const grave = {
      id: 'tab-s',
      name: 'Phoenix',
      content: '<div>the ashes hold grocery words</div>',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: 3,
    };
    expect(trashRowSearchText(grave)).toContain('phoenix');
    expect(trashRowSearchText(grave)).toContain('grocery');
  });

  it('html markup never answers a search for tags', () => {
    const grave = {
      id: 'tab-s2',
      name: null,
      content: '<div>plain words</div>',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: 3,
    };
    expect(trashRowSearchText(grave)).not.toContain('<div>');
    expect(trashRowSearchText(grave).includes('div')).toBe(false);
  });
});

describe('historyOpeningSegment — the delete’s promise, once', () => {
  it('no delete, or a stale one, opens on the note being written', () => {
    expect(historyOpeningSegment(null)).toBe('note');
    // Freshly stale — past the window, back to the honest default.
    // Both clocks ride one pinned `now`: the function takes it, and the
    // CI runner's NTP steps crossed the 30-second window BETWEEN the
    // argument's Date.now() and the default parameter's once — a red
    // the assertion never earned (the determinism-debt rule: a clock
    // the test can pin, it must pin).
    const now = Date.now();
    expect(historyOpeningSegment(now - HISTORY_TRASH_REDIRECT_MS - 1, now)).toBe('note');
  });

  it('a fresh delete opens on the trash — the flash’s promise kept', () => {
    const now = Date.now();
    expect(historyOpeningSegment(now, now)).toBe('trash');
    expect(historyOpeningSegment(now - HISTORY_TRASH_REDIRECT_MS + 1, now)).toBe('trash');
  });

  it('the window is 30 seconds — long enough to click, short enough to be context', () => {
    expect(HISTORY_TRASH_REDIRECT_MS).toBe(30_000);
  });
});

describe('snapshotDiffCaption — who the diff is against', () => {
  const now = new Date(2026, 10, 9, 12, 0, 0).getTime();

  it('a same-day predecessor speaks the clock alone', () => {
    const earlierToday = new Date(2026, 10, 9, 9, 2, 0).getTime();
    expect(snapshotDiffCaption(earlierToday, now)).toMatch(/^Changed since \d{1,2}:\d{2}/);
  });

  it('an older predecessor names its date, without the year it shares', () => {
    const yesterday = new Date(2026, 10, 8, 16, 30, 0).getTime();
    expect(snapshotDiffCaption(yesterday, now)).toMatch(/^Changed since Nov 8, \d{1,2}:\d{2}/);
  });

  it('a predecessor from another year carries the year', () => {
    const oldYear = new Date(2024, 11, 31, 10, 0, 0).getTime();
    expect(snapshotDiffCaption(oldYear, now)).toMatch(/^Changed since Dec 31, 2024, \d{1,2}:\d{2}/);
  });
});

describe('historySubtitle — the header names the view it stands over', () => {
  it('the note view names the note, or admits it has no name', () => {
    expect(historySubtitle('note', 'Grocery run')).toBe('Versions of “Grocery run”.');
    expect(historySubtitle('note', '  ')).toBe('Versions of this note.');
    expect(historySubtitle('note', undefined)).toBe('Versions of this note.');
  });

  it('all notes and trash say what they are', () => {
    expect(historySubtitle('all')).toBe('Every note’s saved versions.');
    expect(historySubtitle('trash')).toBe('Deleted notes — kept for 30 days.');
  });
});

describe('historyFooterText — the view’s own number first', () => {
  it('the note view counts the chain, then the store beside it, and names the floor', () => {
    expect(
      historyFooterText({
        segment: 'note',
        noteVersions: 3,
        totalVersions: 12,
        trashCount: 2,
        nextTrashDays: 4,
        cap: 200,
        floor: 20,
      }),
    ).toBe('3 versions · 12 of 200 across all notes · the newest 20 of any note always kept');
    // The singular is honest.
    expect(
      historyFooterText({
        segment: 'note',
        noteVersions: 1,
        totalVersions: 1,
        trashCount: 0,
        nextTrashDays: null,
        cap: 200,
        floor: 20,
      }),
    ).toBe('1 version · 1 of 200 across all notes · the newest 20 of any note always kept');
  });

  it('all notes keeps the store’s truth, the floor and trash beside it', () => {
    expect(
      historyFooterText({
        segment: 'all',
        noteVersions: 3,
        totalVersions: 12,
        trashCount: 2,
        nextTrashDays: 4,
        cap: 200,
        floor: 20,
      }),
    ).toBe('12 of 200 · the newest 20 of any note always kept · 2 in trash');
    expect(
      historyFooterText({
        segment: 'all',
        noteVersions: 0,
        totalVersions: 0,
        trashCount: 0,
        nextTrashDays: null,
        cap: 200,
        floor: 20,
      }),
    ).toBe('0 of 200 · the newest 20 of any note always kept');
  });

  it('the trash view counts graves and names the next departure', () => {
    expect(
      historyFooterText({
        segment: 'trash',
        noteVersions: 0,
        totalVersions: 5,
        trashCount: 2,
        nextTrashDays: 4,
        cap: 200,
        floor: 20,
      }),
    ).toBe('2 in trash · next leaves in 4 days');
    expect(
      historyFooterText({
        segment: 'trash',
        noteVersions: 0,
        totalVersions: 5,
        trashCount: 1,
        nextTrashDays: 1,
        cap: 200,
        floor: 20,
      }),
    ).toBe('1 in trash · next leaves tomorrow');
    expect(
      historyFooterText({
        segment: 'trash',
        noteVersions: 0,
        totalVersions: 5,
        trashCount: 1,
        nextTrashDays: 0,
        cap: 200,
        floor: 20,
      }),
    ).toBe('1 in trash · one leaves today');
    expect(
      historyFooterText({
        segment: 'trash',
        noteVersions: 0,
        totalVersions: 5,
        trashCount: 0,
        nextTrashDays: null,
        cap: 200,
        floor: 20,
      }),
    ).toBe('0 in trash');
  });
});

describe('historyScopeDeleteLabels — one button, dressed for its view', () => {
  it('the note view deletes the note’s versions, counting them in the ask', () => {
    expect(historyScopeDeleteLabels('note', 3)).toEqual({
      quiet: "Delete this note's versions",
      armed: 'Delete 3 versions?',
    });
    expect(historyScopeDeleteLabels('note', 1)).toEqual({
      quiet: "Delete this note's versions",
      armed: 'Delete 1 version?',
    });
  });

  it('all versions and the trash keep their established asks', () => {
    expect(historyScopeDeleteLabels('all', 9)).toEqual({
      quiet: 'Delete all versions',
      armed: 'Really delete all?',
    });
    expect(historyScopeDeleteLabels('trash', 2)).toEqual({
      quiet: 'Empty trash',
      armed: 'Really empty it?',
    });
  });
});

describe('normalizeTrashView — the stored layout degrades to the list', () => {
  it('knows the two faces and nothing else', () => {
    expect(normalizeTrashView('cards')).toBe('cards');
    expect(normalizeTrashView('list')).toBe('list');
    expect(normalizeTrashView(null)).toBe('list');
    // A future or hand-edited value falls back to the face every view
    // shares — never to a broken one.
    expect(normalizeTrashView('grid')).toBe('list');
    expect(normalizeTrashView('')).toBe('list');
  });
});

describe('trashDaysLeft — the one clock the chip and the footer share', () => {
  it('counts whole days up, floored at zero', () => {
    const now = Date.now();
    // Exactly expired: zero days — gone today. A millisecond past the
    // window still waits (the ceiling rounds any remainder up to a day).
    expect(trashDaysLeft(now - TRASH_RETENTION_MS, now)).toBe(0);
    expect(trashDaysLeft(now - TRASH_RETENTION_MS - 5 * 24 * 60 * 60 * 1000, now)).toBe(0);
    expect(trashDaysLeft(now - TRASH_RETENTION_MS + 1, now)).toBe(1);
    expect(trashDaysLeft(now, now)).toBe(30);
    expect(trashDaysLeft(now - 1000, now)).toBe(30);
  });
});
