import { describe, expect, it } from 'vitest';
import {
  buildAutoplayPool,
  pickAutoplayTrack,
  scoreCandidate,
  sessionArtistWeights,
  weightedShuffleIndex,
  type AutoplayContext,
} from './autoplay';
import { songKey, type SongStat } from './music/taste';
import { isAmbientTrack } from './ambient';
import type { CatalogTrack } from './types';

/** A minimal catalog track — only the fields the engine reads. */
function track(id: string, name: string, artist: string): CatalogTrack {
  return {
    id,
    uri: `itunes:track:${id}`,
    name,
    artists: [{ name: artist, uri: '' }],
    album: { id: '', uri: '', name: '', images: [], artists: [] },
    duration_ms: 200_000,
    preview_url: null,
    explicit: false,
    is_playable: true,
  };
}

const NOW = 1_700_000_000_000; // a fixed decision clock
const HOUR_OF_NOW = new Date(NOW).getHours();

/** A blank stat the tests can overlay fields onto. */
function stat(overrides: Partial<SongStat> = {}): SongStat {
  return {
    title: '',
    artist: '',
    plays: 0,
    finishes: 0,
    skips: 0,
    lastStartedAt: 0,
    lastFinishedAt: 0,
    lastSkippedAt: 0,
    hourBuckets: new Array<number>(24).fill(0),
    ...overrides,
  };
}

/** The context builder — stats keyed by the engine's own songKey. */
function ctx(overrides: {
  stats?: Array<[CatalogTrack, Partial<SongStat>]>;
  session?: Array<{ artists: string[]; completion: number }>;
  favorites?: CatalogTrack[];
  recentArtists?: string[];
  relatedKeys?: ReadonlySet<string>;
}): AutoplayContext {
  const stats = new Map<string, SongStat>();
  for (const [track, fields] of overrides.stats ?? []) {
    stats.set(songKey(track), stat(fields));
  }
  const session = (overrides.session ?? []).map((entry) => ({
    key: '',
    artists: entry.artists,
    completion: entry.completion,
    at: NOW,
  }));
  const favoriteKeys = new Set((overrides.favorites ?? []).map((t) => songKey(t)));
  return {
    now: NOW,
    stats,
    session,
    favoriteKeys,
    ...(overrides.recentArtists ? { recentArtists: overrides.recentArtists } : {}),
    ...(overrides.relatedKeys ? { relatedKeys: overrides.relatedKeys } : {}),
  };
}

/** rand() stub that replays a fixed sequence, repeating the last value. */
function seq(...values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

const WEEKND = track('it:1', 'Blinding Lights', 'The Weeknd');
const STARBOY = track('it:3', 'Starboy', 'The Weeknd');
const DAFT = track('it:2', 'One More Time', 'Daft Punk');
const GORILLAZ = track('it:4', 'Feel Good Inc', 'Gorillaz');
const AMBIENT = { ...track('ambient:fan', 'Ceiling fan', 'Padify'), local_url: 'fan.mp3' };

describe('scoreCandidate — the rule stack', () => {
  it('a finished, hearted, session-artist song outscores a stranger', () => {
    const context = ctx({
      stats: [[WEEKND, { plays: 6, finishes: 4 }]],
      session: [{ artists: ['weeknd'], completion: 1 }],
      favorites: [WEEKND],
    });
    const loved = scoreCandidate(WEEKND, context);
    const stranger = scoreCandidate(GORILLAZ, context);
    expect(loved).toBeGreaterThan(stranger + 20);
  });

  it('a recent skip poisons, a recent start cools down', () => {
    const poisoned = ctx({ stats: [[DAFT, { skips: 2, lastSkippedAt: NOW - 60_000 }]] });
    const cooled = ctx({ stats: [[DAFT, { lastStartedAt: NOW - 60_000 }]] });
    const rested = ctx({ stats: [[DAFT, {}]] });
    expect(scoreCandidate(DAFT, poisoned)).toBeLessThan(scoreCandidate(DAFT, rested));
    expect(scoreCandidate(DAFT, cooled)).toBeLessThan(scoreCandidate(DAFT, rested));
  });

  it('session artist continuity is completion-weighted — skips do not steer', () => {
    const withFinish = ctx({ session: [{ artists: ['daftpunk'], completion: 1 }] });
    const withSkip = ctx({ session: [{ artists: ['daftpunk'], completion: 0.1 }] });
    const neutral = ctx({});
    expect(scoreCandidate(DAFT, withFinish)).toBeGreaterThan(scoreCandidate(DAFT, neutral));
    // A skipped outcome does not enter the vector at all — same score as none.
    expect(scoreCandidate(DAFT, withSkip)).toBe(scoreCandidate(DAFT, neutral));
  });

  it('songs this listener plays around this hour get the hour affinity', () => {
    const eveningRegular = stat({
      plays: 10,
      hourBuckets: (() => {
        const buckets = new Array<number>(24).fill(0);
        buckets[HOUR_OF_NOW] = 9;
        return buckets;
      })(),
    });
    const allHours = stat({ plays: 10 });
    const context = ctx({ stats: [[DAFT, eveningRegular]] });
    const spread = ctx({ stats: [[DAFT, allHours]] });
    expect(scoreCandidate(DAFT, context)).toBeGreaterThan(scoreCandidate(DAFT, spread));
  });
});

describe('sessionArtistWeights', () => {
  it('sums completion per artist, skipping skip-outcomes', () => {
    const weights = sessionArtistWeights([
      { key: 'k1', artists: ['weeknd'], completion: 1, at: 0 },
      { key: 'k2', artists: ['weeknd'], completion: 0.5, at: 0 },
      { key: 'k3', artists: ['daftpunk'], completion: 0.1, at: 0 }, // below the skip line — dropped
    ]);
    expect(weights.get('weeknd')).toBe(1.5);
    expect(weights.has('daftpunk')).toBe(false);
  });
});

describe('buildAutoplayPool — one row per song, favorites-first', () => {
  it('dedupes across sources, first snapshot wins', () => {
    const rich = { ...WEEKND, album: { ...WEEKND.album, name: 'After Hours' } };
    const pool = buildAutoplayPool([rich, WEEKND], new Set());
    expect(pool).toHaveLength(1);
    expect(pool[0]!.album.name).toBe('After Hours');
  });

  it('drops ambience, excluded keys, and unspellable rows', () => {
    const pool = buildAutoplayPool([AMBIENT, WEEKND, DAFT], new Set([songKey(DAFT)]));
    expect(pool).toHaveLength(1);
    expect(pool[0]).toMatchObject({ id: 'it:1' });
    expect(pool.every((t) => !isAmbientTrack(t))).toBe(true);
  });

  it('dedupes remaster/edit variants of the same artist while keeping same title by different artists', () => {
    const dreamsMac = track('it:10', 'Dreams', 'Fleetwood Mac');
    const dreamsRemaster = track('it:11', 'Dreams - 2004 Remaster', 'Fleetwood Mac');
    const dreamsCranberries = track('it:12', 'Dreams', 'The Cranberries');
    const pool = buildAutoplayPool([dreamsMac, dreamsRemaster, dreamsCranberries], new Set());
    expect(pool.map((t) => t.id)).toEqual(['it:10', 'it:12']);
  });
});

describe('pickAutoplayTrack — the end-of-queue pick', () => {
  it('returns null for an empty pool', () => {
    expect(pickAutoplayTrack([], ctx({}), seq(0.5))).toBeNull();
  });

  it('the loved song leads the draw — and the spread stays fresh', () => {
    const context = ctx({
      stats: [[WEEKND, { plays: 5, finishes: 3 }]],
      session: [{ artists: ['weeknd'], completion: 1 }],
    });
    const pool = [WEEKND, DAFT, GORILLAZ];
    // Exploitation draws ~57% of the top weight (4/2/1) plus zero
    // exploration (it is the only heard song): WEEKND should sit around
    // 0.43 of the picks — comfortably the plurality — while the others
    // keep a real share so the session does not calcify into one track.
    let weeknd = 0;
    const tally = new Map<CatalogTrack, number>();
    const draws = 2000;
    for (let i = 0; i < draws; i += 1) {
      const pick = pickAutoplayTrack(pool, context, Math.random)!;
      if (pick === WEEKND) weeknd += 1;
      tally.set(pick, (tally.get(pick) ?? 0) + 1);
    }
    const share = weeknd / draws;
    expect(share).toBeGreaterThan(0.35);
    expect(share).toBeLessThan(0.52);
    expect(weeknd).toBeGreaterThan(tally.get(DAFT) ?? 0);
    expect(weeknd).toBeGreaterThan(tally.get(GORILLAZ) ?? 0);
    expect(tally.size).toBe(3); // the whole pool stays reachable
  });

  it('a just-started song is barred unless the pool starves', () => {
    const context = ctx({ stats: [[WEEKND, { lastStartedAt: NOW - 60_000 }]] });
    // Fresh candidates drop out; the stranger serves.
    expect(pickAutoplayTrack([WEEKND, DAFT], context, seq(0.9))).toBe(DAFT);
    // Starved pool: the too-fresh favorite still beats silence.
    expect(pickAutoplayTrack([WEEKND], context, seq(0.9))).toBe(WEEKND);
  });

  it('a recently skipped song is barred too', () => {
    const context = ctx({ stats: [[DAFT, { lastSkippedAt: NOW - 60_000 }]] });
    expect(pickAutoplayTrack([DAFT, GORILLAZ], context, seq(0.9))).toBe(GORILLAZ);
  });

  it('the exploration budget spends on never-heard tracks', () => {
    const context = ctx({ stats: [[WEEKND, { plays: 4, finishes: 2 }]] });
    const novelty = track('it:5', 'Novelty', 'New Artist');
    const pool = [WEEKND, GORILLAZ, novelty];
    // rand() below the exploration ratio → the unplayed subset: GORILLAZ
    // or Novelty, never the already-loved WEEKND.
    const pick = pickAutoplayTrack(pool, context, seq(0.1));
    expect([GORILLAZ, novelty]).toContain(pick);
    expect(pick).not.toBe(WEEKND);
  });

  it('an empty-stats pool still picks — autoplay works for a brand-new listener', () => {
    const pool = [WEEKND, DAFT, GORILLAZ, STARBOY];
    expect(pool).toContain(pickAutoplayTrack(pool, ctx({}), seq(0.5)));
  });

  it('never repeats one song forever — rank weights spread the picks', () => {
    const context = ctx({ stats: [[WEEKND, { plays: 2, finishes: 1 }]] });
    const pool = [WEEKND, DAFT, GORILLAZ];
    const picks = new Set<CatalogTrack>();
    for (let i = 0; i < 60; i += 1) {
      picks.add(pickAutoplayTrack(pool, context, Math.random)!);
    }
    expect(picks.size).toBeGreaterThan(1);
  });
});

describe('weightedShuffleIndex — the shuffle Next step', () => {
  const context = ctx({
    stats: [
      [WEEKND, { plays: 5, finishes: 3 }],
      [DAFT, { lastStartedAt: NOW - 60_000 }], // just played — hard cooldown
    ],
    session: [{ artists: ['weeknd'], completion: 1 }],
  });
  const queue = [WEEKND, DAFT, GORILLAZ, STARBOY];

  it('never returns the current row', () => {
    for (let i = 0; i < queue.length; i += 1) {
      const pick = weightedShuffleIndex(queue, i, context, Math.random);
      if (pick !== null) expect(pick).not.toBe(i);
    }
  });

  it('favors the loved, session-artist rows over the fresh one', () => {
    // 200 draws: STARBOY (same artist, unplayed) and GORILLAZ split most of
    // the weight; DAFT (hard cooldown) is unreachable.
    let daft = 0;
    let others = 0;
    for (let i = 0; i < 200; i += 1) {
      const pick = weightedShuffleIndex(queue, 0, context, Math.random);
      if (pick === 1) daft += 1;
      else others += 1;
    }
    expect(daft).toBe(0);
    expect(others).toBeGreaterThan(150);
  });

  it('returns null when weighting cannot help', () => {
    expect(weightedShuffleIndex([WEEKND], 0, context, seq(0.5))).toBeNull();
    // Every other row is in hard cooldown — fall back to the plain step.
    const stuck = ctx({
      stats: [
        [DAFT, { lastStartedAt: NOW - 1 }],
        [GORILLAZ, { lastStartedAt: NOW - 1 }],
      ],
    });
    expect(weightedShuffleIndex(queue.slice(0, 3), 0, stuck, seq(0.5))).toBeNull();
  });

  it('an unknown library keeps its uniform surprise — all rows reachable', () => {
    const fresh = ctx({});
    const seen = new Set<number>();
    for (let i = 0; i < 120; i += 1) {
      seen.add(weightedShuffleIndex(queue, 0, fresh, Math.random)!);
    }
    expect(seen.has(1)).toBe(true); // DAFT row is reachable with no stats
    expect(seen.has(2)).toBe(true);
    expect(seen.has(3)).toBe(true);
  });

  it('penalizes immediately preceding artist and spaces out the last 4 artists', () => {
    const spaced = ctx({ recentArtists: ['weeknd', 'daftpunk', 'gorillaz', 'other'] });
    expect(scoreCandidate(STARBOY, spaced)).toBeLessThan(scoreCandidate(DAFT, spaced));
    expect(scoreCandidate(DAFT, spaced)).toBeLessThan(scoreCandidate(GORILLAZ, spaced));
    expect(scoreCandidate(GORILLAZ, spaced)).toBeLessThan(
      scoreCandidate(track('it:9', 'Fresh', 'New Act'), spaced),
    );
  });

  it('boosts radio-related candidates above unrelated strangers', () => {
    const related = ctx({ relatedKeys: new Set([songKey(DAFT)]) });
    expect(scoreCandidate(DAFT, related)).toBeGreaterThan(scoreCandidate(GORILLAZ, related));
  });

  it('respects eligibleIndices shuffle bag when provided', () => {
    const fresh = ctx({});
    const eligible = new Set([2, 3]);
    for (let i = 0; i < 40; i += 1) {
      const pick = weightedShuffleIndex(queue, 0, fresh, Math.random, eligible);
      expect([2, 3]).toContain(pick);
    }
  });
});
