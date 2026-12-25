// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  directSearch,
  handleMusicCapabilities,
  handleMusicRelated,
  handleMusicSearch,
  musicSearch,
  parseYtMusicRadioPayload,
  popularMusic,
  resetMusicResolverForTests,
  resetPopularMusicForTests,
  setItunesSearchRunnerForTests,
  setMusicOfflineForTests,
  setPopularStorefrontsForTests,
  setResolveConfiguredForTests,
  setYtSearchRunnerForTests,
} from '../server/music';

// The catalog paths live side by side in server/music.ts:
//
//  • /api/music/search — the iTunes Search API first (a plain fetch, no
//    credentials); when it fails, the yt-dlp pass serves the query so a
//    catalog outage degrades instead of blinding the player. An honest
//    empty answer is returned as-is.
//
//  • /api/music/direct-search — the deliberate skip-the-catalog path the
//    player's "search by title instead" action calls: yt-dlp's flat
//    search mapped into the same catalog shape. The setYtSearchRunnerForTests
//    seam swaps the yt-dlp process for a fake (same pattern as
//    setYtDlpRunnerForTests in server-music-resolve.test.ts), so the
//    mapping — title cleanup, artist split, " - Topic" stripping, artwork,
//    live/duration/malformed filters — runs under Node where Bun.spawn
//    does not exist.
//
//  • /api/music/popular — the Home view's chart playlists, one Apple RSS
//    feed per storefront and cached; the seam (or a stubbed fetch) drives
//    it in tests.

/** A flat-search entry as yt-dlp's --dump-single-json reports them. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'dwDns8x3Jb4',
    title: 'Daft Punk - Around the World',
    duration: 430,
    channel: 'Daft Punk',
    channel_id: 'UCq19-LqvG35A-30oyAiPiqA',
    channel_url: 'https://www.youtube.com/channel/UCq19-LqvG35A-30oyAiPiqA',
    live_status: 'not_live',
    thumbnails: [{ url: 'https://i.ytimg.com/vi/dwDns8x3Jb4/hq720.jpg?sqp=abc' }],
    ...overrides,
  };
}

/** Installs the fake flat-search runner; returns what it saw. */
function installFakeSearch(entries: unknown[]): {
  query: () => string;
  limit: () => number;
} {
  let seenQuery = '';
  let seenLimit = 0;
  setYtSearchRunnerForTests((q, limit) => {
    seenQuery = q;
    seenLimit = limit;
    return Promise.resolve(entries);
  });
  return { query: () => seenQuery, limit: () => seenLimit };
}

beforeEach(() => {
  resetMusicResolverForTests();
  resetPopularMusicForTests();
});

afterEach(() => {
  setYtSearchRunnerForTests(null);
  resetMusicResolverForTests();
  resetPopularMusicForTests();
});

describe('directSearch — the skip-the-catalog yt-dlp search', () => {
  it('maps flat-search entries into the catalog shape', async () => {
    const fake = installFakeSearch([entry()]);

    const tracks = await directSearch('daft punk around the world', 24);

    expect(tracks).toHaveLength(1);
    expect(fake.query()).toBe('daft punk around the world');
    // Over-fetch: the catalog pass filters + dedupes, so the raw search asks
    // for more than the user's limit (clamped to 40).
    expect(fake.limit()).toBe(36);
    expect(tracks[0]).toMatchObject({
      id: 'dwDns8x3Jb4',
      uri: 'youtube:video:dwDns8x3Jb4',
      name: 'Around the World',
      duration_ms: 430_000,
      explicit: false,
      preview_url: null,
      is_playable: true,
    });
    expect(tracks[0].artists[0]).toMatchObject({
      name: 'Daft Punk',
      uri: 'https://www.youtube.com/channel/UCq19-LqvG35A-30oyAiPiqA',
    });
    expect(tracks[0].album.name).toBe('YouTube');
    expect(tracks[0].album.images).toEqual([
      { url: 'https://i.ytimg.com/vi/dwDns8x3Jb4/hq720.jpg?sqp=abc' },
    ]);
  });

  it('clamps the requested limit into the over-fetch range', async () => {
    const fake = installFakeSearch([]);

    await directSearch('quiet', 99);

    expect(fake.limit()).toBe(40);
  });

  it('splits "Artist - Song" titles and strips "(Official Audio)" noise', async () => {
    installFakeSearch([
      entry({
        id: 'abc12345678',
        title: 'Daft Punk - Around the World (Official Audio)',
      }),
      entry({
        id: 'def12345678',
        title: 'Radiohead - Karma Police [Official Music Video Remastered]',
      }),
    ]);

    const tracks = await directSearch('songs', 10);

    expect(tracks.map((t) => t.name)).toEqual(['Around the World', 'Karma Police']);
    expect(tracks.map((t) => t.artists[0].name)).toEqual(['Daft Punk', 'Radiohead']);
  });

  it('keeps parenthesized information that is not noise', async () => {
    installFakeSearch([
      entry({ id: 'ghi12345678', title: 'Pink Floyd - Another Brick (Part II)' }),
    ]);

    const tracks = await directSearch('brick', 5);

    expect(tracks[0].name).toBe('Another Brick (Part II)');
  });

  it('uses the channel for the artist when the title has no dash', async () => {
    installFakeSearch([
      entry({
        id: 'jkl12345678',
        title: 'Karma Police, RadioHead (Lyrics)',
        channel: 'WhiteDog91202',
      }),
      // Auto-generated music channels: "Artist - Topic" → the artist.
      entry({ id: 'mno12345678', title: 'One More Time', channel: 'Daft Punk - Topic' }),
    ]);

    const tracks = await directSearch('karma', 5);

    // The official Topic upload outranks the fan upload.
    expect(tracks.map((t) => t.name)).toEqual(['One More Time', 'Karma Police, RadioHead']);
    expect(tracks.map((t) => t.artists[0].name)).toEqual(['Daft Punk', 'WhiteDog91202']);
  });

  it('skips live, duration-less and malformed entries', async () => {
    installFakeSearch([
      entry({ live_status: 'is_live' }),
      entry({ duration: null }),
      entry({ duration: 0 }),
      entry({ id: 'short' }),
      entry({ id: 12345678901 }),
      entry({ title: '   ' }),
      'not an object',
      entry(), // the one valid row
    ]);

    const tracks = await directSearch('anything', 20);

    expect(tracks).toHaveLength(1);
    expect(tracks[0].id).toBe('dwDns8x3Jb4');
  });

  it('falls back to the always-available thumbnail when yt-dlp reports none', async () => {
    installFakeSearch([
      entry({ thumbnails: [] }),
      entry({ id: 'pqr12345678', title: 'Daft Punk - Da Funk', thumbnails: undefined }),
    ]);

    const tracks = await directSearch('art', 5);

    expect(tracks.map((t) => t.album.images[0].url)).toEqual([
      'https://i.ytimg.com/vi/dwDns8x3Jb4/mqdefault.jpg',
      'https://i.ytimg.com/vi/pqr12345678/mqdefault.jpg',
    ]);
  });

  it('strips leading bracket noise before splitting artist from song', async () => {
    installFakeSearch([
      entry({ id: 'aaa12345678', title: '[Official Video] Daft Punk - One More Time' }),
    ]);

    const tracks = await directSearch('one more time', 5);

    expect(tracks[0].name).toBe('One More Time');
    expect(tracks[0].artists[0].name).toBe('Daft Punk');
  });

  it('strips bare unbracketed trailers like "Official Music Video" and "HD 1080p"', async () => {
    installFakeSearch([
      entry({ id: 'bbb12345678', title: 'Daft Punk - Around The World Official Music Video' }),
      entry({ id: 'ccc12345678', title: 'Daft Punk - Da Funk HD 1080p' }),
    ]);

    const tracks = await directSearch('daft punk', 10);

    expect(tracks.map((t) => t.name)).toEqual(['Around The World', 'Da Funk']);
  });

  it('splits en-dash and pipe titles, not just ASCII dashes', async () => {
    installFakeSearch([
      entry({ id: 'ddd12345678', title: 'DAFT PUNK – AROUND THE WORLD' }),
      entry({ id: 'eee12345678', title: 'Daft Punk | One More Time' }),
    ]);

    const tracks = await directSearch('daft punk', 10);

    expect(tracks.map((t) => t.artists[0].name)).toEqual(['DAFT PUNK', 'Daft Punk']);
    expect(tracks.map((t) => t.name)).toEqual(['AROUND THE WORLD', 'One More Time']);
  });
});

describe('directSearch — catalog quality pass (filter, dedupe, rank)', () => {
  it('filters hour-long dumps, karaoke, reactions and other non-songs', async () => {
    installFakeSearch([
      entry({ id: 'junk1111111', title: 'Daft Punk 1 Hour Mix' }),
      entry({ id: 'junk2222222', title: 'Daft Punk - One More Time (Karaoke Version)' }),
      entry({ id: 'junk3333333', title: 'REACTION to One More Time' }),
      entry({ id: 'junk4444444', title: 'One More Time - Tutorial' }),
      entry({ id: 'junk5555555', title: 'Best of Daft Punk 2020', duration: 3600 }),
      entry(), // the one real song
    ]);

    const tracks = await directSearch('one more time', 24);

    expect(tracks.map((t) => t.id)).toEqual(['dwDns8x3Jb4']);
  });

  it('keeps songs whose titles merely contain junk-shaped words', async () => {
    installFakeSearch([
      entry({ id: 'ok111111111', title: 'The Fray - How to Save a Life' }),
      entry({ id: 'ok222222222', title: 'Bryan Adams - The Best of Me' }),
    ]);

    const tracks = await directSearch('how', 24);

    expect(tracks.map((t) => t.name)).toEqual(['How to Save a Life', 'The Best of Me']);
  });

  it('drops clip-length and dump-length entries', async () => {
    installFakeSearch([
      entry({ id: 'short11111', duration: 20 }),
      entry({ id: 'long1111111', duration: 3600 }),
      entry(), // 430s — fine
    ]);

    const tracks = await directSearch('anything', 24);

    expect(tracks.map((t) => t.id)).toEqual(['dwDns8x3Jb4']);
  });

  it('dedupes the same song, keeping the official Topic upload at the song’s first position', async () => {
    installFakeSearch([
      // A fan lyric upload appears first…
      entry({
        id: 'fan12345678',
        title: 'Daft Punk - Around the World (Lyrics)',
        channel: 'WhiteDog91202',
        view_count: 5_000_000,
      }),
      // …the auto-generated official audio second — it should win the slot.
      entry({
        id: 'top12345678',
        title: 'Daft Punk - Around the World',
        channel: 'Daft Punk - Topic',
        view_count: 40_000,
      }),
      entry({ id: 'oth12345678', title: 'Daft Punk - Da Funk', channel: 'Daft Punk - Topic' }),
    ]);

    const tracks = await directSearch('around the world', 24);

    expect(tracks.map((t) => t.id)).toEqual(['top12345678', 'oth12345678']);
    expect(tracks[0].name).toBe('Around the World');
    expect(tracks[0].artists[0].name).toBe('Daft Punk');
  });

  it('when no Topic entry exists, keeps the most-viewed video for the song', async () => {
    installFakeSearch([
      entry({ id: 'low12345678', view_count: 10 }),
      entry({ id: 'high1234567', view_count: 9_000, channel: 'Fan Channel' }),
    ]);

    const tracks = await directSearch('around the world', 24);

    expect(tracks.map((t) => t.id)).toEqual(['high1234567']);
  });

  it('treats “Song (Live)” and “Song” as the same catalog row when identical otherwise', async () => {
    // The dedupe key strips parenthesized qualifiers, so the cleaner title
    // representation wins one slot instead of two near-duplicate rows.
    installFakeSearch([
      entry({ id: 'live1234567', title: 'Daft Punk - Around the World (Live)' }),
      entry(),
    ]);

    const tracks = await directSearch('around the world', 24);

    expect(tracks).toHaveLength(1);
    expect(tracks[0].name).toBe('Around the World');
  });

  it('retries the flat search once when YouTube soft rate-limits the first attempt', async () => {
    let calls = 0;
    setYtSearchRunnerForTests((_q, _limit) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('soft rate limit'));
      return Promise.resolve([entry()]);
    });

    const tracks = await directSearch('retry me', 24);

    expect(calls).toBe(2);
    expect(tracks).toHaveLength(1);
  });

  it('fails after the retry, surfacing the original error', async () => {
    let calls = 0;
    setYtSearchRunnerForTests(() => {
      calls += 1;
      return Promise.reject(new Error('down hard'));
    });

    await expect(directSearch('down', 24)).rejects.toThrow('down hard');
    expect(calls).toBe(2);
  });

  it('falls back to the raw mixes when the junk filter would leave nothing', async () => {
    // A genre query: every result is a mix — those ARE what the searcher
    // wanted, so "Nothing found" would be the wrong answer.
    installFakeSearch([
      entry({
        id: 'mix11111111',
        title: 'cozy lofi beats to study / relax to',
        duration: 3882,
      }),
      entry({
        id: 'mix22222222',
        title: '1 A.M Study Session 📚 [lofi hip hop]',
        duration: 3674,
      }),
      entry({ id: 'dump1111111', title: '8 hours of lofi to sleep', duration: 28_828 }),
    ]);

    const tracks = await directSearch('lofi hip hop', 24);

    expect(tracks.map((t) => t.id)).toEqual(['mix11111111', 'mix22222222']);
  });

  it('day-long dumps never appear, even for genre queries', async () => {
    installFakeSearch([entry({ id: 'dump22222222', title: 'Chill Lofi 24/7', duration: 86_660 })]);

    const tracks = await directSearch('lofi', 24);

    expect(tracks).toEqual([]);
  });

  it('a clean song result outranks an unrelated mix', async () => {
    installFakeSearch([
      entry({ id: 'song1111111', title: 'Daft Punk - One More Time' }),
      entry({ id: 'mix33333333', title: 'study mix 2024', duration: 3600 }),
    ]);

    const tracks = await directSearch('one more time', 24);

    expect(tracks.map((t) => t.id)).toEqual(['song1111111']);
  });
});

describe('musicSearch — the catalog first, yt-dlp when it fails', () => {
  /** A catalog-shaped track as the iTunes mapping returns them. */
  function catalogTrack(id = 'it:696886431'): Record<string, unknown> {
    return {
      id,
      uri: `itunes:track:${id.slice(3)}`,
      name: 'Around the World',
      artists: [{ name: 'Daft Punk', uri: 'https://music.apple.com/us/artist/daft-punk/5468295' }],
      album: {
        id: '696884422',
        uri: 'https://music.apple.com/us/album/around-the-world/696884422',
        name: 'Homework',
        images: [{ url: 'https://is1-ssl.mzstatic.com/img/600x600bb.jpg' }],
      },
      duration_ms: 429_000,
      explicit: false,
      preview_url: null,
    };
  }

  it('returns catalog rows when the catalog answers', async () => {
    setItunesSearchRunnerForTests(() => Promise.resolve([catalogTrack() as never]));
    const fake = installFakeSearch([entry()]);

    const tracks = await musicSearch('daft punk around the world', 20);

    expect(tracks.map((t) => t.id)).toEqual(['it:696886431']);
    expect(fake.query()).toBe(''); // the yt-dlp runner never ran
  });

  it('D14: the listener\u2019s storefront rides the request — validated, uppercased, defaulted', async () => {
    const seen: Array<string | undefined> = [];
    setItunesSearchRunnerForTests((_q, _limit, country) => {
      seen.push(country);
      return Promise.resolve([catalogTrack() as never]);
    });

    await handleMusicSearch(new Request('http://api.test/api/music/search?q=daft+punk&country=gb'));
    await handleMusicSearch(new Request('http://api.test/api/music/search?q=daft+punk&country=jp'));
    // Junk, absent, and hostile values read as "no storefront" — the
    // deployment default answers (the runner sees undefined).
    await handleMusicSearch(
      new Request('http://api.test/api/music/search?q=daft+punk&country=usa'),
    );
    await handleMusicSearch(new Request('http://api.test/api/music/search?q=daft+punk'));
    await handleMusicSearch(
      new Request('http://api.test/api/music/search?q=daft+punk&country=%3Cscript%3E'),
    );

    expect(seen).toEqual(['GB', 'JP', undefined, undefined, undefined]);
  });

  it('an empty catalog answer is the honest answer — no substitution', async () => {
    setItunesSearchRunnerForTests(() => Promise.resolve([]));
    const fake = installFakeSearch([entry()]);

    const tracks = await musicSearch('ultra obscure song', 20);

    expect(tracks).toEqual([]);
    expect(fake.query()).toBe(''); // the yt-dlp runner never ran
  });

  it('falls back to the yt-dlp pass when the catalog fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setItunesSearchRunnerForTests(() => Promise.reject(new Error('iTunes search responded 503')));
    setResolveConfiguredForTests(true);
    const fake = installFakeSearch([entry()]);

    const tracks = await musicSearch('daft punk around the world', 20);

    expect(tracks.map((t) => t.id)).toEqual(['dwDns8x3Jb4']);
    expect(fake.query()).toBe('daft punk around the world');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('falling back to yt-dlp'));
  });

  it('a catalog failure with no yt-dlp surfaces the error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setItunesSearchRunnerForTests(() => Promise.reject(new Error('iTunes search responded 503')));
    setResolveConfiguredForTests(false);

    await expect(musicSearch('daft punk around the world', 20)).rejects.toThrow(
      'iTunes search responded 503',
    );
  });
});

describe('handleMusicCapabilities — honest capability copy', () => {
  function probe(): Promise<{ search: boolean; resolve: boolean; reason?: string }> {
    return handleMusicCapabilities(new Request('http://padify.local/api/music/capabilities')).then(
      async (response) => (await response.json()) as never,
    );
  }

  it('search needs nothing — it reports on even without yt-dlp', async () => {
    setMusicOfflineForTests(false);
    setResolveConfiguredForTests(false);

    await expect(probe()).resolves.toEqual({
      search: true,
      resolve: false,
      reason:
        'Stream resolution is not configured on this server (yt-dlp is unavailable) — songs are listed but will not play.',
    });
  });

  it('a full deployment reports both capabilities and no reason', async () => {
    setMusicOfflineForTests(false);
    setResolveConfiguredForTests(true);

    await expect(probe()).resolves.toEqual({ search: true, resolve: true });
  });

  it('the off switch turns everything off and names itself', async () => {
    setMusicOfflineForTests(true);
    setResolveConfiguredForTests(true);

    await expect(probe()).resolves.toEqual({
      search: false,
      resolve: false,
      reason: 'The music service is disabled on this server (MUSIC_OFFLINE=1).',
    });
  });
});

describe('popularMusic — the Home view payload', () => {
  /** A chart row as Apple's RSS feeds report them. */
  function rssRow(id: string): Record<string, unknown> {
    return {
      id,
      name: `Song ${id}`,
      artistName: 'Artist',
      artworkUrl100: 'https://is1-ssl.mzstatic.com/img/100x100bb.jpg',
    };
  }

  /** A full track as the iTunes /lookup enrichment returns them. */
  function lookupRow(id: string): Record<string, unknown> {
    return {
      wrapperType: 'track',
      kind: 'song',
      trackId: Number(id),
      trackName: `Song ${id}`,
      artistName: 'Artist',
      collectionId: 999,
      collectionName: 'Album',
      trackViewUrl: 'https://music.apple.com/song',
      artworkUrl100: 'https://is1-ssl.mzstatic.com/img/100x100bb.jpg',
      trackTimeMillis: 200_000,
      trackExplicitness: 'notExplicit',
      previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a',
    };
  }

  /** Stubs fetch with Apple-shaped RSS + lookup endpoint fakes. */
  function stubAppleCharts(
    good: { storefront: string; ids: string[] }[],
    broken: string[] = [],
    lookupWorks = true,
  ): void {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/lookup')) {
        if (!lookupWorks) return new Response('error', { status: 500 });
        const ids = (new URL(url).searchParams.get('id') ?? '').split(',').filter(Boolean);
        return new Response(JSON.stringify({ results: ids.map(lookupRow) }), { status: 200 });
      }
      const storefront =
        good.find((p) => url.includes(`/${p.storefront}/music/most-played`))?.storefront ??
        broken.find((s) => url.includes(`/${s}/music/most-played`));
      if (!storefront || broken.includes(storefront)) {
        return new Response('not found', { status: 404 });
      }
      const feed = good.find((p) => p.storefront === storefront)!;
      return new Response(
        JSON.stringify({ feed: { title: 'Top Songs', results: feed.ids.map(rssRow) } }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
  }

  it('fetches each storefront independently and drops the failures', async () => {
    setPopularStorefrontsForTests(['us', 'gb', 'fr']);
    stubAppleCharts(
      [
        { storefront: 'us', ids: ['1', '2'] },
        { storefront: 'fr', ids: ['3'] },
      ],
      ['gb'],
    );

    const playlists = await popularMusic();

    expect(playlists.map((p) => p.id)).toEqual(['us', 'fr']);
    expect(playlists[0].name).toBe('Top Songs · US');
    expect(playlists[0].image).toBe('https://is1-ssl.mzstatic.com/img/600x600bb.jpg');
    expect(playlists[0].tracks.map((t) => t.id)).toEqual(['it:1', 'it:2']);
    expect(playlists[0].tracks[0].duration_ms).toBe(200_000); // the lookup enriched it
    vi.unstubAllGlobals();
  });

  it('a failed lookup still serves the bare chart rows', async () => {
    setPopularStorefrontsForTests(['us']);
    stubAppleCharts([{ storefront: 'us', ids: ['1'] }], [], false);

    const playlists = await popularMusic();

    expect(playlists).toHaveLength(1);
    expect(playlists[0].tracks.map((t) => t.id)).toEqual(['it:1']);
    expect(playlists[0].tracks[0].duration_ms).toBe(0); // no enrichment — renders without a length
    vi.unstubAllGlobals();
  });

  it('caches the payload within the TTL', async () => {
    setPopularStorefrontsForTests(['us']);
    stubAppleCharts([{ storefront: 'us', ids: ['1'] }]);

    const first = await popularMusic();
    const second = await popularMusic();

    expect(second).toBe(first); // same array identity — one fetch behind the scenes
    expect(
      vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes('most-played')),
    ).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('an empty answer is never cached — the next request retries', async () => {
    setPopularStorefrontsForTests(['gone1', 'gone2']);
    stubAppleCharts([], ['gone1', 'gone2']);

    const first = await popularMusic();
    const second = await popularMusic();

    expect(first).toEqual([]);
    expect(second).toEqual([]);
    const chartCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).includes('most-played')).length;
    expect(chartCalls).toBe(4); // 2 storefronts × 2 rounds — every round retried
    vi.unstubAllGlobals();
  });

  it('retries HTTP 429 rate limits on individual storefronts before dropping them', async () => {
    setPopularStorefrontsForTests(['us', 'fr']);
    const counts = new Map<string, number>();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/lookup')) {
        return new Response(JSON.stringify({ results: [lookupRow('1'), lookupRow('2')] }), {
          status: 200,
        });
      }
      const match = url.match(/\/([a-z]{2})\/music\/most-played/);
      const storefront = match?.[1] ?? '';
      const seen = (counts.get(storefront) ?? 0) + 1;
      counts.set(storefront, seen);
      if (storefront === 'fr' && seen === 1) {
        return new Response('rate limited', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          feed: { title: 'Top Songs', results: [rssRow(storefront === 'us' ? '1' : '2')] },
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const playlists = await popularMusic();

    expect(playlists.map((p) => p.id)).toEqual(['us', 'fr']);
    expect(counts.get('fr')).toBe(2);
    vi.unstubAllGlobals();
  });

  it('partial caches expire quickly and rescue transient single-storefront failures from per-storefront cache', async () => {
    vi.useFakeTimers();
    try {
      setPopularStorefrontsForTests(['us', 'gb', 'fr', 'de']);
      let failGbFr = true;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes('/lookup')) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        const match = url.match(/\/([a-z]{2})\/music\/most-played/);
        const storefront = match?.[1] ?? '';
        if (failGbFr && (storefront === 'gb' || storefront === 'fr')) {
          return new Response('upstream error', { status: 503 });
        }
        return new Response(
          JSON.stringify({ feed: { title: 'Top Songs', results: [rssRow('10')] } }),
          { status: 200 },
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const partialPromise = popularMusic();
      await vi.runAllTimersAsync();
      const partial = await partialPromise;
      expect(partial.map((p) => p.id)).toEqual(['us', 'de']);

      // Advance past the 60s partial cache TTL — missing gb/fr should heal back to all 4.
      failGbFr = false;
      vi.advanceTimersByTime(65_000);
      const healedPromise = popularMusic();
      await vi.runAllTimersAsync();
      const healed = await healedPromise;
      expect(healed.map((p) => p.id)).toEqual(['us', 'gb', 'fr', 'de']);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('parseYtMusicRadioPayload & handleMusicRelated — zero-credential radio', () => {
  it('parses playlistPanelVideoRenderer items, strips Topic suffix, skips seed & invalid rows', () => {
    const payload = {
      contents: {
        items: [
          {
            playlistPanelVideoRenderer: {
              videoId: 'seed1234567',
              title: { runs: [{ text: 'Seed Song' }] },
              longBylineText: { runs: [{ text: 'Seed Artist - Topic' }] },
              lengthText: { runs: [{ text: '3:30' }] },
            },
          },
          {
            playlistPanelVideoRenderer: {
              videoId: 'relA1234567',
              title: { runs: [{ text: 'Digital Love' }] },
              longBylineText: {
                runs: [{ text: 'Daft Punk - Topic' }, { text: ' • ' }, { text: 'Discovery' }],
              },
              lengthText: { runs: [{ text: '5:01' }] },
              thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/art.jpg' }] },
            },
          },
          {
            playlistPanelVideoRenderer: {
              videoId: 'badShort123',
              title: { runs: [{ text: 'Intro' }] },
              longBylineText: { runs: [{ text: 'Artist' }] },
              lengthText: { runs: [{ text: '0:12' }] },
            },
          },
          {
            playlistPanelVideoRenderer: {
              videoId: 'unsafeUrl12',
              title: { runs: [{ text: 'Nightcall' }] },
              shortBylineText: { runs: [{ text: 'Kavinsky' }] },
              lengthText: { runs: [{ text: '4:18' }] },
              thumbnail: { thumbnails: [{ url: 'http://127.0.0.1/evil.jpg' }] },
            },
          },
        ],
      },
    };

    const tracks = parseYtMusicRadioPayload(payload, 'seed1234567', 10);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      id: 'relA1234567',
      uri: 'youtube:video:relA1234567',
      name: 'Digital Love',
      duration_ms: 301_000,
    });
    expect(tracks[0]!.artists[0]!.name).toBe('Daft Punk');
    expect(tracks[0]!.album.images[0]!.url).toBe('https://lh3.googleusercontent.com/art.jpg');
    expect(tracks[1]!.album.images[0]!.url).toBe(
      'https://i.ytimg.com/vi/unsafeUrl12/mqdefault.jpg',
    );
  });

  it('rejects missing title & invalid trackId with 400 and serves 503 when offline', async () => {
    setMusicOfflineForTests(false);
    const bad = await handleMusicRelated(
      new Request('http://padify.local/api/music/related?trackId=short'),
    );
    expect(bad.status).toBe(400);

    setMusicOfflineForTests(true);
    const off = await handleMusicRelated(
      new Request('http://padify.local/api/music/related?title=Dreams&artist=Fleetwood+Mac'),
    );
    expect(off.status).toBe(503);
  });
});
