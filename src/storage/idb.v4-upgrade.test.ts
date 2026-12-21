/**
 * The v4 upgrade, pinned against a raw v3 database: the notes store's
 * 'position' index was maintained on every put since the beginning and
 * queried by nothing — the memory model orders rows itself. v4 deletes
 * it in place; this file proves the upgrade touches the index and
 * nothing else (the row survives, the other stores keep their shapes).
 *
 * Its own file on purpose: the seed must build the REAL padify database
 * at version 3 from a clean slate, and vitest isolates test files —
 * opening at v3 while an earlier test's connection lingers inside the
 * same file confuses fake-indexeddb's close bookkeeping.
 */
import { describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import {
  ATTACHMENTS_STORE,
  DB_NAME,
  KV_STORE,
  NOTES_STORE,
  openDatabase,
  readAll,
  resetBackendForTests,
  TRANSCRIPTS_STORE,
} from './idb';

/** Resolves when a delete request settles, however it settles. */
function settle(request: IDBOpenDBRequest): Promise<void> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

/** Seeds the REAL padify database at v3 — exactly as old installs hold
 *  it: notes store WITH the position index, one row, every store. */
async function seedLegacyV3(): Promise<void> {
  await settle(indexedDB.deleteDatabase(DB_NAME));
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 3);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(NOTES_STORE)) {
        const notes = database.createObjectStore(NOTES_STORE, { keyPath: 'id' });
        notes.createIndex('position', 'position', { unique: false });
      }
      if (!database.objectStoreNames.contains(KV_STORE)) {
        database.createObjectStore(KV_STORE, { keyPath: 'key' });
      }
      if (!database.objectStoreNames.contains(ATTACHMENTS_STORE)) {
        database.createObjectStore(ATTACHMENTS_STORE, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(TRANSCRIPTS_STORE)) {
        database.createObjectStore(TRANSCRIPTS_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      const tx = database.transaction(NOTES_STORE, 'readwrite');
      tx.objectStore(NOTES_STORE).put({
        id: 'tab-survives1',
        name: 'Survivor',
        position: 0,
        deleted: false,
      });
      tx.oncomplete = () => {
        database.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    request.onerror = () => reject(request.error);
  });
}

describe('the v4 upgrade — the write-only position index retires', () => {
  it('drops the index in place on a v3 install and keeps every row', async () => {
    await seedLegacyV3();

    // The app opens at v4 through its own door: the upgrade deletes the
    // write-only index and touches nothing else.
    const backend = await openDatabase();
    expect(backend).toBe('indexeddb');

    const rows = await readAll<{ id: string }>(NOTES_STORE);
    expect(rows.map((row) => row.id)).toEqual(['tab-survives1']);

    // The index is GONE — proven through a raw connection, after the
    // module's own handle is out of the way.
    resetBackendForTests();
    const probe = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = probe.transaction(NOTES_STORE).objectStore(NOTES_STORE);
    expect(store.indexNames.contains('position')).toBe(false);
    probe.close();
  });

  it('a fresh install never gets the index at all', async () => {
    await settle(indexedDB.deleteDatabase(DB_NAME));
    const backend = await openDatabase();
    expect(backend).toBe('indexeddb');
    resetBackendForTests();
    const probe = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = probe.transaction(NOTES_STORE).objectStore(NOTES_STORE);
    expect(store.indexNames.contains('position')).toBe(false);
    // And the store itself is there — the fresh-install path creates the
    // full v4 shape.
    expect(probe.objectStoreNames.contains(KV_STORE)).toBe(true);
    probe.close();
  });
});
