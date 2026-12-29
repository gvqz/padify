/**
 * The listening taste log — the fuel for "what plays next".
 *
 * The autoplay engine can only be as good as what it knows about the
 * listener, so every track outcome is folded into per-song stats right
 * here, on the listener's own device (same storage layer as the library —
 * no account, no server, nothing leaves the browser):
 *
 *   • started   — the track actually began playing (a resolve; there
 *                 has been no preview stand-in since D1)
 *   • finished  — heard through to (≥ 90%) — the strongest "more like
 *                this" vote there is
 *   • skipped   — bailed on within the first quarter — the strongest
 *                "less of this" vote
 *   • partial   — heard somewhere between: neither counter moves
 *
 * The same song can arrive under different ids (an iTunes catalog row
 * and a YouTube upload), so stats key on the normalized artist|title,
 * not the id — hearts, skips and finishes for "the same song" all land
 * in one bucket no matter which face of it played.
 *
 * A small in-memory session log rides along (the last few outcomes with
 * their completion ratios) — the "session taste vector" the autoplay
 * scorer weights artist continuity against. It deliberately does not
 * survive a reload: a new tab open is a new listening session.
 */

import { stateGet, stateSet } from '../../../storage';
import type { CatalogTrack } from '../types';

const TASTE_KEY = 'padify-music-taste';
/** Bounded on purpose — the stats are a few hundred bytes each and a
 *  decade of listening should not bloat localStorage. Oldest-inactive
 *  entries evict first. */
const MAX_STATS = 400;
/** Session outcomes kept for the taste vector — the last handful of
 *  listens is the "what am I in the mood for" signal. */
const MAX_SESSION = 8;

/** One song's lifetime stats, keyed by songKey(artist, title). */
export interface SongStat {
  title: string;
  artist: string;
  /** Times the track actually started playing. */
  plays: number;
  /** Times it was heard through to the end (completion ≥ 0.9). */
  finishes: number;
  /** Times it was abandoned in the first quarter (completion < 0.25). */
  skips: number;
  /** Epoch ms of the most recent start (0 for a stat created by outcome). */
  lastStartedAt: number;
  /** Epoch ms of the most recent finish, 0 when never finished. */
  lastFinishedAt: number;
  /** Epoch ms of the most recent skip, 0 when never skipped. */
  lastSkippedAt: number;
  /** Play starts per wall-clock hour bucket (24 entries, 0 = midnight-local).
   *  Time-of-day affinity without a histogram library: the autoplay score
   *  leans toward songs this listener actually plays around this hour. */
  hourBuckets: number[];
}

/** One session outcome — the completion-ratio half of the taste vector. */
export interface SessionOutcome {
  key: string;
  artists: string[];
  completion: number;
  at: number;
}

/** Lowercased alphanumerics spelling of an artist or title — the same
 *  normalization the server's dedupe uses, so "THE WEEKND" and "The
 *  Weeknd" are one artist and parentheses noise ("(Remastered)") drops. */
export function normalizeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/\[.*?\]/g, ' ')
    .replace(/(^|\s)the\s/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

/** The stat key for a track: normalized `artist|title`. */
export function songKey(track: CatalogTrack): string {
  const artist = track.artists.map((a) => a.name).join(', ');
  return `${normalizeName(artist)}|${normalizeName(track.name)}`;
}

/** The artists a track carries, normalized for session matching. */
export function trackArtistsNormalized(track: CatalogTrack): string[] {
  return track.artists
    .map((artist) => normalizeName(artist.name))
    .filter((name) => name.length > 0);
}

/** Outcomes below this completion ratio are skips; at/above 0.9, finishes. */
export const FINISH_RATIO = 0.9;
export const SKIP_RATIO = 0.25;

// ---- persistence shape ------------------------------------------------------

interface PersistedStat {
  title?: unknown;
  artist?: unknown;
  plays?: unknown;
  finishes?: unknown;
  skips?: unknown;
  lastStartedAt?: unknown;
  lastFinishedAt?: unknown;
  lastSkippedAt?: unknown;
  hourBuckets?: unknown;
}

/** Builds a blank stat for a first-seen song. */
function blankStat(track: CatalogTrack): SongStat {
  return {
    title: track.name.slice(0, 200),
    artist: track.artists
      .map((a) => a.name)
      .join(', ')
      .slice(0, 300),
    plays: 0,
    finishes: 0,
    skips: 0,
    lastStartedAt: 0,
    lastFinishedAt: 0,
    lastSkippedAt: 0,
    hourBuckets: new Array<number>(24).fill(0),
  };
}

/** Reads one persisted stat back defensively — a corrupted or hostile
 *  storage payload must never brick the player, only lose one song's row. */
function sanitizeStat(key: string, raw: PersistedStat): SongStat | null {
  if (
    !key ||
    key.length > 400 ||
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype'
  ) {
    return null;
  }
  const title = typeof raw.title === 'string' ? raw.title.slice(0, 200) : '';
  const artist = typeof raw.artist === 'string' ? raw.artist.slice(0, 300) : '';
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.min(1e6, Math.round(value))
      : 0;
  const ts = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.min(1e15, Math.round(value))
      : 0;
  const rawBuckets = raw.hourBuckets;
  const buckets = Array.isArray(rawBuckets)
    ? new Array<number>(24).fill(0).map((_, i) => num(rawBuckets[i] ?? 0))
    : new Array<number>(24).fill(0);
  return {
    title,
    artist,
    plays: num(raw.plays),
    finishes: num(raw.finishes),
    skips: num(raw.skips),
    lastStartedAt: ts(raw.lastStartedAt),
    lastFinishedAt: ts(raw.lastFinishedAt),
    lastSkippedAt: ts(raw.lastSkippedAt),
    hourBuckets: buckets,
  };
}

// ---- the log ----------------------------------------------------------------

/** Storage accessors are injectable so unit tests run without storage. */
export type StateReader = (key: string) => string | null;
export type StateWriter = (key: string, value: string) => void;

export class TasteLog {
  /** Song stats by songKey. */
  readonly stats = new Map<string, SongStat>();
  /** The in-memory session outcomes (most recent last). */
  readonly session: SessionOutcome[] = [];

  private onChange: (() => void) | null = null;
  private readonly read: StateReader;
  private readonly write: StateWriter;

  constructor(read: StateReader = stateGet, write: StateWriter = stateSet) {
    this.read = read;
    this.write = write;
    this.load();
  }

  /** Subscribes to local taste mutations (never fired on applySyncState). */
  setOnChange(listener: (() => void) | null): void {
    this.onChange = listener;
  }

  /** Exports lifetime song stats for cloud sync (session stays per-boot). */
  exportSyncState(): Record<string, SongStat> {
    const out: Record<string, SongStat> = {};
    for (const [key, stat] of this.stats) {
      out[key] = { ...stat, hourBuckets: [...stat.hourBuckets] };
    }
    return out;
  }

  /** Applies merged cloud stats locally without touching the ephemeral session vector. */
  applySyncState(incoming: Record<string, SongStat>): void {
    this.stats.clear();
    for (const [key, raw] of Object.entries(incoming)) {
      const clean = sanitizeStat(key, raw);
      if (clean && (clean.plays > 0 || clean.finishes > 0 || clean.skips > 0)) {
        this.stats.set(key, clean);
      }
    }
    this.evictToCap();
    this.persist(false);
  }

  private load(): void {
    try {
      const raw = this.read(TASTE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, PersistedStat>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object') continue;
        const stat = sanitizeStat(key, value);
        if (stat && (stat.plays > 0 || stat.finishes > 0 || stat.skips > 0)) {
          this.stats.set(key, stat);
        }
      }
      this.evictToCap();
    } catch {
      /* corrupted JSON — start clean */
    }
  }

  private persist(notify = true): void {
    try {
      const payload: Record<string, SongStat> = {};
      for (const [key, stat] of this.stats) payload[key] = stat;
      this.write(TASTE_KEY, JSON.stringify(payload));
    } catch {
      /* storage unavailable — taste lives for this page only */
    }
    if (notify) this.onChange?.();
  }

  /** Evicts the least recently started stats until the cap holds. Hearted
   *  behavior lives in the library; here, only recency defends the cap. */
  private evictToCap(): void {
    while (this.stats.size > MAX_STATS) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, stat] of this.stats) {
        const activity = Math.max(stat.lastStartedAt, stat.lastFinishedAt, stat.lastSkippedAt);
        if (activity < oldestAt) {
          oldestAt = activity;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.stats.delete(oldestKey);
    }
  }

  /** The stat for a track, when one exists. */
  statForTrack(track: CatalogTrack): SongStat | undefined {
    return this.stats.get(songKey(track));
  }

  /** Records a start (the track actually began playing). */
  noteStarted(track: CatalogTrack, at = Date.now()): void {
    if (!track || typeof track.id !== 'string' || !track.id) return;
    const key = songKey(track);
    let stat = this.stats.get(key);
    if (!stat) {
      stat = blankStat(track);
      this.stats.set(key, stat);
    }
    stat.plays += 1;
    stat.lastStartedAt = Number.isFinite(at) ? at : Date.now();
    const hour = new Date(stat.lastStartedAt).getHours();
    if (hour >= 0 && hour < 24) {
      stat.hourBuckets[hour] = (stat.hourBuckets[hour] ?? 0) + 1;
    }
    this.evictToCap();
    this.persist();
  }

  /**
   * Records how the listen ended: finished (≥ 0.9), skipped (< 0.25), or
   * partial (between — neither counter moves). The session vector gets
   * every outcome at/above the skip line: a half-heard song still says
   * something about the mood; a bailed-on one says it loudly, negatively.
   */
  noteOutcome(track: CatalogTrack, completion: number, at = Date.now()): void {
    if (!track || typeof track.id !== 'string' || !track.id) return;
    const key = songKey(track);
    const stat = this.stats.get(key);
    const ratio = Number.isFinite(completion) ? Math.min(1, Math.max(0, completion)) : 0;
    if (stat) {
      if (ratio >= FINISH_RATIO) {
        stat.finishes += 1;
        stat.lastFinishedAt = at;
      } else if (ratio < SKIP_RATIO) {
        stat.skips += 1;
        stat.lastSkippedAt = at;
      }
      this.persist();
    }
    if (ratio >= SKIP_RATIO) {
      this.session.push({
        key,
        artists: trackArtistsNormalized(track),
        completion: ratio,
        at,
      });
      if (this.session.length > MAX_SESSION)
        this.session.splice(0, this.session.length - MAX_SESSION);
    }
  }
}
