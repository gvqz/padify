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
 *      URL crosses the wire and the audio streams browser →
 *      googlevideo.com directly — the common case. Two named
 *      exceptions flow through the signed same-origin
 *      /api/music/stream proxy: IP-bound googlevideo URLs (signed to
 *      THIS host's egress — the browser cannot fetch them itself) and
 *      SoundCloud HLS (stitched server-side, bounded by a 2×24 MB LRU).
 *      The 10 GB/month AlwaysData budget stays essentially untouched,
 *      but "essentially" is the honest word, not a promise that no
 *      byte ever crosses.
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

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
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
const POPULAR_TRACKS_PER_PLAYLIST = 25;
/** Charts refresh daily; six hours keeps the request traffic negligible
 *  while still feeling current. */
const POPULAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Partial chart responses (fewer storefronts than configured) expire
 *  quickly so transient CDN/network failures self-heal within a minute
 *  instead of hiding missing charts for six hours. */
const POPULAR_PARTIAL_CACHE_TTL_MS = 60 * 1000;
/** Stale per-storefront rescue window so transient upstream outages never
 *  shrink a previously 4-chart Home down to 2 charts. */
const POPULAR_STALE_RESCUE_MS = 24 * 60 * 60 * 1000;
/** The iTunes storefront search answers from ("US" by default). */
const SEARCH_COUNTRY = (process.env.MUSIC_SEARCH_COUNTRY ?? 'US').trim().toUpperCase() || 'US';

/** D14: the listener's storefront from the request — a bare 2-letter ISO
 *  code, uppercased; anything else (absent, malformed, hostile) reads
 *  as undefined and the deployment's default answers. */
function normalizeSearchCountry(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return /^[A-Za-z]{2}$/.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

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
/** How many ranked entries earn a full extraction attempt: try up to 4
 *  different uploads when earlier candidates are region-locked or broken. */
const RESOLVE_EXTRACT_ATTEMPTS = 4;
/** Prefer browser-native progressive HTTP audio (m4a first for Safari/iOS +
 *  Chromium parity, avoiding raw HLS manifests when direct progressive audio
 *  exists), falling back to bestaudio/best. */
const YTDLP_AUDIO_FORMAT =
  'bestaudio[ext=m4a][protocol^=http][protocol!*=m3u8]/bestaudio[protocol^=http][protocol!*=m3u8]/bestaudio/best';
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
 *  host's anonymous egress is bot-walled. It is THE failure behind the
 *  pre-D1 symptom ("every song falls back to a 30-second preview") and
 *  the current one ("no full version found" on every song). */
const BOT_WALL_RE = /sign in to confirm (?:you'?re|you’?re|you) not a bot/i;
/** What a bot-walled resolve reports to the client (and the log). The
 *  client-facing copy is deliberately free of ops vocabulary ("IP",
 *  "server", "YouTube") — users read it as "try again later", while the
 *  owner's remediation trail stays in the boot log (warnBotWallOnce). */
export const YT_BOT_WALL_MESSAGE = 'Too many requests... please try again later.';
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
export async function musicSearch(
  q: string,
  limit: number,
  country?: string,
): Promise<SearchTrack[]> {
  try {
    return await itunesSearchForRunner(q, limit, country);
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
function itunesSearchForRunner(
  q: string,
  limit: number,
  country?: string,
): Promise<SearchTrack[]> {
  if (itunesSearchRunnerForTests) {
    return itunesSearchRunnerForTests(q, limit, country);
  }
  return itunesSearch(q, limit, country);
}

let itunesSearchRunnerForTests:
  | ((q: string, limit: number, country?: string) => Promise<SearchTrack[]>)
  | null = null;

/** Test hook — swaps the catalog HTTP path for a fake. */
export function setItunesSearchRunnerForTests(
  runner: ((q: string, limit: number, country?: string) => Promise<SearchTrack[]>) | null,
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

async function itunesSearch(
  q: string,
  limit: number,
  country?: string,
): Promise<SearchTrack[]> {
  const params = new URLSearchParams({
    term: q,
    media: 'music',
    entity: 'song',
    limit: String(limit),
    // D14: the listener's storefront from the request when the client
    // sent one, the deployment's default otherwise — the catalog speaks
    // to the listener's region, not the server operator's.
    country: country ?? SEARCH_COUNTRY,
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
    for (let attempt = 0; attempt < 2; attempt++) {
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
          break;
        }
      } catch {
        /* enrichment retries once, then falls back cleanly */
      }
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
      if (cachedStorefront && now - cachedStorefront.at < POPULAR_STALE_RESCUE_MS) {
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

/** Parses `"3:22"` or `"1:02:05"` YouTube duration text into integer seconds. */
function parseDurationLabel(text: string): number | null {
  const parts = text
    .trim()
    .split(':')
    .map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** Fast HTTP YouTube Music song search (~300ms vs 5-8s for cold yt-dlp subprocess). */
async function youtubeMusicHttpSearch(q: string, limit: number): Promise<YtSearchEntry[]> {
  try {
    const res = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://music.youtube.com',
        'user-agent': 'Mozilla/5.0',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20241120.01.00',
            hl: 'en',
            gl: SEARCH_COUNTRY || 'US',
          },
        },
        query: q,
        // InnerTube "Songs" filter shelf so Topic / official album audio ranks first
        params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV',
      }),
      signal: AbortSignal.timeout(7_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    const entries: YtSearchEntry[] = [];
    const seen = new Set<string>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object' || entries.length >= limit) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      const obj = node as Record<string, unknown>;
      const renderer = obj.musicResponsiveListItemRenderer as Record<string, unknown> | undefined;
      if (renderer && typeof renderer === 'object') {
        const vid =
          ((renderer.playlistItemData as Record<string, unknown> | undefined)?.videoId as
            | string
            | undefined) ?? '';
        if (YT_ID.test(vid) && !seen.has(vid)) {
          const cols = Array.isArray(renderer.flexColumns)
            ? (renderer.flexColumns as Record<string, unknown>[])
            : [];
          const colRuns = (idx: number): string[] => {
            const fc = cols[idx]?.musicResponsiveListItemFlexColumnRenderer as
              | Record<string, unknown>
              | undefined;
            const runs = (fc?.text as Record<string, unknown> | undefined)?.runs;
            return Array.isArray(runs)
              ? runs
                  .map((r) => (typeof (r as { text?: unknown }).text === 'string' ? (r as { text: string }).text : ''))
                  .filter(Boolean)
              : [];
          };
          const titleRuns = colRuns(0);
          const metaRuns = colRuns(1);
          const rawTitle = titleRuns[0] ?? '';
          let duration: number | null = null;
          const metaParts: string[] = [];
          for (const part of metaRuns) {
            const trimmed = part.trim();
            if (!trimmed || trimmed === '•' || trimmed === 'Song') continue;
            const parsedDur = parseDurationLabel(trimmed);
            if (parsedDur !== null && parsedDur >= 15) {
              duration = parsedDur;
            } else {
              metaParts.push(trimmed);
            }
          }
          const artist = metaParts[0] ?? '';
          if (rawTitle && duration !== null) {
            seen.add(vid);
            entries.push({
              id: vid,
              title: artist ? `${artist} - ${rawTitle}` : rawTitle,
              duration,
              channel: artist ? `${artist} - Topic` : 'YouTube Music',
              uploader: artist,
            });
          }
        }
      }
      for (const value of Object.values(obj)) {
        if (value && typeof value === 'object') walk(value);
      }
    };
    walk(data);
    return entries;
  } catch {
    return [];
  }
}

/** Runs yt-dlp's fast flat search (no format extraction, ~2 MB of RAM). */
function runYtSearch(q: string, limit: number): Promise<unknown[]> {
  if (ytSearchRunnerForTests) {
    return ytSearchRunnerForTests(q, limit);
  }
  const ytDlp = findYtDlpBinary();
  return (async () => {
    // Try HTTP InnerTube song search first outside tests (saves 5-8s of Python boot latency)
    if (!process.env.VITEST) {
      const fastEntries = await youtubeMusicHttpSearch(q, limit);
      if (fastEntries.length >= Math.min(3, limit)) {
        return fastEntries;
      }
    }
    if (!ytDlp) {
      throw new Error('yt-dlp is not available for search.');
    }
    return withResolverSlot(
      () =>
        new Promise<unknown[]>((resolve, reject) => {
          const proc = Bun.spawn(
            [
              ytDlp,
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

          Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ])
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
  })();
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

let cachedYtDlpBin: string | null | undefined;

function findYtDlpBinary(): string | null {
  if (cachedYtDlpBin !== undefined) return cachedYtDlpBin;
  if (typeof Bun === 'undefined') {
    cachedYtDlpBin = null;
    return null;
  }
  const direct = Bun.which(YTDLP_PATH);
  if (direct) {
    cachedYtDlpBin = direct;
    void logYtDlpVersionOnce(direct);
    return direct;
  }
  if (YTDLP_PATH === 'yt-dlp') {
    const candidates = [
      path.join(os.homedir(), '.local/bin/yt-dlp'),
      '/usr/local/bin/yt-dlp',
      '/usr/bin/yt-dlp',
      '/opt/homebrew/bin/yt-dlp',
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          cachedYtDlpBin = candidate;
          void logYtDlpVersionOnce(candidate);
          return candidate;
        }
      } catch {
        /* ignore permission errors */
      }
    }
  }
  cachedYtDlpBin = null;
  return null;
}

function hasYtDlp(): boolean {
  if (ytDlpRunnerForTests !== null || ytSearchRunnerForTests !== null) return true;
  return findYtDlpBinary() !== null;
}

export function resolveConfigured(): boolean {
  if (resolveConfiguredForTests !== null) {
    return resolveConfiguredForTests;
  }
  // Always true outside tests: uses yt-dlp when available AND verified HTTP
  // audio sources (SoundCloud / Audius) when yt-dlp is absent or blocked, so
  // playback does not drop straight to 30-second previews. (JioSaavn ran
  // here until 2026-12-25 — removed on the owner's call: undocumented
  // endpoint, hard-coded DES key, _96→_320 string surgery; the fragility
  // and ToS profile wasn't worth the Bollywood coverage.)
  void findYtDlpBinary();
  return true;
}

/** Boot-log line with the yt-dlp version — a stale yt-dlp was the
 *  classic cause of the pre-D1 "everything plays as a 30-second preview"
 *  symptom (today: "no full version found" on every song), and the log
 *  is where the owner checks it. Best-effort, once, fire-and-forget. */
let ytDlpVersionLogged = false;

async function logYtDlpVersionOnce(binPath: string): Promise<void> {
  if (ytDlpVersionLogged || typeof Bun === 'undefined') return;
  ytDlpVersionLogged = true;
  try {
    const proc = Bun.spawn([binPath, '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    const version = out.trim();
    if (version) console.log(`[padify-api] yt-dlp ${version} (${binPath})`);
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
  proxyMode?: 'direct' | 'sc-hls';
  mime?: string;
  source?: 'yt' | 'sc' | 'audius';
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
let httpFallbackRunnerForTests:
  | ((input: { key: string; title: string; artist: string; targetSec: number | null }) => Promise<Candidate[]>)
  | null = null;
let streamProbeRunnerForTests: ((candidate: Candidate) => Promise<boolean>) | null = null;

/** Test hook — see the seam doc above. */
export function setYtDlpRunnerForTests(
  runner: ((query: string) => Promise<Candidate[]>) | null,
): void {
  ytDlpRunnerForTests = runner;
}

/** Test hook — swaps the HTTP audio fallback resolver for a fake. */
export function setHttpFallbackRunnerForTests(
  runner:
    | ((input: {
        key: string;
        title: string;
        artist: string;
        targetSec: number | null;
      }) => Promise<Candidate[]>)
    | null,
): void {
  httpFallbackRunnerForTests = runner;
}

/** Test hook — swaps the server-side stream pre-flight probe for a fake. */
export function setStreamProbeRunnerForTests(
  runner: ((candidate: Candidate) => Promise<boolean>) | null,
): void {
  streamProbeRunnerForTests = runner;
}

/** Test hook — clears the memory cache and the in-flight dedupe map. */
export function resetMusicResolverForTests(): void {
  memoryCache.clear();
  negativeCache.clear();
  inFlight.clear();
  providerHealth.clear();
  hlsAudioCache.clear();
  hlsInFlight.clear();
  hlsChain = Promise.resolve();
  hlsLoadsQueued = 0;
  ytSearchRunnerForTests = null;
  ytDlpRunnerForTests = null;
  httpFallbackRunnerForTests = null;
  streamProbeRunnerForTests = null;
  itunesSearchRunnerForTests = null;
  resolveConfiguredForTests = null;
  musicOfflineForTests = null;
  cachedYtDlpBin = undefined;
  scClientIdCache = null;
  warnedBotWall = false;
  botWalledEvidence = null;
  botWallSkipUntil = 0;
  ytDlpVersionLogged = false;
  relatedCache.clear();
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
 * attempt, with an optional arg prefix (the protocol/client retries).
 */
function runYtDlpOnce(
  videoUrl: string,
  extraArgs: string[],
  timeoutMs: number,
): Promise<Candidate[]> {
  if (ytDlpRunnerForTests) {
    return ytDlpRunnerForTests(videoUrl);
  }
  const ytDlp = findYtDlpBinary();
  if (!ytDlp) {
    return Promise.reject(new Error('yt-dlp is not available.'));
  }
  return withResolverSlot(
    () =>
      new Promise<Candidate[]>((resolve, reject) => {
        const proc = Bun.spawn(
          [
            ytDlp,
            ...ytDlpCookieArgs(),
            ...extraArgs,
            '--no-playlist',
            '--socket-timeout',
            '12',
            '--no-warnings',
            '--skip-download',
            '--quiet',
            '--simulate',
            '-f',
            YTDLP_AUDIO_FORMAT,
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
              source: 'yt',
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
 * The resolver's protocol & player-client ladder: OS-preferred family first,
 * then IPv4 + tv/web_safari/mweb, then IPv6 + android_vr/mweb/tv.
 */
async function runYtDlp(videoUrl: string): Promise<Candidate[]> {
  try {
    return await runYtDlpOnce(
      videoUrl,
      ['-4', '--extractor-args', 'youtube:player_client=tv,web_safari,mweb'],
      YTDLP_FALLBACK_TIMEOUT_MS,
    );
  } catch (first) {
    try {
      return await runYtDlpOnce(videoUrl, [], YTDLP_TIMEOUT_MS);
    } catch {
      try {
        return await runYtDlpOnce(
          videoUrl,
          ['-6', '--extractor-args', 'youtube:player_client=android_vr,mweb,tv'],
          YTDLP_FALLBACK_TIMEOUT_MS,
        );
      } catch {
        throw first;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Signed HTTP Range & HLS-Stitch Stream Proxy + Fallback Resolvers
// ---------------------------------------------------------------------------

const STREAM_TOKEN_TTL_MS = 4 * 60 * 60 * 1000;
/** The minimum entropy (bytes of HMAC key material) a configured secret
 *  must carry. 43 base64url chars ≈ 256 bits; shorter configured secrets
 *  are ignored and a per-boot random secret is used instead, so a weak
 *  operator value can never become the forgery line. */
const MIN_STREAM_SECRET_CHARS = 43;
function readStreamSecret(): string {
  const configured = process.env.MUSIC_STREAM_SECRET?.trim() ?? '';
  if (configured.length >= MIN_STREAM_SECRET_CHARS) {
    return configured;
  }
  if (configured.length > 0) {
    // A value WAS set but is too short to trust — say so, once, at boot.
    console.warn(
      `[padify-api] MUSIC_STREAM_SECRET is shorter than ${MIN_STREAM_SECRET_CHARS} chars — ignored. ` +
        'Stream tokens fall back to a per-boot secret (tokens die on restart). Use a 43+ char random value.',
    );
  }
  return crypto.randomBytes(32).toString('hex');
}
const STREAM_SECRET = readStreamSecret();

interface StreamTokenPayload {
  u: string;
  k: 'direct' | 'sc-hls';
  m?: string;
  exp: number;
}

function signStreamToken(payload: StreamTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', STREAM_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyStreamToken(token: string): StreamTokenPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!sig) return null;
  const expected = crypto.createHmac('sha256', STREAM_SECRET).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StreamTokenPayload;
    if (
      !parsed ||
      typeof parsed.u !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Date.now() ||
      (parsed.k !== 'direct' && parsed.k !== 'sc-hls')
    ) {
      return null;
    }
    if (!isSafePublicHttpsUrl(parsed.u)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * True when the dotted-quad host is outside every private/reserved IPv4
 * range. WHATWG URL parsing has already normalized hex/octal/decimal
 * shorthand (0x7f.0.0.1 → 127.0.0.1), so this sees only canonical
 * literals.
 */
function isPublicIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return false;
  }
  const octets = parts.map(Number);
  if (octets.some((n) => n > 255)) {
    return false;
  }
  const a = octets[0]!;
  const b = octets[1]!;
  return (
    a !== 0 &&
    a !== 10 &&
    a !== 127 &&
    !(a === 169 && b === 254) && // link-local, incl. the 169.254.169.254 metadata services
    !(a === 172 && b >= 16 && b <= 31) && // private
    !(a === 192 && b === 168) && // private
    !(a === 100 && b >= 64 && b <= 127) && // CGNAT 100.64/10
    !(a === 198 && (b === 18 || b === 19)) && // benchmarking
    a < 224 // multicast (224/4) and reserved (240/4)
  );
}

/** Parses a bracket-free IPv6 literal into its 128 bits, or null. */
function ipv6LiteralToBits(host: string): bigint | null {
  const raw = host.split('%')[0]!;
  if (!raw.includes(':')) return null;
  const parseGroups = (text: string): number[] | null => {
    if (text === '') return [];
    const groups: number[] = [];
    for (const section of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(section)) return null;
      groups.push(parseInt(section, 16));
    }
    return groups;
  };
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  let groups: number[];
  if (halves.length === 2) {
    const head = parseGroups(halves[0]!);
    const tail = parseGroups(halves[1]!);
    if (head === null || tail === null || head.length + tail.length > 7) return null;
    groups = [
      ...head,
      ...new Array<number>(8 - head.length - tail.length).fill(0),
      ...tail,
    ];
  } else {
    const whole = parseGroups(raw);
    if (whole === null || whole.length !== 8) return null;
    groups = whole;
  }
  let bits = 0n;
  for (const group of groups) {
    bits = (bits << 16n) | BigInt(group);
  }
  return bits;
}

/** True when the 128 bits sit outside every special-purpose IPv6 range. */
function isPublicIpv6Bits(bits: bigint): boolean {
  const inRange = (base: bigint, prefix: number): boolean => {
    const shift = BigInt(128 - prefix);
    return bits >> shift === base >> shift;
  };
  if (bits === 0n) return false; // ::
  if (bits === 1n) return false; // ::1 loopback
  if (inRange(0xffffn << 32n, 96)) {
    // IPv4-mapped ::ffff:a.b.c.d — the embedded v4 address must itself be
    // public. The audit that hardened this guard proved the mapped form
    // slipped the old prefix checks and reached loopback services.
    const embedded = bits & 0xffffffffn;
    const a = Number((embedded >> 24n) & 0xffn);
    const b = Number((embedded >> 16n) & 0xffn);
    const c = Number((embedded >> 8n) & 0xffn);
    const d = Number(embedded & 0xffn);
    return isPublicIpv4Literal(`${a}.${b}.${c}.${d}`);
  }
  if (inRange(0n, 96)) return false; // IPv4-compatible ::a.b.c.d (deprecated, never valid here)
  if (inRange(0x64ff9bn << 96n, 96)) return false; // NAT64 64:ff9b::/96
  if (inRange(0x100n << 112n, 64)) return false; // discard-only 100::/64
  if (inRange(0x20010db8n << 96n, 32)) return false; // documentation
  if (inRange(0xfc00n << 112n, 7)) return false; // ULA fc00::/7 (fc…/fd…)
  if (inRange(0xfe80n << 112n, 10)) return false; // link-local fe80::/10
  if (inRange(0xff00n << 112n, 8)) return false; // multicast
  return true;
}

/**
 * Rejects non-HTTPS URLs and private/loopback/link-local hosts to prevent
 * SSRF. Literal addresses (v4 and v6, including the IPv4-mapped and
 * NAT64 forms the old prefix checks missed) are checked here; DNS NAMES
 * additionally face assertPublicHttpsHost at the network egress boundary
 * (see handleMusicStream) — a name like metadata.google.internal or
 * localhost.attacker.tld is a public-looking string whose RESOLUTION is
 * the private address, and only the resolution-time check sees that.
 */
function isSafePublicHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    ) {
      return false;
    }
    if (host.includes(':')) {
      const bits = ipv6LiteralToBits(host);
      return bits !== null && isPublicIpv6Bits(bits);
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return isPublicIpv4Literal(host);
    }
    return true;
  } catch {
    return false;
  }
}

/** Exported for the guard's test suite (src/server-music-url-guard.test.ts). */
export { isSafePublicHttpsUrl as isSafePublicHttpsUrlForTests };

export type HostLookup = (host: string) => Promise<Array<{ address: string }>>;

interface ResolvedPublicAddress {
  address: string;
  family: 4 | 6;
}

const dnsLookupAll: HostLookup = (host) =>
  new Promise((resolve, reject) => {
    dns.lookup(host, { all: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(addresses.map((entry) => ({ address: entry.address })));
    });
  });

function parseResolvedAddress(raw: string): ResolvedPublicAddress | null {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '');
  if (!address) return null;
  if (address.includes(':')) {
    return isSafePublicHttpsUrl(`https://[${address}]/`) ? { address, family: 6 } : null;
  }
  return isSafePublicHttpsUrl(`https://${address}/`) ? { address, family: 4 } : null;
}

async function resolveSafePublicAddresses(
  rawUrl: string,
  lookup: HostLookup = dnsLookupAll,
): Promise<ResolvedPublicAddress[] | null> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return null;
    if (host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const literal = parseResolvedAddress(host);
      return literal ? [literal] : null;
    }
    const rawAddresses = await lookup(host);
    if (rawAddresses.length === 0) return null;
    const safe: ResolvedPublicAddress[] = [];
    for (const entry of rawAddresses) {
      const parsedEntry = parseResolvedAddress(entry.address);
      if (!parsedEntry) return null;
      safe.push(parsedEntry);
    }
    return safe;
  } catch {
    return null;
  }
}

/** True when the URL is https AND its host resolves to public addresses only. */
export async function assertPublicHttpsHost(
  rawUrl: string,
  lookup: HostLookup = dnsLookupAll,
): Promise<boolean> {
  return (await resolveSafePublicAddresses(rawUrl, lookup)) !== null;
}

/** Extracts the IP family embedded in a signed `.googlevideo.com` URL's `?ip=` param. */
export function parseGoogleVideoIpFamily(rawUrl: string): 4 | 6 | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname.toLowerCase().endsWith('.googlevideo.com')) return undefined;
    const ip = parsed.searchParams.get('ip')?.trim() ?? '';
    if (!ip) return undefined;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return 4;
    if (ip.includes(':')) return 6;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Maps a YouTube InnerTube `c=` tag to a matching client User-Agent for googlevideo fetches. */
export function uaForClient(tag: string): string {
  const upper = tag.trim().toUpperCase();
  if (upper === 'ANDROID_VR') {
    return 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
  }
  if (
    upper === 'ANDROID' ||
    upper === 'ANDROID_MUSIC' ||
    upper === 'ANDROID_CREATOR' ||
    upper === 'ANDROID_TESTSUITE'
  ) {
    return 'com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip';
  }
  if (upper === 'IOS' || upper === 'IOS_MUSIC' || upper === 'IOS_PRODUCER') {
    return 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
  }
  if (upper === 'VISIONOS') {
    return 'com.google.ios.youtube/19.29.1 (RealityDevice14,1; U; CPU OS 1_2 like Mac OS X;)';
  }
  if (
    upper === 'TVHTML5' ||
    upper === 'TVHTML5_SIMPLY' ||
    upper === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER' ||
    upper === 'TV'
  ) {
    return 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version';
  }
  if (upper === 'WEB_SAFARI' || upper === 'MWEB') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
  }
  return 'Mozilla/5.0';
}

function fetchPinnedHttps(
  targetUrl: string,
  headers: Record<string, string>,
  pinned: ResolvedPublicAddress[],
  timeoutMs: number,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const idx = { value: 0 };
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        lookup: (_hostname, options, callback) => {
          if (options && typeof options === 'object' && 'all' in options && options.all) {
            callback(
              null,
              pinned.map((entry) => ({ address: entry.address, family: entry.family })),
            );
            return;
          }
          const chosen = pinned[idx.value % pinned.length]!;
          idx.value += 1;
          callback(null, chosen.address, chosen.family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }
        const body = Readable.toWeb(res) as unknown as ConstructorParameters<typeof Response>[0];
        resolve(new Response(body, { status, headers: respHeaders }));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Upstream stream timed out.'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchUpstreamWithHeaders(
  startUrl: string,
  headers: Record<string, string>,
  timeoutMs = 20_000,
): Promise<Response | 'blocked' | null> {
  let targetUrl = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    // Two layers on every hop: literal shape check and DNS resolution guard.
    if (!isSafePublicHttpsUrl(targetUrl)) {
      return 'blocked';
    }
    const safeAddresses = await resolveSafePublicAddresses(targetUrl);
    if (!safeAddresses) {
      return 'blocked';
    }
    const preferredFamily = parseGoogleVideoIpFamily(targetUrl);
    const familyMatches =
      preferredFamily !== undefined && !process.env.VITEST
        ? safeAddresses.filter((entry) => entry.family === preferredFamily)
        : [];

    let res: Response;
    if (familyMatches.length > 0) {
      try {
        res = await fetchPinnedHttps(targetUrl, headers, familyMatches, timeoutMs);
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') {
          // The pinned family is unreachable — retry pinned to the FULL
          // validated set (the other family may answer), never a plain
          // fetch: fetch re-resolves DNS internally and can land a
          // short-TTL rebinding on an address the guard never judged
          // (SEC-7).
          res = await fetchPinnedHttps(targetUrl, headers, safeAddresses, timeoutMs);
        } else {
          throw err;
        }
      }
    } else {
      // No family preference (or none of the resolved addresses carries
      // it): pin to the FULL validated set anyway (SEC-7). A plain fetch
      // here re-resolves DNS inside the request and races the guard
      // above — the TOCTOU the pinned machinery exists to close, one
      // branch away from where it was already applied.
      res = await fetchPinnedHttps(targetUrl, headers, safeAddresses, timeoutMs);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!location) break;
      targetUrl = new URL(location, targetUrl).toString();
      continue;
    }
    return res;
  }
  return null;
}

const STREAM_PROBE_TIMEOUT_MS = 4_500;

async function verifyCandidatePlayable(
  candidate: Candidate,
  probeCache?: Map<string, boolean>,
): Promise<boolean> {
  if (!candidate.url || !candidate.videoId) return false;
  if (candidate.proxyMode === 'sc-hls') return true;
  if (streamProbeRunnerForTests) {
    const cached = probeCache?.get(candidate.url);
    if (cached !== undefined) return cached;
    const ok = await streamProbeRunnerForTests(candidate).catch(() => false);
    probeCache?.set(candidate.url, ok);
    return ok;
  }
  if (process.env.VITEST) return true;

  const cached = probeCache?.get(candidate.url);
  if (cached !== undefined) return cached;

  let ok = false;
  try {
    let parsedHost = '';
    let clientTag = '';
    try {
      const parsed = new URL(candidate.url);
      parsedHost = parsed.hostname.toLowerCase();
      clientTag = (parsed.searchParams.get('c') ?? '').toUpperCase();
    } catch {
      return false;
    }
    const isGoogleVideo = parsedHost.endsWith('.googlevideo.com');
    const baseHeaders: Record<string, string> = {
      accept: 'audio/*,video/mp4;q=0.9,*/*;q=0.8',
      range: 'bytes=0-1',
    };
    let upstream = await fetchUpstreamWithHeaders(
      candidate.url,
      {
        ...baseHeaders,
        'user-agent': isGoogleVideo ? uaForClient(clientTag) : 'Mozilla/5.0',
      },
      STREAM_PROBE_TIMEOUT_MS,
    );
    if (
      isGoogleVideo &&
      upstream &&
      upstream !== 'blocked' &&
      (upstream.status === 403 || upstream.status === 400)
    ) {
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
      upstream = await fetchUpstreamWithHeaders(candidate.url, baseHeaders, STREAM_PROBE_TIMEOUT_MS);
    }
    if (upstream && upstream !== 'blocked') {
      ok = upstream.ok || upstream.status === 206;
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
    }
  } catch {
    ok = false;
  }
  probeCache?.set(candidate.url, ok);
  return ok;
}

function orderCandidatesByDuration(candidates: Candidate[], targetSec: number | null): Candidate[] {
  const usable = candidates.filter((c) => c.url && c.videoId);
  if (!targetSec || targetSec <= 0 || usable.length <= 1) return usable;
  return [...usable].sort((a, b) => {
    const scoreA = a.durationSec === null ? Number.POSITIVE_INFINITY : Math.abs(a.durationSec - targetSec);
    const scoreB = b.durationSec === null ? Number.POSITIVE_INFINITY : Math.abs(b.durationSec - targetSec);
    return scoreA - scoreB;
  });
}

async function filterPlayableCandidates(
  candidates: Candidate[],
  targetSec: number | null,
  probeCache?: Map<string, boolean>,
): Promise<Candidate[]> {
  const ordered = orderCandidatesByDuration(candidates, targetSec);
  if (ordered.length === 0) return [];
  if (process.env.VITEST && streamProbeRunnerForTests === null) {
    return ordered;
  }
  const verified: Candidate[] = [];
  for (const cand of ordered) {
    if (await verifyCandidatePlayable(cand, probeCache)) {
      verified.push(cand);
      // Stop probing after the first verified winner + up to one backup
      // so cache-miss latency stays low.
      if (verified.length >= 2) break;
    }
  }
  return verified;
}

function buildStreamProxyPath(payload: Omit<StreamTokenPayload, 'exp'>): string {
  const token = signStreamToken({ ...payload, exp: Date.now() + STREAM_TOKEN_TTL_MS });
  return `/api/music/stream?s=${encodeURIComponent(token)}`;
}

// ---- Strict similarity matching for HTTP fallback audio sources ------------

const FALLBACK_MODIFIER_WORDS = [
  'remix',
  'cover',
  'nightcore',
  'sped',
  'slowed',
  'reverb',
  'karaoke',
  'instrumental',
  'mashup',
  'techno',
  'rework',
  'tribute',
  'acoustic',
  'live',
  '8d',
  'hour',
  'loop',
] as const;

function normTokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\((?:feat\.?|ft\.?|featuring|with)\s[^)]*\)/gi, ' ')
    .replace(/\[(?:feat\.?|ft\.?|featuring|with)\s[^\]]*\]/gi, ' ')
    .replace(/\((?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?\)/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0 && t !== 'the' && t !== 'a' && t !== 'and');
}

/**
 * Scores how faithfully a fallback candidate matches the requested track.
 * Returns null if the candidate is a remix/cover/sped-up mismatch, wrong artist,
 * snippet, or wrong duration — preventing bad audio substitutions.
 */
function scoreHttpMatch(
  reqTitle: string,
  reqArtist: string,
  targetSec: number | null,
  candTitle: string,
  candArtist: string,
  candSec: number | null,
): number | null {
  if (candSec === null || candSec < 45 || candSec > MAX_SONG_SEC) return null;
  if (JUNK_TITLE.test(candTitle)) return null;

  const reqTitleNorm = reqTitle.toLowerCase();
  const candTitleLower = `${candTitle} ${candArtist}`.toLowerCase();
  for (const mod of FALLBACK_MODIFIER_WORDS) {
    const modRe = new RegExp(`\\b${mod}\\b`, 'i');
    if (modRe.test(candTitleLower) && !modRe.test(reqTitleNorm)) {
      return null;
    }
  }

  if (targetSec && targetSec >= 45) {
    const tol = Math.max(15, Math.round(targetSec * 0.1));
    if (Math.abs(candSec - targetSec) > tol) return null;
  }

  const reqTitleToks = normTokens(reqTitle);
  const candAllToks = new Set(normTokens(`${candTitle} ${candArtist}`));
  if (reqTitleToks.length === 0) return null;

  let titleHits = 0;
  for (const tok of reqTitleToks) {
    if (candAllToks.has(tok)) titleHits += 1;
  }
  const titleRatio = titleHits / reqTitleToks.length;
  if (titleRatio < 0.75) return null;

  const reqArtistToks = normTokens(reqArtist);
  let artistHits = 0;
  for (const tok of reqArtistToks) {
    if (candAllToks.has(tok)) artistHits += 1;
  }
  if (reqArtistToks.length > 0 && artistHits === 0) return null;

  const durPenalty = targetSec && targetSec > 0 ? Math.abs(candSec - targetSec) : 0;
  return titleRatio * 100 + (reqArtistToks.length > 0 ? (artistHits / reqArtistToks.length) * 60 : 0) - durPenalty;
}

// ---- SoundCloud unencrypted HTTP + HLS resolver ----------------------------

let scClientIdCache: { id: string; at: number } | null = null;
const SC_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;

async function getSoundCloudClientId(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && scClientIdCache && Date.now() - scClientIdCache.at < SC_CLIENT_ID_TTL_MS) {
    return scClientIdCache.id;
  }
  try {
    const htmlRes = await fetch('https://soundcloud.com', {
      headers: { 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(6_000),
    });
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const scripts = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map(
      (m) => m[0],
    );
    for (const scriptUrl of scripts.slice(-6)) {
      if (!isSafePublicHttpsUrl(scriptUrl)) continue;
      const jsRes = await fetch(scriptUrl, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(6_000),
      });
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      const match = js.match(/client_id:"([A-Za-z0-9]{20,40})"/);
      if (match?.[1]) {
        scClientIdCache = { id: match[1], at: Date.now() };
        return match[1];
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

interface ScTranscoding {
  url?: unknown;
  format?: { protocol?: unknown; mime_type?: unknown };
}

interface ScTrack {
  id?: unknown;
  title?: unknown;
  duration?: unknown;
  policy?: unknown;
  snipped?: unknown;
  likes_count?: unknown;
  user?: { username?: unknown };
  media?: { transcodings?: ScTranscoding[] };
}

// ---- D6-probation: providers bench themselves on real traffic --------------
// No synthetic probe hits SoundCloud or Audius on a schedule (that would
// burn the box's egress forever, hands-off box or not) — the resolve
// traffic itself is the health probe. Three consecutive failures bench a
// provider for two quiet hours, during which the race skips it entirely
// (a dead-but-slow provider otherwise costs its timeout on every
// resolve). Any answered request — even an empty result set, which is
// the API working — resets the count. The bench expires by time; the
// first resolve after it acts as the half-open probe.

const PROVIDER_BENCH_MS = 2 * 60 * 60 * 1000;
const PROVIDER_BENCH_FAILURES = 3;
type BenchableProvider = 'sc' | 'audius';
interface ProviderHealth {
  failures: number;
  benchedUntil: number;
}
const providerHealth = new Map<BenchableProvider, ProviderHealth>();

function providerBenched(provider: BenchableProvider): boolean {
  const h = providerHealth.get(provider);
  return Boolean(h && Date.now() < h.benchedUntil);
}

function noteProviderFailure(provider: BenchableProvider): void {
  const h = providerHealth.get(provider) ?? { failures: 0, benchedUntil: 0 };
  h.failures += 1;
  if (h.failures >= PROVIDER_BENCH_FAILURES) h.benchedUntil = Date.now() + PROVIDER_BENCH_MS;
  providerHealth.set(provider, h);
}

function noteProviderAnswered(provider: BenchableProvider): void {
  providerHealth.set(provider, { failures: 0, benchedUntil: 0 });
}

/** The capabilities endpoint's honest line: how many fallback providers
 *  are benched right now (never which — the UI contract keeps the
 *  machinery invisible). Also the test seam for the bench pins. */
export function benchedProviderCount(): number {
  let benchedCount = 0;
  if (providerBenched('sc')) benchedCount += 1;
  if (providerBenched('audius')) benchedCount += 1;
  return benchedCount;
}

/** Test seam — the counting mechanism is the unit under pin. */
export function noteProviderFailureForTests(provider: BenchableProvider): void {
  noteProviderFailure(provider);
}

/** Test seam — see noteProviderAnswered; the reset side of the bench. */
export function noteProviderAnsweredForTests(provider: BenchableProvider): void {
  noteProviderAnswered(provider);
}

/** Test seam — a clean slate between pins. */
export function resetProviderHealthForTests(): void {
  providerHealth.clear();
}

async function resolveFromSoundCloud(
  title: string,
  artist: string,
  targetSec: number | null,
): Promise<Candidate[]> {
  const clientId = await getSoundCloudClientId();
  if (!clientId) {
    noteProviderFailure('sc'); // no usable client_id at all — the provider is down
    return [];
  }
  try {
    const q = [artist, title].filter(Boolean).join(' ');
    const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(clientId)}&limit=15`;
    let res = await fetch(url, { signal: AbortSignal.timeout(7_000) });
    if (res.status === 401 || res.status === 403) {
      const freshCid = await getSoundCloudClientId(true);
      if (!freshCid) return [];
      res = await fetch(
        `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(freshCid)}&limit=15`,
        { signal: AbortSignal.timeout(7_000) },
      );
    }
    if (!res.ok) {
      noteProviderFailure('sc');
      return [];
    }
    const data = (await res.json()) as { collection?: ScTrack[] };
    noteProviderAnswered('sc'); // the API answered; empty results are health
    const scored: { score: number; likes: number; track: ScTrack; tr: ScTranscoding; isProgressive: boolean }[] = [];

    for (const t of data.collection ?? []) {
      if (t.policy === 'SNIP' || t.snipped === true) continue;
      const candSec = typeof t.duration === 'number' ? Math.round(t.duration / 1000) : null;
      const candTitle = typeof t.title === 'string' ? t.title : '';
      const candArtist = typeof t.user?.username === 'string' ? t.user.username : '';
      const baseScore = scoreHttpMatch(title, artist, targetSec, candTitle, candArtist, candSec);
      if (baseScore === null) continue;

      const transcodings = Array.isArray(t.media?.transcodings) ? t.media.transcodings : [];
      const prog = transcodings.find(
        (x) => x.format?.protocol === 'progressive' && typeof x.url === 'string',
      );
      const hls =
        transcodings.find(
          (x) =>
            x.format?.protocol === 'hls' &&
            String(x.format?.mime_type ?? '').includes('mp4') &&
            typeof x.url === 'string',
        ) ??
        transcodings.find(
          (x) =>
            x.format?.protocol === 'hls' &&
            String(x.format?.mime_type ?? '').includes('mpeg') &&
            typeof x.url === 'string',
        );
      const chosen = prog ?? hls;
      if (!chosen || typeof chosen.url !== 'string' || !isSafePublicHttpsUrl(chosen.url)) continue;
      const likes = typeof t.likes_count === 'number' ? t.likes_count : 0;
      scored.push({
        score: baseScore + Math.min(12, Math.log10(likes + 1) * 2),
        likes,
        track: t,
        tr: chosen,
        isProgressive: Boolean(prog),
      });
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (!top) return [];
    const activeCid = scClientIdCache?.id ?? clientId;
    const dur = Math.round((top.track.duration as number) / 1000);
    const idStr = `sc_${String(top.track.id ?? '0')}`;
    const trUrl = String(top.tr.url);

    if (top.isProgressive) {
      const sep = trUrl.includes('?') ? '&' : '?';
      const streamLookup = await fetch(`${trUrl}${sep}client_id=${encodeURIComponent(activeCid)}`, {
        signal: AbortSignal.timeout(6_000),
      });
      if (streamLookup.ok) {
        const jsonBody = (await streamLookup.json()) as { url?: unknown };
        if (typeof jsonBody.url === 'string' && isSafePublicHttpsUrl(jsonBody.url)) {
          return [{ videoId: idStr, durationSec: dur, url: jsonBody.url, source: 'sc' }];
        }
      }
    }

    return [
      {
        videoId: idStr,
        durationSec: dur,
        url: trUrl,
        proxyMode: 'sc-hls',
        mime: String(top.tr.format?.mime_type ?? 'audio/mp4'),
        source: 'sc',
      },
    ];
  } catch {
    noteProviderFailure('sc'); // network/timeout/parse — the provider did not answer
    return [];
  }
}

// ---- Audius fallback resolver ----------------------------------------------

async function resolveFromAudius(
  title: string,
  artist: string,
  targetSec: number | null,
): Promise<Candidate[]> {
  try {
    const q = [artist, title].filter(Boolean).join(' ');
    const res = await fetch(
      `https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&limit=10`,
      { signal: AbortSignal.timeout(6_000) },
    );
    if (!res.ok) {
      noteProviderFailure('audius');
      return [];
    }
    const body = (await res.json()) as {
      data?: {
        id?: unknown;
        title?: unknown;
        duration?: unknown;
        is_streamable?: unknown;
        user?: { name?: unknown; handle?: unknown };
      }[];
    };
    noteProviderAnswered('audius'); // the API answered; empty results are health
    let best: { score: number; id: string; dur: number } | null = null;
    for (const t of body.data ?? []) {
      if (t.is_streamable === false || typeof t.id !== 'string') continue;
      const candSec = typeof t.duration === 'number' ? Math.round(t.duration) : null;
      const candTitle = typeof t.title === 'string' ? t.title : '';
      const candArtist = typeof t.user?.name === 'string' ? t.user.name : '';
      const score = scoreHttpMatch(title, artist, targetSec, candTitle, candArtist, candSec);
      if (score === null) continue;
      if (!best || score > best.score) {
        best = { score, id: t.id, dur: candSec! };
      }
    }
    if (!best) return [];
    return [
      {
        videoId: `au_${best.id}`,
        durationSec: best.dur,
        url: `https://api.audius.co/v1/tracks/${encodeURIComponent(best.id)}/stream`,
        source: 'audius',
      },
    ];
  } catch {
    noteProviderFailure('audius');
    return [];
  }
}

async function resolveHttpFallback(input: {
  key: string;
  title: string;
  artist: string;
  targetSec: number | null;
}): Promise<Candidate[]> {
  if (httpFallbackRunnerForTests) {
    return httpFallbackRunnerForTests(input);
  }
  if (!input.title.trim()) return [];
  // D6-probation: a benched provider is skipped entirely — the race stops
  // paying a dead provider's timeout. Nobody benched = today's race,
  // unchanged.
  const tasks: Promise<Candidate[]>[] = [];
  if (!providerBenched('sc')) {
    tasks.push(resolveFromSoundCloud(input.title, input.artist, input.targetSec));
  }
  if (!providerBenched('audius')) {
    tasks.push(resolveFromAudius(input.title, input.artist, input.targetSec));
  }
  const settled = await Promise.all(tasks);
  return settled.flat();
}

// ---- HLS Audio Buffer LRU + Stream Handler ---------------------------------

// 2×24MB = 48MB worst case, the ceiling the 128MB hosts survive. The
// 2026-12 audit drove an unthrottled host from 72MB to 522MB RSS largely
// through this cache at SIX entries: six concurrent SoundCloud playlists,
// six fully-buffered 24MB bodies.
const HLS_CACHE_MAX = 2;
const MAX_HLS_AUDIO_BYTES = 24 * 1024 * 1024;
const hlsAudioCache = new Map<string, { data: Uint8Array; contentType: string; at: number }>();
const hlsInFlight = new Map<string, Promise<{ data: Uint8Array; contentType: string }>>();

// One HLS stitch at a time, with a short queue. Loading two 24MB bodies
// CONCURRENTLY doubles the peak; the slot serializes them, and the queue
// cap keeps a token-spraying caller from parking dozens of pending 24MB
// loads (each holding fetch buffers) behind it — past the cap the request
// fails fast instead of queueing memory into existence. The chain is a
// plain promise FIFO: exactly one waiter takes the slot when it frees.
let hlsChain: Promise<void> = Promise.resolve();
let hlsLoadsQueued = 0;
const HLS_LOAD_QUEUE_CAP = 4;

async function withHlsSlot<T>(task: () => Promise<T>): Promise<T> {
  if (hlsLoadsQueued >= HLS_LOAD_QUEUE_CAP) {
    throw new Error('Stream is busy — try again in a moment.');
  }
  hlsLoadsQueued += 1;
  const waitTurn = hlsChain.then(() => undefined, () => undefined);
  // Occupy the slot: the next waiter chains behind THIS task's settle.
  let release!: () => void;
  hlsChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await waitTurn;
    return await task();
  } finally {
    hlsLoadsQueued -= 1;
    release();
  }
}

async function loadSoundCloudHlsBytes(
  transcodingUrl: string,
  mimeHint?: string,
): Promise<{ data: Uint8Array; contentType: string }> {
  const cached = hlsAudioCache.get(transcodingUrl);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) {
    return { data: cached.data, contentType: cached.contentType };
  }
  const pending = hlsInFlight.get(transcodingUrl);
  if (pending) return pending;

  const task = (async (): Promise<{ data: Uint8Array; contentType: string }> => {
    // The whole stitch — manifest fetch, segments, the joined buffer —
    // runs under the HLS slot: one at a time, a short queue past it.
    return withHlsSlot(async () => {
      const cid = await getSoundCloudClientId();
      if (!cid) throw new Error('Audio stream lookup unavailable.');
      const sep = transcodingUrl.includes('?') ? '&' : '?';
      const res = await fetch(`${transcodingUrl}${sep}client_id=${encodeURIComponent(cid)}`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`Stream lookup failed (${res.status}).`);
      const meta = (await res.json()) as { url?: unknown };
      if (
        typeof meta.url !== 'string' ||
        !isSafePublicHttpsUrl(meta.url) ||
        !(await assertPublicHttpsHost(meta.url))
      ) {
        throw new Error('Invalid stream manifest.');
      }
      const m3u8Res = await fetch(meta.url, { signal: AbortSignal.timeout(8_000) });
      if (!m3u8Res.ok) throw new Error(`Stream playlist failed (${m3u8Res.status}).`);
      const playlist = await m3u8Res.text();
      const mapMatch = playlist.match(/#EXT-X-MAP:URI="([^"]+)"/);
      const segmentUrls: string[] = [];
      if (mapMatch?.[1]) segmentUrls.push(mapMatch[1]);
      for (const line of playlist.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        segmentUrls.push(trimmed);
      }
      if (segmentUrls.length === 0 || segmentUrls.some((u) => !isSafePublicHttpsUrl(u))) {
        throw new Error('No playable segments found.');
      }

      const chunks = new Array<Uint8Array>(segmentUrls.length);
      let totalBytes = 0;
      const BATCH = 4;
      for (let i = 0; i < segmentUrls.length; i += BATCH) {
        const slice = segmentUrls.slice(i, i + BATCH);
        await Promise.all(
          slice.map(async (segUrl, idx) => {
            // Segments meet the FULL egress guard (SEC-7): a hostile or
            // compromised manifest can point segment lines anywhere, and
            // the literal URL check above judges the BYTES, not where
            // they land. Resolve first, then pin the connection to the
            // validated addresses — the same two layers the stream hop
            // loop applies, and never a plain fetch re-resolving DNS
            // beside the guard.
            const safeSegAddresses = await resolveSafePublicAddresses(segUrl);
            if (!safeSegAddresses) {
              throw new Error('Segment host failed the egress guard.');
            }
            const segRes = await fetchPinnedHttps(segUrl, {}, safeSegAddresses, 12_000);
            if (!segRes.ok) throw new Error(`Segment fetch failed (${segRes.status}).`);
            const buf = new Uint8Array(await segRes.arrayBuffer());
            totalBytes += buf.byteLength;
            if (totalBytes > MAX_HLS_AUDIO_BYTES) {
              throw new Error('Stream exceeds size cap.');
            }
            chunks[i + idx] = buf;
          }),
        );
      }

      const joined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const contentType =
        mimeHint && mimeHint.includes('mpeg') ? 'audio/mpeg' : 'audio/mp4';
      hlsAudioCache.set(transcodingUrl, { data: joined, contentType, at: Date.now() });
      if (hlsAudioCache.size > HLS_CACHE_MAX) {
        const oldest = hlsAudioCache.keys().next().value;
        if (oldest !== undefined) hlsAudioCache.delete(oldest);
      }
      return { data: joined, contentType };
    });
  })();

  hlsInFlight.set(transcodingUrl, task);
  try {
    return await task;
  } finally {
    hlsInFlight.delete(transcodingUrl);
  }
}

export async function handleMusicStream(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  const token = reqUrl.searchParams.get('s') ?? '';
  const payload = verifyStreamToken(token);
  if (!payload) {
    return json(request, { error: 'Invalid or expired stream token.' }, 403);
  }
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
  }

  const rangeHeader = request.headers.get('range');
  const validRangeMatch = rangeHeader?.match(/^bytes=(\d+)-(\d*)$/);

  if (payload.k === 'sc-hls') {
    try {
      // Egress SSRF gate: the token's URL faces the same public-only
      // rule at resolution time as it did at mint time (see
      // assertPublicHttpsHost) — a stream lookup that answers a private
      // address is refused before any bytes move.
      if (!(await assertPublicHttpsHost(payload.u))) {
        return json(request, { error: 'Blocked unsafe stream target.' }, 403);
      }
      const { data, contentType } = await loadSoundCloudHlsBytes(payload.u, payload.m);
      const total = data.byteLength;
      if (validRangeMatch) {
        const start = Math.min(total - 1, Number(validRangeMatch[1]));
        const endReq = validRangeMatch[2] ? Number(validRangeMatch[2]) : total - 1;
        const end = Math.min(total - 1, Math.max(start, endReq));
        const slice = data.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-type': contentType,
            'content-length': String(slice.byteLength),
            'content-range': `bytes ${start}-${end}/${total}`,
            'accept-ranges': 'bytes',
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, max-age=3600',
          },
        });
      }
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': contentType,
          'content-length': String(total),
          'accept-ranges': 'bytes',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
        },
      });
    } catch {
      return json(request, { error: 'Could not stream this song.' }, 502);
    }
  }

  // 'direct': forward upstream URL with Range + redirect SSRF validation
  try {
    let parsedHost = '';
    let clientTag = '';
    try {
      const parsed = new URL(payload.u);
      parsedHost = parsed.hostname.toLowerCase();
      clientTag = (parsed.searchParams.get('c') ?? '').toUpperCase();
    } catch {
      /* handled by verifyStreamToken */
    }
    const isGoogleVideo = parsedHost.endsWith('.googlevideo.com');

    const baseHeaders: Record<string, string> = {
      accept: 'audio/*,video/mp4;q=0.9,*/*;q=0.8',
    };
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      baseHeaders.range = rangeHeader;
    }

    let upstream = await fetchUpstreamWithHeaders(payload.u, {
      ...baseHeaders,
      'user-agent': isGoogleVideo ? uaForClient(clientTag) : 'Mozilla/5.0',
    });
    if (upstream === 'blocked') {
      return json(request, { error: 'Blocked unsafe stream target.' }, 403);
    }

    // Signed googlevideo URLs can return 403 if the UA mismatches — retry once
    // with minimal headers before giving up.
    if (isGoogleVideo && upstream && (upstream.status === 403 || upstream.status === 400)) {
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
      upstream = await fetchUpstreamWithHeaders(payload.u, baseHeaders);
      if (upstream === 'blocked') {
        return json(request, { error: 'Blocked unsafe stream target.' }, 403);
      }
    }

    if (!upstream || (!upstream.ok && upstream.status !== 206)) {
      console.warn(
        `[padify-api] stream upstream failed host=${logSafe(parsedHost)} client=${logSafe(clientTag || 'none')} status=${upstream?.status ?? 'none'}`,
      );
      return json(request, { error: 'Stream source returned an error.' }, 502);
    }

    const outHeaders = new Headers();
    // Only audio/* and progressive video/mp4|webm (e.g., itag=18 muxed audio)
    // ride this proxy — never HTML or executable content types.
    const ct = (upstream.headers.get('content-type') ?? '').toLowerCase();
    const safeType =
      ct.startsWith('audio/') || ct.startsWith('video/mp4') || ct.startsWith('video/webm')
        ? ct
        : 'application/octet-stream';
    outHeaders.set('content-type', safeType);
    outHeaders.set('x-content-type-options', 'nosniff');
    const cl = upstream.headers.get('content-length');
    if (cl) outHeaders.set('content-length', cl);
    const cr = upstream.headers.get('content-range');
    if (cr) outHeaders.set('content-range', cr);
    const ar = upstream.headers.get('accept-ranges');
    outHeaders.set('accept-ranges', ar || 'bytes');
    outHeaders.set('cache-control', 'private, max-age=3600');

    return new Response(upstream.body, {
      status: upstream.status === 206 ? 206 : 200,
      headers: outHeaders,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[padify-api] stream proxy error: ${logSafe(msg)}`);
    return json(request, { error: 'Could not stream this song.' }, 502);
  }
}

// ---------------------------------------------------------------------------
// Resolution cache (memory + SQLite) with in-flight dedupe
// ---------------------------------------------------------------------------

export interface StreamAlternate {
  url: string;
  videoId: string;
  durationSec: number | null;
  proxyUrl?: string;
}

export interface ResolvedStream {
  url: string;
  videoId: string;
  durationSec: number | null;
  cached: boolean;
  proxyUrl?: string;
  /** Additional verified full-length backup sources for instant client failover. */
  alternates?: StreamAlternate[];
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

async function evictCache(db: Db, key: string): Promise<void> {
  memoryCache.delete(key);
  try {
    await db.run('delete from music_resolutions where key = ?', [key]);
  } catch {
    /* best-effort eviction */
  }
}

// ---- D3: the remembered source (docs/MUSIC-DECISIONS.md §3.2) ----------------
//
// music_resolutions caches the URL for 3h; when it expires, the old flow
// threw away the hard-won knowledge of WHICH recording matched and re-ran
// the whole ladder (search + rank + extract). track_sources remembers the
// recording itself for months: a repeat play re-enters by id (yt) or re-
// probes the stored URL (sc/audius) — no search, the same upload as last
// time, and the race never wakes (D7's "0ms for remembered HTTP sources",
// structurally: the shortcut runs before any race exists).

interface TrackSourceRow {
  key: string;
  video_id: string;
  source: 'yt' | 'sc' | 'audius';
  url: string | null;
  proxy_mode: string | null;
  mime: string | null;
  duration_sec: number | null;
  chosen_at: number;
}

async function readTrackSource(db: Db, key: string): Promise<TrackSourceRow | null> {
  try {
    const rows = await db.all(
      `select key, video_id, source, url, proxy_mode, mime, duration_sec, chosen_at
       from track_sources where key = ?`,
      [key],
    );
    const row = rows[0];
    if (!row) return null;
    const source = String(row.source);
    if (source !== 'yt' && source !== 'sc' && source !== 'audius') return null;
    return {
      key: String(row.key),
      video_id: String(row.video_id),
      source,
      url: row.url === null || row.url === undefined ? null : String(row.url),
      proxy_mode: row.proxy_mode === null || row.proxy_mode === undefined ? null : String(row.proxy_mode),
      mime: row.mime === null || row.mime === undefined ? null : String(row.mime),
      duration_sec: row.duration_sec === null || row.duration_sec === undefined ? null : Number(row.duration_sec),
      chosen_at: Number(row.chosen_at),
    };
  } catch {
    return null; // table missing on an old DB — no remembered sources, still works
  }
}

async function writeTrackSource(db: Db, key: string, chosen: Candidate): Promise<void> {
  // The source tag may be absent on alternates and test seams — infer it
  // from the videoId namespace so the memory is never misfiled.
  const source =
    chosen.source ??
    (chosen.videoId.startsWith('sc_')
      ? 'sc'
      : chosen.videoId.startsWith('au_')
        ? 'audius'
        : YT_ID.test(chosen.videoId)
          ? 'yt'
          : null);
  if (source !== 'yt' && source !== 'sc' && source !== 'audius') return;
  try {
    await db.run(
      `insert into track_sources (key, video_id, source, url, proxy_mode, mime, duration_sec, chosen_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(key) do update set
         video_id = excluded.video_id,
         source = excluded.source,
         url = excluded.url,
         proxy_mode = excluded.proxy_mode,
         mime = excluded.mime,
         duration_sec = excluded.duration_sec,
         chosen_at = excluded.chosen_at`,
      [
        key,
        chosen.videoId,
        source,
        // yt URLs are googlevideo links that die in hours — the id is the
        // durable fact; HTTP provider URLs are stored raw for re-probing.
        source === 'yt' ? null : chosen.url,
        chosen.proxyMode ?? null,
        chosen.mime ?? null,
        chosen.durationSec,
        Date.now(),
      ] as SqlValue[],
    );
  } catch {
    /* best-effort — the resolve still succeeds without the memory */
  }
}

async function dropTrackSource(db: Db, key: string): Promise<void> {
  try {
    await db.run('delete from track_sources where key = ?', [key]);
  } catch {
    /* best-effort */
  }
}

/** Re-enters a remembered source without any search: a YouTube id is
 *  re-extracted directly (a fresh googlevideo URL — URLs die, ids don't);
 *  an HTTP provider's stored raw URL is re-probed for liveness. Returns
 *  null when the recording has died — the caller drops the memory and
 *  lets the full ladder re-earn one. */
async function refreshRememberedSource(
  remembered: TrackSourceRow,
  targetSec: number | null,
  probeCache: Map<string, boolean>,
): Promise<Candidate | null> {
  if (remembered.source === 'yt') {
    if (!YT_ID.test(remembered.video_id)) return null;
    try {
      const cands = await filterPlayableCandidates(
        await runYtDlp(watchUrl(remembered.video_id)),
        targetSec,
        probeCache,
      );
      const best = cands[0];
      return best ? { ...best, source: 'yt' } : null;
    } catch {
      return null;
    }
  }
  if (!remembered.url || !isSafePublicHttpsUrl(remembered.url)) return null;
  const cand: Candidate = {
    videoId: remembered.video_id,
    durationSec: remembered.duration_sec,
    url: remembered.url,
    ...(remembered.proxy_mode === 'sc-hls'
      ? { proxyMode: 'sc-hls' as const, mime: remembered.mime ?? 'audio/mp4' }
      : {}),
    source: remembered.source,
  };
  const alive = await verifyCandidatePlayable(cand, probeCache).catch(() => false);
  return alive ? cand : null;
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

function formatCandidateUrl(candidate: Candidate): string {
  return candidate.proxyMode === 'sc-hls'
    ? buildStreamProxyPath({ u: candidate.url, k: 'sc-hls', m: candidate.mime })
    : candidate.url;
}

function buildProxyUrl(clientUrl: string): string | undefined {
  return clientUrl.startsWith('/')
    ? clientUrl
    : isSafePublicHttpsUrl(clientUrl)
      ? buildStreamProxyPath({ u: clientUrl, k: 'direct' })
      : undefined;
}

function isIpBoundGoogleVideoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname.toLowerCase().endsWith('.googlevideo.com') &&
      parsed.searchParams.has('ip')
    );
  } catch {
    return false;
  }
}

function formatResolvedStream(
  url: string,
  videoId: string,
  durationSec: number | null,
  cached: boolean,
  alternates?: StreamAlternate[],
): ResolvedStream {
  const proxyUrl = buildProxyUrl(url);
  // Server-resolved googlevideo URLs are signed to the server's egress IP, so
  // handing them directly to a listener's browser triggers a guaranteed 403
  // failover round-trip. Serve the same-origin proxy URL first when available.
  const primaryUrl = proxyUrl && isIpBoundGoogleVideoUrl(url) ? proxyUrl : url;
  return {
    url: primaryUrl,
    videoId,
    durationSec,
    cached,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(alternates && alternates.length > 0 ? { alternates } : {}),
  };
}

export async function resolveTrackStream(
  db: Db,
  input: {
    key: string;
    title: string;
    artist: string;
    durationMs: number | null;
    fresh: boolean;
    exclude?: string[];
  },
): Promise<ResolvedStream> {
  const cacheKey = resolveCacheKey(input);
  const excludeKey = input.exclude?.length ? `|ex:${input.exclude.join(',')}` : '';
  const dedupeKey = `${cacheKey}${excludeKey}`;
  const pending = inFlight.get(dedupeKey);
  if (pending) return pending;

  const task = (async (): Promise<ResolvedStream> => {
    if (!input.fresh) {
      const cached = await readCache(db, cacheKey);
      if (cached && (!input.exclude || !input.exclude.includes(cached.video_id))) {
        return formatResolvedStream(
          cached.url,
          cached.video_id,
          cached.duration_sec,
          true,
        );
      }
    } else {
      await evictCache(db, cacheKey);
    }

    const targetSec =
      input.durationMs && input.durationMs > 0 ? Math.round(input.durationMs / 1000) : null;
    const probeCache = new Map<string, boolean>();

    // D3: the remembered source — a repeat play (the 3h URL died, or the
    // client's fresh retry) re-enters the SAME recording by id or by
    // re-probe: no search, no rank, no race, and playback stays
    // consistent. A client that excluded this video skips straight to
    // the ladder, and a recording that died is dropped and re-earned.
    const remembered = await readTrackSource(db, cacheKey);
    if (remembered && (!input.exclude || !input.exclude.includes(remembered.video_id))) {
      const refreshed = await refreshRememberedSource(remembered, targetSec, probeCache).catch(
        () => null,
      );
      if (refreshed) {
        const clientUrl = formatCandidateUrl(refreshed);
        const row: CacheRow = {
          video_id: refreshed.videoId,
          url: clientUrl,
          duration_sec: refreshed.durationSec,
          expires_at: Date.now() + RESOLVE_TTL_MS,
        };
        await writeCache(db, cacheKey, row);
        await writeTrackSource(db, cacheKey, refreshed); // chosen_at rides along
        return formatResolvedStream(clientUrl, refreshed.videoId, refreshed.durationSec, false);
      }
      await dropTrackSource(db, cacheKey);
    }

    const candidates = await resolveCandidates(input, targetSec, probeCache);
    const ordered = orderCandidatesByDuration(candidates, targetSec);

    let chosen: Candidate | null = null;
    for (const candidate of ordered) {
      if (await verifyCandidatePlayable(candidate, probeCache)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      throw new Error('No playable audio found.');
    }

    const clientUrl = formatCandidateUrl(chosen);
    const alternates: StreamAlternate[] = [];
    const seenIds = new Set<string>([chosen.videoId]);
    for (const cand of ordered) {
      if (alternates.length >= 2) break;
      if (seenIds.has(cand.videoId) || cand.url === chosen.url) continue;
      seenIds.add(cand.videoId);
      const altUrl = formatCandidateUrl(cand);
      const altProxy = buildProxyUrl(altUrl);
      alternates.push({
        url: altUrl,
        videoId: cand.videoId,
        durationSec: cand.durationSec,
        ...(altProxy ? { proxyUrl: altProxy } : {}),
      });
    }

    const row: CacheRow = {
      video_id: chosen.videoId,
      url: clientUrl,
      duration_sec: chosen.durationSec,
      expires_at: Date.now() + RESOLVE_TTL_MS,
    };
    // The shared rows take only answers the KEY vouches for. A catalog-title
    // key re-earns whatever upload the ladder picks (D3). A YouTube-id key
    // may hold only its own video: a ladder stand-in for a dead video, or
    // for a client that excluded the video, serves that caller alone. (The
    // ladder runs on the CALLER's title — writing its answer under a
    // video-id key let an anonymous `exclude=<id>&title=…` re-point the
    // shared row at any upload.)
    const keepable = !YT_ID.test(input.key) || chosen.videoId === input.key;
    if (keepable) {
      await writeCache(db, cacheKey, row);
      await writeTrackSource(db, cacheKey, chosen); // D3: the recording is the durable fact
    }
    return formatResolvedStream(clientUrl, chosen.videoId, chosen.durationSec, false, alternates);
  })();

  inFlight.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inFlight.delete(dedupeKey);
  }
}

/**
 * The cache peek the rate limiter uses: a cached answer costs the server
 * nothing, so the resolve bucket charges only on actual work (the old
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
  return formatResolvedStream(cached.url, cached.video_id, cached.duration_sec, true);
}

/**
 * When YouTube bot-walls this host, skip burning 20–60s on yt-dlp for ten
 * minutes and resolve directly through verified HTTP full-track backends.
 */
const BOT_WALL_SKIP_TTL_MS = 10 * 60 * 1000;
// D7 (docs/MUSIC-DECISIONS.md §3.2): 3.5s of guaranteed yt-dlp head start
// held every fallback answer hostage — nearly four seconds of dead-feel
// on a first play. Adaptive now: ~1.75s on a first play (speed favors
// the listener; the head start only exists so a NATIVE Topic/HQ upload
// can beat a scraped provider to the punch), and effectively 0 for a
// track with a remembered HTTP source — the D3 shortcut re-enters that
// recording before any race wakes.
const YT_RACE_HEADSTART_MS = 1_750;
let botWallSkipUntil = 0;

/**
 * The resolver's multi-source work:
 *   1. If a yt-dlp binary (or test mock) is active, resolves YouTube entries
 *      via flat search + duration/Topic ranking, skipping any caller-excluded
 *      candidate IDs that failed playback.
 *   2. In live runtime, HTTP full-track backends (SoundCloud unencrypted,
 *      Audius) race alongside yt-dlp so a slow or bot-walled host still
 *      returns a verified full-length track in ~1–4 seconds instead of
 *      timing out to an honest failure (D1 — no preview stand-in).
 */
async function resolveCandidates(
  input: { key: string; title: string; artist: string; exclude?: string[] },
  targetSec: number | null,
  probeCache?: Map<string, boolean>,
): Promise<Candidate[]> {
  const excluded = new Set(input.exclude ?? []);
  const allowFallback =
    httpFallbackRunnerForTests !== null ||
    (!process.env.VITEST && ytDlpRunnerForTests === null && ytSearchRunnerForTests === null);
  const liveRace =
    allowFallback &&
    !process.env.VITEST &&
    ytDlpRunnerForTests === null &&
    ytSearchRunnerForTests === null &&
    httpFallbackRunnerForTests === null;

  const runYt = async (): Promise<Candidate[]> => {
    let lastError: unknown = null;
    if (YT_ID.test(input.key) && !excluded.has(input.key)) {
      // The key's own video IS the track. A video that died or has no
      // playable audio now falls through to the ladder (it used to end the
      // request) — the stand-in it finds serves this caller alone, see the
      // keepable rule in resolveTrackStream.
      try {
        const cands = await filterPlayableCandidates(
          await runYtDlp(watchUrl(input.key)),
          targetSec,
          probeCache,
        );
        if (cands.length > 0) return cands;
      } catch (err) {
        lastError = err;
        if (err instanceof Error && err.message === YT_BOT_WALL_MESSAGE) {
          botWallSkipUntil = Date.now() + BOT_WALL_SKIP_TTL_MS;
          throw err;
        }
      }
    }
    const entries = await runYtSearchWithRetry(
      buildSearchQuery(input.title, input.artist),
      RESOLVE_SEARCH_COUNT,
    );
    const ranked = rankResolveEntries(entries, targetSec).filter((e) => !excluded.has(e.id));
    if (ranked.length === 0) {
      throw new Error('No playable audio found.');
    }
    for (const entry of ranked.slice(0, RESOLVE_EXTRACT_ATTEMPTS)) {
      try {
        const rawCands = await runYtDlp(watchUrl(entry.id));
        const playable = await filterPlayableCandidates(rawCands, targetSec, probeCache);
        if (playable.length > 0) return playable;
        lastError = new Error('No playable audio found.');
      } catch (err) {
        lastError = err;
        if (err instanceof Error && err.message === YT_BOT_WALL_MESSAGE) {
          botWallSkipUntil = Date.now() + BOT_WALL_SKIP_TTL_MS;
          break;
        }
      }
    }
    throw lastError ?? new Error('No playable audio found.');
  };

  if (hasYtDlp()) {
    // Fast-path: if YouTube recently bot-walled this host, go straight to HTTP
    // full-track backends so songs start in ~1s instead of stalling 20–60s.
    if (liveRace && Date.now() < botWallSkipUntil) {
      const fb = await filterPlayableCandidates(
        (await resolveHttpFallback({ ...input, targetSec })).filter((c) => !excluded.has(c.videoId)),
        targetSec,
        probeCache,
      );
      if (fb.length > 0) return fb;
    }

    if (liveRace) {
      const ytPromise = runYt()
        .then((cands) => {
          botWallSkipUntil = 0;
          return { ok: true as const, cands };
        })
        .catch((err: unknown) => ({ ok: false as const, err }));
      const fbPromise = resolveHttpFallback({ ...input, targetSec })
        .then((cands) =>
          filterPlayableCandidates(
            cands.filter((c) => !excluded.has(c.videoId)),
            targetSec,
            probeCache,
          ),
        )
        .catch(() => [] as Candidate[]);

      // Give yt-dlp a short headstart so native Topic/HQ audio wins when fast;
      // past the headstart, return the first verified full-length HTTP hit.
      const raced = await Promise.race([
        ytPromise.then((res) => (res.ok && res.cands.length > 0 ? { kind: 'yt' as const, cands: res.cands } : null)),
        new Promise<{ kind: 'timeout' }>((resolve) =>
          setTimeout(() => resolve({ kind: 'timeout' }), YT_RACE_HEADSTART_MS),
        ),
      ]);
      if (raced && raced.kind === 'yt') {
        const fbCands = await Promise.race([
          fbPromise,
          new Promise<Candidate[]>((resolve) => setTimeout(() => resolve([]), 500)),
        ]);
        return [...raced.cands, ...fbCands];
      }

      const fbFast = await fbPromise;
      if (fbFast.length > 0) {
        return fbFast;
      }
      const ytSettled = await ytPromise;
      if (ytSettled.ok && ytSettled.cands.length > 0) return ytSettled.cands;
      throw ytSettled.ok
        ? new Error('No playable audio found.')
        : ytSettled.err ?? new Error('No playable audio found.');
    }

    let lastError: unknown;
    try {
      const cands = await runYt();
      botWallSkipUntil = 0;
      return cands;
    } catch (err) {
      lastError = err;
    }

    if (allowFallback) {
      const fb = await filterPlayableCandidates(
        (await resolveHttpFallback({ ...input, targetSec })).filter((c) => !excluded.has(c.videoId)),
        targetSec,
        probeCache,
      );
      if (fb.length > 0) return fb;
    }
    throw lastError ?? new Error('No playable audio found.');
  }

  const fb = await filterPlayableCandidates(
    (await resolveHttpFallback({ ...input, targetSec })).filter((c) => !excluded.has(c.videoId)),
    targetSec,
    probeCache,
  );
  if (fb.length > 0) return fb;
  throw new Error('No playable audio found.');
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

/** Housekeeping for boot and the hourly pass: drop resolution rows that
 *  are long dead, and retire remembered sources nobody has played in 90
 *  days (each row is ~100 bytes, but the box's DB is not a museum). */
export async function sweepMusicCache(db: Db): Promise<void> {
  try {
    await db.run('delete from music_resolutions where expires_at <= ?', [Date.now() - DAY_MS]);
  } catch {
    /* table may not exist on first boot before applySchema */
  }
  try {
    await db.run('delete from track_sources where chosen_at <= ?', [Date.now() - 90 * DAY_MS]);
  } catch {
    /* same first-boot tolerance */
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
  // D6-probation: benched fallback providers are reported honestly —
  // degraded, not dead; primary playback (yt-dlp) is untouched by a bench.
  const benchedCount = benchedProviderCount();
  return json(request, {
    search,
    resolve,
    ...(reason ? { reason } : {}),
    ...(benchedCount > 0 ? { degraded: true } : {}),
  });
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
    const tracks = await musicSearch(q, limit, normalizeSearchCountry(url.searchParams.get('country')));
    return json(request, { tracks });
  } catch (error) {
    // Search-down reports used to leave zero server-side evidence — the
    // friendly 502 told the user to retry while the log said nothing.
    // The query is CONTROL-CHARACTER-STRIPPED before it rides the log:
    // a newline-carrying ?q= used to forge whole log lines (fake auth
    // events, fake timestamps) in the operator's own pipeline.
    console.warn('[padify-api] search failed', logSafe(q), error);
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
    console.warn('[padify-api] direct search failed', logSafe(q), error);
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

// ---------------------------------------------------------------------------
// Related / radio discovery (zero-credential YouTube Music InnerTube + Deezer)
// ---------------------------------------------------------------------------

const RELATED_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const RELATED_CACHE_MAX = 200;
const relatedCache = new Map<string, { tracks: SearchTrack[]; at: number }>();

function normRadioKey(title: string, artist: string): string {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  return `${norm(title)}|${norm(artist)}`;
}

function getRelatedCache(key: string): SearchTrack[] | null {
  const hit = relatedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= RELATED_CACHE_TTL_MS) {
    relatedCache.delete(key);
    return null;
  }
  // Refresh insertion order for simple LRU eviction.
  relatedCache.delete(key);
  relatedCache.set(key, hit);
  return hit.tracks;
}

function setRelatedCache(key: string, tracks: SearchTrack[]): void {
  if (tracks.length === 0) return;
  if (relatedCache.has(key)) relatedCache.delete(key);
  relatedCache.set(key, { tracks, at: Date.now() });
  while (relatedCache.size > RELATED_CACHE_MAX) {
    const oldest = relatedCache.keys().next().value;
    if (oldest === undefined) break;
    relatedCache.delete(oldest);
  }
}

/**
 * Pure parser for YouTube Music InnerTube `next` radio payloads (`RDAMVM{id}`).
 * Walks `playlistPanelVideoRenderer` entries, skips the seed video, invalid or
 * clip/dump durations, and maps each row into the catalog `SearchTrack` shape.
 */
export function parseYtMusicRadioPayload(
  data: unknown,
  seedVideoId: string,
  limit: number,
): SearchTrack[] {
  const capped = Math.min(25, Math.max(1, limit));
  const out: SearchTrack[] = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  if (seedVideoId) seenIds.add(seedVideoId);

  const runText = (node: unknown): string => {
    const runs = (node as { runs?: unknown } | undefined)?.runs;
    if (!Array.isArray(runs)) return '';
    return runs
      .map((r) => (typeof (r as { text?: unknown }).text === 'string' ? (r as { text: string }).text : ''))
      .join('')
      .trim();
  };

  const firstRunParts = (node: unknown): string[] => {
    const runs = (node as { runs?: unknown } | undefined)?.runs;
    if (!Array.isArray(runs)) return [];
    return runs
      .map((r) => (typeof (r as { text?: unknown }).text === 'string' ? (r as { text: string }).text.trim() : ''))
      .filter((t) => t && t !== '•' && t !== '&' && t !== ',');
  };

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || out.length >= capped) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    const renderer = obj.playlistPanelVideoRenderer as Record<string, unknown> | undefined;
    if (renderer && typeof renderer === 'object') {
      const vid = typeof renderer.videoId === 'string' ? renderer.videoId : '';
      if (YT_ID.test(vid) && !seenIds.has(vid)) {
        const title = runText(renderer.title);
        const bylineParts = firstRunParts(renderer.longBylineText ?? renderer.shortBylineText);
        const rawArtist = (bylineParts[0] ?? '').replace(/\s*-\s*Topic$/i, '').trim();
        const durText = runText(renderer.lengthText);
        const durSec = durText ? parseDurationLabel(durText) : null;

        if (title && rawArtist && durSec !== null && durSec >= 30 && durSec <= 1200) {
          const dedupeKey = normRadioKey(title, rawArtist);
          if (!seenKeys.has(dedupeKey)) {
            const thumbs = (
              (renderer.thumbnail as { thumbnails?: unknown } | undefined)?.thumbnails ?? []
            ) as { url?: unknown }[];
            let thumbUrl = `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`;
            if (Array.isArray(thumbs) && thumbs.length > 0) {
              const candidate = thumbs[thumbs.length - 1]?.url;
              if (typeof candidate === 'string' && isSafePublicHttpsUrl(candidate)) {
                thumbUrl = candidate;
              }
            }
            seenIds.add(vid);
            seenKeys.add(dedupeKey);
            out.push({
              id: vid,
              uri: `youtube:video:${vid}`,
              name: title,
              artists: [{ name: rawArtist, uri: '' }],
              album: {
                id: '',
                uri: '',
                name: 'YouTube Music',
                images: [{ url: thumbUrl }],
              },
              duration_ms: durSec * 1000,
              explicit: false,
              preview_url: null,
              is_playable: true,
            });
          }
        }
      }
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') walk(value);
    }
  };

  walk(data);
  return out;
}

/** Zero-credential YouTube Music InnerTube `next` radio lookup (`RDAMVM{videoId}`). */
async function fetchRelatedFromYtMusic(
  videoId: string,
  limit: number,
): Promise<SearchTrack[]> {
  if (!YT_ID.test(videoId)) return [];
  try {
    const res = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://music.youtube.com',
        'user-agent': 'Mozilla/5.0',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20241120.01.00',
            hl: 'en',
            gl: SEARCH_COUNTRY || 'US',
          },
        },
        videoId,
        playlistId: `RDAMVM${videoId}`,
        enablePersistentPlaylistPanel: true,
        isAudioOnly: true,
      }),
      signal: AbortSignal.timeout(7_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return parseYtMusicRadioPayload(data, videoId, limit);
  } catch {
    return [];
  }
}

/** Zero-credential Deezer related-artists fallback (`search/artist` → `related` → `top`). */
async function fetchRelatedFromDeezer(
  title: string,
  artist: string,
  limit: number,
): Promise<SearchTrack[]> {
  if (!artist.trim()) return [];
  try {
    const searchUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(artist.trim())}&limit=1`;
    const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(5_000) });
    if (!searchRes.ok) return [];
    const searchData = (await searchRes.json()) as { data?: { id?: unknown }[] };
    const rawArtistId = searchData.data?.[0]?.id;
    const artistId = typeof rawArtistId === 'number' && Number.isInteger(rawArtistId) && rawArtistId > 0 ? rawArtistId : 0;
    if (!artistId) return [];

    const relRes = await fetch(`https://api.deezer.com/artist/${artistId}/related?limit=5`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!relRes.ok) return [];
    const relData = (await relRes.json()) as { data?: { id?: unknown; name?: unknown }[] };
    const relatedIds = (relData.data ?? [])
      .map((a) => (typeof a?.id === 'number' && Number.isInteger(a.id) && a.id > 0 ? a.id : 0))
      .filter((id) => id > 0)
      .slice(0, 5);
    if (relatedIds.length === 0) return [];

    const topLists = await Promise.all(
      relatedIds.map(async (relId) => {
        try {
          const r = await fetch(`https://api.deezer.com/artist/${relId}/top?limit=4`, {
            signal: AbortSignal.timeout(5_000),
          });
          if (!r.ok) return [];
          const d = (await r.json()) as {
            data?: {
              id?: unknown;
              title?: unknown;
              duration?: unknown;
              preview?: unknown;
              explicit_lyrics?: unknown;
              artist?: { name?: unknown };
              album?: { id?: unknown; title?: unknown; cover_medium?: unknown; cover_big?: unknown };
            }[];
          };
          return Array.isArray(d.data) ? d.data : [];
        } catch {
          return [];
        }
      }),
    );

    const out: SearchTrack[] = [];
    const seenKeys = new Set<string>([normRadioKey(title, artist)]);
    // Interleave tracks across related artists so one artist doesn't crowd the top slots.
    for (let slot = 0; slot < 4 && out.length < limit; slot += 1) {
      for (const list of topLists) {
        if (out.length >= limit) break;
        const item = list[slot];
        if (!item) continue;
        const id = typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0 ? item.id : 0;
        const name = typeof item.title === 'string' ? item.title.trim() : '';
        const relArtist = typeof item.artist?.name === 'string' ? item.artist.name.trim() : '';
        const durSec = typeof item.duration === 'number' && Number.isFinite(item.duration) ? item.duration : 0;
        if (!id || !name || !relArtist || durSec < 30 || durSec > 1200) continue;
        const key = normRadioKey(name, relArtist);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const rawCover =
          typeof item.album?.cover_big === 'string'
            ? item.album.cover_big
            : typeof item.album?.cover_medium === 'string'
              ? item.album.cover_medium
              : '';
        const cover = rawCover && isSafePublicHttpsUrl(rawCover) ? rawCover : '';
        const rawPreview = typeof item.preview === 'string' ? item.preview : '';
        const previewUrl = rawPreview && isSafePublicHttpsUrl(rawPreview) ? rawPreview : null;
        out.push({
          id: `dz:${id}`,
          uri: `deezer:track:${id}`,
          name,
          artists: [{ name: relArtist, uri: '' }],
          album: {
            id: typeof item.album?.id === 'number' ? String(item.album.id) : '',
            uri: '',
            name: typeof item.album?.title === 'string' ? item.album.title : null,
            images: cover ? [{ url: cover }] : [],
          },
          duration_ms: Math.round(durSec * 1000),
          explicit: Boolean(item.explicit_lyrics),
          preview_url: previewUrl,
          is_playable: true,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function fetchRelatedTracks(input: {
  trackId: string;
  title: string;
  artist: string;
  limit: number;
}): Promise<SearchTrack[]> {
  const limit = Math.min(25, Math.max(1, input.limit));
  const title = input.title.trim().slice(0, 200);
  const artist = input.artist.trim().slice(0, 120);
  const trackId = input.trackId.trim().slice(0, 64);
  if (!title && !YT_ID.test(trackId)) return [];

  const cacheKey = `${YT_ID.test(trackId) ? trackId : normRadioKey(title, artist)}:${limit}`;
  const cached = getRelatedCache(cacheKey);
  if (cached) return cached;

  let videoId = YT_ID.test(trackId) ? trackId : '';
  if (!videoId && title) {
    const query = [artist, title].filter(Boolean).join(' ');
    const found = await youtubeMusicHttpSearch(query, 3);
    const firstId = found[0]?.id;
    videoId = typeof firstId === 'string' && YT_ID.test(firstId) ? firstId : '';
  }

  let tracks = videoId ? await fetchRelatedFromYtMusic(videoId, limit) : [];
  if (tracks.length < 5 && artist) {
    const extra = await fetchRelatedFromDeezer(title, artist, limit - tracks.length);
    const seen = new Set(tracks.map((t) => normRadioKey(t.name, t.artists[0]?.name ?? '')));
    for (const candidate of extra) {
      const k = normRadioKey(candidate.name, candidate.artists[0]?.name ?? '');
      if (seen.has(k)) continue;
      seen.add(k);
      tracks.push(candidate);
      if (tracks.length >= limit) break;
    }
  }
  tracks = tracks.slice(0, limit);
  setRelatedCache(cacheKey, tracks);
  return tracks;
}

/** Zero-credential related-tracks radio endpoint (`GET /api/music/related`). */
export async function handleMusicRelated(request: Request): Promise<Response> {
  if (musicOffline()) {
    return json(request, { error: 'The music service is disabled on this server.' }, 503);
  }
  const url = new URL(request.url);
  const trackId = (url.searchParams.get('trackId') ?? '').trim().slice(0, 64);
  const title = (url.searchParams.get('title') ?? '').trim().slice(0, 200);
  const artist = (url.searchParams.get('artist') ?? '').trim().slice(0, 120);
  const limit = Math.min(25, Math.max(1, asInt(url.searchParams.get('limit'), 15)));
  if (!title && !YT_ID.test(trackId)) {
    return json(request, { error: 'Missing track title or id.' }, 400);
  }
  try {
    const tracks = await fetchRelatedTracks({ trackId, title, artist, limit });
    return json(request, { tracks });
  } catch (error) {
    console.warn('[padify-api] related lookup failed', logSafe(title || trackId), error);
    return json(request, { tracks: [] });
  }
}

export async function handleMusicResolve(db: Db, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const trackId = (url.searchParams.get('trackId') ?? '').trim();
  const title = (url.searchParams.get('title') ?? '').trim().slice(0, 200);
  const artist = (url.searchParams.get('artist') ?? '').trim().slice(0, 300);
  const durationMs = asInt(url.searchParams.get('durationMs'), 0);
  const fresh = url.searchParams.get('fresh') === '1';
  const exclude = (url.searchParams.get('exclude') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id.length <= 64)
    .slice(0, 6);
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
    fresh,
    exclude,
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
    // A full resolve landing is the wall LIFTING — the health truth
    // follows the traffic that already happened, no probe needed.
    botWalledEvidence = false;
    return json(request, stream);
  } catch (error) {
    const detail = error instanceof Error ? error.message : '';
    // A bot-walled host must not blame the song in front of a user — the
    // client gets the calm "try again later" copy (YT_BOT_WALL_MESSAGE),
    // and the owner gets the honest diagnosis + remediation exactly once
    // per boot in the log below. Blaming the song misdirects users; the
    // ops detail mystifies them. One sentence, neither.
    if (detail === YT_BOT_WALL_MESSAGE) {
      botWalledEvidence = true;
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

// ---------------------------------------------------------------------------
// The music truth, for /api/health
// ---------------------------------------------------------------------------
// Health used to stay `ok: true` while every resolve fell to 30-second
// previews — the bot wall is invisible to a liveness probe that only
// asks "is the process up". This is the state the health endpoint (and
// through it, the box watchdog) reads: null means "no evidence this
// boot", true means the wall answered, false means a full resolve
// succeeded since the last wall. No probes run HERE — the flag rides
// the resolve traffic that already happens.
let botWalledEvidence: boolean | null = null;

/** The health endpoint's music summary — cheap, no spawns, no reads. */
export function musicHealthSnapshot(): { offline: boolean; botWalled: boolean | null } {
  return {
    offline: musicOffline(),
    botWalled: musicOffline() ? null : botWalledEvidence,
  };
}

/** Exported for the health tests — the evidence flag's whole lifecycle. */
export function setBotWallEvidenceForTests(value: boolean | null): void {
  botWalledEvidence = value;
}

/** Strips control characters so a caller-supplied string cannot forge
 *  log lines (newlines, terminal escapes). Exported for tests. */
export function logSafe(raw: string): string {
  // The WHOLE POINT is matching control characters (C0 + DEL) to strip
  // them from operator logs.
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

function warnBotWallOnce(): void {
  if (warnedBotWall) return;
  warnedBotWall = true;
  console.warn(
    '[padify-api] YouTube is bot-walling this host\u2019s anonymous egress \u2014 every resolve fails and clients hear the honest "no full version found" instead of songs. ' +
      'Remediation: update yt-dlp (pip install -U yt-dlp), and/or export a signed-in browser\u2019s cookies to a Netscape cookies.txt on the host and point YTDLP_COOKIES_FILE at it.',
  );
}
