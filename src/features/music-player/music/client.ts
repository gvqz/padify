/**
 * Free-music client — the browser half of the no-login path.
 *
 * Talks to the Padify API's public music endpoints (server/music.ts):
 *
 *   /api/music/capabilities   → what this deployment supports
 *   /api/music/search         → the catalog (iTunes, with a yt-dlp
 *                                fallback on the server)
 *   /api/music/direct-search  → the explicit "skip the song search" path,
 *                                called only when the user asks for it
 *   /api/music/popular        → the Home view's chart playlists
 *   /api/music/resolve        → a direct audio stream URL for a track
 *
 * Everything here works without an account or credentials anywhere. Search
 * results are shaped exactly like `CatalogTrack` (see ../types.ts) so the
 * player renders one row component for every list.
 */

import { getCloudConfig } from '../../../cloud/config';
import { localeCountryTag } from '../helpers';
import type { CatalogTrack } from '../types';

export interface MusicCapabilities {
  search: boolean;
  resolve: boolean;
  /** The server's own reason when a capability is off ("yt-dlp is
   * unavailable") — surfaced to the user instead of the generic "looks
   * offline" copy that hid the real cause. */
  reason?: string;
  /** Some fallback sources are benched (D6) — songs still play; some may
   * take longer or be unavailable. The honest line, not a promise that
   * everything is at full strength. */
  degraded?: boolean;
}

/** One editorial playlist for the Home view: cover art + its first
 *  tracks, already in the row shape. */
export interface PopularPlaylist {
  id: string;
  name: string;
  image: string | null;
  tracks: CatalogTrack[];
}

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
  alternates?: StreamAlternate[];
}

export class FreeMusicError extends Error {
  /** 503-style "not configured on this server" vs a transient failure. */
  unavailable: boolean;

  constructor(message: string, unavailable = false) {
    super(message);
    this.name = 'FreeMusicError';
    this.unavailable = unavailable;
  }
}

const CAPABILITIES_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000; // generous: a cold-booting host takes seconds
const RESOLVE_TIMEOUT_MS = 28_000; // cold multi-ladder resolve finishes cleanly without aborting to 30s preview
const RETRY_DELAY_MS = 700;
let cachedCapabilities: { value: MusicCapabilities; at: number } | null = null;

function api(path: string): string {
  return `${getCloudConfig().apiBase}${path}`;
}

/** fetch + timeout, so a wedged request can't hang a check forever. */
async function fetchWithTimeout(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
}

async function readError(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string };
    if (data.error) return data.error;
  } catch {
    /* non-JSON body */
  }
  return `The music service responded ${response.status}.`;
}

async function fetchCapabilitiesOnce(): Promise<MusicCapabilities> {
  let response: Response;
  try {
    response = await fetchWithTimeout(api('/api/music/capabilities'));
  } catch {
    // Network failure / timeout — often the host cold-booting. Worth one
    // immediate retry before reporting the API as offline.
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      response = await fetchWithTimeout(api('/api/music/capabilities'));
    } catch {
      return { search: false, resolve: false };
    }
  }
  if (!response.ok) return { search: false, resolve: false };
  try {
    const data = (await response.json()) as {
      search?: boolean;
      resolve?: boolean;
      reason?: string;
      degraded?: boolean;
    };
    return {
      search: Boolean(data.search),
      resolve: Boolean(data.resolve),
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      ...(data.degraded ? { degraded: true } : {}),
    };
  } catch {
    return { search: false, resolve: false };
  }
}

/**
 * Cheap probe the player shows once per session (5 min client cache).
 * Only *successful* answers are cached — a timed-out probe (the host was
 * cold-booting) must not poison the session for the next five minutes,
 * which is exactly how "music sometimes doesn't show up" felt.
 */
export async function fetchMusicCapabilities(): Promise<MusicCapabilities> {
  if (cachedCapabilities && Date.now() - cachedCapabilities.at < CAPABILITIES_TTL_MS) {
    return cachedCapabilities.value;
  }
  const value = await fetchCapabilitiesOnce();
  const trustworthy = value.search || value.resolve;
  if (trustworthy) {
    cachedCapabilities = { value, at: Date.now() };
  } else {
    cachedCapabilities = null; // never cache an offline/unconfigured answer
  }
  return value;
}

async function searchOnce(
  q: string,
  limit: number,
  endpoint: string,
  withLocaleStorefront = false,
): Promise<CatalogTrack[]> {
  const params = new URLSearchParams({ q, limit: String(Math.min(30, Math.max(1, limit))) });
  // D14: the catalog search answers from the listener's storefront when
  // their browser says one — the direct by-title path stays
  // storefront-agnostic on purpose (the user's pick IS the verification).
  if (withLocaleStorefront) {
    const country = localeCountryTag();
    if (country) params.set('country', country);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(api(`${endpoint}?${params.toString()}`));
  } catch {
    throw new FreeMusicError('Could not reach the music service — check your connection.', true);
  }
  if (!response.ok) {
    throw new FreeMusicError(await readError(response), response.status === 503);
  }
  const data = (await response.json()) as { tracks?: CatalogTrack[] };
  return (data.tracks ?? []).filter((track) => track && typeof track.uri === 'string');
}

/**
 * The catalog search. Transient failures (a cold-booting host, a
 * blip) get one automatic retry before the user sees an error; a 503 "not
 * configured on this server" is permanent and surfaces immediately.
 */
export async function freeSearchTracks(q: string, limit = 24): Promise<CatalogTrack[]> {
  try {
    return await searchOnce(q, limit, '/api/music/search', true);
  } catch (err) {
    if (err instanceof FreeMusicError && !err.unavailable) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return searchOnce(q, limit, '/api/music/search', true);
    }
    throw err;
  }
}

/**
 * The skip-the-song-search path: same rows, different backend — reachable
 * only when the user asks (the empty-results action). The client copy
 * never names the machinery; this is just "search by title instead".
 */
export async function directSearchTracks(q: string, limit = 24): Promise<CatalogTrack[]> {
  try {
    return await searchOnce(q, limit, '/api/music/direct-search');
  } catch (err) {
    if (err instanceof FreeMusicError && !err.unavailable) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return searchOnce(q, limit, '/api/music/direct-search');
    }
    throw err;
  }
}

/**
 * The Home view's popular songs and playlists. The server caches the
 * chart payload for hours; the client keeps one session copy
 * so re-opening the player is instant (refresh on reload, not a timer).
 */
let cachedPopular: { value: PopularPlaylist[]; at: number } | null = null;

const POPULAR_TIMEOUT_MS = 25_000;
const POPULAR_PARTIAL_CLIENT_TTL_MS = 30_000;
/** How many chart cards a complete Home payload carries (the storefront
 *  list's default size — server/music.ts). The player compares against
 *  this to know when its session payload is a partial one that should
 *  self-heal instead of standing frozen at a transient outage's count. */
export const POPULAR_EXPECTED_CHARTS = 4;

async function fetchPopularOnce(): Promise<PopularPlaylist[]> {
  let response: Response;
  try {
    response = await fetchWithTimeout(api('/api/music/popular'), POPULAR_TIMEOUT_MS);
  } catch {
    throw new FreeMusicError('Could not reach the music service — check your connection.', false);
  }
  if (!response.ok) {
    throw new FreeMusicError(await readError(response), response.status === 503);
  }
  const data = (await response.json()) as { playlists?: PopularPlaylist[] };
  return (data.playlists ?? []).filter(
    (playlist) => playlist && typeof playlist.id === 'string' && Array.isArray(playlist.tracks),
  );
}

export async function fetchPopularMusic(): Promise<PopularPlaylist[]> {
  if (cachedPopular) {
    const complete = cachedPopular.value.length >= POPULAR_EXPECTED_CHARTS;
    if (complete || Date.now() - cachedPopular.at < POPULAR_PARTIAL_CLIENT_TTL_MS) {
      return cachedPopular.value;
    }
  }
  let playlists: PopularPlaylist[];
  try {
    playlists = await fetchPopularOnce();
  } catch (err) {
    if (err instanceof FreeMusicError && !err.unavailable) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      playlists = await fetchPopularOnce();
    } else {
      throw err;
    }
  }
  if (playlists.length > 0) {
    cachedPopular = { value: playlists, at: Date.now() };
  } else {
    cachedPopular = null;
  }
  return playlists;
}

/**
 * Zero-credential related tracks for autoplay radio. Fails soft to `[]` so a
 * discovery hiccup never interrupts playback.
 */
export async function fetchRelatedTracks(input: {
  trackId: string;
  title: string;
  artist: string;
  limit?: number;
}): Promise<CatalogTrack[]> {
  const params = new URLSearchParams({
    trackId: input.trackId,
    title: input.title,
    artist: input.artist,
    limit: String(Math.min(25, Math.max(1, input.limit ?? 15))),
  });
  try {
    const response = await fetchWithTimeout(api(`/api/music/related?${params.toString()}`), 10_000);
    if (!response.ok) return [];
    const data = (await response.json()) as { tracks?: CatalogTrack[] };
    return (data.tracks ?? []).filter((track) => track && typeof track.uri === 'string');
  } catch {
    return [];
  }
}

/** Test hook — clears the session caches between cases. */
export function resetMusicClientForTests(): void {
  cachedCapabilities = null;
  cachedPopular = null;
}

const pendingResolves = new Map<string, Promise<ResolvedStream>>();

/**
 * Resolves a direct, playable audio URL for a track (no login required).
 * `fresh` asks the server to bypass its URL cache — used when a previously
 * returned URL fails to play (googlevideo links expire after a few hours).
 */
export function resolveTrackStream(
  input: {
    trackId: string;
    title: string;
    artist: string;
    durationMs: number | null;
    exclude?: string[];
  },
  fresh = false,
): Promise<ResolvedStream> {
  const excludeKey = input.exclude && input.exclude.length > 0 ? input.exclude.join(',') : '';
  const pendingKey = `${input.trackId}|${fresh ? '1' : '0'}|${excludeKey}`;
  const pending = pendingResolves.get(pendingKey);
  if (pending && !fresh) return pending;

  const task = (async (): Promise<ResolvedStream> => {
    const params = new URLSearchParams({
      trackId: input.trackId,
      title: input.title,
      artist: input.artist,
    });
    if (input.durationMs && input.durationMs > 0) {
      params.set('durationMs', String(Math.round(input.durationMs)));
    }
    if (fresh) params.set('fresh', '1');
    if (excludeKey) {
      params.set('exclude', excludeKey);
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(
        api(`/api/music/resolve?${params.toString()}`),
        RESOLVE_TIMEOUT_MS,
      );
    } catch {
      throw new FreeMusicError('Could not reach the music service — check your connection.');
    }
    if (!response.ok) {
      throw new FreeMusicError(await readError(response), response.status === 503);
    }
    const data = (await response.json()) as Partial<ResolvedStream>;
    if (!data.url || (!data.url.startsWith('http') && !data.url.startsWith('/'))) {
      throw new FreeMusicError('The music service returned an unusable stream.');
    }
    const normalizeUrl = (u: string): string => (u.startsWith('/') ? api(u) : u);
    const url = normalizeUrl(data.url);
    const proxyUrl =
      typeof data.proxyUrl === 'string' &&
      (data.proxyUrl.startsWith('http') || data.proxyUrl.startsWith('/'))
        ? normalizeUrl(data.proxyUrl)
        : undefined;
    const alternates: StreamAlternate[] = Array.isArray(data.alternates)
      ? data.alternates
          .filter(
            (alt): alt is StreamAlternate =>
              Boolean(alt) &&
              typeof alt.url === 'string' &&
              (alt.url.startsWith('http') || alt.url.startsWith('/')),
          )
          .map((alt) => ({
            url: normalizeUrl(alt.url),
            videoId: typeof alt.videoId === 'string' ? alt.videoId : '',
            durationSec: typeof alt.durationSec === 'number' ? alt.durationSec : null,
            ...(typeof alt.proxyUrl === 'string' &&
            (alt.proxyUrl.startsWith('http') || alt.proxyUrl.startsWith('/'))
              ? { proxyUrl: normalizeUrl(alt.proxyUrl) }
              : {}),
          }))
      : [];
    return {
      url,
      videoId: data.videoId ?? '',
      durationSec: data.durationSec ?? null,
      cached: Boolean(data.cached),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(alternates.length > 0 ? { alternates } : {}),
    };
  })();

  pendingResolves.set(pendingKey, task);
  void task
    .catch(() => undefined)
    .then(() => {
      if (pendingResolves.get(pendingKey) === task) pendingResolves.delete(pendingKey);
    });
  return task;
}
