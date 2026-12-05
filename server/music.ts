/**
 * Padify API — free music endpoints (no account needed).
 *
 * The music player's server side: clients get full-song playback with no
 * Spotify login at all. Four pieces:
 *
 *   1. Metadata search — Spotify's public /v1/search (tracks only) through
 *      a Client-Credentials proxy. Spotify IS the catalog now: when the
 *      app credentials below are missing, /api/music/search says so
 *      honestly (503) instead of quietly substituting some other source.
 *      The one deliberate alternative is explicit: /api/music/direct-search
 *      runs yt-dlp's flat playlist search (mapped into the same catalog
 *      shape) for the player's "skip the song search" action — user-
 *      initiated only, never a silent fallback.
 *
 *   2. Popular music — /api/music/popular fetches a small set of Spotify's
 *      editorial playlists (cover art + first tracks each) for the Home
 *      view. Cached in memory for hours; the playlist ids are env-
 *      configurable and failures are dropped one by one.
 *
 *   3. Stream resolution — given a track's title/artist/duration, run
 *      yt-dlp against YouTube search, pick the candidate whose duration is
 *      closest to the catalog duration, and return the direct `bestaudio`
 *      stream URL. Tracks that arrived from the direct search carry an
 *      11-character YouTube video id, and resolve directly by that id —
 *      no second search needed (Spotify ids are 22 chars, so the two
 *      never collide).
 *
 *   4. The same yt-dlp guards apply to every path: only the ~10 KB text
 *      URL crosses the wire — the audio flows client → googlevideo.com,
 *      never through this server, so the 10 GB/month AlwaysData bandwidth
 *      budget is essentially untouched.
 *
 * Resolutions are cached (SQLite + memory) keyed by track id with a
 * TTL well inside googlevideo URL lifetimes, so repeat plays are one cheap
 * SELECT. In-flight requests for the same track dedupe into one yt-dlp run,
 * and at most a couple of yt-dlp processes run at once to protect the
 * 128 MB RAM budget of small always-on hosts (a bestaudio resolution
 * peaks around ~55 MB; a flat search is ~2 MB).
 *
 * Environment:
 *   SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET  — optional. App credentials
 *       for the catalog search (a Spotify app you own; no user login
 *       involved). When absent, song search and popular music are simply
 *       unavailable — the capabilities endpoint says so; there is no
 *       substitute catalog.
 *   SPOTIFY_MARKET  — optional market code for search (e.g. "US").
 *   SPOTIFY_POPULAR_PLAYLISTS — optional comma-separated Spotify playlist
 *       ids for the Home view (defaults to Spotify's flagship editorial
 *       playlists). Each id is fetched independently; failures drop out.
 *   YTDLP_PATH      — override the yt-dlp binary location.
 *   MUSIC_RESOLVE_CONCURRENCY — simultaneous yt-dlp processes (default 2).
 */

import type { Db, SqlValue } from './db';

const DAY_MS = 86_400_000;
/** googlevideo URLs live ~6h; refresh comfortably before that. */
const RESOLVE_TTL_MS = 3 * 60 * 60 * 1000;
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_SEARCH_URL = 'https://api.spotify.com/v1/search';
const SPOTIFY_PLAYLIST_URL = 'https://api.spotify.com/v1/playlists';

/** The Home view's editorial playlists — Spotify's flagship ids. Every
 *  fetch is independent, so a stale or region-locked id just drops out. */
const DEFAULT_POPULAR_PLAYLIST_IDS = [
  '37i9dQZF1DXcBWIGoYBM5M', // Today's Top Hits
  '37i9dQZF1DX0XUsuxWHRQd', // RapCaviar
  '37i9dQZF1DX10zKzsJ2jva', // Viva Latino
  '37i9dQZF1DX4WYpdgoIcn6', // Chill Hits
];
const POPULAR_PLAYLIST_IDS = (process.env.SPOTIFY_POPULAR_PLAYLISTS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter((id) => /^[A-Za-z0-9]{10,64}$/.test(id));
const POPULAR_TRACKS_PER_PLAYLIST = 10;
/** Editorial lists change daily; six hours keeps the app token traffic
 *  negligible while still feeling current. */
const POPULAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export interface PopularPlaylist {
  id: string;
  name: string;
  image: string | null;
  tracks: SearchTrack[];
}
const YTDLP_TIMEOUT_MS = 30_000;
const YTDLP_SEARCH_TIMEOUT_MS = 20_000;
const YTDLP_CANDIDATES = 3;
const MEMORY_CACHE_MAX = 200;
/** YouTube video ids are exactly 11 chars of [A-Za-z0-9_-]; Spotify's are 22. */
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID ?? '';
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET ?? '';
const SPOTIFY_MARKET = (process.env.SPOTIFY_MARKET ?? '').trim().toUpperCase();
const YTDLP_PATH = process.env.YTDLP_PATH?.trim() || 'yt-dlp';
const RESOLVE_CONCURRENCY = Math.max(
  1,
  Math.min(4, Number(process.env.MUSIC_RESOLVE_CONCURRENCY ?? '2') || 2),
);

// ---------------------------------------------------------------------------
// Client-Credentials token (catalog access, no user)
// ---------------------------------------------------------------------------

let appToken: { value: string; expiresAt: number } | null = null;

/** True when the Spotify catalog backend has its app credentials. */
function spotifyCatalogConfigured(): boolean {
  if (spotifyCatalogConfiguredForTests !== null) {
    return spotifyCatalogConfiguredForTests;
  }
  return Boolean(SPOTIFY_CLIENT_ID && SPOTIFY_CLIENT_SECRET);
}

/** Song search IS the Spotify catalog — no substitute backend. yt-dlp
 *  still powers playback and the explicit direct-search endpoint, but a
 *  deployment without app credentials no longer pretends to have a
 *  catalog (the old “YouTube-shaped rows” fallback is gone). */
export function searchConfigured(): boolean {
  return spotifyCatalogConfigured();
}

async function getAppToken(): Promise<string> {
  if (appToken && Date.now() < appToken.expiresAt - 60_000) {
    return appToken.value;
  }
  const basic = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const response = await fetch(SPOTIFY_TOKEN_URL, {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Spotify token endpoint responded ${response.status}`);
  }
  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Spotify token response missing access_token');
  }
  appToken = {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return appToken.value;
}

// ---------------------------------------------------------------------------
// Search: proxy /v1/search (tracks), trimmed to what the player renders
// ---------------------------------------------------------------------------

interface SearchTrack {
  id: string;
  uri: string;
  name: string;
  artists: { name: string; uri: string }[];
  album: {
    id: string;
    uri: string;
    name: string | null;
    images: { url: string }[];
    artists?: { name: string; uri: string }[];
  };
  duration_ms: number;
  explicit: boolean;
  preview_url: string | null;
  is_playable?: boolean;
}

/**
 * The catalog search — Spotify only. Failures propagate: the route
 * handler turns them into an honest 502 and the capabilities probe
 * reflects the outage on the next poll. A broken catalog no longer
 * silently swaps in another provider's rows.
 */
export async function musicSearch(q: string, limit: number): Promise<SearchTrack[]> {
  if (!spotifyCatalogConfigured()) {
    throw new Error('Song search is not configured on this server (no Spotify credentials).');
  }
  return spotifySearchForRunner(q, limit);
}

/** Dispatches through the test seam when installed (mirrors runYtSearch). */
function spotifySearchForRunner(q: string, limit: number): Promise<SearchTrack[]> {
  if (spotifySearchRunnerForTests) {
    return spotifySearchRunnerForTests(q, limit);
  }
  return spotifySearch(q, limit);
}

let spotifySearchRunnerForTests:
  | ((q: string, limit: number) => Promise<SearchTrack[]>)
  | null = null;

/** Test hook — swaps the token+search HTTP path for a fake. */
export function setSpotifySearchRunnerForTests(
  runner: ((q: string, limit: number) => Promise<SearchTrack[]>) | null,
): void {
  spotifySearchRunnerForTests = runner;
}

let spotifyCatalogConfiguredForTests: boolean | null = null;
let resolveConfiguredForTests: boolean | null = null;

/** Test hook — forces the Spotify-configured answer (env consts are frozen). */
export function setSpotifyCatalogConfiguredForTests(value: boolean | null): void {
  spotifyCatalogConfiguredForTests = value;
}

/** Test hook — forces the yt-dlp-configured answer (Bun.which is absent under Node). */
export function setResolveConfiguredForTests(value: boolean | null): void {
  resolveConfiguredForTests = value;
}

async function spotifySearch(q: string, limit: number): Promise<SearchTrack[]> {
  const token = await getAppToken();
  const params = new URLSearchParams({
    q,
    type: 'track',
    limit: String(limit),
  });
  if (SPOTIFY_MARKET) params.set('market', SPOTIFY_MARKET);

  const response = await fetch(`${SPOTIFY_SEARCH_URL}?${params.toString()}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (response.status === 401) {
      appToken = null; // stale cached token — next call re-fetches
    }
    throw new Error(`Spotify search responded ${response.status}`);
  }
  const data = (await response.json()) as {
    tracks?: { items?: unknown[] };
  };
  return (data.tracks?.items ?? []).filter(isRenderableTrack);
}

function isRenderableTrack(value: unknown): value is SearchTrack {
  if (!value || typeof value !== 'object') return false;
  const track = value as Record<string, unknown>;
  return (
    typeof track.id === 'string' &&
    typeof track.uri === 'string' &&
    typeof track.name === 'string' &&
    Array.isArray(track.artists)
  );
}

// ---------------------------------------------------------------------------
// Popular music: Spotify's editorial playlists for the Home view
// ---------------------------------------------------------------------------

let popularCache: { value: PopularPlaylist[]; at: number } | null = null;

let popularRunnerForTests: (() => Promise<PopularPlaylist[]>) | null = null;
let popularPlaylistIdsForTests: string[] | null = null;

/** Test hook — swaps the playlist fetch path for a fake. */
export function setPopularRunnerForTests(
  runner: (() => Promise<PopularPlaylist[]>) | null,
): void {
  popularRunnerForTests = runner;
}

/** Test hook — pins the playlist id list (the env const is frozen). */
export function setPopularPlaylistIdsForTests(ids: string[] | null): void {
  popularPlaylistIdsForTests = ids;
}

function popularPlaylistIds(): string[] {
  if (popularPlaylistIdsForTests) return popularPlaylistIdsForTests;
  return POPULAR_PLAYLIST_IDS.length > 0 ? POPULAR_PLAYLIST_IDS : DEFAULT_POPULAR_PLAYLIST_IDS;
}

/** One editorial playlist: metadata + the first tracks, best-effort. */
async function fetchPopularPlaylist(id: string, token: string): Promise<PopularPlaylist | null> {
  const meta = await fetch(`${SPOTIFY_PLAYLIST_URL}/${id}?fields=name,images`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!meta.ok) {
    throw new Error(`Spotify playlist ${id} responded ${meta.status}`);
  }
  const metaJson = (await meta.json()) as {
    name?: unknown;
    images?: { url?: unknown }[];
  };

  const tracksResponse = await fetch(
    `${SPOTIFY_PLAYLIST_URL}/${id}/tracks?limit=${POPULAR_TRACKS_PER_PLAYLIST}`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!tracksResponse.ok) {
    throw new Error(`Spotify playlist tracks ${id} responded ${tracksResponse.status}`);
  }
  const tracksJson = (await tracksResponse.json()) as {
    items?: { track?: unknown }[];
  };

  const name = typeof metaJson.name === 'string' ? metaJson.name : '';
  if (!name) return null;
  const image = metaJson.images?.find((img) => typeof img?.url === 'string')?.url;
  const tracks = (tracksJson.items ?? [])
    .map((item) => item.track)
    .filter(isRenderableTrack);
  return {
    id,
    name,
    image: typeof image === 'string' ? image : null,
    tracks,
  };
}

/**
 * The cached popular payload — one refresh per TTL. Playlists are fetched
 * independently (allSettled): one stale id, region lock or outage drops
 * that card instead of blanking the view. When NOTHING came back the
 * answer stays uncached, so the next request retries instead of serving
 * an empty home for six hours.
 */
export async function popularMusic(): Promise<PopularPlaylist[]> {
  if (popularCache && Date.now() - popularCache.at < POPULAR_CACHE_TTL_MS) {
    return popularCache.value;
  }
  if (popularRunnerForTests) return popularRunnerForTests();
  const token = await getAppToken();
  const settled = await Promise.allSettled(
    popularPlaylistIds().map((id) => fetchPopularPlaylist(id, token)),
  );
  const playlists = settled
    .flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []))
    .filter((playlist) => playlist.tracks.length > 0);
  if (playlists.length === 0) return [];
  popularCache = { value: playlists, at: Date.now() };
  return playlists;
}

// ---------------------------------------------------------------------------
// Direct search: the explicit yt-dlp catalog pass (skip-the-search action)
// ---------------------------------------------------------------------------

/** The slice of a flat-search entry the mapping reads (everything is best-effort). */
interface YtSearchEntry {
  id?: unknown;
  title?: unknown;
  duration?: unknown;
  channel?: unknown;
  uploader?: unknown;
  channel_id?: unknown;
  channel_url?: unknown;
  live_status?: unknown;
  thumbnails?: unknown;
  view_count?: unknown;
}

/**
 * Test seam for the flat-search runner, mirroring setYtDlpRunnerForTests
 * below: the vitest suite swaps the process out for a fake that returns
 * raw entries, so the mapping (title cleanup, artist split, artwork,
 * duration filters) runs under Node where Bun.spawn does not exist.
 */
let ytSearchRunnerForTests: ((q: string, limit: number) => Promise<unknown[]>) | null = null;

/** Test hook — see the seam doc above. */
export function setYtSearchRunnerForTests(
  runner: ((q: string, limit: number) => Promise<unknown[]>) | null,
): void {
  ytSearchRunnerForTests = runner;
}

/** Runs yt-dlp's fast flat search (no format extraction, ~2 MB of RAM). */
function runYtSearch(q: string, limit: number): Promise<unknown[]> {
  if (ytSearchRunnerForTests) {
    return ytSearchRunnerForTests(q, limit);
  }
  // The same guard the resolver path runs under (see withResolverSlot):
  // the module's memory budget assumes at most a couple of yt-dlp
  // processes at once, and a search IS one of them. Spawning it bare —
  // while the resolve path queued — let a burst of searches (up to 41s
  // each, retries included) fan out past the cap on exactly the hosts
  // the cap protects.
  return withResolverSlot(
    () =>
      new Promise<unknown[]>((resolve, reject) => {
        const proc = Bun.spawn(
          [
            YTDLP_PATH,
            '--no-warnings',
            '--flat-playlist',
            '--dump-single-json',
            `ytsearch${limit}:${q}`,
          ],
          {
            stdout: 'pipe',
            stderr: 'pipe',
            stdin: 'ignore',
          },
        );

        let settled = false;
        const done = (err: Error | null, out: string): void => {
          if (settled) return;
          settled = true;
          if (err) {
            reject(err);
            return;
          }
          try {
            const data = JSON.parse(out) as { entries?: unknown };
            resolve(Array.isArray(data.entries) ? data.entries : []);
          } catch {
            reject(new Error('yt-dlp search returned unusable JSON.'));
          }
        };

        const timer = setTimeout(() => {
          proc.kill();
          done(new Error('yt-dlp search timed out.'), '');
        }, YTDLP_SEARCH_TIMEOUT_MS);

        Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
          .then(([out, , code]) => {
            clearTimeout(timer);
            done(code === 0 ? null : new Error(`yt-dlp search exited with code ${code}.`), out);
          })
          .catch((error: unknown) => {
            clearTimeout(timer);
            done(error instanceof Error ? error : new Error('yt-dlp search failed.'), '');
          });
      }),
  );
}

/** One retry after a beat — YouTube's soft rate limits are transient. */
const SEARCH_RETRY_DELAY_MS = 900;

async function runYtSearchWithRetry(q: string, limit: number): Promise<unknown[]> {
  try {
    return await runYtSearch(q, limit);
  } catch (first) {
    await new Promise((resolve) => setTimeout(resolve, SEARCH_RETRY_DELAY_MS));
    try {
      return await runYtSearch(q, limit);
    } catch {
      throw first; // surface the original failure
    }
  }
}

/** Parenthesized/bracketed suffixes that carry no song information. */
const TITLE_NOISE =
  /official|audio|video|lyrics?|lyrical|visualizer|visualiser|hd|hq|4k|1080p|720p|mv|remaster|mono|stereo|full\s+song|single|explicit|clean|edit|version|album|radio|audio\s+only/i;

/** Bare, unbracketed trailers: "Song Official Music Video", "Song HD 1080p". */
const TITLE_TAIL_NOISE =
  /\s+((official\s+)?(music\s+)?(video|audio|visuali[sz]er|lyrics?))\s*$/i;
const TITLE_TAIL_QUALITY = /\s+((hd|hq|4k|1080p|720p)(\s+remastered)?)\s*$/i;

/** Drops trailing "(Official Audio)"-style suffixes, repeatedly. */
function cleanTrackTitle(raw: string): string {
  let title = raw.trim();
  // Leading bracket noise first: "[Official Video] Song".
  for (;;) {
    const lead = title.match(/^\s*[([{]([^()[\]{}]*)[)}\]]\s+/);
    if (!lead || !TITLE_NOISE.test(lead[1] ?? '')) break;
    title = title.slice((lead.index ?? 0) + lead[0].length).trim();
  }
  // Then trailing "(Official Audio)" suffixes.
  for (;;) {
    const match = title.match(/\s+[([{]([^()[\]{}]*)[)}\]]\s*$/);
    if (!match || !TITLE_NOISE.test(match[1] ?? '')) break;
    title = title.slice(0, match.index ?? 0).trim();
  }
  // Then bare trailers: "Song Official Music Video", "Song HD 1080p" —
  // repeatedly, so "HD 1080p" loses both tokens.
  for (;;) {
    const next = title.replace(TITLE_TAIL_NOISE, '').replace(TITLE_TAIL_QUALITY, '').trim();
    if (next === title) break;
    title = next;
  }
  return title || raw.trim();
}

/** "Daft Punk - Topic" (auto-generated music channels) → "Daft Punk". */
function cleanChannelName(entry: YtSearchEntry): string {
  const raw = typeof entry.channel === 'string' && entry.channel.trim()
    ? entry.channel
    : typeof entry.uploader === 'string'
      ? entry.uploader
      : '';
  return raw.replace(/\s*-\s*Topic$/i, '').trim();
}

/** "Artist - Song" titles (also en/em dashes, "Artist | Song") split into
 *  their two halves; anything else stays whole. */
const TITLE_SEPARATORS = [' - ', ' – ', ' — ', ' | '];

function splitTitle(title: string, channel: string): { name: string; artist: string } {
  for (const separator of TITLE_SEPARATORS) {
    const dash = title.indexOf(separator);
    if (dash > 0 && dash <= 80) {
      const artist = title.slice(0, dash).trim();
      const name = title.slice(dash + separator.length).trim();
      if (artist && name) return { name, artist };
    }
  }
  return { name: title, artist: channel || 'YouTube' };
}

/** The largest thumbnail yt-dlp reported, or the always-available one. */
function entryThumbnail(entry: YtSearchEntry, id: string): { url: string }[] {
  if (Array.isArray(entry.thumbnails)) {
    const best = [...entry.thumbnails]
      .filter((t): t is { url: string } => Boolean(t) && typeof (t as { url?: unknown }).url === 'string')
      .map((t) => ({ url: (t as { url: string }).url }))
      .pop();
    if (best) return [best];
  }
  return [{ url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` }];
}

/** True when the flat entry came from an auto-generated "X - Topic" channel. */
function isTopicChannel(entry: YtSearchEntry): boolean {
  const raw =
    typeof entry.channel === 'string' && entry.channel.trim()
      ? entry.channel
      : typeof entry.uploader === 'string'
        ? entry.uploader
        : '';
  return /\s-\s*Topic$/i.test(raw);
}

/** The entry's view count, when yt-dlp reported one (ranking only). */
function entryViewCount(entry: YtSearchEntry): number {
  return typeof entry.view_count === 'number' && entry.view_count > 0 ? entry.view_count : 0;
}

/** Maps flat-search entries into the catalog shape the player renders. */
function youtubeTrackFrom(entry: YtSearchEntry): SearchTrack | null {
  const id = typeof entry.id === 'string' ? entry.id : '';
  if (!YT_ID.test(id)) return null; // not a video we can resolve later
  if (entry.live_status === 'is_live') return null; // no length to align against
  const durationSec =
    typeof entry.duration === 'number' && entry.duration > 0 ? Math.round(entry.duration) : null;
  if (durationSec === null) return null; // live/unknown length — skip, not a song row

  const rawTitle = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : '';
  if (!rawTitle) return null;
  const channel = cleanChannelName(entry);
  const { name, artist } = splitTitle(cleanTrackTitle(rawTitle), channel);
  const artistUri =
    typeof entry.channel_url === 'string' && entry.channel_url ? entry.channel_url : '';
  const channelId = typeof entry.channel_id === 'string' ? entry.channel_id : '';

  return {
    id,
    uri: `youtube:video:${id}`,
    name,
    artists: [{ name: artist, uri: artistUri }],
    album: {
      id: channelId,
      uri: artistUri,
      name: 'YouTube',
      images: entryThumbnail(entry, id),
      artists: [{ name: artist, uri: artistUri }],
    },
    duration_ms: durationSec * 1000,
    explicit: false,
    preview_url: null,
    is_playable: true,
  };
}

// ---- catalog quality: junk filter, dedupe, ranking -------------------------

/**
 * Titles that mark a video as NOT the song itself: hour-long dumps, loops,
 * compilations, reactions, karaoke/instrumental stand-ins, nightcore edits.
 * Deliberately keeps remixes and live performances — those are real tracks.
 */
const JUNK_TITLE =
  /\b\d{1,2}\s*(hour|hr|hours|hrs)\b|\bhour\s+long\b|\bextended\b|\bloop(s|ed)?\b|\bcompilation\b|\bfull\s+album\b|\bcomplete\s+album\b|\bnon[-\s]?stop\b|\breaction\b|\breacts?\b|\bkaraoke\b|\binstrumental\b|\btutorial\b|\bhow\s+to\s+play\b|\bblack\s+screen\b|\bnightcore\b|\bsped\s+up\b|\bspeed\s+up\b|\bslowed\b|\b8d\b|\basmr\b|\bmashup\b|\bmedley\b|\bbest\s+of\s+(the\s+)?(19|20)\d\d\b|\bgreatest\s+hits\b|\btop\s+\d+\b|\b24\/7\b|\bplaylist\b|\bsong\s+of\s+the\s+day\b|\bsong\s+des\s+tages\b|\bin\s+reverse\b|\breversed\b/i;

/** Song rows shorter/longer than this are clips or dumps, not tracks. */
const MIN_SONG_SEC = 40;
const MAX_SONG_SEC = 1200;
/** The direct search's generous ceiling — genre searches genuinely want
 *  long mixes. */
const MAX_MIX_SEC = 4 * 60 * 60;

/** Lowercased alphanumerics only — the dedupe spelling of artist + name. */
function dedupeKey(artist: string, name: string): string {
  const norm = (value: string): string =>
    value
      .toLowerCase()
      .replace(/\(.*?\)/g, ' ')
      .replace(/\[.*?\]/g, ' ')
      .replace(/(^|\s)the\s/g, ' ')
      .replace(/[^a-z0-9]+/g, '');
  return `${norm(artist)}|${norm(name)}`;
}

interface RankedEntry {
  entry: YtSearchEntry;
  track: SearchTrack;
  key: string;
  topic: boolean;
  views: number;
  index: number; // YouTube's own relevance position
}

/**
 * The dedupe + ranking half of the catalog pass: one row per song (the
 * best video for it — official "- Topic" upload first, then views, then
 * the plainer title), Topic uploads surfaced, relevance order kept.
 */
function dedupeAndRank(ranked: RankedEntry[], limit: number): SearchTrack[] {
  // One row per song: keep the group's best video at the position of its
  // first appearance.
  const bestByKey = new Map<string, RankedEntry>();
  for (const item of ranked) {
    const incumbent = bestByKey.get(item.key);
    const beats =
      !incumbent ||
      (item.topic && !incumbent.topic) ||
      (item.topic === incumbent.topic &&
        (item.views > incumbent.views ||
          (item.views === incumbent.views &&
            item.track.name.length < incumbent.track.name.length)));
    if (beats) {
      const withPos = { ...item, index: incumbent ? incumbent.index : item.index };
      bestByKey.set(item.key, withPos);
    }
  }

  return [...bestByKey.values()]
    .sort((a, b) => (b.topic ? 1 : 0) - (a.topic ? 1 : 0) || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.track);
}

/**
 * The catalog pass: filter junk, dedupe, rank. When the junk filter would
 * leave nothing — a genre query like "lofi hip hop" where every result IS
 * a mix — fall back to the unfiltered (but still sane-length, deduped)
 * entries: those mixes are exactly what the searcher wanted.
 */
function buildCatalog(entries: unknown[], limit: number): SearchTrack[] {
  const clean: RankedEntry[] = [];
  const everything: RankedEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as YtSearchEntry;
    const duration = typeof raw.duration === 'number' ? raw.duration : 0;
    if (duration < MIN_SONG_SEC || duration > MAX_MIX_SEC) {
      continue; // shorts and day-long dumps — not playable rows
    }
    const track = youtubeTrackFrom(raw);
    if (!track) continue;
    const item: RankedEntry = {
      entry: raw,
      track,
      key: dedupeKey(track.artists[0]?.name ?? '', track.name),
      topic: isTopicChannel(raw),
      views: entryViewCount(raw),
      index: everything.length,
    };
    everything.push(item);
    // Song-length rows only; longer mixes ride along for the fallback.
    if (duration <= MAX_SONG_SEC && !JUNK_TITLE.test(typeof raw.title === 'string' ? raw.title : '')) {
      clean.push(item);
    }
  }

  const songs = dedupeAndRank(clean, limit);
  if (songs.length > 0) return songs;
  return dedupeAndRank(everything, limit);
}

/**
 * The direct search: yt-dlp's flat YouTube search mapped into the catalog
 * shape. The old silent fallback of /api/music/search — now its own,
 * deliberate endpoint the player's "skip the song search" action calls.
 * Over-fetches on purpose: filtering + dedupe trim the raw list back
 * down, so the user still sees `limit` clean rows instead of a thin,
 * junky page.
 */
export async function directSearch(q: string, limit: number): Promise<SearchTrack[]> {
  const fetchCount = Math.min(40, limit + 12);
  const entries = await runYtSearchWithRetry(q, fetchCount);
  return buildCatalog(entries, limit);
}

// ---------------------------------------------------------------------------
// yt-dlp: availability probe + guarded execution
// ---------------------------------------------------------------------------

let ytDlpAvailable: boolean | null = null;

export function resolveConfigured(): boolean {
  if (resolveConfiguredForTests !== null) {
    return resolveConfiguredForTests;
  }
  if (ytDlpAvailable === null) {
    // typeof guard: the vitest suite imports this module under Node, where
    // the Bun global (and Bun.which) does not exist — production always runs Bun.
    ytDlpAvailable = typeof Bun !== 'undefined' && Boolean(Bun.which(YTDLP_PATH));
  }
  return ytDlpAvailable;
}

/** Small semaphore so a burst of plays can't fan out into many processes. */
let activeResolvers = 0;
const resolverQueue: (() => void)[] = [];

async function withResolverSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeResolvers >= RESOLVE_CONCURRENCY) {
    await new Promise<void>((resolve) => resolverQueue.push(resolve));
  }
  activeResolvers += 1;
  try {
    return await task();
  } finally {
    activeResolvers -= 1;
    const next = resolverQueue.shift();
    if (next) next();
  }
}

interface Candidate {
  videoId: string;
  durationSec: number | null;
  url: string;
}

/**
 * Test seam for the yt-dlp process runner. Production runs Bun.spawn
 * (below); the vitest suite (src/server-music-resolve.test.ts) swaps in a
 * fake so the whole resolver pipeline — candidate parsing, duration
 * selection, SQLite + memory caching, fresh-bypass, in-flight dedupe —
 * runs under Node, where Bun.spawn does not exist. The old coverage was
 * a hand-rolled bun-only script outside CI; the seam puts it in `npm run
 * test` with the rest of the gates. Null restores the real runner.
 */
let ytDlpRunnerForTests: ((query: string) => Promise<Candidate[]>) | null = null;

/** Test hook — see the seam doc above. */
export function setYtDlpRunnerForTests(
  runner: ((query: string) => Promise<Candidate[]>) | null,
): void {
  ytDlpRunnerForTests = runner;
}

/** Test hook — clears the memory cache and the in-flight dedupe map. */
export function resetMusicResolverForTests(): void {
  memoryCache.clear();
  negativeCache.clear();
  inFlight.clear();
  ytSearchRunnerForTests = null;
  spotifySearchRunnerForTests = null;
  spotifyCatalogConfiguredForTests = null;
  resolveConfiguredForTests = null;
}

/** Test hook — clears the popular payload, its seams and the cached app
 *  token between cases. */
export function resetPopularMusicForTests(): void {
  popularCache = null;
  popularRunnerForTests = null;
  popularPlaylistIdsForTests = null;
  appToken = null;
}

/**
 * Runs yt-dlp over YouTube search and returns the parsed candidates —
 * one attempt, with an optional arg prefix (the protocol-forced retries).
 */
function runYtDlpOnce(query: string, extraArgs: string[], timeoutMs: number): Promise<Candidate[]> {
  if (ytDlpRunnerForTests) {
    return ytDlpRunnerForTests(query);
  }
  return withResolverSlot(
    () =>
      new Promise<Candidate[]>((resolve, reject) => {
        const proc = Bun.spawn(
          [
            YTDLP_PATH,
            ...extraArgs,
            '--no-warnings',
            '--skip-download',
            '--quiet',
            '--simulate',
            '-f',
            'bestaudio',
            '--print',
            '%(id)s\t%(duration)s\t%(url)s',
            `ytsearch${YTDLP_CANDIDATES}:${query}`,
          ],
          {
            stdout: 'pipe',
            stderr: 'pipe',
            stdin: 'ignore',
          },
        );

        const timer = setTimeout(() => {
          proc.kill();
          reject(new Error('yt-dlp timed out.'));
        }, timeoutMs);

        const done = (err: Error | null, out: string): void => {
          clearTimeout(timer);
          if (err) {
            reject(err);
            return;
          }
          const candidates: Candidate[] = [];
          for (const line of out.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const [videoId, duration, url] = trimmed.split('\t');
            if (!videoId || !url || !url.startsWith('http')) continue;
            const dur = Number(duration);
            candidates.push({
              videoId,
              durationSec: Number.isFinite(dur) && dur > 0 ? dur : null,
              url,
            });
          }
          if (candidates.length === 0) {
            reject(new Error('No playable audio found.'));
            return;
          }
          resolve(candidates);
        };

        Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
          .then(([out, , code]) => {
            done(code === 0 ? null : new Error(`yt-dlp exited with code ${code}.`), out);
          })
          .catch((error: unknown) => done(error as Error, ''));
      }),
  );
}

/** Fallback-attempt timeouts: the first try gets the full window. */
const YTDLP_FALLBACK_TIMEOUT_MS = 15_000;

/**
 * The resolver's protocol ladder: the OS-preferred family first, then the
 * other one. Shared-host egress reputations differ per address family (a
 * boot may egress via a bot-flagged IPv6 /64 while its IPv4 NAT is clean,
 * or the reverse), so a failure on one family is worth one try on the
 * other before giving the client the bad news.
 */
async function runYtDlp(query: string): Promise<Candidate[]> {
  try {
    return await runYtDlpOnce(query, [], YTDLP_TIMEOUT_MS);
  } catch (first) {
    try {
      return await runYtDlpOnce(query, ['-4'], YTDLP_FALLBACK_TIMEOUT_MS);
    } catch {
      try {
        return await runYtDlpOnce(query, ['-6'], YTDLP_FALLBACK_TIMEOUT_MS);
      } catch {
        throw first;
      }
    }
  }
}

/** Pick the candidate whose duration best matches the Spotify duration. */
function pickCandidate(
  candidates: Candidate[],
  targetSec: number | null,
): Candidate | null {
  const usable = candidates.filter((c) => c.url && c.videoId);
  if (usable.length === 0) return null;
  if (!targetSec || targetSec <= 0) return usable[0];
  let best: Candidate | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of usable) {
    if (candidate.durationSec === null) continue;
    const score = Math.abs(candidate.durationSec - targetSec);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best ?? usable[0];
}

// ---------------------------------------------------------------------------
// Resolution cache (memory + SQLite) with in-flight dedupe
// ---------------------------------------------------------------------------

export interface ResolvedStream {
  url: string;
  videoId: string;
  durationSec: number | null;
  cached: boolean;
}

interface CacheRow {
  video_id: string;
  url: string;
  duration_sec: number | null;
  expires_at: number;
}

const memoryCache = new Map<string, CacheRow>();
const inFlight = new Map<string, Promise<ResolvedStream>>();

/**
 * Recently-missed cache keys, remembered so a repeat miss costs MEMORY,
 * not a database round-trip. The resolve endpoint peeks the cache before
 * any rate limit (cached answers are free on purpose — see
 * handleMusicResolve), so an anonymous caller spraying unknown ids used
 * to get one free Turso read per request; now the second ask of the same
 * key is answered from here. Short TTL: a resolution can land at any
 * moment and writeCache clears the entry in-process.
 */
const negativeCache = new Map<string, number>();
const NEGATIVE_CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_MAX = 1_000;

function rememberMiss(key: string): void {
  negativeCache.set(key, Date.now() + NEGATIVE_CACHE_TTL_MS);
  if (negativeCache.size > NEGATIVE_CACHE_MAX) {
    const oldest = negativeCache.keys().next().value;
    if (oldest !== undefined) negativeCache.delete(oldest);
  }
}

function forgetMiss(key: string): void {
  negativeCache.delete(key);
}

function rememberRow(key: string, row: CacheRow): void {
  memoryCache.set(key, row);
  if (memoryCache.size > MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

async function readCache(db: Db, key: string): Promise<CacheRow | null> {
  const mem = memoryCache.get(key);
  if (mem && mem.expires_at > Date.now()) return mem;

  const missUntil = negativeCache.get(key);
  if (missUntil !== undefined) {
    if (missUntil > Date.now()) return null;
    negativeCache.delete(key); // expired negative — the DB gets one more look
  }

  try {
    const rows = await db.all(
      'select video_id, url, duration_sec, expires_at from music_resolutions where key = ?',
      [key],
    );
    const row = rows[0];
    if (!row) {
      rememberMiss(key);
      return null;
    }
    const parsed: CacheRow = {
      video_id: String(row.video_id),
      url: String(row.url),
      duration_sec: row.duration_sec === null ? null : Number(row.duration_sec),
      expires_at: Number(row.expires_at),
    };
    if (parsed.expires_at <= Date.now()) {
      rememberMiss(key);
      await db
        .run('delete from music_resolutions where key = ?', [key])
        .catch(() => undefined);
      return null;
    }
    forgetMiss(key);
    rememberRow(key, parsed);
    return parsed;
  } catch {
    return null; // cache table missing/unavailable — resolution still works
  }
}

async function writeCache(db: Db, key: string, row: CacheRow): Promise<void> {
  rememberRow(key, row);
  forgetMiss(key);
  try {
    await db.run(
      `insert into music_resolutions (key, video_id, url, duration_sec, expires_at)
       values (?, ?, ?, ?, ?)
       on conflict(key) do update set
         video_id = excluded.video_id,
         url = excluded.url,
         duration_sec = excluded.duration_sec,
         expires_at = excluded.expires_at`,
      [key, row.video_id, row.url, row.duration_sec, row.expires_at] as SqlValue[],
    );
  } catch {
    /* cache write is best-effort */
  }
}

/**
 * Resolves a direct audio stream URL for a track. `fresh` bypasses the
 * cached URL (the client asks for this when a previously served URL fails
 * to play — googlevideo links die after a few hours).
 *
 * Cache-key discipline: a track id that is NOT a YouTube id (a Spotify
 * id) resolves by TITLE/ARTIST — so the cache key binds the query, not
 * just the id. The old id-only key let any anonymous caller pre-resolve
 * a known id with a wrong title and poison every legitimate client's
 * answer for the TTL.
 */
function resolveCacheKey(input: {
  key: string;
  title: string;
  artist: string;
  durationMs: number | null;
}): string {
  if (YT_ID.test(input.key)) return input.key;
  return `${input.key}:${input.title}|${input.artist}|${input.durationMs ?? 0}`;
}

export async function resolveTrackStream(
  db: Db,
  input: {
    key: string;
    title: string;
    artist: string;
    durationMs: number | null;
    fresh: boolean;
  },
): Promise<ResolvedStream> {
  const cacheKey = resolveCacheKey(input);
  const pending = inFlight.get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<ResolvedStream> => {
    if (!input.fresh) {
      const cached = await readCache(db, cacheKey);
      if (cached) {
        return {
          url: cached.url,
          videoId: cached.video_id,
          durationSec: cached.duration_sec,
          cached: true,
        };
      }
    }

    const targetSec =
      input.durationMs && input.durationMs > 0 ? Math.round(input.durationMs / 1000) : null;
    const candidates = await runYtDlp(buildResolveQuery(input));
    const chosen = pickCandidate(candidates, targetSec);
    if (!chosen) {
      throw new Error('No playable audio found.');
    }

    const row: CacheRow = {
      video_id: chosen.videoId,
      url: chosen.url,
      duration_sec: chosen.durationSec,
      expires_at: Date.now() + RESOLVE_TTL_MS,
    };
    await writeCache(db, cacheKey, row);
    return {
      url: chosen.url,
      videoId: chosen.videoId,
      durationSec: chosen.durationSec,
      cached: false,
    };
  })();

  inFlight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlight.delete(cacheKey);
  }
}

/**
 * The cache peek the rate limiter uses: a cached answer costs the server
 * nothing, so the resolve bucket is charged only on actual work (the old
 * flow charged every request — with the shared 'local' bucket under the
 * default proxy trust, two users skipping through a playlist 429'd within
 * a minute).
 */
export async function peekResolvedStream(
  db: Db,
  input: { key: string; title: string; artist: string; durationMs: number | null },
): Promise<ResolvedStream | null> {
  const cached = await readCache(db, resolveCacheKey(input));
  if (!cached) return null;
  return {
    url: cached.url,
    videoId: cached.video_id,
    durationSec: cached.duration_sec,
    cached: true,
  };
}

/**
 * What the resolver asks yt-dlp for: tracks whose id is a YouTube video id
 * (they arrived from the fallback search) resolve directly by that id —
 * Spotify's 22-character ids fall back to the title/artist search.
 */
function buildResolveQuery(input: { key: string; title: string; artist: string }): string {
  if (YT_ID.test(input.key)) {
    return `https://www.youtube.com/watch?v=${input.key}`;
  }
  return buildSearchQuery(input.title, input.artist);
}

function buildSearchQuery(title: string, artist: string): string {
  const parts = [artist, title].map((part) => part.trim()).filter(Boolean);
  return `${parts.join(' - ')} audio`.slice(0, 200);
}

/** Housekeeping for boot: drop resolution rows that are long dead. */
export async function sweepMusicCache(db: Db): Promise<void> {
  try {
    await db.run('delete from music_resolutions where expires_at <= ?', [Date.now() - DAY_MS]);
  } catch {
    /* table may not exist on first boot before applySchema */
  }
}

// ---------------------------------------------------------------------------
// Route handlers — the no-login endpoints, HTTP-shaped.
// ---------------------------------------------------------------------------

import { json } from './http';
import { asInt } from './notes';
import { rateLimited } from './ratelimit';
// The track id shape — the id border's one music definition
// (shared/wire.ts).
import { MUSIC_TRACK_ID_PATTERN } from '../shared/wire';

export async function handleMusicCapabilities(request: Request): Promise<Response> {
  // The reason string rides along when a capability is off: the client
  // used to replace the server's precise diagnosis with a generic
  // "looks offline" message, which is how "spotify isn't linked" rumors
  // start. The copy no longer promises a substitute catalog either —
  // search is Spotify, or it is off.
  const search = spotifyCatalogConfigured();
  const resolve = resolveConfigured();
  const reason = !search
    ? 'Song search is not configured on this server (no Spotify credentials).'
    : !resolve
      ? 'Stream resolution is not configured on this server (yt-dlp is unavailable).'
      : undefined;
  return json(request, { search, resolve, ...(reason ? { reason } : {}) });
}

export async function handleMusicSearch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
  const limit = Math.min(30, Math.max(1, asInt(url.searchParams.get('limit'), 20)));
  if (q.length < 1) {
    return json(request, { error: 'Missing search query.' }, 400);
  }
  if (!searchConfigured()) {
    return json(
      request,
      { error: 'Song search is not configured on this server (no Spotify credentials).' },
      503,
    );
  }
  try {
    const tracks = await musicSearch(q, limit);
    return json(request, { tracks });
  } catch (error) {
    // Search-down reports used to leave zero server-side evidence — the
    // friendly 502 told the user to retry while the log said nothing.
    console.warn('[padify-api] search failed', q, error);
    return json(request, { error: 'Search is temporarily unavailable — try again.' }, 502);
  }
}

/**
 * The skip-the-catalog search: the same yt-dlp pass the old silent
 * fallback used, but reachable only when the user asks for it. The UI
 * copy never names the machinery — to the player this is just "search by
 * title instead".
 */
export async function handleMusicDirectSearch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
  const limit = Math.min(30, Math.max(1, asInt(url.searchParams.get('limit'), 20)));
  if (q.length < 1) {
    return json(request, { error: 'Missing search query.' }, 400);
  }
  if (!resolveConfigured()) {
    return json(request, { error: 'Song search is not configured on this server.' }, 503);
  }
  if (rateLimited(request, 'music-search')) {
    return json(
      request,
      { error: 'Too many song lookups — take a breath and try again in a minute.' },
      429,
    );
  }
  try {
    const tracks = await directSearch(q, limit);
    return json(request, { tracks });
  } catch (error) {
    console.warn('[padify-api] direct search failed', q, error);
    return json(request, { error: 'Search is temporarily unavailable — try again.' }, 502);
  }
}

/** The Home view's popular songs and playlists (Spotify editorial). */
export async function handleMusicPopular(request: Request): Promise<Response> {
  if (!spotifyCatalogConfigured()) {
    return json(
      request,
      { error: 'Popular music is not configured on this server (no Spotify credentials).' },
      503,
    );
  }
  // Shared bucket with catalog search: same caller profile, and one more
  // knobs-free limit is not worth a new bucket name.
  if (rateLimited(request, 'music-search')) {
    return json(
      request,
      { error: 'Too many song lookups — take a breath and try again in a minute.' },
      429,
    );
  }
  try {
    const playlists = await popularMusic();
    return json(request, { playlists });
  } catch (error) {
    console.warn('[padify-api] popular music failed', error);
    return json(request, { error: 'Popular music is temporarily unavailable — try again.' }, 502);
  }
}

export async function handleMusicResolve(db: Db, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const trackId = (url.searchParams.get('trackId') ?? '').trim();
  const title = (url.searchParams.get('title') ?? '').trim().slice(0, 200);
  const artist = (url.searchParams.get('artist') ?? '').trim().slice(0, 300);
  const durationMs = asInt(url.searchParams.get('durationMs'), 0);
  const fresh = url.searchParams.get('fresh') === '1';
  if (!MUSIC_TRACK_ID_PATTERN.test(trackId)) {
    return json(request, { error: 'Missing or invalid track id.' }, 400);
  }
  if (!title) {
    return json(request, { error: 'Missing track title.' }, 400);
  }
  if (!resolveConfigured()) {
    return json(request, {
      error: 'Free playback is not configured on this server (yt-dlp missing).'
    }, 503);
  }
  const input = {
    key: trackId,
    title,
    artist,
    durationMs: durationMs > 0 ? durationMs : null,
    fresh
  };
  // Cache-first: a cached answer costs the server nothing, so the resolve
  // bucket charges only when real yt-dlp work is about to run. (The route
  // itself carries no bucket on purpose — see routes.ts.) But the PEEK is
  // not free — it is one database read — so it carries its own generous
  // pace: unknown ids are remembered as misses in memory (readCache's
  // negative cache) and repeat asks never reach the database, while a
  // caller spraying fresh unknown ids is bounded here instead of drawing
  // one free Turso round-trip per request.
  if (rateLimited(request, 'music-peek')) {
    return json(
      request,
      { error: 'Too many song lookups — take a breath and try again in a minute.' },
      429,
    );
  }
  if (!fresh) {
    const cached = await peekResolvedStream(db, input);
    if (cached) {
      return json(request, cached);
    }
  }
  if (rateLimited(request, 'music-resolve')) {
    return json(
      request,
      { error: 'Too many song lookups — take a breath and try again in a minute.' },
      429,
    );
  }
  try {
    const stream = await resolveTrackStream(db, input);
    return json(request, stream);
  } catch (error) {
    const message = error instanceof Error && /timed out/.test(error.message)
      ? 'Resolving this song took too long — try again.'
      : 'Could not find a stream for this song.';
    return json(request, { error: message }, 404);
  }
}
