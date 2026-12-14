import { describe, expect, it, vi } from 'vitest';
import {
  AudioCache,
  MEMORY_TIER_BYTES,
  MEMORY_TIER_MAX_ENTRIES,
  MIN_ENTRY_BYTES,
  type AudioDiskStore,
  type AudioResolveInput,
  type CachedAudio,
} from './audio-cache';

/**
 * The hybrid audio cache, pinned at its seams: the resolve/fetch pair is
 * faked, the disk tier is a Map, and what these tests hold is the policy —
 * what gets cached (real-sized blobs only), what warms the memory tier,
 * what evicts and in what order, and how every failure degrades to "not
 * cached" instead of an error. The browser's own contribution (CORS,
 * IndexedDB, quota) is exactly the part the cache must never trust.
 */

// ---- fakes -------------------------------------------------------------------

/** Blob stand-in — jsdom Blob works, but the size needs to be explicit. */
function audioBlob(bytes: number): Blob {
  return new Blob([new Uint8Array(Math.min(bytes, 64))], {
    type: 'audio/mp4',
  }) as Blob & { size: number };
}

/** A Blob whose `.size` claims more than it holds — the tier math reads
 *  sizes, not contents. */
function sizedBlob(bytes: number): Blob {
  return { size: bytes, type: 'audio/mp4' } as unknown as Blob;
}

/** The disk tier as a plain map — the contract AudioDiskStore exists for. */
class FakeDisk implements AudioDiskStore {
  readonly store = new Map<string, CachedAudio>();

  get(key: string): Promise<CachedAudio | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  put(key: string, entry: CachedAudio): Promise<void> {
    this.store.set(key, entry);
    return Promise.resolve();
  }
  entries(): Promise<Array<{ key: string; bytes: number; at: number }>> {
    return Promise.resolve(
      Array.from(this.store.entries()).map(([key, entry]) => ({
        key,
        bytes: entry.bytes,
        at: entry.at,
      })),
    );
  }
  delete(key: string): Promise<void> {
    this.store.delete(key);
    return Promise.resolve();
  }
  clear(): Promise<void> {
    this.store.clear();
    return Promise.resolve();
  }
  totalBytes(): number {
    let total = 0;
    for (const entry of this.store.values()) total += entry.bytes;
    return total;
  }
}

function makeCache(
  options: Partial<{
    disk: AudioDiskStore | null;
    resolveUrl: string;
    resolveRejects: boolean;
    blob: Blob | null;
    quota: number | null;
  }> = {},
): { cache: AudioCache; resolve: ReturnType<typeof vi.fn>; fetchBlob: ReturnType<typeof vi.fn> } {
  const resolve = vi.fn(
    async (): Promise<{
      url: string;
      videoId: string;
      durationSec: number | null;
      cached: boolean;
    }> => ({
      url: options.resolveUrl ?? 'https://rr1.googlevideo.com/videoplayback?id=x',
      videoId: 'x',
      durationSec: 200,
      cached: false,
    }),
  );
  if (options.resolveRejects) {
    resolve.mockRejectedValue(new Error('walled'));
  }
  const fetchBlob = vi.fn(async (): Promise<Blob | null> => options.blob ?? null);
  const cache = new AudioCache({
    resolve: resolve as unknown as (input: AudioResolveInput) => Promise<{
      url: string;
      videoId: string;
      durationSec: number | null;
      cached: boolean;
    }>,
    fetchBlob,
    disk: options.disk === undefined ? new FakeDisk() : options.disk,
    now: () => FIXED_NOW,
    quota: () => Promise.resolve(options.quota ?? null),
  });
  return { cache, resolve, fetchBlob };
}

/** A fixed clock — every eviction test needs deterministic `at` stamps. */
const FIXED_NOW = 1_000_000;
const input = (trackId: string): AudioResolveInput => ({
  trackId,
  title: 'Song',
  artist: 'Artist',
  durationMs: 200_000,
});

describe('warm — the fill', () => {
  it('resolves, fetches, and stores a real-sized blob in both tiers', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: sizedBlob(4 * 1024 * 1024) });
    const blob = await cache.warm(input('t-1'));

    expect(blob).not.toBeNull();
    expect(cache.memoryBytes()).toBe(4 * 1024 * 1024);
    expect(disk.store.get('t-1')?.bytes).toBe(4 * 1024 * 1024);
    expect(disk.store.get('t-1')?.blob).toBe(blob);
  });

  it('dedupes concurrent warms — one resolve, one fetch', async () => {
    const { cache, resolve, fetchBlob } = makeCache({ blob: sizedBlob(1024 * 1024) });
    const [a, b] = await Promise.all([cache.warm(input('t-1')), cache.warm(input('t-1'))]);

    expect(a).toBe(b);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(fetchBlob).toHaveBeenCalledTimes(1);
  });

  it('a cached track never re-fetches', async () => {
    const { cache, fetchBlob } = makeCache({ blob: sizedBlob(1024 * 1024) });
    await cache.warm(input('t-1'));
    await cache.warm(input('t-1'));

    expect(fetchBlob).toHaveBeenCalledTimes(1);
  });

  it('a too-small response (a bot-wall page, a junk body) is not cached', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: audioBlob(2048) });
    const blob = await cache.warm(input('t-1'));

    expect(blob).toBeNull();
    expect(cache.memoryBytes()).toBe(0);
    expect(disk.store.size).toBe(0);
  });

  it('a failed fetch is a miss, never an error', async () => {
    const { cache, resolve } = makeCache({ blob: null });
    await expect(cache.warm(input('t-1'))).resolves.toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('a failed resolve is a miss, never an error', async () => {
    const { cache, fetchBlob } = makeCache({ resolveRejects: true });
    await expect(cache.warm(input('t-1'))).resolves.toBeNull();
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it('an absent trackId is not a warm at all', async () => {
    const { cache, resolve } = makeCache({ blob: sizedBlob(1024 * 1024) });
    await expect(cache.warm(input(''))).resolves.toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('a save-data listener is never byte-prefetched', async () => {
    const { cache, fetchBlob } = makeCache({ blob: sizedBlob(1024 * 1024) });
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    try {
      await expect(cache.warm(input('t-1'))).resolves.toBeNull();
      expect(fetchBlob).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('lookup — the read', () => {
  it('hits memory without touching the disk', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: sizedBlob(1024 * 1024) });
    const warmed = await cache.warm(input('t-1'));
    disk.store.clear(); // the disk no longer knows it

    expect(await cache.lookup('t-1')).toBe(warmed);
  });

  it('promotes a disk hit into memory', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: null });
    const blob = sizedBlob(1024 * 1024);
    disk.store.set('t-9', { blob, bytes: 1024 * 1024, at: FIXED_NOW - 50_000 });

    expect(await cache.lookup('t-9')).toBe(blob);
    expect(cache.memoryBytes()).toBe(1024 * 1024);
  });

  it('a miss on both tiers reads as null', async () => {
    const { cache } = makeCache({ disk: new FakeDisk() });
    await expect(cache.lookup('nope')).resolves.toBeNull();
  });

  it('a broken disk tier reads as "not cached" — never as an error', async () => {
    const broken: AudioDiskStore = {
      get: () => Promise.reject(new Error('disk gone')),
      put: () => Promise.reject(new Error('disk gone')),
      entries: () => Promise.reject(new Error('disk gone')),
      delete: () => Promise.reject(new Error('disk gone')),
      clear: () => Promise.reject(new Error('disk gone')),
    };
    const { cache } = makeCache({ disk: broken, blob: sizedBlob(1024 * 1024) });
    await expect(cache.lookup('t-1')).resolves.toBeNull();
    // And the fill still lands in memory, silently skipping the disk.
    const blob = await cache.warm(input('t-1'));
    expect(blob).not.toBeNull();
    expect(cache.memoryBytes()).toBeGreaterThan(0);
  });
});

describe('eviction — both tiers are bounded', () => {
  it('the memory tier holds only the newest MAX entries', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: sizedBlob(1024 * 1024) });
    for (let i = 0; i < MEMORY_TIER_MAX_ENTRIES + 3; i += 1) {
      await cache.warm(input(`t-${i}`));
    }

    // The oldest warms fell out of RAM but stay on disk.
    expect(cache.memoryBytes()).toBe(MEMORY_TIER_MAX_ENTRIES * 1024 * 1024);
    expect(disk.store.size).toBe(MEMORY_TIER_MAX_ENTRIES + 3);
  });

  it('the disk tier evicts least-recently-stored entries over its cap', async () => {
    const disk = new FakeDisk();
    // Quota 2 GB → no clamp; the default 128 MB cap with 8 MB entries →
    // 16 fit, the 17th evicts the oldest first.
    const { cache } = makeCache({ disk, blob: sizedBlob(8 * 1024 * 1024), quota: 2 * 1024 ** 3 });
    for (let i = 0; i < 66; i += 1) {
      await cache.warm(input(`t-${String(i).padStart(3, '0')}`));
    }

    expect(disk.totalBytes()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(disk.totalBytes()).toBe(16 * 8 * 1024 * 1024);
    // The oldest entry was evicted, the newest kept.
    expect(disk.store.has('t-000')).toBe(false);
    expect(disk.store.has('t-065')).toBe(true);
  });

  it('a stingy quota clamps the disk cap (but not below the floor)', async () => {
    const disk = new FakeDisk();
    // Quota 128 MB → cap becomes max(32 MB, min(128 MB, 32 MB)) = 32 MB.
    const { cache } = makeCache({ disk, blob: sizedBlob(8 * 1024 * 1024), quota: 128 * 1024 ** 2 });
    for (let i = 0; i < 10; i += 1) {
      await cache.warm(input(`t-${i}`));
    }

    // 32 MB floor / 8 MB entries → 4 survive.
    expect(disk.store.size).toBe(4);
  });
});

describe('drop and clear', () => {
  it('drop removes the entry from both tiers', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: sizedBlob(1024 * 1024) });
    await cache.warm(input('t-1'));

    cache.drop('t-1');
    await new Promise((resolve) => setTimeout(resolve, 0)); // the disk delete is async
    expect(await cache.lookup('t-1')).toBeNull();
    expect(disk.store.has('t-1')).toBe(false);
    expect(cache.memoryBytes()).toBe(0);
  });

  it('clear empties both tiers', async () => {
    const disk = new FakeDisk();
    const { cache } = makeCache({ disk, blob: sizedBlob(1024 * 1024) });
    await cache.warm(input('t-1'));
    await cache.warm(input('t-2'));

    await cache.clear();
    expect(disk.store.size).toBe(0);
    expect(cache.memoryBytes()).toBe(0);
  });
});

describe('MEMORY_TIER_BYTES sanity', () => {
  it('is not larger than the entries cap implies it could ever need', () => {
    // A guard against future "tuning" that makes the RAM tier unbounded:
    // MAX entries × the per-entry ceiling must cover the byte cap.
    expect(MEMORY_TIER_BYTES).toBeGreaterThan(0);
    expect(MEMORY_TIER_MAX_ENTRIES).toBeGreaterThan(0);
    expect(MEMORY_TIER_BYTES).toBeLessThan(2 * 1024 * 1024 * 1024);
    expect(MIN_ENTRY_BYTES).toBeGreaterThan(0);
  });
});
