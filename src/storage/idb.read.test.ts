/**
 * The read contract, pinned: readAll/readOne resolve empty (null) only
 * for the legitimate no-backend case and REJECT on a real failure. The
 * sync-catch used to resolve [] — a failed read masquerading as "no
 * data" is the bug that could boot a wiped-looking pad; writeAll has
 * always rejected on its sync throw, and the read side now matches.
 */
import { afterEach, describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import {
  closeHandleForTests,
  DB_NAME,
  KV_STORE,
  NOTES_STORE,
  openDatabase,
  readAll,
  readOne,
  resetBackendForTests,
} from './idb';

describe('readAll — empty only means "no backend"; failures reject', () => {
  afterEach(() => {
    resetBackendForTests();
  });

  it('resolves [] outside IndexedDB mode (the legitimate empty)', async () => {
    resetBackendForTests();
    await expect(readAll(NOTES_STORE)).resolves.toEqual([]);
  });

  it('rejects when the connection died — the retired silent-empty path', async () => {
    const backend = await openDatabase();
    expect(backend).toBe('indexeddb');
    // A dropped connection: the handle is dead while the module still
    // believes it is on IndexedDB. A transaction through it throws
    // synchronously — the exact path that used to resolve [].
    closeHandleForTests();
    await expect(readAll(NOTES_STORE)).rejects.toMatchObject({ name: 'InvalidStateError' });
    await expect(readAll(KV_STORE)).rejects.toMatchObject({ name: 'InvalidStateError' });
  });
});

describe('readOne — null only means "no backend"; failures reject', () => {
  afterEach(() => {
    resetBackendForTests();
  });

  it('resolves null outside IndexedDB mode', async () => {
    resetBackendForTests();
    await expect(readOne(NOTES_STORE, 'tab-1')).resolves.toBeNull();
  });

  it('rejects when the connection died', async () => {
    await openDatabase();
    closeHandleForTests();
    await expect(readOne(NOTES_STORE, 'tab-1')).rejects.toMatchObject({
      name: 'InvalidStateError',
    });
  });
});
