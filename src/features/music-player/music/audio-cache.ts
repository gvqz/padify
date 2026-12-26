/**
 * The hybrid audio cache — this device's own copy of the songs it has
 * played, so the second listen never asks the internet again.
 *
 * Padify's free playback is a chain of handoffs: the API resolves a
 * googlevideo URL (a yt-dlp pass on the server, with the bot-wall roulette
 * that comes with it), the browser streams it (client bandwidth). Honest
 * costs, but re-paid every time — tonight's fiftieth play of a song this
 * morning repays them all, minus only the server's 3-hour URL cache.
 * This module moves the *bytes* to where they are cheapest: the
 * listener's own device. The AlwaysData host is untouched — a cache-hit
 * play never reaches the resolver at all, which on a free tier is the
 * difference between "a feature" and "a bill".
 *
 * Two tiers, one entry point:
 *
 *   • Memory — a handful of whole-track blobs in RAM, the double buffer
 *     the midpoint prefetch fills: the next queue track's audio is fully
 *     in hand before the current one ends, so the advance is a local
 *     objectURL swap, not a cold stream.
 *   • Disk (IndexedDB, `padify-music-cache`) — the survivor tier. A
 *     track that was prefetched (heard past its midpoint) stays playable
 *     for days: instantly, offline, and without another resolve pass.
 *     googlevideo URLs expire in hours; these bytes do not.
 *
 * The fill policy is deliberately *prefetch-only*: the cache fills when
 * the midpoint prefetch already wanted the next track warm, which means
 * no bytes are fetched twice — the browser would have downloaded them
 * progressively on the advance anyway — and no extra download rides the
 * current track. A first listen streams exactly as before; a repeat is
 * instant. `navigator.connection.saveData` skips the byte prefetch
 * entirely, so a metered listener pays nothing new.
 *
 * Everything here is opportunistic and fail-silent: a missing CORS
 * header, a private-browsing IndexedDB, a vanished quota — each degrades
 * to "stream like we always did", never to an error the player would
 * have to explain to the user.
 */

import { resolveTrackStream, type ResolvedStream } from './client';

/** The resolve input shape the client and the engine already share. */
export interface AudioResolveInput {
  trackId: string;
  title: string;
  artist: string;
  durationMs: number | null;
}

/** One cached track — the blob plus its bookkeeping. */
export interface CachedAudio {
  blob: Blob;
  bytes: number;
  /** Epoch ms of the last lookup or store — the LRU clock. */
  at: number;
}

/** The disk tier's contract, so tests drive a Map instead of IndexedDB. */
export interface AudioDiskStore {
  get(key: string): Promise<CachedAudio | null>;
  put(key: string, entry: CachedAudio): Promise<void>;
  /** Every key with its size and LRU clock, for eviction math. */
  entries(): Promise<Array<{ key: string; bytes: number; at: number }>>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** RAM tier: a whole double-buffered track is ~3-6 MB; 16 MB holds the
 *  playing track and one advance, not a library. The notes own the origin's
 *  memory budget first. */
export const MEMORY_TIER_BYTES = 16 * 1024 * 1024;
/** RAM tier entry ceiling — a cap on bookkeeping, not just bytes. */
export const MEMORY_TIER_MAX_ENTRIES = 8;
/** Disk tier ceiling. A music cache is a convenience beside a notepad,
 *  not the origin's primary tenant; the quota clamp below keeps it well
 *  under the browser's grant. */
export const DISK_TIER_BYTES = 128 * 1024 * 1024;
/** Lower bound on a useful entry — a real bestaudio stream is hundreds
 *  of KB; anything smaller is an error page or a junk response. */
export const MIN_ENTRY_BYTES = 256 * 1024;
/** Upper bound on one entry. A quarter of the disk tier, not the whole
 *  thing (slop ledger: MAX_ENTRY_BYTES used to EQUAL DISK_TIER_BYTES, so
 *  a single "3 hour mix" cache-write evicted every other entry and then
 *  owned the tier alone — the exact fate the comment below promises
 *  against). Typical bestaudio sits ~1 MB per 7 minutes, so 32 MB admits
 *  an easy multi-hour set while one monster can never evict the rest. */
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;

// ---------------------------------------------------------------------------
// The disk tier — a dedicated IndexedDB
// ---------------------------------------------------------------------------

const DB_NAME = 'padify-music-cache';
const DB_VERSION = 1;
const STORE = 'audio';

/**
 * Opens the cache database. A dedicated DB on purpose: the app DB's
 * stores, migrations and eviction are the notes' world; a cache that
 * the browser may quietly reclaim under quota pressure has no business
 * sharing a version number with it.
 */
function openDiskStore(): Promise<AudioDiskStore> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (typeof indexedDB === 'undefined') {
      rejectPromise(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close(); // another tab is upgrading — let it
      const store: AudioDiskStore = {
        get(key) {
          return new Promise((res, rej) => {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).get(key);
            req.onsuccess = () => res((req.result as CachedAudio | undefined) ?? null);
            req.onerror = () => rej(req.error ?? new Error('get failed'));
          });
        },
        put(key, entry) {
          return new Promise((res, rej) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(entry, key);
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error ?? new Error('put failed'));
          });
        },
        entries() {
          return new Promise((res, rej) => {
            const tx = db.transaction(STORE, 'readonly');
            const out: Array<{ key: string; bytes: number; at: number }> = [];
            const req = tx.objectStore(STORE).openCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor) {
                res(out);
                return;
              }
              const value = cursor.value as CachedAudio;
              out.push({ key: String(cursor.key), bytes: value?.bytes ?? 0, at: value?.at ?? 0 });
              cursor.continue();
            };
            req.onerror = () => rej(req.error ?? new Error('scan failed'));
          });
        },
        delete(key) {
          return new Promise((res, rej) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).delete(key);
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error ?? new Error('delete failed'));
          });
        },
        clear() {
          return new Promise((res, rej) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).clear();
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error ?? new Error('clear failed'));
          });
        },
      };
      resolvePromise(store);
    };
    request.onerror = () => rejectPromise(request.error ?? new Error('open failed'));
  });
}

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

/** Injectable seams — the defaults are the real browser. */
export interface AudioCacheDeps {
  resolve?: (input: AudioResolveInput) => Promise<ResolvedStream>;
  fetchBlob?: (url: string) => Promise<Blob | null>;
  /** A store to use instead of IndexedDB (tests); null to simulate a
   *  browser without it. The quota clamp applies either way — the cap
   *  policy is the cache's, not the store's. */
  disk?: AudioDiskStore | null;
  now?: () => number;
  quota?: () => Promise<number | null>;
}

/** True when the device asked for data saver — no speculative bytes. */
function wantsSaveData(): boolean {
  try {
    const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
    return connection?.saveData === true;
  } catch {
    return false;
  }
}

export class AudioCache {
  private readonly memory = new Map<string, CachedAudio>();
  private readonly inflight = new Map<string, Promise<Blob | null>>();
  private readonly resolve: (input: AudioResolveInput) => Promise<ResolvedStream>;
  private readonly fetchBlob: (url: string) => Promise<Blob | null>;
  private readonly now: () => number;
  private readonly quota: () => Promise<number | null>;
  private readonly injectedDisk: AudioDiskStore | null | undefined;

  /** Lazily resolved disk tier; null forever once the environment fails. */
  private disk: AudioDiskStore | null | undefined;
  private diskOpening: Promise<AudioDiskStore | null> | null = null;
  /** Disk ceiling after the quota clamp — computed once. */
  private diskCap: number | null = null;

  constructor(deps: AudioCacheDeps = {}) {
    this.resolve = deps.resolve ?? resolveTrackStream;
    this.fetchBlob = deps.fetchBlob ?? defaultFetchBlob;
    this.now = deps.now ?? Date.now;
    this.quota = deps.quota ?? defaultQuota;
    this.injectedDisk = deps.disk;
  }

  // ---- facts ----------------------------------------------------------------

  /** The memory tier's current footprint (tests + introspection). */
  memoryBytes(): number {
    let total = 0;
    for (const entry of this.memory.values()) total += entry.bytes;
    return total;
  }

  // ---- reads ----------------------------------------------------------------

  /**
   * A track's bytes when this device already holds them: memory first,
   * then disk (promoting the hit into RAM so the next lookup is sync
   * cheap). A hit touches the LRU clock on both tiers.
   */
  async lookup(key: string): Promise<Blob | null> {
    if (!key) return null;
    const hot = this.memory.get(key);
    if (hot) {
      hot.at = this.now();
      return hot.blob;
    }
    const disk = await this.diskStore();
    if (!disk) return null;
    try {
      const entry = await disk.get(key);
      if (!entry) return null;
      this.rememberInMemory(key, entry);
      return entry.blob;
    } catch {
      return null; // a flaky tier reads as "not cached"
    }
  }

  // ---- the fill (prefetch) ----------------------------------------------------

  /**
   * Warms a track: the resolve the player already wanted, plus the bytes
   * the advance would have streamed anyway — kept, so every later play of
   * the song is local. Deduped per track while in flight, skipped when
   * already cached or when the listener asked the browser to save data.
   * Returns the blob when one is in hand, null when nothing was stored —
   * a miss is a "stream like before", never a failure to surface, and
   * never a rejection either.
   */
  warm(input: AudioResolveInput): Promise<Blob | null> {
    const { trackId } = input;
    if (!trackId) return Promise.resolve(null);
    const pending = this.inflight.get(trackId);
    if (pending) return pending;

    const task = this.warmNow(input).catch((): Blob | null => null);
    this.inflight.set(trackId, task);
    void task.then(() => {
      if (this.inflight.get(trackId) === task) this.inflight.delete(trackId);
    });
    return task;
  }

  private async warmNow(input: AudioResolveInput): Promise<Blob | null> {
    const key = input.trackId;
    const cached = await this.lookup(key);
    if (cached) return cached;
    if (wantsSaveData()) return null;

    const stream = await this.resolve(input);
    let blob = await this.fetchBlob(stream.url);
    if (!blob && stream.proxyUrl && stream.proxyUrl !== stream.url) {
      blob = await this.fetchBlob(stream.proxyUrl);
    }
    if (!blob || blob.size < MIN_ENTRY_BYTES || blob.size > MAX_ENTRY_BYTES) return null;

    const entry: CachedAudio = { blob, bytes: blob.size, at: this.now() };
    this.rememberInMemory(key, entry);
    const disk = await this.diskStore();
    if (disk) {
      try {
        await disk.put(key, entry);
        await this.evictDisk(disk);
      } catch {
        /* disk tier failed — the memory copy still serves this session */
      }
    }
    return entry.blob;
  }

  // ---- writes / removal -------------------------------------------------------

  /** Drops a track from both tiers — the corrupt-blob recovery path. */
  drop(key: string): void {
    if (!key) return;
    this.memory.delete(key);
    this.diskStore()
      .then((disk) => (disk ? disk.delete(key).catch(() => undefined) : undefined))
      .catch(() => undefined);
  }

  /** Empties both tiers — the Settings card and the quota-relief valve
   *  call the module-level clearAudioCacheDiskTier() sibling below. */
  async clear(): Promise<void> {
    this.memory.clear();
    const disk = await this.diskStore();
    if (disk) await disk.clear().catch(() => undefined);
  }

  // ---- internals ---------------------------------------------------------------

  private rememberInMemory(key: string, entry: CachedAudio): void {
    if (entry.bytes > MAX_ENTRY_BYTES) return; // never RAM-pin a monster
    this.memory.set(key, entry);
    this.evictMemory();
  }

  /** Evicts least-recently-used memory entries until both caps hold. */
  private evictMemory(): void {
    while (this.memory.size > MEMORY_TIER_MAX_ENTRIES || this.memoryBytes() > MEMORY_TIER_BYTES) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.memory) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.memory.delete(oldestKey);
    }
  }

  /** The disk tier: injected or opened, clamped once, never retried
   *  after a failure. */
  private diskStore(): Promise<AudioDiskStore | null> {
    if (this.disk !== undefined) return Promise.resolve(this.disk);
    if (!this.diskOpening) {
      const open =
        this.injectedDisk !== undefined
          ? Promise.resolve<AudioDiskStore | null>(this.injectedDisk)
          : openDiskStore();
      this.diskOpening = open
        .then(async (store) => {
          this.disk = store;
          if (store) await this.clampDiskCap(store);
          return store;
        })
        .catch(() => {
          this.disk = null; // private mode, ancient browser, user blocked it
          return null;
        });
    }
    return this.diskOpening;
  }

  /**
   * Resolves the disk ceiling: the default cap, clamped to what the
   * browser actually grants this origin (estimate), with a floor so a
   * stingy quota still leaves the tier meaningful.
   */
  private async clampDiskCap(disk: AudioDiskStore): Promise<void> {
    let cap = DISK_TIER_BYTES;
    try {
      const quota = await this.quota();
      if (quota !== null && Number.isFinite(quota) && quota > 0) {
        cap = Math.min(cap, Math.floor(quota * 0.25));
        cap = Math.max(cap, 32 * 1024 * 1024);
      }
    } catch {
      /* no estimate — the default cap stands */
    }
    this.diskCap = cap;
    await this.evictDisk(disk).catch(() => undefined);
  }

  /** LRU eviction on disk — oldest entries go until the ceiling holds. */
  private async evictDisk(disk: AudioDiskStore): Promise<void> {
    const cap = this.diskCap ?? DISK_TIER_BYTES;
    let entries = await disk.entries();
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (total <= cap) return;
    entries = entries.slice().sort((a, b) => a.at - b.at);
    for (const entry of entries) {
      if (total <= cap) break;
      await disk.delete(entry.key);
      total -= entry.bytes;
    }
  }
}

/** fetch with honest failure — a non-OK response or a CORS wall is null. */
async function defaultFetchBlob(url: string): Promise<Blob | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) return null;
    return await response.blob();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The disk tier's public face — for the Settings card and the quota-relief
// valve, which read and clear these bytes without the player. They open
// the same database the player's cache uses, on their own connection:
// IndexedDB allows it, and the running player's memory tier (RAM only)
// is untouched by a disk clear.
// ---------------------------------------------------------------------------

/** The disk tier's footprint, or null when the database cannot be read. */
export async function audioCacheDiskFacts(): Promise<{ bytes: number; tracks: number } | null> {
  try {
    const store = await openDiskStore();
    const entries = await store.entries();
    return {
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      tracks: entries.length,
    };
  } catch {
    return null; // no IndexedDB (private mode, tests) — nothing held
  }
}

/** Empties the disk tier; resolves with the bytes it freed. */
export async function clearAudioCacheDiskTier(): Promise<number> {
  try {
    const store = await openDiskStore();
    const entries = await store.entries();
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    await store.clear();
    return bytes;
  } catch {
    return 0; // nothing to free, nothing to report
  }
}

/** The origin's quota when the browser will say. */
async function defaultQuota(): Promise<number | null> {
  try {
    const storage = (navigator as { storage?: { estimate?: () => Promise<{ quota?: number }> } })
      .storage;
    if (!storage?.estimate) return null;
    const estimate = await storage.estimate();
    return typeof estimate.quota === 'number' ? estimate.quota : null;
  } catch {
    return null;
  }
}
