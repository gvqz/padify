import { describe, expect, it } from 'vitest';
import {
  emptyMusicSyncPayload,
  mergeMusicSyncPayloads,
  sanitizeMusicSyncPayload,
  type MusicSyncPayload,
  type SyncTrack,
} from '../shared/music-sync';

function mkTrack(id: string, name: string, artist = 'Artist'): SyncTrack {
  return {
    id,
    uri: `itunes:track:${id}`,
    name,
    artists: [{ name: artist, uri: '' }],
    album: {
      id: 'alb1',
      uri: '',
      name: 'Album',
      images: [
        { url: 'https://is1-ssl.mzstatic.com/100.jpg' },
        { url: 'https://is1-ssl.mzstatic.com/600.jpg' },
      ],
      artists: [],
    },
    duration_ms: 210_000,
    preview_url: null,
    explicit: false,
    is_playable: true,
  };
}

describe('shared/music-sync — sanitization & conflict-free merge', () => {
  it('compacts image arrays to 1 URL, rejects unsafe URLs, and drops prototype keys', () => {
    const raw = {
      favorites: [
        mkTrack('t1', 'Song One'),
        {
          ...mkTrack('t2', 'Unsafe'),
          preview_url: 'javascript:alert(1)',
          album: {
            id: '',
            uri: '',
            name: '',
            images: [{ url: 'javascript:evil()' }, { url: 'https://ok.example/a.jpg' }],
            artists: [],
          },
        },
      ],
      favoriteMeta: {
        t1: { updatedAt: 500 },
        __proto__: { updatedAt: 999 },
      },
      playlistTombstones: {
        constructor: 999,
        'pl-gone': 1234,
      },
      taste: {
        'artist|song': {
          title: 'Song',
          artist: 'Artist',
          plays: 4,
          finishes: 2,
          skips: 1,
          lastStartedAt: 1_700_000_000_000,
          lastFinishedAt: 1_700_000_000_500,
          lastSkippedAt: 0,
          hourBuckets: [0, 2, 2],
        },
      },
    };

    const clean = sanitizeMusicSyncPayload(raw)!;
    expect(clean.favorites).toHaveLength(2);
    expect(clean.favorites[0]!.album.images).toHaveLength(1);
    expect(clean.favorites[1]!.preview_url).toBeNull();
    expect(clean.favorites[1]!.album.images).toEqual([{ url: 'https://ok.example/a.jpg' }]);
    expect(Object.prototype.hasOwnProperty.call(clean.favoriteMeta, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(clean.playlistTombstones, 'constructor')).toBe(
      false,
    );
    expect(clean.playlistTombstones['pl-gone']).toBe(1234);
    expect(clean.taste['artist|song']!.lastStartedAt).toBe(1_700_000_000_000);
    expect(clean.taste['artist|song']!.hourBuckets).toHaveLength(24);
  });

  it('merges favorites with tombstones winning ties and newer timestamps winning conflicts', () => {
    const t1 = mkTrack('t1', 'Keep Me');
    const t2 = mkTrack('t2', 'Unhearted');
    const local: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      favorites: [t1, t2],
      favoriteMeta: {
        t1: { updatedAt: 200 },
        t2: { updatedAt: 100 },
      },
    };
    const remote: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      favorites: [t1],
      favoriteMeta: {
        t1: { updatedAt: 200, deleted: true }, // tie → tombstone wins
        t2: { updatedAt: 300 }, // newer live add wins
      },
    };

    const merged = mergeMusicSyncPayloads(local, remote);
    expect(merged.favorites.map((t) => t.id)).toEqual(['t2']);
    expect(merged.favoriteMeta.t1?.deleted).toBe(true);
  });

  it('respects playlist tombstones unless recreated with a strictly newer updatedAt', () => {
    const oldPl = { id: 'pl-1', name: 'Old', tracks: [mkTrack('t1', 'A')], updatedAt: 100 };
    const newPl = { id: 'pl-2', name: 'Recreated', tracks: [], updatedAt: 500 };
    const local: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      playlists: [oldPl, newPl],
    };
    const remote: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      playlistTombstones: { 'pl-1': 200, 'pl-2': 300 },
    };

    const merged = mergeMusicSyncPayloads(local, remote);
    expect(merged.playlists.map((p) => p.id)).toEqual(['pl-2']);
    expect(merged.playlistTombstones['pl-1']).toBe(200);
  });

  it('merges recent plays newest-first respecting recentClearedAt and max-merges taste stats', () => {
    const t1 = mkTrack('t1', 'Cleared');
    const t2 = mkTrack('t2', 'Fresh');
    const bucketsA = new Array<number>(24).fill(0);
    bucketsA[9] = 3;
    const bucketsB = new Array<number>(24).fill(0);
    bucketsB[9] = 1;
    bucketsB[21] = 4;

    const local: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      recent: [
        { track: t1, playedAt: 100 },
        { track: t2, playedAt: 500 },
      ],
      recentClearedAt: 200,
      taste: {
        'a|b': {
          title: 'B',
          artist: 'A',
          plays: 5,
          finishes: 1,
          skips: 0,
          lastStartedAt: 1000,
          lastFinishedAt: 900,
          lastSkippedAt: 0,
          hourBuckets: bucketsA,
        },
      },
    };
    const remote: MusicSyncPayload = {
      ...emptyMusicSyncPayload(),
      recent: [{ track: t2, playedAt: 700 }],
      taste: {
        'a|b': {
          title: 'B',
          artist: 'A',
          plays: 3,
          finishes: 4,
          skips: 2,
          lastStartedAt: 1500,
          lastFinishedAt: 1400,
          lastSkippedAt: 600,
          hourBuckets: bucketsB,
        },
      },
    };

    const merged = mergeMusicSyncPayloads(local, remote);
    expect(merged.recent).toHaveLength(1);
    expect(merged.recent[0]!.playedAt).toBe(700);
    expect(merged.taste['a|b']).toMatchObject({
      plays: 5,
      finishes: 4,
      skips: 2,
      lastStartedAt: 1500,
      lastFinishedAt: 1400,
      lastSkippedAt: 600,
    });
    expect(merged.taste['a|b']!.hourBuckets[9]).toBe(3);
    expect(merged.taste['a|b']!.hourBuckets[21]).toBe(4);
  });
});
