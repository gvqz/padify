/**
 * The next-track prefetch — the "instant Next" half of the free player's
 * responsiveness.
 *
 * A resolve is the slow step in a play (the server's yt-dlp pass takes
 * seconds; a cache hit takes milliseconds). So while the current track
 * plays past its midpoint, the controller quietly resolves what
 * `endedAction` will auto-play next: the server caches the answer under
 * its 3 h TTL and the in-flight dedupe folds a real click into the
 * warming request. Advancing then starts from a cache hit instead of a
 * full yt-dlp run — the same engineering the big players use to feel
 * instant, within this app's no-account constraints.
 *
 * Pure functions, no DOM and no network: the controller feeds them the
 * queue shape and performs the resolve itself, so the decisions are
 * pinnable in tests.
 */

import type { CatalogTrack } from './types';
import type { RepeatMode } from './state';
import { isAmbientTrack } from './ambient';

/** The fraction of the current track after which the next entry's stream URL
 *  is resolved early on the server so advancing feels instant. */
export const URL_WARM_THRESHOLD = 0.15;

/** The fraction of the current track after which the next entry's stream
 *  bytes are fetched into audioCache ahead of the advance. */
export const PREFETCH_THRESHOLD = 0.5;

/**
 * The track a midpoint prefetch should warm: what will auto-play next —
 * either an explicit planned index (used when shuffle is active), or
 * linearly the following row / wrap under repeat-all.
 * Not a prefetch target: repeat-one (the same row, its stream already
 * warm), the end of a repeat-off queue (the player rests), a single-row
 * wrap (the current track again), and ambience (a bundled local file —
 * no resolution ever runs for it).
 */
export function nextPrefetchTrack(
  queue: CatalogTrack[],
  currentIndex: number,
  repeat: RepeatMode,
  explicitNextIndex: number | null = null,
): CatalogTrack | null {
  if (repeat === 'one') return null;
  if (currentIndex < 0 || currentIndex >= queue.length) return null;
  let targetIndex: number;
  if (typeof explicitNextIndex === 'number') {
    if (
      explicitNextIndex < 0 ||
      explicitNextIndex >= queue.length ||
      explicitNextIndex === currentIndex
    ) {
      return null;
    }
    targetIndex = explicitNextIndex;
  } else {
    const nextIdx = currentIndex + 1;
    const wrap = nextIdx >= queue.length;
    if (wrap && repeat !== 'all') return null;
    targetIndex = wrap ? 0 : nextIdx;
  }
  const track = queue[targetIndex];
  if (!track || track.id === queue[currentIndex]?.id) return null; // single-row wrap
  return isAmbientTrack(track) ? null : track;
}

/** Returns up to `count` upcoming non-ambient tracks to URL-warm early. */
export function upcomingPrefetchTracks(
  queue: CatalogTrack[],
  currentIndex: number,
  repeat: RepeatMode,
  count = 2,
  explicitNextIndex: number | null = null,
): CatalogTrack[] {
  const first = nextPrefetchTrack(queue, currentIndex, repeat, explicitNextIndex);
  if (!first || count <= 1) return first ? [first] : [];
  const results: CatalogTrack[] = [first];
  if (typeof explicitNextIndex === 'number') return results; // shuffle picks next dynamically
  const seen = new Set<string>([queue[currentIndex]?.id ?? '', first.id]);
  let cursor = queue.indexOf(first);
  while (results.length < count && cursor !== -1) {
    const next = nextPrefetchTrack(queue, cursor, repeat, null);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    results.push(next);
    cursor = queue.indexOf(next);
  }
  return results;
}

/** True when playback has reached the early server-URL warm point. */
export function urlWarmDue(posMs: number, totalMs: number): boolean {
  return totalMs > 0 && posMs >= totalMs * URL_WARM_THRESHOLD;
}

/** True when playback has reached the prefetch point. A total of 0
 *  (metadata not loaded, or an unknown catalog duration) means "cannot
 *  tell" — no prefetch, same as before metadata arrives. */
export function prefetchDue(posMs: number, totalMs: number): boolean {
  return totalMs > 0 && posMs >= totalMs * PREFETCH_THRESHOLD;
}
