import { describe, expect, it } from 'vitest';
import { LocalMusicLibrary, MAX_PLAYLISTS, snapshotTrack } from './library';
import type { CatalogTrack } from '../types';

function track(id: string, name = id, artist = 'Artist'): CatalogTrack {
  return {
    id,
    uri: `catalog:track:${id}`,
    name,
    artists: [{ name: artist, uri: `catalog:artist:${artist}` }],
    album: {
      id: 'alb1',
      uri: 'catalog:album:alb1',
      name: 'Album',
      artists: [{ name: artist, uri: `catalog:artist:${artist}` }],
      images: [{ url: 'https://img/640', height: 640, width: 640 }],
    },
    duration_ms: 200_000,
    preview_url: null,
    explicit: false,
  };
}

function makeLibrary(): { library: LocalMusicLibrary; store: Map<string, string> } {
  const store = new Map<string, string>();
  const library = new LocalMusicLibrary(
    (key) => store.get(key) ?? null,
    (key, value) => store.set(key, value),
  );
  return { library, store };
}

describe('snapshotTrack', () => {
  it('keeps the renderable fields and caps album images at two', () => {
    const fat = {
      ...track('t1'),
      album: {
        ...track('t1').album,
        images: [
          { url: 'a', height: 640, width: 640 },
          { url: 'b', height: 300, width: 300 },
          { url: 'c', height: 64, width: 64 },
          { url: 'd', height: 64, width: 64 },
        ],
      },
    };
    const snap = snapshotTrack(fat);
    expect(snap.album.images).toHaveLength(2);
    expect(snap.name).toBe('t1');
    expect(snap.artists[0].name).toBe('Artist');
  });

  it('keeps the bundled local_url (ambience) through persistence', () => {
    const rain: CatalogTrack = {
      ...track('ambient:rain', 'Rain'),
      uri: 'padify:ambient:rain',
      local_url: 'sounds/rain.mp3',
    };
    const snap = snapshotTrack(rain);
    expect(snap.local_url).toBe('sounds/rain.mp3');
    expect(snap.id).toBe('ambient:rain');
  });

  it('omits local_url entirely for catalog tracks', () => {
    const snap = snapshotTrack(track('t1'));
    expect(snap.local_url).toBeUndefined();
    expect(JSON.parse(JSON.stringify(snap))).not.toHaveProperty('local_url');
  });
});

describe('LocalMusicLibrary favorites', () => {
  it('toggles on and off and persists between instances', () => {
    const { library, store } = makeLibrary();
    expect(library.isFavorite('t1')).toBe(false);
    expect(library.toggleFavorite(track('t1'))).toBe(true);
    expect(library.isFavorite('t1')).toBe(true);

    const revived = new LocalMusicLibrary(
      (key) => store.get(key) ?? null,
      (key, value) => store.set(key, value),
    );
    expect(revived.favorites).toHaveLength(1);
    expect(revived.favorites[0].id).toBe('t1');
    expect(revived.toggleFavorite(track('t1'))).toBe(false);
    expect(revived.favorites).toHaveLength(0);
  });

  it('most-recent first', () => {
    const { library } = makeLibrary();
    library.toggleFavorite(track('a'));
    library.toggleFavorite(track('b'));
    expect(library.favorites.map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('drops corrupted persisted JSON gracefully', () => {
    const library = new LocalMusicLibrary(
      () => '{not json',
      () => undefined,
    );
    expect(library.favorites).toEqual([]);
    expect(library.playlists).toEqual([]);
  });
});

describe('LocalMusicLibrary playlists', () => {
  it('creates many playlists with ids; a blank name takes the default', () => {
    const { library } = makeLibrary();
    expect(library.playlists).toEqual([]);

    const first = library.createPlaylist('');
    expect(first?.name).toBe('My Playlist');
    expect(first?.id).toMatch(/^pl-/);

    const second = library.createPlaylist('Focus mix');
    expect(second?.name).toBe('Focus mix');
    expect(second?.id).not.toBe(first?.id);
    expect(library.playlists).toHaveLength(2);
    expect(library.getPlaylist(first!.id)?.tracks).toHaveLength(0);
  });

  it('refuses to create past the cap', () => {
    const { library } = makeLibrary();
    for (let i = 0; i < MAX_PLAYLISTS; i += 1) {
      expect(library.createPlaylist(`List ${i}`)).not.toBeNull();
    }
    expect(library.playlists).toHaveLength(MAX_PLAYLISTS);
    expect(library.createPlaylist('One too many')).toBeNull();
  });

  it('adds, dedupes and fills per playlist — never touching the others', () => {
    const { library } = makeLibrary();
    const a = library.createPlaylist('A')!;
    const b = library.createPlaylist('B')!;

    expect(library.addToPlaylist(a.id, track('p1'))).toBe('added');
    expect(library.addToPlaylist(a.id, track('p1'))).toBe('duplicate');
    expect(library.addToPlaylist(a.id, track('p2'))).toBe('added');
    expect(library.addToPlaylist(b.id, track('p1'))).toBe('added');

    expect(library.getPlaylist(a.id)?.tracks.map((t) => t.id)).toEqual(['p1', 'p2']);
    expect(library.getPlaylist(b.id)?.tracks.map((t) => t.id)).toEqual(['p1']);
    expect(library.addToPlaylist('pl-nope', track('p3'))).toBe('missing');
  });

  it('removes by index within one playlist only', () => {
    const { library } = makeLibrary();
    const a = library.createPlaylist('A')!;
    const b = library.createPlaylist('B')!;
    library.addToPlaylist(a.id, track('a1'));
    library.addToPlaylist(a.id, track('a2'));
    library.addToPlaylist(b.id, track('b1'));

    library.removeFromPlaylist(a.id, 0);
    expect(library.getPlaylist(a.id)?.tracks.map((t) => t.id)).toEqual(['a2']);
    expect(library.getPlaylist(b.id)?.tracks.map((t) => t.id)).toEqual(['b1']);
    // Out-of-range indexes are a no-op, not a crash.
    library.removeFromPlaylist(a.id, 5);
    expect(library.getPlaylist(a.id)?.tracks).toHaveLength(1);
  });

  it('renames by id, keeps the name on blank input, deletes by id', () => {
    const { library, store } = makeLibrary();
    const a = library.createPlaylist('Focus mix')!;
    const b = library.createPlaylist('Drive')!;

    library.renamePlaylist(a.id, '   ');
    expect(a.name).toBe('Focus mix');
    library.renamePlaylist(a.id, 'Deep focus');
    expect(a.name).toBe('Deep focus');
    // Blank post-trim means "keep" — not "unnamed playlist".
    library.renamePlaylist(a.id, '');
    expect(a.name).toBe('Deep focus');

    library.deletePlaylist(b.id);
    expect(library.getPlaylist(b.id)).toBeNull();
    expect(library.playlists.map((item) => item.id)).toEqual([a.id]);

    const revived = new LocalMusicLibrary(
      (key) => store.get(key) ?? null,
      (key, value) => store.set(key, value),
    );
    expect(revived.playlists).toHaveLength(1);
    expect(revived.playlists[0].name).toBe('Deep focus');
  });

  it('pins a popular playlist as a snapshot with its origin, once', () => {
    const { library, store } = makeLibrary();
    const popular = {
      id: '37i9dQZF1DXcBWIGoYBM5M',
      name: "Today's Top Hits",
      image: 'https://img/cover',
      tracks: [track('h1'), track('h2')],
    };

    expect(library.pinPopular(popular)).toBe('pinned');
    expect(library.isPinned(popular.id)).toBe(true);
    // A second pin of the same editorial playlist is a no-op, not a dupe.
    expect(library.pinPopular(popular)).toBe('exists');
    expect(library.playlists).toHaveLength(1);

    const pinned = library.playlists[0];
    expect(pinned.name).toBe("Today's Top Hits");
    expect(pinned.source).toEqual({ playlistId: popular.id, image: 'https://img/cover' });
    expect(pinned.tracks.map((t) => t.id)).toEqual(['h1', 'h2']);

    // The pin survives a reload like any other library data.
    const revived = new LocalMusicLibrary(
      (key) => store.get(key) ?? null,
      (key, value) => store.set(key, value),
    );
    expect(revived.isPinned(popular.id)).toBe(true);
    expect(revived.playlists[0].source?.playlistId).toBe(popular.id);
  });

  it('refuses a pin past the cap, and unpinning frees a slot', () => {
    const { library } = makeLibrary();
    for (let i = 0; i < MAX_PLAYLISTS; i += 1) {
      library.createPlaylist(`List ${i}`);
    }
    expect(
      library.pinPopular({ id: 'pop1', name: 'Hits', image: null, tracks: [track('h1')] }),
    ).toBe('full');

    const last = library.playlists[MAX_PLAYLISTS - 1]!;
    library.deletePlaylist(last.id);
    expect(
      library.pinPopular({ id: 'pop1', name: 'Hits', image: null, tracks: [track('h1')] }),
    ).toBe('pinned');
  });

  it('migrates the one-playlist payload into the new model on load', () => {
    const legacy = JSON.stringify({
      favorites: [track('f1')],
      playlist: { name: 'Old playlist', tracks: [track('o1'), track('o2')] },
    });
    const library = new LocalMusicLibrary(
      () => legacy,
      () => undefined,
    );
    expect(library.favorites.map((t) => t.id)).toEqual(['f1']);
    expect(library.playlists).toHaveLength(1);
    expect(library.playlists[0].name).toBe('Old playlist');
    expect(library.playlists[0].tracks.map((t) => t.id)).toEqual(['o1', 'o2']);
    expect(library.playlists[0].id).toMatch(/^pl-/);
    // The migrated playlist behaves like any other.
    expect(library.addToPlaylist(library.playlists[0].id, track('o1'))).toBe('duplicate');
  });

  it('persists the new shape and reads it back exactly', () => {
    const { library, store } = makeLibrary();
    const a = library.createPlaylist('A')!;
    library.addToPlaylist(a.id, track('a1'));
    library.pinPopular({ id: 'pop9', name: 'Hits', image: null, tracks: [track('h1')] });

    const revived = new LocalMusicLibrary(
      (key) => store.get(key) ?? null,
      (key, value) => store.set(key, value),
    );
    expect(revived.playlists).toHaveLength(2);
    expect(revived.playlists[0].id).toBe(a.id);
    expect(revived.playlists[0].tracks[0].id).toBe('a1');
    expect(revived.playlists[1].source?.playlistId).toBe('pop9');
  });
});
