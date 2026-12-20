import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { audioCacheDiskFacts, clearAudioCacheDiskTier } from './audio-cache';

/**
 * The disk tier's public face — the module-level facts/clear pair the
 * Settings card and the quota-relief valve call without the player.
 * These read and write the REAL database (padify-music-cache over
 * fake-indexeddb), because that is exactly what the pair does: open the
 * database on their own connection, independent of any AudioCache.
 */

const DB_NAME = 'padify-music-cache';
const STORE = 'audio';

function deleteDatabase(): Promise<void> {
  return new Promise((resolvePromise) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolvePromise();
    request.onerror = () => resolvePromise();
    request.onblocked = () => resolvePromise();
  });
}

/** Seeds the cache database on a raw connection, the way the player's
 *  writes would have — the facts/clear pair must read whatever is there. */
function seed(entries: Array<{ key: string; bytes: number }>): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(STORE, 'readwrite');
      for (const entry of entries) {
        tx.objectStore(STORE).put(
          { blob: new Blob([]), bytes: entry.bytes, at: 1_000 },
          entry.key,
        );
      }
      tx.oncomplete = () => {
        db.close();
        resolvePromise();
      };
      tx.onerror = () => {
        db.close();
        rejectPromise(tx.error ?? new Error('seed failed'));
      };
    };
    request.onerror = () => rejectPromise(request.error ?? new Error('open failed'));
  });
}

beforeEach(async () => {
  await deleteDatabase();
});

describe('audioCacheDiskFacts', () => {
  it('counts tracks and sums their bytes', async () => {
    await seed([
      { key: 't-1', bytes: 4 * 1024 * 1024 },
      { key: 't-2', bytes: 1024 },
    ]);
    await expect(audioCacheDiskFacts()).resolves.toEqual({
      bytes: 4 * 1024 * 1024 + 1024,
      tracks: 2,
    });
  });

  it('an absent database reads as nothing held', async () => {
    await expect(audioCacheDiskFacts()).resolves.toEqual({ bytes: 0, tracks: 0 });
  });

  it('a browser without IndexedDB reads as null', async () => {
    const original = indexedDB;
    vi.stubGlobal('indexedDB', undefined);
    try {
      await expect(audioCacheDiskFacts()).resolves.toBeNull();
      await expect(clearAudioCacheDiskTier()).resolves.toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.stubGlobal('indexedDB', original);
      vi.unstubAllGlobals();
    }
  });
});

describe('clearAudioCacheDiskTier', () => {
  it('empties the tier and reports the bytes it freed', async () => {
    await seed([
      { key: 't-1', bytes: 2 * 1024 * 1024 },
      { key: 't-2', bytes: 3 * 1024 * 1024 },
    ]);
    await expect(clearAudioCacheDiskTier()).resolves.toBe(5 * 1024 * 1024);
    await expect(audioCacheDiskFacts()).resolves.toEqual({ bytes: 0, tracks: 0 });
  });

  it('clearing an already-empty tier frees nothing', async () => {
    await expect(clearAudioCacheDiskTier()).resolves.toBe(0);
  });
});
