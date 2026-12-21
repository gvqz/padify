/**
 * The "what plays next" engine — Spotify-shaped autoplay from local data.
 *
 * No account, no server, no ML cluster: the listener's own taste log
 * (music/taste.ts — plays, finishes, skips, hours) plus their library
 * (favorites, history, playlists, pinned charts) is the entire feature
 * set, so the engine works identically for every listener on their own
 * habits — nothing is tuned to any one person's taste, and nothing about
 * the listener ever leaves the device.
 *
 * The scoring is the classic rule-based stack (the same shape the big
 * streaming players started from), applied per candidate:
 *
 *   score = affinity (finished > played > skipped)
 *         + session artist continuity (completion-weighted)
 *         + favorite bonus (the heart is the loudest vote there is)
 *         + hour-of-day affinity (songs this listener plays around now)
 *         + novelty baseline (never-heard tracks get a look)
 *         − cooldowns (recently started, recently skipped)
 *
 * Two entry points, both pure (injectable rand, injectable clock):
 *
 *   • pickAutoplayTrack — the end-of-queue "keep the music going" pick
 *     (what Spotify calls autoplay): rank, then choose among the top
 *     rank-weighted with a 1-in-4 exploration detour toward never-heard
 *     tracks so the session does not calcify into the comfort set.
 *   • weightedShuffleIndex — the shuffle "Next" step, weighted by the same
 *     score instead of a uniform roll: recently played/skipped rows fade
 *     out, session artists and favorites fade in, without losing the
 *     surprise that shuffle exists for.
 */

import type { CatalogTrack } from './types';
import { isAmbientTrack } from './ambient';
import { snapshotTrack } from './music/library';
import { songKey, trackArtistsNormalized, type SongStat, type SessionOutcome } from './music/taste';

// ---------------------------------------------------------------------------
// The scoring context (everything injectable for tests)
// ---------------------------------------------------------------------------

/** What the scorer needs to know about the listener. All read-only. */
export interface AutoplayContext {
  /** The decision clock (epoch ms). */
  now: number;
  /** Lifetime stats by songKey (taste log). */
  stats: ReadonlyMap<string, SongStat>;
  /** The recent session outcomes (completion-weighted artist signal). */
  session: readonly SessionOutcome[];
  /** Hearted songKeys — the explicit vote outranks everything inferred. */
  favoriteKeys: ReadonlySet<string>;
  /** Normalized artists heard most recently (index 0 = immediately prior) to prevent back-to-back repeats. */
  recentArtists?: readonly string[];
  /** Song keys returned by the zero-credential related/radio endpoint for the current session. */
  relatedKeys?: ReadonlySet<string>;
}

/** Builds the session artist weights: artist → summed completion of the
 *  session's non-skipped outcomes. A full listen of one artist all session
 *  saturates at 1.0 — enough to steer, never enough to trap. */
export function sessionArtistWeights(session: readonly SessionOutcome[]): Map<string, number> {
  const weights = new Map<string, number>();
  for (const outcome of session) {
    if (outcome.completion < 0.25) continue; // skips do not steer
    for (const artist of outcome.artists) {
      weights.set(artist, (weights.get(artist) ?? 0) + outcome.completion);
    }
  }
  return weights;
}

// ---------------------------------------------------------------------------
// Tuning constants — the whole "algorithm" is these numbers
// ---------------------------------------------------------------------------

/** Recent-start cooldown: this recent means "not again right now". */
export const HARD_COOLDOWN_MS = 25 * 60 * 1000;
/** Softer cooldown band: fresh, but not jarring to replay. */
const SOFT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
/** A skip poisons the song for a while — it was just rejected. */
const SKIP_POISON_MS = 2 * 60 * 60 * 1000;
/** How many skips are counted against a song (ancient history stops mattering). */
const MAX_COUNTED_SKIPS = 3;

/** Affinity: log10 dampening — the 5th replay adds less than the 2nd.
 *  A finish is worth two plays; a skip costs double a play's gain. */
const AFFINITY_GAIN = 8;
const FINISH_WEIGHT = 2;
const SKIP_PENALTY = 14;
/** Session artist continuity, saturating after ~1.5 full listens of one artist. */
const SESSION_ARTIST_BONUS = 24;
const SESSION_ARTIST_SATURATION = 1.5;
/** The heart bonus — deliberately strong, deliberately simple. */
const FAVORITE_BONUS = 10;
/** Radio/related-track bonus — tracks matched to the current vibe outrank random chart rows. */
const RELATED_BONUS = 18;
/** Never-heard baseline — exploration fuel. */
const NOVELTY_BONUS = 4;
/** Hour-of-day affinity cap: an evening song in the evening gets up to this. */
const HOUR_BONUS = 6;
/** Graduated spacing penalties for the 4 most recently heard artists. */
const RECENT_ARTIST_PENALTIES = [30, 18, 10, 5] as const;
/** Fraction of picks reserved for never-heard tracks (exploration). */
export const EXPLORATION_RATIO = 0.25;
/** Candidates the rank-weighted draw chooses among. */
const TOP_K = 8;

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** Scores one candidate. Pure, deterministic, higher = better. */
export function scoreCandidate(track: CatalogTrack, ctx: AutoplayContext): number {
  const key = songKey(track);
  const stat = ctx.stats.get(key);
  let score = 0;

  // Affinity: what the listener has done with THIS song across sessions.
  if (stat) {
    const weight = stat.finishes * FINISH_WEIGHT + stat.plays;
    score += AFFINITY_GAIN * Math.log10(1 + weight);
    score -= SKIP_PENALTY * Math.min(MAX_COUNTED_SKIPS, stat.skips);
  } else {
    score += NOVELTY_BONUS; // never heard — exploration fuel
  }

  // Session artist continuity — the "same vibe" half.
  const artistWeights = sessionArtistWeights(ctx.session);
  const artists = trackArtistsNormalized(track);
  let sessionWeight = 0;
  for (const artist of artists) sessionWeight += artistWeights.get(artist) ?? 0;
  score += SESSION_ARTIST_BONUS * Math.min(1, sessionWeight / SESSION_ARTIST_SATURATION);

  // The heart is the loudest vote.
  if (ctx.favoriteKeys.has(key)) score += FAVORITE_BONUS;

  // Radio/related discovery signal — keeps autoplay cohesive without a third-party account.
  if (ctx.relatedKeys?.has(key)) score += RELATED_BONUS;

  // Hour-of-day affinity: songs this listener actually plays around now.
  if (stat && stat.plays > 0) {
    const hour = new Date(ctx.now).getHours();
    const atThisHour = stat.hourBuckets[hour] ?? 0;
    if (atThisHour > 0) {
      const share = atThisHour / stat.plays; // 0..1 — how concentrated
      score += HOUR_BONUS * share * Math.min(3, atThisHour);
    }
  }

  // Cooldowns — repetition is the fastest way to feel like a broken record.
  if (stat) {
    const sinceStart = ctx.now - stat.lastStartedAt;
    if (sinceStart >= 0 && sinceStart < HARD_COOLDOWN_MS) score -= 60;
    else if (sinceStart >= 0 && sinceStart < SOFT_COOLDOWN_MS) score -= 20;
    const sinceSkip = ctx.now - stat.lastSkippedAt;
    if (sinceSkip >= 0 && sinceSkip < SKIP_POISON_MS) score -= 40;
  }

  // Artist recency spacing — keep continuity across a session without repeating the same artist too closely.
  if (ctx.recentArtists && ctx.recentArtists.length > 0 && artists.length > 0) {
    for (
      let i = 0;
      i < Math.min(RECENT_ARTIST_PENALTIES.length, ctx.recentArtists.length);
      i += 1
    ) {
      const recent = ctx.recentArtists[i];
      if (recent && artists.some((a) => a === recent)) {
        score -= RECENT_ARTIST_PENALTIES[i]!;
        break;
      }
    }
  }

  return score;
}

/** True when a candidate is too fresh (or too freshly rejected) to play now. */
function isTooFresh(stat: SongStat | undefined, now: number): boolean {
  if (!stat) return false;
  const sinceStart = now - stat.lastStartedAt;
  if (sinceStart >= 0 && sinceStart < HARD_COOLDOWN_MS) return true;
  const sinceSkip = now - stat.lastSkippedAt;
  if (sinceSkip >= 0 && sinceSkip < SKIP_POISON_MS) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The end-of-queue autoplay pick
// ---------------------------------------------------------------------------

function normalizeDedupeKey(track: CatalogTrack): string {
  const artist = (track.artists[0]?.name ?? '')
    .toLowerCase()
    .replace(/\b(feat|ft|featuring)\b.*$/i, '')
    .replace(/\bthe\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const title = (track.name ?? '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(
      /\b(remaster(?:ed)?|radio edit|single version|album version|explicit|clean|bonus track|feat|ft|featuring|\d{4})\b/g,
      ' ',
    )
    .replace(/\s+-\s+.*$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return artist && title ? `${artist}|${title}` : '';
}

/** Builds the candidate pool: deduped by songKey and normalized artist+title
 *  (first source wins — the controller orders favorites first), ambience and
 *  excluded keys out, capped. Pure: the input arrays are never touched. */
export function buildAutoplayPool(
  tracks: readonly CatalogTrack[],
  excludeKeys: ReadonlySet<string>,
  cap = 300,
): CatalogTrack[] {
  const seen = new Set<string>();
  const seenTitles = new Set<string>();
  const pool: CatalogTrack[] = [];
  for (const track of tracks) {
    if (!track || typeof track.id !== 'string' || !track.id) continue;
    if (isAmbientTrack(track)) continue; // ambience is a tool, not a taste
    const key = songKey(track);
    if (!key || key === '|') continue; // unspellable row — skip, not stat-worthy
    const titleKey = normalizeDedupeKey(track);
    if (excludeKeys.has(key) || seen.has(key)) continue;
    if (titleKey && seenTitles.has(titleKey)) continue;
    seen.add(key);
    if (titleKey) seenTitles.add(titleKey);
    pool.push(snapshotTrack(track));
    if (pool.length >= cap) break;
  }
  return pool;
}

interface ScoredCandidate {
  track: CatalogTrack;
  score: number;
  unplayed: boolean;
}

/** Picks what plays after the queue runs dry. Null = no pool, no pick. */
export function pickAutoplayTrack(
  pool: readonly CatalogTrack[],
  ctx: AutoplayContext,
  rand: () => number = Math.random,
): CatalogTrack | null {
  if (pool.length === 0) return null;
  const scored: ScoredCandidate[] = pool.map((track) => ({
    track,
    score: scoreCandidate(track, ctx),
    unplayed: !ctx.stats.has(songKey(track)),
  }));
  // Too-fresh candidates drop out — unless that is ALL there is (starved
  // pools still play; one favorite beats silence).
  const fresh = scored.filter((item) => !isTooFresh(ctx.stats.get(songKey(item.track)), ctx.now));
  const usable = fresh.length > 0 ? fresh : scored;
  if (usable.length === 0) return null;

  // Exploration: 1 in 4 picks goes to a never-heard track — the discovery
  // budget that keeps a comfort-set player from calcifying.
  const unplayed = usable.filter((item) => item.unplayed);
  if (unplayed.length > 0 && rand() < EXPLORATION_RATIO) {
    return unplayed[Math.floor(rand() * unplayed.length)]!.track;
  }

  // Exploitation: a geometric rank-weighted draw among the top K — the best
  // candidate wins roughly half the draws, the runner-up a quarter, and the
  // tail keeps transitions from feeling mechanical. (Linear rank weights
  // flattened the best pick's edge to near-nothing — the loved song has to
  // actually lead.)
  const top = [...usable].sort((a, b) => b.score - a.score).slice(0, TOP_K);
  const rankWeight = (rank: number): number => 2 ** (top.length - 1 - rank);
  const totalWeight = top.reduce((sum, _, rank) => sum + rankWeight(rank), 0);
  let roll = rand() * totalWeight;
  for (let rank = 0; rank < top.length; rank += 1) {
    roll -= rankWeight(rank);
    if (roll <= 0) return top[rank]!.track;
  }
  return top[top.length - 1]!.track;
}

// ---------------------------------------------------------------------------
// The weighted shuffle step (shuffle "Next" that respects taste + cooldowns)
// ---------------------------------------------------------------------------

/** Weight for a queue row in the shuffle draw: exp(score/τ) keeps every
 *  weight positive while a bad score fades the row toward irrelevance. */
const SHUFFLE_TEMPERATURE = 12;

/**
 * The shuffle "Next" index, weighted by the same taste score instead of a
 * uniform roll: recently played or skipped rows fade out, session artists
 * and favorites fade in, and an unknown library keeps its uniform surprise.
 * Returns null when weighting cannot help (single row, or every row is in
 * hard cooldown) — the caller falls back to the plain random step.
 */
export function weightedShuffleIndex(
  queue: readonly CatalogTrack[],
  currentIndex: number,
  ctx: AutoplayContext,
  rand: () => number = Math.random,
  eligibleIndices?: ReadonlySet<number>,
): number | null {
  if (queue.length <= 1) return null;
  const weights: number[] = [];
  for (let i = 0; i < queue.length; i += 1) {
    if (i === currentIndex || (eligibleIndices && !eligibleIndices.has(i))) {
      weights.push(0); // never re-land on the row we're leaving or already visited this cycle
      continue;
    }
    const track = queue[i]!;
    if (isAmbientTrack(track)) {
      weights.push(1); // ambience rows stay reachable, stat-free
      continue;
    }
    const stat = ctx.stats.get(songKey(track));
    if (isTooFresh(stat, ctx.now)) {
      weights.push(0);
      continue;
    }
    weights.push(Math.exp(scoreCandidate(track, ctx) / SHUFFLE_TEMPERATURE));
  }
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!(total > 0)) return null;
  let roll = rand() * total;
  for (let i = 0; i < queue.length; i += 1) {
    roll -= weights[i]!;
    if (roll <= 0) return i;
  }
  // Floating-point tails land on the last reachable row.
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (weights[i]! > 0) return i;
  }
  return null;
}
