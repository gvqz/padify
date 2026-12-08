/**
 * Padify API — free music endpoints (no account needed).
 *
 * The music player's server side: clients get full-song playback with no
 * account, no login and no credentials anywhere. Four pieces:
 *
 *   1. Metadata search — the iTunes Search API (a plain server-side fetch,
 *      no keys, no account), trimmed to what the player renders. When it
 *      fails, search falls back to the yt-dlp pass below, so a catalog
 *      outage degrades instead of blinding the player.
 *
 *   2. Popular music — /api/music/popular reads Apple's public RSS charts
 *      (the "Top Songs" feeds per storefront) for the Home view. Cached in
 *      memory for hours; the storefronts are env-configurable and failures
 *      are dropped one by one.
 *
 *   3. Stream resolution — two phases. The flat search (cheap, no format
 *      extraction) ranks the YouTube results against the catalog's
 *      title/artist/duration: duration match first, official "- Topic"
 *      uploads preferred, junk titles (loops, karaoke, "1 hour") and
 *      preview-length clips penalized. Then ONE full extraction of the
 *      best entry returns the direct `bestaudio` stream URL. Tracks that
 *      arrived from the yt-dlp search carry an 11-character YouTube video
 *      id and skip the ranking — the exact video resolves by its watch
 *      URL (catalog ids are namespaced `it:<n>`, so the two never
 *      collide). Failures stay calm and user-shaped ("try again in a
 *      little while"); the ops-grade diagnosis for a bot-walled host
 *      lives in the server log, not in a toast.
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
 *   MUSIC_POPULAR_STOREFRONTS — optional comma-separated storefront codes
 *       for the Home view's RSS charts (default "us,gb,fr,de"). Each is
 *       fetched independently; failures drop out.
 *   MUSIC_SEARCH_COUNTRY — optional iTunes storefront code for search
 *       (default "US").
 *   YTDLP_PATH      — override the yt-dlp binary location.
 *   YTDLP_COOKIES_FILE — optional Netscape-format cookies.txt handed to
 *       every yt-dlp invocation: YouTube bot-walls anonymous datacenter
 *       egress ("Sign in to confirm you're not a bot"), and cookies are
 *       the documented unblock. The file lives on the host, never in
 *       this repo — the env var is the pointer (see CLOUD_SETUP.md).
 *   MUSIC_RESOLVE_CONCURRENCY — simultaneous yt-dlp processes (default 2).
 */

import type { Db, SqlValue } from './db';

const DAY_MS = 86_400_000;
/** googlevideo URLs live ~6h; refresh comfortably before that. */
const RESOLVE_TTL_MS = 3 * 60 * 60 * 1000;
const ITUNES_SEARCH_URL = 'https://itunes.apple.com/search';
const ITUNES_LOOKUP_URL = 'https://itunes.apple.com/lookup';
const APPLE_RSS_URL = 'https://rss.marketingtools.apple.com/api/v2';

/** The Home view's chart storefronts — Apple's public RSS "Top Songs"
 *  feeds. Every fetch is independent, so a storefront without a feed just
 *  drops out. */
const DEFAULT_POPULAR_STOREFRONTS = ['us', 'gb', 'fr', 'de'];
const POPULAR_STOREFRONTS = (process.env.MUSIC_POPULAR_STOREFRONTS ?? '')
  .split(',')
  .map((code) => code.trim().toLowerCase())
  .filter((code) => /^[a-z]{2}$/.test(code));
const POPULAR_TRACKS_PER_PLAYLIST = 10;
/** Charts refresh daily; six hours keeps the request traffic negligible
 *  while still feeling current. */
const POPULAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Partial chart responses (fewer storefronts than configured) expire
 *  quickly so transient CDN/network failures self-heal within a minute
 *  instead of hiding missing charts for six hours. */
const POPULAR_PARTIAL_CACHE_TTL_MS = 60 * 1000;
/** The iTunes storefront search answers from ("US" by default). */
const SEARCH_COUNTRY = (process.env.MUSIC_SEARCH_COUNTRY ?? 'US').trim().toUpperCase() || 'US';

export interface PopularPlaylist {
  id: string;
  name: string;
  image: string | null;
  tracks: SearchTrack[];
}
const YTDLP_TIMEOUT_MS = 30_000;
const YTDLP_SEARCH_TIMEOUT_MS = 20_000;
/** The flat-search entry count a resolve pass ranks before its single
 *  extraction — over-fetched on purpose; the ranking trims the junk. */
const RESOLVE_SEARCH_COUNT = 12;
/** How many ranked entries earn a full extraction attempt: the best
 *  entry plus one fallback when the best is individually broken
 *  (region-locked, rental-only). An IP-level block repeats on every
 *  video — the bot-wall guard stops the loop instead. */
const RESOLVE_EXTRACT_ATTEMPTS = 2;
const MEMORY_CACHE_MAX = 200;
/**
 * YouTube video ids are exactly 11 chars of [A-Za-z0-9_-]; catalog ids are
 * namespaced (`it:<n>`), so an iTunes id can never be mistaken for one.
 */
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

const YTDLP_PATH = process.env.YTDLP_PATH?.trim() || 'yt-dlp';
/** Optional cookies file (Netscape format) for every yt-dlp invocation.
 *  YouTube bot-walls anonymous datacenter egress — "Sign in to confirm
 *  you're not a bot" — and a cookies.txt exported from a signed-in
 *  browser is the documented unblock. The file lives on the host, never
 *  in the repo; this env var is the pointer. */
const YTDLP_COOKIES_FILE = process.env.YTDLP_COOKIES_FILE?.trim() || '';

/** yt-dlp argv for the optional cookies file. */
function ytDlpCookieArgs(): string[] {
  return YTDLP_COOKIES_FILE ? ['--cookies', YTDLP_COOKIES_FILE] : [];
}

/** YouTube's IP-reputation block — the signature yt-dlp prints when the
 *  host's anonymous egress is bot-walled. It is THE failure behind
 *  "every song falls back to a 30-second preview" on shared hosts. */
const BOT_WALL_RE = /sign in to confirm (?:you'?re|you’?re|you) not a bot/i;
/** What a bot-walled resolve reports to the client (and the log). The
 *  client-facing copy is deliberately free of ops vocabulary ("IP",
 *  "server", "YouTube") — users read it as "try again later", while the
 *  owner's remediation trail stays in the boot log (warnBotWallOnce). */
export const YT_BOT_WALL_MESSAGE =
  "This song can't play right now — please try again in a little while.";
const RESOLVE_CONCURRENCY = Math.max(
  1,
  Math.min(4, Number(process.env.MUSIC_RESOLVE_CONCURRENCY ?? '2') || 2),
);
/** The deployment-wide off switch: MUSIC_OFFLINE=1 serves no music
 *  network calls at all — the capabilities probe says so and every
 *  endpoint answers 503. Private deployments use it where a live catalog
 *  is unwanted; the e2e boots use it where the run must be deterministic
 *  (the old credentials gate used to provide this honesty by accident). */
const MUSIC_OFFLINE = process.env.MUSIC_OFFLINE === '1';

let musicOfflineForTests: boolean | null = null;

/** Test hook — forces the off-switch answer (the env const is frozen). */
export function setMusicOfflineForTests(value: boolean | null): void {
  musicOfflineForTests = value;
}

function musicOffline(): boolean {
  return musicOfflineForTests ?? MUSIC_OFFLINE;
}

// ---------------------------------------------------------------------------
// Search: the iTunes Search API, trimmed to what the player renders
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
 * The catalog search — the iTunes Search API first; when it fails (an
 * Apple outage, an egress hiccup on the host), the yt-dlp pass takes the
 * query: the player would rather have YouTube-shaped rows than a 502. A
 * legit "no results" from the catalog is returned as-is — empty is the
 * honest answer, not a failure.
 */
export async function musicSearch(q: string, limit: number): Promise<SearchTrack[]> {
  try {
    return await itunesSearchForRunner(q, limit);
  } catch (err) {
    if (!resolveConfigured()) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[padify-api] catalog search failed (${reason}) — falling back to yt-dlp`);
    return directSearch(q, limit);
  }
}

/** Dispatches through the test seam when installed (mirrors runYtSearch). */
function itunesSearchForRunner(q: string, limit: number): Promise<SearchTrack[]> {
  if (itunesSearchRunnerForTests) {
    return itunesSearchRunnerForTests(q, limit);
  }
  return itunesSearch(q, limit);
}

let itunesSearchRunnerForTests:
  | ((q: string, limit: number) => Promise<SearchTrack[]>)
  | null = null;

/** Test hook — swaps the catalog HTTP path for a fake. */
export function setItunesSearchRunnerForTests(
  runner: ((q: string, limit: number) => Promise<SearchTrack[]>) | null,
): void {
  itunesSearchRunnerForTests = runner;
}

let resolveConfiguredForTests: boolean | null = null;

/** Test hook — forces the yt-dlp-configured answer (Bun.which is absent under Node). */
export function setResolveConfiguredForTests(value: boolean | null): void {
  resolveConfiguredForTests = value;
}

/** The slice of an iTunes Search row the mapping reads (best-effort). */
interface ITunesRow {
  wrapperType?: unknown;
  kind?: unknown;
  trackId?: unknown;
  trackName?: unknown;
  artistName?: unknown;
  collectionId?: unknown;
  collectionName?: unknown;
  trackViewUrl?: unknown;
  artworkUrl100?: unknown;
  trackTimeMillis?: unknown;
  trackExplicitness?: unknown;
  previewUrl?: unknown;
}

async function itunesSearch(q: string, limit: number): Promise<SearchTrack[]> {
  const params = new URLSearchParams({
    term: q,
    media: 'music',
    entity: 'song',
    limit: String(limit),
    country: SEARCH_COUNTRY,
  });
  const response = await fetch(`${ITUNES_SEARCH_URL}?${params.toString()}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`iTunes search responded ${response.status}`);
  }
  const data = (await response.json()) as { results?: unknown };
  const rows = Array.isArray(data.results) ? data.results : [];
  return rows.filter(isRenderableITunesRow).map(itunesTrackFrom);
}

/** A row is renderable when it is a song with an id, a title, an artist and a length. */
function isRenderableITunesRow(value: unknown): value is ITunesRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as ITunesRow;
  if (row.wrapperType !== 'track' || row.kind !== 'song') return false;
  return (
    typeof row.trackId === 'number' &&
    Number.isFinite(row.trackId) &&
    typeof row.trackName === 'string' &&
    row.trackName.trim() !== '' &&
    typeof row.artistName === 'string' &&
    row.artistName.trim() !== '' &&
    typeof row.trackTimeMillis === 'number' &&
    row.trackTimeMillis > 0
  );
}

/** 100×100 thumbnails upscale to 600×600 by URL convention — same asset. */
function upscaleArtwork(url: string): string {
  return url.replace(/\/\d+x\d+bb\.(jpg|png)$/, '/600x600bb.$1');
}

/** Maps an iTunes row into the catalog shape the player renders. */
function itunesTrackFrom(row: ITunesRow): SearchTrack {
  const id = String(row.trackId);
  const artwork =
    typeof row.artworkUrl100 === 'string' && row.artworkUrl100
      ? upscaleArtwork(row.artworkUrl100)
      : '';
  const viewUrl = typeof row.trackViewUrl === 'string' ? row.trackViewUrl : '';
  return {
    // `it:` namespacing keeps catalog ids out of the 11-char YouTube id
    // shape forever (the resolver keys on that shape).
    id: `it:${id}`,
    uri: `itunes:track:${id}`,
    name: (row.trackName as string).trim(),
    artists: [{ name: (row.artistName as string).trim(), uri: viewUrl }],
    album: {
      id: typeof row.collectionId === 'number' ? String(row.collectionId) : '',
      uri: viewUrl,
      name: typeof row.collectionName === 'string' ? row.collectionName : '',
      images: artwork ? [{ url: artwork }] : [],
      artists: [],
    },
    duration_ms: Math.round(row.trackTimeMillis as number),
    explicit: row.trackExplicitness === 'explicit',
    preview_url: typeof row.previewUrl === 'string' && row.previewUrl ? row.previewUrl : null,
    is_playable: true,
  };
}

// ---------------------------------------------------------------------------
// Popular music: Apple's public RSS charts for the Home view
// ---------------------------------------------------------------------------

let popularCache: { value: PopularPlaylist[]; at: number } | null = null;
let popularInFlight: Promise<PopularPlaylist[]> | null = null;
const popularStorefrontCache = new Map<string, { value: PopularPlaylist; at: number }>();

let popularRunnerForTests: (() => Promise<PopularPlaylist[]>) | null = null;
let popularStorefrontsForTests: string[] | null = null;

/** Test hook — swaps the chart fetch path for a fake. */
export function setPopularRunnerForTests(
  runner: (() => Promise<PopularPlaylist[]>) | null,
): void {
  popularRunnerForTests = runner;
}

/** Test hook — pins the storefront list (the env const is frozen). */
export function setPopularStorefrontsForTests(storefronts: string[] | null): void {
  popularStorefrontsForTests = storefronts;
}

function popularStorefronts(): string[] {
  if (popularStorefrontsForTests) return popularStorefrontsForTests;
  return POPULAR_STOREFRONTS.length > 0 ? POPULAR_STOREFRONTS : DEFAULT_POPULAR_STOREFRONTS;
}

/** One chart card: a storefront's "Top Songs" feed, enriched to full rows. */
async function fetchPopularStorefront(
  storefront: string,
  staggerMs = 0,
): Promise<PopularPlaylist | null> {
  const inTest = Boolean(process.env.VITEST);
  if (staggerMs > 0 && !inTest) {
    await new Promise((resolve) => setTimeout(resolve, staggerMs));
  }
  const url = `${APPLE_RSS_URL}/${storefront}/music/most-played/${POPULAR_TRACKS_PER_PLAYLIST}/songs.json`;
  let feedResponse: Response | null = null;
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Padify/1.0',
        },
        signal: AbortSignal.timeout(8_000),
      });
      const retryableStatus = res.status === 429 || res.status >= 500;
      if (res.ok || !retryableStatus || attempt === maxAttempts - 1) {
        feedResponse = res;
        break;
      }
    } catch (err) {
      if (attempt === maxAttempts - 1) throw err;
    }
    const backoffMs = inTest ? 1 : 400 * (attempt + 1);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }
  if (!feedResponse || !feedResponse.ok) {
    throw new Error(`Apple RSS chart ${storefront} responded ${feedResponse?.status ?? 'error'}`);
  }
  const feed = (await feedResponse.json()) as {
    feed?: {
      title?: unknown;
      results?: { id?: unknown; name?: unknown; artistName?: unknown; artworkUrl100?: unknown }[];
    };
  };
  const rows = Array.isArray(feed.feed?.results) ? feed.feed.results : [];

  // The feed carries names and artwork but no lengths; ONE /lookup batch
  // call fills the real durations (and previews) for the whole card. If it
  // fails, the bare chart rows still render — the resolver picks their
  // stream by title/artist alone.
  const ids = rows
    .map((row) => (typeof row.id === 'number' || typeof row.id === 'string' ? String(row.id) : ''))
    .filter(Boolean);
  const byUri = new Map<string, SearchTrack>();
  if (ids.length > 0) {
    try {
      const lookupResponse = await fetch(`${ITUNES_LOOKUP_URL}?id=${ids.join(',')}`, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Padify/1.0',
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (lookupResponse.ok) {
        const data = (await lookupResponse.json()) as { results?: unknown };
        const found = Array.isArray(data.results) ? data.results : [];
        for (const track of found.filter(isRenderableITunesRow).map(itunesTrackFrom)) {
          byUri.set(track.uri, track);
        }
      }
    } catch {
      /* enrichment is best-effort — the bare chart rows still serve */
    }
  }

  const tracks: SearchTrack[] = [];
  for (const row of rows) {
    const id = typeof row.id === 'number' || typeof row.id === 'string' ? String(row.id) : '';
    const name = typeof row.name === 'string' ? row.name : '';
    const artist = typeof row.artistName === 'string' ? row.artistName : '';
    if (!id || !name || !artist) continue;
    const enriched = byUri.get(`itunes:track:${id}`);
    if (enriched) {
      tracks.push(enriched);
      continue;
    }
    const artwork =
      typeof row.artworkUrl100 === 'string' && row.artworkUrl100
        ? upscaleArtwork(row.artworkUrl100)
        : '';
    tracks.push({
      id: `it:${id}`,
      uri: `itunes:track:${id}`,
      name,
      artists: [{ name: artist, uri: '' }],
      album: {
        id: '',
        uri: '',
        name: '',
        images: artwork ? [{ url: artwork }] : [],
        artists: [],
      },
      duration_ms: 0,
      explicit: false,
      preview_url: null,
      is_playable: true,
    });
  }

  if (tracks.length === 0) return null;
  const feedTitle = typeof feed.feed?.title === 'string' ? feed.feed.title : '';
  return {
    id: storefront,
    name: feedTitle
      ? `${feedTitle} · ${storefront.toUpperCase()}`
      : `Top songs · ${storefront.toUpperCase()}`,
    image: tracks[0].album.images[0]?.url ?? null,
    tracks: tracks.slice(0, POPULAR_TRACKS_PER_PLAYLIST),
  };
}

/**
 * The cached popular payload — one refresh per TTL. Storefronts are
 * fetched independently (allSettled): one outage drops that card instead
 * of blanking the view, falls back to any fresh per-storefront snapshot,
 * and partial responses expire after 60s so missing charts recover
 * promptly instead of staying locked out for six hours.
 */
export async function popularMusic(): Promise<PopularPlaylist[]> {
  const storefronts = popularStorefronts();
  if (popularCache) {
    const isComplete = popularCache.value.length >= storefronts.length;
    const ttl = isComplete ? POPULAR_CACHE_TTL_MS : POPULAR_PARTIAL_CACHE_TTL_MS;
    if (Date.now() - popularCache.at < ttl) {
      return popularCache.value;
    }
  }
  if (popularRunnerForTests) return popularRunnerForTests();
  if (popularInFlight) return popularInFlight;

  const task = (async (): Promise<PopularPlaylist[]> => {
    const settled = await Promise.allSettled(
      storefronts.map((storefront, index) => fetchPopularStorefront(storefront, index * 60)),
    );
    const now = Date.now();
    const playlists: PopularPlaylist[] = [];
    for (let i = 0; i < storefronts.length; i++) {
      const storefront = storefronts[i]!;
      const result = settled[i]!;
      if (result.status === 'fulfilled' && result.value && result.value.tracks.length > 0) {
        popularStorefrontCache.set(storefront, { value: result.value, at: now });
        playlists.push(result.value);
        continue;
      }
      if (result.status === 'rejected') {
        console.warn(`[padify-api] popular chart ${storefront} failed`, result.reason);
      }
      const cachedStorefront = popularStorefrontCache.get(storefront);
      if (cachedStorefront && now - cachedStorefront.at < POPULAR_CACHE_TTL_MS) {
        playlists.push(cachedStorefront.value);
      }
    }
    if (playlists.length === 0) {
      popularCache = null;
      return [];
    }
    popularCache = { value: playlists, at: now };
    return playlists;
  })();

  popularInFlight = task;
  try {
    return await task;
  } finally {
    if (popularInFlight === task) {
      popularInFlight = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Direct search: the yt-dlp catalog pass — the explicit "skip the search"
// action, and the fallback when the catalog API fails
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
            ...ytDlpCookieArgs(),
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
 * shape. Its own deliberate endpoint for the player's "skip the song
 * search" action — and the fallback /api/music/search degrades to when
 * the catalog API fails.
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
    if (ytDlpAvailable) void logYtDlpVersionOnce();
  }
  return ytDlpAvailable;
}

/** Boot-log line with the yt-dlp version — a stale yt-dlp is the other
 *  classic "everything plays as a 30-second preview" cause, and the log
 *  is where the owner checks it. Best-effort, once, fire-and-forget. */
let ytDlpVersionLogged = false;

async function logYtDlpVersionOnce(): Promise<void> {
  if (ytDlpVersionLogged || typeof Bun === 'undefined') return;
  ytDlpVersionLogged = true;
  try {
    const proc = Bun.spawn([YTDLP_PATH, '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    const version = out.trim();
    if (version) console.log(`[padify-api] yt-dlp ${version} (${YTDLP_PATH})`);
  } catch {
    /* version probe is best-effort */
  }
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
 * Test seam for the yt-dlp extraction runner (one video URL → parsed
 * candidates). Production runs Bun.spawn (below); the vitest suite
 * (src/server-music-resolve.test.ts) swaps in a fake so the whole
 * resolver pipeline — flat-search ranking, extraction selection, SQLite +
 * memory caching, fresh-bypass, in-flight dedupe — runs under Node, where
 * Bun.spawn does not exist. The old coverage was a hand-rolled bun-only
 * script outside CI; the seam puts it in `npm run test` with the rest of
 * the gates. Null restores the real runner.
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
  itunesSearchRunnerForTests = null;
  resolveConfiguredForTests = null;
  musicOfflineForTests = null;
  warnedBotWall = false;
  ytDlpVersionLogged = false;
}

/** Test hook — clears the popular payload and its seams between cases. */
export function resetPopularMusicForTests(): void {
  popularCache = null;
  popularInFlight = null;
  popularStorefrontCache.clear();
  popularRunnerForTests = null;
  popularStorefrontsForTests = null;
}

/**
 * Runs yt-dlp over one video URL and returns the parsed candidate — one
 * attempt, with an optional arg prefix (the protocol-forced retries).
 * The old `ytsearchN:` wrapper is gone on purpose: it made yt-dlp SEARCH
 * for the URL text (YouTube usually finds the video anyway — by luck,
 * not design).
 */
function runYtDlpOnce(
  videoUrl: string,
  extraArgs: string[],
  timeoutMs: number,
): Promise<Candidate[]> {
  if (ytDlpRunnerForTests) {
    return ytDlpRunnerForTests(videoUrl);
  }
  return withResolverSlot(
    () =>
      new Promise<Candidate[]>((resolve, reject) => {
        const proc = Bun.spawn(
          [
            YTDLP_PATH,
            ...ytDlpCookieArgs(),
            ...extraArgs,
            '--no-warnings',
            '--skip-download',
            '--quiet',
            '--simulate',
            '-f',
            'bestaudio',
            '--print',
            '%(id)s\t%(duration)s\t%(url)s',
            videoUrl,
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
          .then(([out, stderr, code]) => {
            done(code === 0 ? null : describeYtDlpFailure(code, stderr), out);
          })
          .catch((error: unknown) => done(error as Error, ''));
      }),
  );
}

/**
 * The error a failed extraction carries. The bot wall gets its own
 * message — it is the failure behind "every song is a 30-second
 * preview", and "Could not find a stream" would misdirect (the song IS
 * there; the host just is not allowed to ask for it right now). The
 * message doubles as the client copy, so it stays user-shaped; the
 * owner-grade diagnosis rides the boot log (warnBotWallOnce), not the
 * response.
 */
export function describeYtDlpFailure(code: number, stderr: string): Error {
  if (BOT_WALL_RE.test(stderr)) {
    return new Error(YT_BOT_WALL_MESSAGE);
  }
  const lastLine = stderr.trim().split('\n').pop()?.trim() ?? '';
  return new Error(
    lastLine
      ? `yt-dlp exited with code ${code}: ${lastLine.slice(0, 200)}`
      : `yt-dlp exited with code ${code}.`,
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
async function runYtDlp(videoUrl: string): Promise<Candidate[]> {
  try {
    return await runYtDlpOnce(videoUrl, [], YTDLP_TIMEOUT_MS);
  } catch (first) {
    try {
      return await runYtDlpOnce(videoUrl, ['-4'], YTDLP_FALLBACK_TIMEOUT_MS);
    } catch {
      try {
        return await runYtDlpOnce(videoUrl, ['-6'], YTDLP_FALLBACK_TIMEOUT_MS);
      } catch {
        throw first;
      }
    }
  }
}

/** Pick the candidate whose duration best matches the catalog duration. */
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
 * Cache-key discipline: a track id that is NOT a YouTube id (a catalog
 * id like `it:696886431`, or a legacy id from an older snapshot) resolves
 * by TITLE/ARTIST — so the cache key binds the query, not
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
    const candidates = await resolveCandidates(input, targetSec);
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
 * The resolver's yt-dlp work. A YouTube-id track (it arrived from the
 * yt-dlp search) resolves the exact video by its watch URL — one
 * extraction, no ranking needed. A catalog track runs the two-phase
 * pass: the flat search ranks its entries, then the best entry earns the
 * single full extraction — with one fallback entry when the best is
 * individually broken (region-locked, rental-only).
 */
async function resolveCandidates(
  input: { key: string; title: string; artist: string },
  targetSec: number | null,
): Promise<Candidate[]> {
  if (YT_ID.test(input.key)) {
    return runYtDlp(watchUrl(input.key));
  }
  const entries = await runYtSearchWithRetry(
    buildSearchQuery(input.title, input.artist),
    RESOLVE_SEARCH_COUNT,
  );
  const ranked = rankResolveEntries(entries, targetSec);
  if (ranked.length === 0) {
    throw new Error('No playable audio found.');
  }
  let lastError: unknown = null;
  for (const entry of ranked.slice(0, RESOLVE_EXTRACT_ATTEMPTS)) {
    try {
      return await runYtDlp(watchUrl(entry.id));
    } catch (err) {
      lastError = err;
      // An IP-level block repeats on every video — trying the next entry
      // is dead weight, and the honest error should not wait for it.
      if (err instanceof Error && err.message === YT_BOT_WALL_MESSAGE) throw err;
    }
  }
  throw lastError ?? new Error('No playable audio found.');
}

function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function buildSearchQuery(title: string, artist: string): string {
  const parts = [artist, title].map((part) => part.trim()).filter(Boolean);
  return `${parts.join(' - ')} audio`.slice(0, 200);
}

// ---- resolve ranking: the flat-search entries, scored ----------------------

/** One ranked flat-search entry — `score` is "error seconds": how much
 *  worse this entry is than a perfect match. Lower is better. */
interface RankedResolveEntry {
  id: string;
  score: number;
}

/**
 * Ranks the flat-search entries a resolve pass will choose from:
 *
 *   score = |duration − catalog duration|   (the alignment term)
 *         − 25   for an official "X - Topic" upload (the label's own audio)
 *         − min(10, log10(views + 1))        (the popularity tiebreak)
 *         + 90   if the title matches the junk list (loops, karaoke…)
 *         + 150  if it is a preview-length clip for a full-length song
 *         + 120  if it is a long dump for a song-length target
 *
 * With no catalog duration (chart rows without enrichment) the alignment
 * term is 0 and the junk/clip/topic terms still rank the entries; an
 * entry without a duration ranks last — it cannot be aligned. The sort is
 * stable, so ties keep YouTube's own relevance order.
 */
function rankResolveEntries(entries: unknown[], targetSec: number | null): RankedResolveEntry[] {
  const ranked: RankedResolveEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as YtSearchEntry;
    const id = typeof raw.id === 'string' ? raw.id : '';
    if (!YT_ID.test(id)) continue;
    if (raw.live_status === 'is_live') continue;
    const durationSec =
      typeof raw.duration === 'number' && raw.duration > 0 ? Math.round(raw.duration) : null;
    let score = 0;
    if (targetSec && targetSec > 0 && durationSec !== null) {
      score += Math.abs(durationSec - targetSec);
    } else if (durationSec === null) {
      score += 600; // unknown length — cannot be aligned
    }
    if (durationSec !== null && durationSec < 40) score += 150; // a Short or a teaser
    if (durationSec !== null && targetSec && targetSec >= 120 && durationSec < 60) {
      score += 150; // a preview-length clip standing in for the song
    }
    if (durationSec !== null && durationSec > 1200 && (targetSec ?? 0) <= 600) {
      score += 120; // a long mix/dump for a song-length track
    }
    if (JUNK_TITLE.test(typeof raw.title === 'string' ? raw.title : '')) score += 90;
    if (isTopicChannel(raw)) score -= 25;
    score -= Math.min(10, Math.log10(entryViewCount(raw) + 1));
    ranked.push({ id, score });
  }
  ranked.sort((a, b) => a.score - b.score);
  return ranked;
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
  // "looks offline" message, which is how "the player is broken" rumors
  // start. Search needs no configuration — the catalog is a plain fetch —
  // so only playback can be missing.
  const offline = musicOffline();
  const search = !offline;
  const resolve = !offline && resolveConfigured();
  const reason = offline
    ? 'The music service is disabled on this server (MUSIC_OFFLINE=1).'
    : !resolve
      ? 'Stream resolution is not configured on this server (yt-dlp is unavailable) — songs are listed but will not play.'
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
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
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
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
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

/** The Home view's popular songs and playlists (Apple's public RSS charts). */
export async function handleMusicPopular(request: Request): Promise<Response> {
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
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
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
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
    const detail = error instanceof Error ? error.message : '';
    // A bot-walled host must not blame the song in front of a user — the
    // client gets the calm "try again later" copy (YT_BOT_WALL_MESSAGE),
    // and the owner gets the honest diagnosis + remediation exactly once
    // per boot in the log below. Blaming the song misdirects users; the
    // ops detail mystifies them. One sentence, neither.
    if (detail === YT_BOT_WALL_MESSAGE) {
      warnBotWallOnce();
      return json(request, { error: detail }, 404);
    }
    const message = /timed out/.test(detail)
      ? 'Resolving this song took too long — try again.'
      : 'Could not find a stream for this song.';
    return json(request, { error: message }, 404);
  }
}

/** One log line per boot for the bot wall — the remediation (update
 *  yt-dlp; point YTDLP_COOKIES_FILE at a cookies.txt) belongs in the log,
 *  not in every response. */
let warnedBotWall = false;

function warnBotWallOnce(): void {
  if (warnedBotWall) return;
  warnedBotWall = true;
  console.warn(
    '[padify-api] YouTube is bot-walling this host\u2019s anonymous egress \u2014 every resolve fails and clients fall back to 30-second previews. ' +
      'Remediation: update yt-dlp (pip install -U yt-dlp), and/or export a signed-in browser\u2019s cookies to a Netscape cookies.txt on the host and point YTDLP_COOKIES_FILE at it.',
  );
}
