/**
 * Padify storage layer — IndexedDB with an in-memory synchronous mirror.
 *
 * Architecture (one paragraph): the app opens the `padify` IndexedDB
 * database at boot, migrates any pre-existing localStorage data into it, and
 * hydrates everything into an in-memory mirror. From then on:
 *
 *  • Reads  are synchronous, served from the mirror — every consumer keeps
 *    the exact localStorage call shape (stateGet/stateSet/stateRemove) or
 *    the TabManager snapshot (loadNotes/saveNotes), so no call site needed
 *    restructuring.
 *  • Writes update the mirror immediately and land in IndexedDB shortly
 *    after via coalesced transactions (write-behind). Notes persist
 *    per-record — only rows whose updatedAt/name/position actually changed
 *    are written, replacing the old whole-blob JSON.stringify per
 *    keystroke.
 *  • If IndexedDB is unavailable (blocked, disabled, private-mode oddities),
 *    the layer falls back to localStorage with byte-for-byte the
 *    pre-migration behaviour. Consumers never know.
 *
 * Boot order contract: main.ts kicks storageReady() at module evaluation;
 * app.ts and the white-noise player await it in their ready handlers before
 * touching any state, and the music player is constructed only after. See
 * docs in each module.
 *
 * The 2026-09 storage rollout's compatibility mirror and one-time legacy
 * import are amputated (STORAGE-AMPUTATION.md, tranche 2, shipped
 * 2026-12-25); the fallback backend stays forever.
 */

import {
  NOTES_STORE,
  openDatabase,
  readAll,
  resetBackendForTests,
  storageBackend,
  KV_STORE,
  type StorageBackend,
} from './idb';
import {
  flushKv,
  hydrateKv,
  onKvDrained,
  reconcileKv,
  resetKvForTests,
  stateGet,
  stateRemove,
  stateSet,
  type KvRow,
} from './kv';
import {
  ACTIVE_TAB_KEY,
  hasPendingNoteWrites,
  hydrateNotes,
  loadNotes,
  onNotesDrained,
  purgeNoteRecords,
  readNoteConflict,
  resetNotesForTests,
  saveNotes,
  sweptTrashIds,
  whenNotesIdle,
  type NoteConflictRecord,
  type NoteRecord,
  type NotesSnapshot,
  type StoredNoteTab,
  type TrashedNote,
} from './notes';
import { reportNotesUnreadable } from './persistence';

export { stateGet, stateSet, stateRemove, storageBackend, type StorageBackend, onKvDrained };
export {
  ACTIVE_TAB_KEY,
  hasPendingNoteWrites,
  loadNotes,
  onNotesDrained,
  purgeNoteRecords,
  readNoteConflict,
  saveNotes,
  sweptTrashIds,
  whenNotesIdle,
  type NoteConflictRecord,
  type NotesSnapshot,
  type StoredNoteTab,
  type TrashedNote,
};

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

let bootPromise: Promise<StorageBackend> | null = null;

/**
 * Boots the storage layer: opens the database, hydrates the mirrors.
 * Idempotent — every consumer can call it freely. main.ts kicks it at
 * module evaluation so the IndexedDB open starts as early as possible;
 * ready handlers await it before reading any state.
 */
export function storageReady(): Promise<StorageBackend> {
  if (!bootPromise) {
    bootPromise = boot();
  }
  return bootPromise;
}

async function boot(): Promise<StorageBackend> {
  const backend = await openDatabase();

  if (backend === 'indexeddb') {
    // The kv read failing is the least-precious failure: settings fall
    // back to defaults, and the localStorage reconcile right below
    // recovers the freshest values anyway. It must not take the notes
    // down with it.
    try {
      hydrateKv(await readAll<KvRow>(KV_STORE));
    } catch (error) {
      console.warn('[storage] kv read failed — continuing from the mirror', error);
    }

    // The newest kv operation per key may live only in localStorage (a
    // flush that died with the page) — reconcile before anything reads.
    if (reconcileKv()) {
      await flushKv();
    }

    // THE EMPTY-STORE LIE, retired: a failed notes read used to look
    // exactly like "no data" (an empty pad, a minted tab, silence). A
    // rejection now boots a DEGRADED session instead — empty model, the
    // persistent unreadable warning on the save chip. Only a reload gets
    // to decide the truth.
    try {
      hydrateNotes(await readAll<NoteRecord>(NOTES_STORE));
    } catch (error) {
      reportNotesUnreadable(error);
      hydrateNotes([]);
      console.warn(
        '[storage] notes read failed — degraded session: your notes are still saved, reload the page',
        error,
      );
    }

    // The trash retention sweep ran inside hydrate — retire its rows from
    // the database right now instead of waiting for the first save.
    const swept = sweptTrashIds();
    if (swept.length > 0) {
      purgeNoteRecords(swept);
      console.info(`[storage] trash sweep: retired ${swept.length} note(s) past retention`);
    }
  }

  // Best-effort flush when the page goes away — coalesced kv writes land
  // before the process dies.
  // (Guarded for non-window environments: web workers, tests, SSR probes.)
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushPendingWrites);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingWrites();
      }
    });
  }

  console.info(`[storage] backend: ${backend}`);
  return backend;
}

/** Pagehide/visibility hook — public for completeness. */
export function flushPendingWrites(): void {
  // Late captures first: the app's editor flush must land in the model (and
  // its saveNotes must be queued) BEFORE the kv/mirror drains run, or the
  // last ~900ms of typing dies with the page.
  for (const hook of preFlushHooks) {
    try {
      hook();
    } catch {
      /* a failing capture must not block the drain */
    }
  }
  void flushKv();
}

/**
 * Registers a callback that runs at the top of every unload flush, before
 * the kv batches and the notes mirror drain. The app uses this to capture
 * the live editor into the model — closing the ~500ms input + 400ms
 * persist debounce window that a page kill would otherwise swallow.
 * Registration order vs. the pagehide listeners above doesn't matter; the
 * hook list is drained inside flushPendingWrites itself.
 */
export function registerPreFlushHook(hook: () => void): void {
  preFlushHooks.add(hook);
}

const preFlushHooks = new Set<() => void>();

/** Test hook — full reset (call before booting between tests). */
export function resetStorageForTests(): void {
  bootPromise = null;
  resetBackendForTests();
  resetKvForTests();
  resetNotesForTests();
}
