/**
 * The degraded boot, pinned. A failed notes read at boot used to look
 * exactly like an empty store: an empty pad, a minted tab, silence — the
 * most alarming lie the storage layer could tell. The boot path now
 * catches the rejection, reports the session-terminal 'unreadable'
 * health (the save chip carries it persistently), hydrates an empty
 * model, and — critically — does NOT reconcile from the localStorage
 * mirror: the mirror is a bounded-cadence backup, and healing the
 * database from it here would clobber whatever fresher rows the unread
 * store still holds. Only a reload gets to decide the truth.
 *
 * ./idb is mocked so the NOTES read rejects while the rest of the boot
 * behaves — the exact interleaving the degraded path exists for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';

const idbMock = vi.hoisted(() => ({
  openDatabase: vi.fn(),
  readAll: vi.fn(),
  readOne: vi.fn(),
  writeAll: vi.fn(),
  resetBackendForTests: vi.fn(),
  storageBackend: vi.fn(),
}));

vi.mock('./idb', () => ({
  NOTES_STORE: 'notes',
  KV_STORE: 'kv',
  ATTACHMENTS_STORE: 'attachments',
  TRANSCRIPTS_STORE: 'transcripts',
  DB_NAME: 'padify',
  DB_VERSION: 3,
  openDatabase: idbMock.openDatabase,
  readAll: idbMock.readAll,
  readOne: idbMock.readOne,
  writeAll: idbMock.writeAll,
  resetBackendForTests: idbMock.resetBackendForTests,
  storageBackend: idbMock.storageBackend,
}));

import { loadNotes, storageReady, resetStorageForTests, sweptTrashIds } from './index';
import { resetPersistenceForTests, storageSaveHealth } from './persistence';
import type { KvRow } from './kv';
import type { NoteRecord } from './notes';

/** A realistic kv row so reconcile paths have something to chew on. */
function kvRow(key: string, value: string): KvRow {
  return { key, value, v: 1 };
}

describe('boot — the degraded notes read', () => {
  beforeEach(() => {
    resetStorageForTests();
    resetPersistenceForTests();
    vi.clearAllMocks();
    localStorage.clear();
    idbMock.openDatabase.mockResolvedValue('indexeddb');
    idbMock.storageBackend.mockReturnValue('indexeddb');
    // kv reads succeed; the notes read is the one that dies.
    idbMock.readAll.mockImplementation(async (storeName: string) =>
      storeName === 'kv' ? [kvRow('mode', 'dark')] : [],
    );
    idbMock.readOne.mockResolvedValue(null);
    idbMock.writeAll.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetStorageForTests();
    resetPersistenceForTests();
  });

  it('boots a degraded session instead of dying or lying', async () => {
    const readFailure = new Error('transaction dead');
    idbMock.readAll.mockImplementation(async (storeName: string) => {
      if (storeName === 'notes') {
        throw readFailure;
      }
      return [kvRow('mode', 'dark')];
    });

    const backend = await storageReady();

    // The boot RESOLVES (the shell lives) and reports the real backend.
    expect(backend).toBe('indexeddb');
    // The health signal is the session-terminal unreadable state — what
    // the save chip turns into the persistent "reload the page" warning.
    expect(storageSaveHealth()).toEqual({ state: 'unreadable', detail: 'transaction dead' });
    // The model is honest about what it knows: nothing.
    const snapshot = await loadNotes();
    expect(snapshot.tabs).toEqual([]);
    expect(snapshot.trashed).toEqual([]);
    expect(sweptTrashIds()).toEqual([]);
  });

  it('does NOT heal from the mirror on a degraded read — the unread rows outrank a stale backup', async () => {
    idbMock.readAll.mockImplementation(async (storeName: string) => {
      if (storeName === 'notes') {
        throw new Error('transaction dead');
      }
      return [];
    });
    // The legacy mirror carries rows — the torn-write rescue would
    // normally import them. On a degraded read it must not.
    localStorage.setItem(
      'padifyTabs',
      JSON.stringify([
        {
          id: 'tab-mirror0001',
          name: 'Mirror row',
          html: '<p>stale backup</p>',
          createdAt: 1,
          updatedAt: 1,
          position: 0,
        },
      ]),
    );

    await storageReady();

    const snapshot = await loadNotes();
    expect(snapshot.tabs).toEqual([]);
    // The heal save that normally follows a reconcile never ran.
    expect(idbMock.writeAll).not.toHaveBeenCalled();
  });

  it('a kv read failure alone stays quiet — settings survive via the mirror', async () => {
    idbMock.readAll.mockImplementation(async (storeName: string) => {
      if (storeName === 'kv') {
        throw new Error('kv dead');
      }
      return [] as NoteRecord[];
    });
    localStorage.setItem('mode', 'dark');

    const backend = await storageReady();

    expect(backend).toBe('indexeddb');
    // Not unreadable — the notes are fine; settings fall back to the
    // localStorage mirror (reconcileKv imported 'mode').
    expect(storageSaveHealth()).toEqual({ state: 'healthy' });
  });

  it('a healthy read boots healthy (the guard is not a veto)', async () => {
    const row: NoteRecord = {
      id: 'tab-healthy001',
      name: 'Healthy',
      content: '<p>fine</p>',
      createdAt: 1,
      updatedAt: 1,
      position: 0,
      deleted: false,
      v: 3,
    };
    idbMock.readAll.mockImplementation(async (storeName: string) =>
      storeName === 'notes' ? [row] : [kvRow('mode', 'dark')],
    );

    const backend = await storageReady();

    expect(backend).toBe('indexeddb');
    expect(storageSaveHealth()).toEqual({ state: 'healthy' });
    const snapshot = await loadNotes();
    expect(snapshot.tabs.map((tab) => tab.id)).toEqual(['tab-healthy001']);
  });
});
