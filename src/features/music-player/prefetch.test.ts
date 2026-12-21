import { describe, expect, it } from 'vitest';
import {
  nextPrefetchTrack,
  prefetchDue,
  PREFETCH_THRESHOLD,
  upcomingPrefetchTracks,
  urlWarmDue,
  URL_WARM_THRESHOLD,
} from './prefetch';
import type { CatalogTrack } from './types';

// The next-track prefetch decisions — what the controller warms while the
// current track plays its back half, pinned so the wiring never has to
// guess. nextPrefetchTrack must agree with endedAction's choice of what
// auto-plays, minus the rows that have no stream to warm.

const track = (id: string, extra: Partial<CatalogTrack> = {}): CatalogTrack => ({
  id,
  uri: `catalog:track:${id}`,
  name: `Song ${id}`,
  artists: [{ name: 'Artist', uri: '' }],
  album: { id: '', uri: '', name: '', images: [], artists: [] },
  duration_ms: 200_000,
  preview_url: null,
  ...extra,
});

const ambient = (id: string): CatalogTrack =>
  track(`ambient:${id}`, { local_url: 'sounds/rain.mp3' });

describe('nextPrefetchTrack — what the midpoint warms', () => {
  it('the following row, linear queue', () => {
    const queue = [track('a'), track('b'), track('c')];
    expect(nextPrefetchTrack(queue, 0, 'off')?.id).toBe('b');
    expect(nextPrefetchTrack(queue, 1, 'off')?.id).toBe('c');
  });

  it('the wrap row under repeat-all', () => {
    const queue = [track('a'), track('b')];
    expect(nextPrefetchTrack(queue, 1, 'all')?.id).toBe('a');
  });

  it('nothing at the end of a repeat-off queue — the player rests there', () => {
    const queue = [track('a'), track('b')];
    expect(nextPrefetchTrack(queue, 1, 'off')).toBeNull();
  });

  it('nothing under repeat-one — the same row replays from its warm cache', () => {
    const queue = [track('a'), track('b')];
    expect(nextPrefetchTrack(queue, 0, 'one')).toBeNull();
  });

  it('nothing for a single-row repeat-all wrap — the current track again', () => {
    expect(nextPrefetchTrack([track('a')], 0, 'all')).toBeNull();
  });

  it('never warms an ambience row — bundled files do not resolve', () => {
    const queue = [track('a'), ambient('rain')];
    expect(nextPrefetchTrack(queue, 0, 'off')).toBeNull();
    const mixed = [ambient('rain'), track('b')];
    expect(nextPrefetchTrack(mixed, 0, 'off')?.id).toBe('b');
  });

  it('nothing for a stale index or an empty queue', () => {
    expect(nextPrefetchTrack([], 0, 'off')).toBeNull();
    expect(nextPrefetchTrack([track('a')], -1, 'off')).toBeNull();
    expect(nextPrefetchTrack([track('a')], 5, 'off')).toBeNull();
  });
});

describe('prefetchDue — when playback has earned the prefetch', () => {
  it('fires at and past the midpoint, not before', () => {
    expect(prefetchDue(0, 200_000)).toBe(false);
    expect(prefetchDue(99_999, 200_000)).toBe(false);
    expect(prefetchDue(100_000, 200_000)).toBe(true);
    expect(prefetchDue(190_000, 200_000)).toBe(true);
  });

  it('a zero or negative total means unknown — no prefetch fires', () => {
    expect(prefetchDue(100_000, 0)).toBe(false);
    expect(prefetchDue(0, 0)).toBe(false);
    expect(prefetchDue(10_000, -1)).toBe(false);
  });

  it('honors an explicit next index (planned shuffle target) and rejects self/invalid indices', () => {
    const queue = [track('a'), track('b'), track('c')];
    expect(nextPrefetchTrack(queue, 0, 'off', 2)?.id).toBe('c');
    expect(nextPrefetchTrack(queue, 0, 'off', 0)).toBeNull();
    expect(nextPrefetchTrack(queue, 0, 'off', 9)).toBeNull();
    expect(nextPrefetchTrack(queue, 0, 'one', 2)).toBeNull();
  });

  it('the threshold is the documented half', () => {
    expect(PREFETCH_THRESHOLD).toBe(0.5);
    expect(URL_WARM_THRESHOLD).toBe(0.15);
  });

  it('urlWarmDue triggers early past 15% when duration is known', () => {
    expect(urlWarmDue(10_000, 200_000)).toBe(false);
    expect(urlWarmDue(30_000, 200_000)).toBe(true);
    expect(urlWarmDue(30_000, 0)).toBe(false);
  });
});

describe('upcomingPrefetchTracks — multi-track URL warm', () => {
  it('returns the next two non-ambient linear tracks', () => {
    const queue = [track('a'), track('b'), track('c'), track('d')];
    expect(upcomingPrefetchTracks(queue, 0, 'off', 2).map((t) => t.id)).toEqual(['b', 'c']);
  });

  it('wraps without duplicating the current track under repeat-all', () => {
    const queue = [track('a'), track('b'), track('c')];
    expect(upcomingPrefetchTracks(queue, 2, 'all', 2).map((t) => t.id)).toEqual(['a', 'b']);
    expect(upcomingPrefetchTracks([track('a'), track('b')], 0, 'all', 3).map((t) => t.id)).toEqual([
      'b',
    ]);
  });

  it('returns only the planned shuffle track when an explicit index is provided', () => {
    const queue = [track('a'), track('b'), track('c')];
    expect(upcomingPrefetchTracks(queue, 0, 'off', 2, 2).map((t) => t.id)).toEqual(['c']);
  });
});
