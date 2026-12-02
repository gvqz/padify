import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetStorageForTests, storageReady } from './index';
import { putAttachment } from './attachments';
import {
  clearTranscripts,
  deleteTranscript,
  getTranscript,
  listTranscripts,
  putTranscript,
  sweepOrphanTranscripts,
  type TranscriptRecord,
} from './transcripts';

/**
 * The transcription sidecar, pinned: keyed by the attachment id, honest
 * under degradation (no IndexedDB → nothing is kept or answered), and
 * the orphan sweep (a transcript whose recording is gone is gone too).
 */

function record(id: string, text = 'heard words'): TranscriptRecord {
  return { id, text, model: 'test-model', createdAt: Date.now() };
}

beforeEach(async () => {
  resetStorageForTests();
  await storageReady();
  await clearTranscripts(); // the fake DB persists within a file
});

afterEach(() => {
  resetStorageForTests();
});

describe('transcripts store', () => {
  it('stores, reads and replaces one transcript per attachment', async () => {
    expect(await putTranscript(record('att-1'))).toBe(true);
    expect((await getTranscript('att-1'))?.text).toBe('heard words');

    // A re-transcription replaces the row — one transcript per id.
    await putTranscript(record('att-1', 'better hearing'));
    expect((await getTranscript('att-1'))?.text).toBe('better hearing');
    expect(await listTranscripts()).toHaveLength(1);
  });

  it('answers null for an unknown id and deletes on demand', async () => {
    await putTranscript(record('att-2'));
    expect(await getTranscript('att-nope')).toBeNull();
    await deleteTranscript('att-2');
    expect(await getTranscript('att-2')).toBeNull();
  });

  it('lists oldest first regardless of write order', async () => {
    const older = record('att-a', 'older');
    older.createdAt = 1_000;
    const newer = record('att-b', 'newer');
    newer.createdAt = 2_000;
    await putTranscript(newer);
    await putTranscript(older);
    const rows = await listTranscripts();
    expect(rows.map((row) => row.id)).toEqual(['att-a', 'att-b']);
  });

  it('sweeps transcripts whose attachment is gone, keeps the rest', async () => {
    await putAttachment(
      { id: 'att-live', name: 'live.webm', mime: 'audio/webm', size: 10 },
      new Blob(['x']),
    );
    await putTranscript(record('att-live', 'kept'));
    await putTranscript(record('att-dead', 'orphan'));
    await putTranscript(record('att-also-dead', 'orphan too'));

    expect(await sweepOrphanTranscripts()).toBe(2);
    expect((await getTranscript('att-live'))?.text).toBe('kept');
    expect(await getTranscript('att-dead')).toBeNull();
    // A second sweep is a no-op — the store is already consistent.
    expect(await sweepOrphanTranscripts()).toBe(0);
  });

  it('sweeps nothing when the store is empty (and does not scan)', async () => {
    expect(await sweepOrphanTranscripts()).toBe(0);
  });
});
describe('transcripts degradation (no IndexedDB)', () => {
  it('answers nothing and keeps nothing', async () => {
    // Re-open the storage layer in its degraded shape: the fake IDB is
    // unreachable when the global is gone — the layer falls back.
    resetStorageForTests();
    const original = globalThis.indexedDB;
    // @ts-expect-error — the test purposefully breaks the global.
    globalThis.indexedDB = undefined;
    try {
      await storageReady();
      expect(await putTranscript(record('att-x'))).toBe(false);
      expect(await getTranscript('att-x')).toBeNull();
      expect(await listTranscripts()).toEqual([]);
      expect(await sweepOrphanTranscripts()).toBe(0);
    } finally {
      globalThis.indexedDB = original;
      resetStorageForTests();
      await storageReady();
      await clearTranscripts();
    }
  });
});
