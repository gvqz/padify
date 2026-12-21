/**
 * Padify storage — IndexedDB backend (low-level).
 *
 * The app owns a small database:
 *
 *   padify v2
 *     notes → { id, name, html, createdAt, updatedAt, position, deleted }
 *             keyPath 'id' (the 'position' index lived here until v4)
 *     kv    → { key, value }   (localStorage-shaped string values)
 *     attachments → { id, name, mime, size, createdAt, uploaded, blob }
 *             keyPath 'id' — the blob store (voice notes and future
 *             media); deliberately NOT mirrored to localStorage, which
 *             cannot hold blobs. See storage/attachments.ts for the
 *             high-level API and its degradation rules.
 *
 *   padify v3
 *     transcripts → { id, text, model, createdAt }
 *             keyPath 'id' — the voice transcription sidecar, keyed by
 *             the attachment id it belongs to. Derived, device-local
 *             data: the audio bytes sync across devices, the transcript
 *             is re-derivable anywhere (see editor/voice-transcribe.ts),
 *             so it rides neither the cloud sync nor the share story.
 *             See storage/transcripts.ts.
 *
 *   padify v4
 *     The notes store's 'position' INDEX retires. Every reader orders
 *             rows in the memory model (notes.ts sorts by position in
 *             JS); the index was pure write overhead with no query
 *             against it since the storage rework. Fresh installs never
 *             get it; upgraded installs drop it in place (rows are
 *             untouched — only the index goes).
 *
 * The notes record shape intentionally mirrors the cloud rows in
 * server/schema.sql (camelCase here, snake_case there) so the sync layer can
 * keep copying whole records between the two stores without adapters, and
 * deletions are tombstoned rows (deleted=true) exactly like on the server.
 *
 * Everything here is deliberately low-level: open, upgrade, and
 * promise-wrapped transactions. The higher-level semantics — the in-memory
 * mirror, the localStorage fallback, the legacy migration, the compatibility
 * write-through — live in the sibling modules (kv.ts, notes.ts, attachments.ts,
 * index.ts).
 */

export const DB_NAME = 'padify';
export const DB_VERSION = 4;
export const NOTES_STORE = 'notes';
export const KV_STORE = 'kv';
export const ATTACHMENTS_STORE = 'attachments';
export const TRANSCRIPTS_STORE = 'transcripts';

/**
 * Which backend is actually serving reads/writes.
 *
 *  • 'indexeddb'     — the padify database opened fine; it is the source of
 *                      truth and localStorage is only a compatibility mirror.
 *  • 'local-storage' — IndexedDB is unavailable/blocked; the layer degrades
 *                      to localStorage with exactly the pre-migration
 *                      behaviour. Consumers never notice the difference.
 */
export type StorageBackend = 'indexeddb' | 'local-storage';

let db: IDBDatabase | null = null;
let backend: StorageBackend = 'local-storage';

/** The backend the storage layer is currently operating on. */
export function storageBackend(): StorageBackend {
  return backend;
}

/**
 * Opens (and upgrades) the padify database. Never rejects: on any failure it
 * resolves with 'local-storage' so callers can fall back instead of dying.
 */
export function openDatabase(): Promise<StorageBackend> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve('local-storage');
      return;
    }

    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      // Some hardened browsers throw synchronously on access.
      resolve('local-storage');
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(NOTES_STORE)) {
        // v4 shape: no position index — see the header. The store's
        // callers order rows in memory; the index never answered a query.
        database.createObjectStore(NOTES_STORE, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(KV_STORE)) {
        database.createObjectStore(KV_STORE, { keyPath: 'key' });
      }
      // v2 — the blob store. Fresh installs and upgrades share this path.
      if (!database.objectStoreNames.contains(ATTACHMENTS_STORE)) {
        database.createObjectStore(ATTACHMENTS_STORE, { keyPath: 'id' });
      }
      // v3 — the transcription sidecar. Same shared path: a v2 database
      // upgrades in place, a fresh install creates every store in one go.
      if (!database.objectStoreNames.contains(TRANSCRIPTS_STORE)) {
        database.createObjectStore(TRANSCRIPTS_STORE, { keyPath: 'id' });
      }
      // v4 — retire the write-only position index on stores that still
      // carry it (v1–v3 installs). Rows are untouched; only the index
      // goes. Fresh installs created the store without it above, so
      // this is a no-op for them.
      const upgrade = request.transaction;
      const notesStore = upgrade?.objectStore(NOTES_STORE);
      if (notesStore && notesStore.indexNames.contains('position')) {
        notesStore.deleteIndex('position');
      }
    };

    request.onsuccess = () => {
      db = request.result;
      backend = 'indexeddb';

      // A future version of the app may upgrade the schema from another tab;
      // rather than operate on a stale connection, release it and degrade to
      // the fallback for the rest of this page's life.
      db.onversionchange = () => {
        db?.close();
        db = null;
        backend = 'local-storage';
      };

      resolve(backend);
    };

    request.onerror = () => resolve('local-storage');

    request.onblocked = () => {
      // Another tab holds an older connection open. Resolve with the
      // fallback; if the open eventually succeeds anyway that is harmless
      // (the promise has already settled).
      resolve('local-storage');
    };
  });
}

/** Wraps an IDBRequest into a promise. */
export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Resolves when the transaction commits; rejects when it aborts. */
export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * Reads every row of a store. Resolves with [] outside IndexedDB mode;
 * REJECTS when a read fails — a broken read must never look like an
 * empty store (the boot path turns that rejection into a loud,
 * persistent degraded-session warning instead of a wiped-looking pad).
 * This is the same contract writeAll has always had: sync throw and
 * async abort both reject.
 */
export function readAll<T>(storeName: string): Promise<T[]> {
  if (!db || backend !== 'indexeddb') {
    return Promise.resolve([]);
  }
  try {
    const transaction = db.transaction(storeName, 'readonly');
    return requestToPromise<T[]>(transaction.objectStore(storeName).getAll() as IDBRequest<T[]>);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Reads ONE row by its key — a point lookup, not a scan. The blob store's
 * records carry whole ArrayBuffers, so readAll() here would deserialize
 * every attachment's bytes just to find one; this is the O(1) door for
 * get-by-id callers. Resolves with null outside IndexedDB mode; rejects
 * when the read fails, exactly like readAll — the "or null when degraded"
 * contracts of the callers cover the no-backend case, and an error was
 * always able to arrive asynchronously anyway.
 */
export function readOne<T>(storeName: string, key: string): Promise<T | null> {
  if (!db || backend !== 'indexeddb') {
    return Promise.resolve(null);
  }
  try {
    const transaction = db.transaction(storeName, 'readonly');
    const request = transaction.objectStore(storeName).get(key) as IDBRequest<T | undefined>;
    return requestToPromise<T | undefined>(request).then((row) => row ?? null);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Applies puts + deletes in ONE readwrite transaction, so a save is atomic.
 * Rejects only when the transaction actually aborts (quota, corruption);
 * resolves as a no-op outside IndexedDB mode.
 */
export function writeAll(storeName: string, puts: unknown[], deletes: string[]): Promise<void> {
  if (!db || backend !== 'indexeddb') {
    return Promise.resolve();
  }
  try {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    puts.forEach((record) => {
      store.put(record);
    });
    deletes.forEach((key) => {
      store.delete(key);
    });
    return transactionDone(transaction);
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Test hook — closes the connection and resets module state. */
export function resetBackendForTests(): void {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
  db = null;
  backend = 'local-storage';
}

/**
 * Test hook — closes the HANDLE without flipping the backend flag: the
 * module still believes it is on IndexedDB while the connection is dead.
 * This is the dropped-connection shape (the read tests pin that a read
 * through it rejects, never silently resolves empty).
 */
export function closeHandleForTests(): void {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
}
