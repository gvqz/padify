import { describe, expect, it } from 'vitest';
import { LocalMusicLibrary, MAX_PLAYLISTS, MAX_RECENT } from './library';
import type { CatalogTrack } from '../types';

function makeTrack(id: string, overrides: Partial<CatalogTrack> = {}): CatalogTrack {
  return {
    id,
    uri: `yt:${id}`,
    name: `Track ${id}`,
    artists: [{ name: `Artist ${id}`, uri: '' }],
    album: {
      id: `alb-${id}`,
      uri: '',
      name: `Album ${id}`,
      images: [{ url: `https://example.com/${id}.jpg`, width: 300, height: 300 }],
      artists: [],
    },
    duration_ms: 180_000,
    preview_url: null,
    explicit: false,
    is_playable: true,
    ...overrides,
  };
}

function memoryStore(initial?: string) {
  let raw = initial ?? null;
  return {
    read: () => raw,
    write: (_key: string, val: string) => {
      raw = val;
    },
  };
}

describe('LocalMusicLibrary', () => {
  it('records recent plays in reverse chronological order and deduplicates by id', () => {
    const store = memoryStore();
    const lib = new LocalMusicLibrary(store.read, store.write);

    lib.recordPlay(makeTrack('a'));
    lib.recordPlay(makeTrack('b'));
    lib.recordPlay(makeTrack('c'));
    expect(lib.recent.map((t) => t.id)).toEqual(['c', 'b', 'a']);

    // Replaying an earlier track promotes it to the front without duplicating
    lib.recordPlay(makeTrack('a'));
    expect(lib.recent.map((t) => t.id)).toEqual(['a', 'c', 'b']);

    // Persisted & reloaded cleanly
    const reloaded = new LocalMusicLibrary(store.read, store.write);
    expect(reloaded.recent.map((t) => t.id)).toEqual(['a', 'c', 'b']);
  });

  it('caps recent plays at MAX_RECENT and preserves local_url for ambience', () => {
    const store = memoryStore();
    const lib = new LocalMusicLibrary(store.read, store.write);

    lib.recordPlay(makeTrack('amb-rain', { local_url: '/audio/rain.mp3' }));
    for (let i = 0; i < MAX_RECENT + 5; i += 1) {
      lib.recordPlay(makeTrack(`t-${i}`));
    }
    expect(lib.recent).toHaveLength(MAX_RECENT);
    expect(lib.recent[0]?.id).toBe(`t-${MAX_RECENT + 4}`);

    lib.recordPlay(makeTrack('amb-rain', { local_url: '/audio/rain.mp3' }));
    expect(lib.recent[0]?.local_url).toBe('/audio/rain.mp3');

    lib.clearRecent();
    expect(lib.recent).toEqual([]);
  });

  it('supports favorites, playlist creation, and pinning within MAX_PLAYLISTS', () => {
    const store = memoryStore();
    const lib = new LocalMusicLibrary(store.read, store.write);
    const track = makeTrack('fav-1');

    expect(lib.toggleFavorite(track)).toBe(true);
    expect(lib.isFavorite('fav-1')).toBe(true);
    expect(lib.toggleFavorite(track)).toBe(false);
    expect(lib.isFavorite('fav-1')).toBe(false);

    const created = lib.createPlaylist('Study');
    expect(created).not.toBeNull();
    expect(lib.addToPlaylist(created!.id, track)).toBe('added');
    expect(lib.addToPlaylist(created!.id, track)).toBe('duplicate');

    for (let i = 1; i < MAX_PLAYLISTS; i += 1) {
      expect(lib.createPlaylist(`P${i}`)).not.toBeNull();
    }
    expect(lib.createPlaylist('Overflow')).toBeNull();
  });
});
