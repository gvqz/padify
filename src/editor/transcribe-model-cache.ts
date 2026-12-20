/**
 * The transcription engine's model cache — the bytes transformers.js
 * leaves in the browser's Cache Storage.
 *
 * Whisper models are opt-in downloads (42 MB quick, 77 MB standard,
 * 250 MB accurate, 1.6 GB max — see transcribe-models.ts), and
 * transformers.js keeps every one it ever fetched in a Cache Storage
 * bucket named `transformers-cache` (its own default — verified against
 * @huggingface/transformers 3.8.1's `caches.open('transformers-cache')`
 * call). Switching rungs downloads the new model and keeps the old one;
 * until this module existed nothing ever removed them.
 *
 * Cache Storage and the notes' IndexedDB share one origin quota, so an
 * unmanaged model bucket eventually crowds the notes themselves. The
 * Settings card shows these bytes and clears them on demand
 * (ui/local-usage.ts); the notes layer's quota-relief valve clears them
 * under pressure (storage/persistence.ts). Clearing never breaks a
 * running transcription — the worker holds its pipeline in memory; the
 * next Transcribe click re-downloads on demand.
 *
 * Everything here degrades to "nothing held": a browser without the
 * Cache API (private mode, tests without a stub) reads as null, never
 * as an error.
 */

/** The bucket transformers.js opens — spelled here once, beside its users. */
export const ENGINE_CACHE_NAME = 'transformers-cache';

/** What the engine holds on this device. */
export interface EngineCacheFacts {
  bytes: number;
  files: number;
}

/**
 * The cached model files' footprint, or null when the bucket is absent
 * (never downloaded) or the Cache API is unavailable. Sizes come from
 * the stored responses' content-length — the entries are HF CDN
 * responses, which always carry it — so counting never reads the model
 * bytes themselves into memory.
 */
export async function engineModelCacheFacts(): Promise<EngineCacheFacts | null> {
  if (typeof caches === 'undefined') {
    return null;
  }
  try {
    const has = await caches.has(ENGINE_CACHE_NAME);
    if (!has) {
      return null;
    }
    const cache = await caches.open(ENGINE_CACHE_NAME);
    const responses = await cache.matchAll();
    let bytes = 0;
    for (const response of responses) {
      bytes += Number(response.headers.get('content-length') ?? 0) || 0;
    }
    return { bytes, files: responses.length };
  } catch {
    return null; // a visible-but-locked cache reads as "nothing held"
  }
}

/**
 * Drops the whole model bucket. Fail-silent by design — a locked cache
 * just keeps its bytes, and the next fetch refills whatever the engine
 * needs.
 */
export async function clearEngineModelCache(): Promise<void> {
  if (typeof caches === 'undefined') {
    return;
  }
  try {
    await caches.delete(ENGINE_CACHE_NAME);
  } catch {
    /* nothing to do — the bucket stays, and so does the app */
  }
}
