import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENGINE_CACHE_NAME,
  clearEngineModelCache,
  engineModelCacheFacts,
} from './transcribe-model-cache';

/**
 * The engine model cache's public face, pinned against a fake Cache
 * Storage: the facts count files and sum their stored content-length
 * (never reading the model bytes), everything degrades to null/silent
 * when the Cache API is missing or locked, and clear drops the whole
 * bucket.
 */

interface FakeEntry {
  url: string;
  bytes: number;
}

function makeCaches(entries: FakeEntry[], locked = false) {
  const buckets = new Map<string, FakeEntry[]>(
    entries.length ? [[ENGINE_CACHE_NAME, entries]] : [],
  );
  const caches = {
    has: vi.fn(async (name: string) => buckets.has(name) && !locked),
    open: vi.fn(async (name: string) => {
      if (locked) {
        throw new DOMException('locked', 'SecurityError');
      }
      if (!buckets.has(name)) {
        throw new DOMException('cache not found', 'NotFoundError');
      }
      const bucket = buckets.get(name)!;
      return {
        matchAll: vi.fn(async () =>
          bucket.map((entry) => ({
            headers: new Headers({ 'content-length': String(entry.bytes) }),
          })),
        ),
      };
    }),
    delete: vi.fn(async (name: string) => buckets.delete(name)),
  };
  return { caches, buckets };
}

const originalCaches = (globalThis as { caches?: unknown }).caches;

beforeEach(() => {
  vi.stubGlobal('caches', makeCaches([]).caches);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalCaches === undefined) {
    delete (globalThis as { caches?: unknown }).caches;
  } else {
    (globalThis as { caches?: unknown }).caches = originalCaches;
  }
});

describe('engineModelCacheFacts', () => {
  it('counts files and sums the stored content-length', async () => {
    const { caches } = makeCaches([
      { url: 'whisper-base/onnx/encoder.onnx', bytes: 40 * 1024 * 1024 },
      { url: 'whisper-base/config.json', bytes: 2048 },
    ]);
    vi.stubGlobal('caches', caches);
    const facts = await engineModelCacheFacts();
    expect(facts).toEqual({ bytes: 40 * 1024 * 1024 + 2048, files: 2 });
  });

  it('an absent bucket reads as null', async () => {
    expect(await engineModelCacheFacts()).toBeNull();
  });

  it('a locked cache reads as null, never an error', async () => {
    const { caches } = makeCaches([{ url: 'x', bytes: 1 }], true);
    vi.stubGlobal('caches', caches);
    expect(await engineModelCacheFacts()).toBeNull();
  });

  it('no Cache API reads as null', async () => {
    delete (globalThis as { caches?: unknown }).caches;
    expect(await engineModelCacheFacts()).toBeNull();
    await expect(clearEngineModelCache()).resolves.toBeUndefined();
  });
});

describe('clearEngineModelCache', () => {
  it('drops the whole bucket', async () => {
    const { caches, buckets } = makeCaches([{ url: 'x', bytes: 5 }]);
    vi.stubGlobal('caches', caches);
    await clearEngineModelCache();
    expect(buckets.has(ENGINE_CACHE_NAME)).toBe(false);
  });

  it('is silent when there is nothing to drop', async () => {
    await clearEngineModelCache(); // absent bucket — resolves quietly
  });
});
