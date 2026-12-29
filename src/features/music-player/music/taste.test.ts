import { describe, expect, it } from 'vitest';
import {
  FINISH_RATIO,
  SKIP_RATIO,
  TasteLog,
  normalizeName,
  songKey,
  trackArtistsNormalized,
} from './taste';
import type { CatalogTrack } from '../types';

/** A minimal catalog track — only the fields the taste log reads. */
function track(id: string, name: string, artist: string): CatalogTrack {
  return {
    id,
    uri: `itunes:track:${id}`,
    name,
    artists: [{ name: artist, uri: '' }],
    album: { id: '', uri: '', name: '', images: [], artists: [] },
    duration_ms: 200_000,
    preview_url: null,
    explicit: false,
    is_playable: true,
  };
}

/** In-memory storage double for the log's persistence. */
function memoryStorage() {
  const store = new Map<string, string>();
  return {
    read: (key: string) => store.get(key) ?? null,
    write: (key: string, value: string) => void store.set(key, value),
    dump: () => store,
  };
}

const WEEKND = track('it:1', 'Blinding Lights', 'The Weeknd');
const WEEKND_YT = { ...WEEKND, id: 'abc123abc12', uri: 'youtube:video:abc123abc12' };
const DAFT = track('it:2', 'One More Time', 'Daft Punk');

describe('songKey — the same song is one bucket, whatever face it wore', () => {
  it('collides an iTunes row and its YouTube upload of the same title/artist', () => {
    expect(songKey(WEEKND_YT)).toBe(songKey(WEEKND));
  });

  it('normalizes case, "the", parentheses noise and punctuation', () => {
    expect(normalizeName('THE WEEKND')).toBe(normalizeName('The Weeknd'));
    expect(normalizeName('Blinding Lights (Remastered)')).toBe(normalizeName('Blinding Lights'));
    expect(normalizeName('AC/DC')).toBe(normalizeName('ac dc'));
  });

  it('keeps different songs in different buckets', () => {
    expect(songKey(WEEKND)).not.toBe(songKey(DAFT));
  });
});

describe('TasteLog — start/finish/skip bookkeeping', () => {
  it('counts a start, a finish and a skip on the right song', () => {
    const storage = memoryStorage();
    const log = new TasteLog(storage.read, storage.write);

    log.noteStarted(WEEKND, 1_000);
    log.noteStarted(WEEKND, 2_000);
    log.noteOutcome(WEEKND, 1, 3_000);
    log.noteStarted(DAFT, 4_000);
    log.noteOutcome(DAFT, 0.1, 5_000);

    const weeknd = log.statForTrack(WEEKND)!;
    expect(weeknd.plays).toBe(2);
    expect(weeknd.finishes).toBe(1);
    expect(weeknd.skips).toBe(0);
    expect(weeknd.lastFinishedAt).toBe(3_000);
    expect(weeknd.hourBuckets.reduce((a, b) => a + b, 0)).toBe(2);

    const daft = log.statForTrack(DAFT)!;
    expect(daft.plays).toBe(1);
    expect(daft.finishes).toBe(0);
    expect(daft.skips).toBe(1);
    expect(daft.lastSkippedAt).toBe(5_000);
  });

  it('a partial listen moves neither counter — heard some, voted neither way', () => {
    const log = new TasteLog(...memoryPair());
    log.noteStarted(WEEKND, 1_000);
    log.noteOutcome(WEEKND, 0.5, 2_000);

    const weeknd = log.statForTrack(WEEKND)!;
    expect(weeknd.finishes).toBe(0);
    expect(weeknd.skips).toBe(0);
    expect(weeknd.plays).toBe(1);
  });

  it('folds stats across the two faces of one song into one bucket', () => {
    const log = new TasteLog(...memoryPair());
    log.noteStarted(WEEKND, 1_000);
    log.noteOutcome(WEEKND_YT, 1, 2_000); // finished via the YouTube face

    const weeknd = log.statForTrack(WEEKND)!;
    expect(weeknd.finishes).toBe(1);
    expect(weeknd.plays).toBe(1);
  });

  it('the session vector keeps non-skipped outcomes and caps its length', () => {
    const log = new TasteLog(...memoryPair());
    for (let i = 0; i < 12; i += 1) {
      log.noteOutcome(track(`it:${i}`, `Song ${i}`, `Artist ${i % 3}`), i % 2 === 0 ? 1 : 0.1, i);
    }
    // The even i's finished (6 outcomes of the 12); the odd i's skipped and
    // do not steer the vector.
    expect(log.session.length).toBe(6);
    expect(log.session.every((o) => o.completion >= SKIP_RATIO)).toBe(true);
    expect(log.session[log.session.length - 1]!.key).toBe(
      songKey(track('it:10', 'Song 10', 'Artist 1')),
    );
  });

  it('survives a reload — stats persist through storage', () => {
    const storage = memoryStorage();
    const first = new TasteLog(storage.read, storage.write);
    first.noteStarted(WEEKND, 100);
    first.noteOutcome(WEEKND, FINISH_RATIO, 200);

    const second = new TasteLog(storage.read, storage.write);
    const weeknd = second.statForTrack(WEEKND)!;
    expect(weeknd.plays).toBe(1);
    expect(weeknd.finishes).toBe(1);
    // The session vector is deliberately per-boot — a reload is a new session
    expect(second.session.length).toBe(0);
  });

  it('a corrupted or hostile payload degrades to an empty log, not a crash', () => {
    const storage = memoryStorage();
    storage.write(
      'padify-music-taste',
      '{"evil|key": {"plays": "NaN", "title": 5}, "ok|row": {"plays": 2}}',
    );
    const log = new TasteLog(storage.read, storage.write);
    // The malformed row is dropped; the sane row survives
    expect(log.stats.has('ok|row')).toBe(true);
    expect(log.statForTrack(track('it:9', 'whatever', 'whoever'))).toBeUndefined();
  });

  it('evicts the least-active stat at the cap instead of growing forever', () => {
    const log = new TasteLog(...memoryPair());
    for (let i = 0; i < 410; i += 1) {
      log.noteStarted(track(`it:${i}`, `Song ${i}`, `A${i}`), 100 + i);
    }
    expect(log.stats.size).toBeLessThanOrEqual(400);
  });

  it('ignores junk tracks instead of inventing stats rows', () => {
    const log = new TasteLog(...memoryPair());
    log.noteStarted({} as CatalogTrack, 1);
    log.noteOutcome(null as unknown as CatalogTrack, 1, 2);
    expect(log.stats.size).toBe(0);
  });

  it('rejects array payloads, prototype-pollution keys, and non-finite timestamps', () => {
    const poisoned = JSON.stringify({
      __proto__: { plays: 5, title: 'bad' },
      constructor: { plays: 5, title: 'bad' },
      prototype: { plays: 5, title: 'bad' },
    });
    const arrayLog = new TasteLog(
      () => '[]',
      () => {},
    );
    expect(arrayLog.stats.size).toBe(0);

    const log = new TasteLog(
      () => poisoned,
      () => {},
    );
    expect(log.stats.size).toBe(0);

    log.noteStarted(WEEKND, Number.NaN);
    const stat = log.statForTrack(WEEKND);
    expect(stat?.hourBuckets).toHaveLength(24);
    expect(Object.keys(stat!.hourBuckets).every((k) => Number.isInteger(Number(k)))).toBe(true);
  });
});

describe('trackArtistsNormalized', () => {
  it('lists the artists, normalized, empty ones dropped', () => {
    const two = {
      ...WEEKND,
      artists: [
        { name: 'The Weeknd', uri: '' },
        { name: ' ', uri: '' },
      ],
    };
    expect(trackArtistsNormalized(two)).toEqual(['weeknd']);
  });
});

/** Convenience pair for a throwaway in-memory log. */
function memoryPair(): [(key: string) => string | null, (key: string, value: string) => void] {
  const storage = memoryStorage();
  return [storage.read, storage.write];
}
