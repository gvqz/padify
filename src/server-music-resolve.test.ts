// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  benchedProviderCount,
  describeYtDlpFailure,
  handleMusicCapabilities,
  handleMusicResolve,
  handleMusicStream,
  musicHealthSnapshot,
  noteProviderAnsweredForTests,
  noteProviderFailureForTests,
  parseGoogleVideoIpFamily,
  peekResolvedStream,
  resetMusicResolverForTests,
  resolveTrackStream,
  setHttpFallbackRunnerForTests,
  setMusicOfflineForTests,
  setResolveConfiguredForTests,
  setStreamProbeRunnerForTests,
  setYtDlpRunnerForTests,
  setYtSearchRunnerForTests,
  uaForClient,
  verifyStreamToken,
  YT_BOT_WALL_MESSAGE,
} from '../server/music';
import type { Db, SqlValue } from '../server/db';

// node:sqlite through createRequire: Vite's import analysis (vitest rides
// it) does not carry node:sqlite in its builtin list, and a plain import
// would be resolved as a bare module. The require path sidesteps that;
// the local interface below is the slice of DatabaseSync this suite uses.
interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...args: SqlValue[]): Record<string, unknown>[];
    run(...args: SqlValue[]): void;
  };
  close(): void;
}

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

// The yt-dlp resolver in server/music.ts, end to end. Two seams now, one
// per yt-dlp process the resolver spawns: the flat-search seam
// (setYtSearchRunnerForTests) feeds the ranking pass, and the extraction
// seam (setYtDlpRunnerForTests) answers the single watch-URL pass that
// follows it. The fakes pin the whole pipeline — entry ranking
// (duration match, Topic preference, clip/junk penalties), extraction
// selection and fallback, SQLite + memory caching, fresh-bypass and
// in-flight dedupe — under Node, where Bun.spawn does not exist.
// Track ids from the YouTube search fallback (11 chars) resolve directly by
// their watch URL instead — covered by the direct-id test below.

let dbFile: string;
let db: DatabaseSyncLike;

/** The server's local-SQLite adapter shape, over node:sqlite. */
function sqliteDb(): Db {
  return {
    kind: 'node:sqlite (test)',
    async all(sql: string, args: SqlValue[] = []) {
      return db.prepare(sql).all(...(args ?? [])) as Record<string, unknown>[];
    },
    async run(sql: string, args: SqlValue[] = []) {
      db.prepare(sql).run(...(args ?? []));
    },
    async runMany() {
      /* unused by the resolver */
    },
    close() {
      db.close();
    },
  };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'padify-music-'));
  dbFile = join(dir, 'test.db');
  db = new DatabaseSync(dbFile);
  db.exec(`create table if not exists music_resolutions (
    key text primary key, video_id text not null, url text not null,
    duration_sec integer, resolved_at integer not null default 0, expires_at integer not null)`);
  db.exec(`create table if not exists track_sources (
    key text primary key, video_id text not null, source text not null,
    url text, proxy_mode text, mime text, duration_sec integer,
    chosen_at integer not null)`);
  resetMusicResolverForTests();
});

afterEach(() => {
  setStreamProbeRunnerForTests(null);
  setYtDlpRunnerForTests(null);
  setYtSearchRunnerForTests(null);
  resetMusicResolverForTests();
  db.close();
  rmSync(join(dbFile, '..'), { recursive: true, force: true });
});

interface ResolveInput {
  key: string;
  title: string;
  artist: string;
  durationMs: number | null;
  fresh: boolean;
  exclude?: string[];
}

const input = (overrides: Partial<ResolveInput> = {}): ResolveInput => ({
  key: '0VjIjW4GlUSh6m7YnU3fY3',
  title: 'Blinding Lights',
  artist: 'The Weeknd',
  durationMs: 200_040,
  fresh: false,
  ...overrides,
});

// ---- the fake flat-search entries (the ranking input) ----------------------
//
// The catalog duration is 200.04 s. `topicFull` is the intended winner: an
// official "- Topic" upload at the matching length. `clip` is a
// preview-length stand-in (31 s), `junkLoop` a same-length junk title,
// `noDuration` an entry with no alignable length, `liveStream` a live row.

const TOPIC_ID = 'abc123abc12';
const CLIP_ID = 'clip30secon';
const JUNK_ID = 'junkloopjnk';
const FRESH_ID = 'zzz999zzz99';

const TOPIC_ENTRY = {
  id: TOPIC_ID,
  title: 'The Weeknd - Blinding Lights (Audio)',
  duration: 200,
  channel: 'The Weeknd - Topic',
  view_count: 5_000,
};
const CLIP_ENTRY = {
  id: CLIP_ID,
  title: 'Blinding Lights (preview)',
  duration: 31,
  channel: 'Vevo Clips',
  view_count: 100,
};
const JUNK_ENTRY = {
  id: JUNK_ID,
  title: 'Blinding Lights 1 hour loop',
  duration: 200,
  channel: 'Loop Central',
  view_count: 90_000,
};
const NO_DURATION_ENTRY = {
  id: 'nodurnodurno',
  title: 'Blinding Lights',
  duration: null,
  channel: 'Mystery Uploader',
};
const LIVE_ENTRY = {
  id: 'livestream01',
  title: 'Blinding Lights live radio',
  live_status: 'is_live',
  channel: 'Radio Live',
};
const DEFAULT_ENTRIES = [TOPIC_ENTRY, CLIP_ENTRY, JUNK_ENTRY, NO_DURATION_ENTRY, LIVE_ENTRY];

const FRESH_WINNER_ENTRY = {
  id: FRESH_ID,
  title: 'The Weeknd - Blinding Lights (Official Audio)',
  duration: 199,
  channel: 'The Weeknd - Topic',
  view_count: 12_000,
};

const watchUrl = (id: string): string => `https://www.youtube.com/watch?v=${id}`;

/**
 * The fake resolver: the flat-search seam answers with the entry sets, the
 * extraction seam answers the watch URL of whichever entry won the ranking.
 * `freshWinnerOnCall`: the flat-search call number that serves only the
 * NEW winner (the fresh re-resolve) instead of the usual entry set.
 */
function installFakeResolver(options: { freshWinnerOnCall?: number; dead?: string[] } = {}): {
  searches: () => number;
  extractions: () => number;
  seenQueries: () => string[];
} {
  const freshWinnerOnCall = options.freshWinnerOnCall ?? Number.POSITIVE_INFINITY;
  // Videos whose extraction fails — "dead" uploads.
  const dead = options.dead ?? [];
  let searches = 0;
  let extractions = 0;
  const queries: string[] = [];
  setYtSearchRunnerForTests((q: string, limit: number) => {
    searches += 1;
    if (!/audio/.test(q) || q.length > 200 || limit !== 12) {
      return Promise.reject(new Error(`not a search call: ${q}`));
    }
    if (searches === freshWinnerOnCall) {
      return Promise.resolve([FRESH_WINNER_ENTRY]);
    }
    return Promise.resolve(DEFAULT_ENTRIES);
  });
  setYtDlpRunnerForTests((query: string) => {
    extractions += 1;
    queries.push(query);
    for (const id of [TOPIC_ID, CLIP_ID, JUNK_ID, FRESH_ID]) {
      if (query === watchUrl(id)) {
        if (dead.includes(id)) {
          return Promise.reject(new Error('ERROR: Video unavailable'));
        }
        return Promise.resolve([
          { videoId: id, durationSec: 200, url: `https://stream.example/${id}` },
        ]);
      }
    }
    return Promise.reject(new Error(`unexpected extraction target: ${query}`));
  });
  return { searches: () => searches, extractions: () => extractions, seenQueries: () => queries };
}

describe('resolveTrackStream — the two-phase resolver', () => {
  it('ranks the flat search and extracts the duration-matched Topic upload', async () => {
    const fake = installFakeResolver();

    const first = await resolveTrackStream(sqliteDb(), input());

    expect(first.videoId).toBe(TOPIC_ID);
    expect(first.url).toBe(`https://stream.example/${TOPIC_ID}`);
    expect(first.durationSec).toBe(200);
    expect(first.cached).toBe(false);
    expect(fake.searches()).toBe(1);
    expect(fake.extractions()).toBe(1);
    expect(fake.seenQueries()).toEqual([watchUrl(TOPIC_ID)]);
  });

  it('a preview-length clip never wins while a full-length candidate exists', async () => {
    // The clip is the FIRST search result (YouTube relevance order) — the
    // ranking must still refuse it for a 200 s song.
    const fake = installFakeResolver();
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([CLIP_ENTRY, TOPIC_ENTRY]));

    const result = await resolveTrackStream(sqliteDb(), input());

    expect(result.videoId).toBe(TOPIC_ID);
    expect(fake.seenQueries()).toEqual([watchUrl(TOPIC_ID)]);
  });

  it('a junk title ranks below a clean one even at a slightly worse duration', async () => {
    // The 1-hour-loop upload matches the duration exactly; the clean Topic
    // upload is 10 s off. Junk (+90) must outweigh the 10 s of drift.
    const fake = installFakeResolver();
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([JUNK_ENTRY, TOPIC_ENTRY]));

    const result = await resolveTrackStream(sqliteDb(), input());

    expect(result.videoId).toBe(TOPIC_ID);
    expect(fake.seenQueries()).toEqual([watchUrl(TOPIC_ID)]);
  });

  it('without a catalog duration, the Topic upload still outranks the first result', async () => {
    // Chart rows without enrichment resolve with no expected duration —
    // the old flow just took the first candidate; the ranking keeps
    // preferring official uploads and penalizing junk.
    const fake = installFakeResolver();
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([JUNK_ENTRY, TOPIC_ENTRY]));

    const result = await resolveTrackStream(sqliteDb(), input({ durationMs: null }));

    expect(result.videoId).toBe(TOPIC_ID);
    expect(fake.seenQueries()).toEqual([watchUrl(TOPIC_ID)]);
  });

  it('the second-ranked entry gets the extraction when the first is individually broken', async () => {
    installFakeResolver(); // the flat-search seam
    const seen: string[] = [];
    setYtDlpRunnerForTests((query: string) => {
      seen.push(query);
      if (query === watchUrl(TOPIC_ID)) {
        // Individually broken (region-locked): the ladder exhausts the
        // address families before the entry loop moves on.
        return Promise.reject(new Error('yt-dlp exited with code 1: unavailable in your country'));
      }
      return Promise.resolve([
        { videoId: JUNK_ID, durationSec: 200, url: `https://stream.example/${JUNK_ID}` },
      ]);
    });

    const result = await resolveTrackStream(sqliteDb(), input());

    // The junk entry is the second-ranked one (exact duration match,
    // penalized only by its title); the clip ranks below it.
    expect(result.videoId).toBe(JUNK_ID);
    expect(seen).toEqual([
      watchUrl(TOPIC_ID),
      watchUrl(TOPIC_ID),
      watchUrl(TOPIC_ID),
      watchUrl(JUNK_ID),
    ]);
  });

  it('serves a repeat resolve from cache without another run', async () => {
    const fake = installFakeResolver();
    const db = sqliteDb();

    const first = await resolveTrackStream(db, input());
    const second = await resolveTrackStream(db, input());

    expect(second.cached).toBe(true);
    expect(second.url).toBe(first.url);
    expect(fake.searches()).toBe(1);
    expect(fake.extractions()).toBe(1);
  });

  it('dedupes concurrent resolves of one track into a single run', async () => {
    const fake = installFakeResolver();
    const db = sqliteDb();

    const [a, b] = await Promise.all([
      resolveTrackStream(db, input({ key: 'concurrentTrackId' })),
      resolveTrackStream(db, input({ key: 'concurrentTrackId' })),
    ]);

    expect(a.url).toBe(b.url);
    expect(fake.searches()).toBe(1);
    expect(fake.extractions()).toBe(1);
  });

  it('the cache key binds the query, not just the id — a poisoned pre-resolve cannot serve the real query', async () => {
    // Same catalog id, WRONG title/artist: before the round-2 fix the
    // id-only cache key let any anonymous caller pre-resolve a known id
    // with junk metadata and poison every legitimate client's answer.
    const fake = installFakeResolver();
    const db = sqliteDb();

    const poisoned = await resolveTrackStream(
      db,
      input({ title: 'Not This Song', artist: 'Nobody' }),
    );
    expect(poisoned.cached).toBe(false);

    // The REAL query with the same id must not inherit the poisoned row.
    const legit = await resolveTrackStream(db, input());
    expect(legit.cached).toBe(false);
    expect(fake.searches()).toBe(2);
    expect(fake.extractions()).toBe(2);

    // … and only now does the real query's answer start serving repeats.
    const repeat = await resolveTrackStream(db, input());
    expect(repeat.cached).toBe(true);
    expect(fake.searches()).toBe(2);
    expect(fake.extractions()).toBe(2);
  });

  it('a duration change also splits the cache — the key carries the whole query', async () => {
    const fake = installFakeResolver();
    const db = sqliteDb();

    await resolveTrackStream(db, input());
    const otherEdit = await resolveTrackStream(db, input({ durationMs: 180_000 }));
    expect(otherEdit.cached).toBe(false);
    expect(fake.searches()).toBe(2);
    expect(fake.extractions()).toBe(2);
  });

  it('fresh=true refreshes the REMEMBERED recording — same upload, new URL (D3)', async () => {
    const fake = installFakeResolver({ freshWinnerOnCall: 2 });
    const db = sqliteDb();

    await resolveTrackStream(db, input());
    const fresh = await resolveTrackStream(db, input({ fresh: true }));

    // The search NEVER runs again — the remembered video re-enters by id.
    expect(fake.searches()).toBe(1);
    expect(fake.extractions()).toBe(2);
    expect(fake.seenQueries()).toEqual([watchUrl(TOPIC_ID), watchUrl(TOPIC_ID)]);
    expect(fresh.videoId).toBe(TOPIC_ID); // the same recording, not a re-roll
    expect(fresh.url).toBe(`https://stream.example/${TOPIC_ID}`);
    expect(fresh.cached).toBe(false);
  });

  it('a client-excluded remembered recording falls to the ladder and re-earns one (D3)', async () => {
    const fake = installFakeResolver({ freshWinnerOnCall: 2 });
    const db = sqliteDb();

    await resolveTrackStream(db, input());
    const rePicked = await resolveTrackStream(db, input({ fresh: true, exclude: [TOPIC_ID] }));

    // The client said that upload was broken — the search runs, a new
    // winner is chosen, and the memory now points at it.
    expect(fake.searches()).toBe(2);
    expect(rePicked.videoId).toBe(FRESH_ID);
    const again = await resolveTrackStream(db, input({ fresh: true }));
    expect(again.videoId).toBe(FRESH_ID); // the new memory serves the next refresh
  });

  it('a YouTube-id key never remembers a ladder answer — the poisoning shape writes nothing (D3)', async () => {
    installFakeResolver();
    const db = sqliteDb();

    // `exclude=<the key's own id>` used to send the ladder to the CALLER's
    // title and write the winner under the victim key: an anonymous request
    // re-pointed the shared row at any upload.
    const steered = await resolveTrackStream(
      db,
      input({
        key: TOPIC_ID,
        title: 'attacker pick',
        artist: 'x',
        fresh: true,
        exclude: [TOPIC_ID],
      }),
    );

    // The caller gets its stand-in (a client excluding the video still
    // fails over) — but the row stays empty, and the next plain resolve
    // answers with the key's own video.
    expect(steered.videoId).not.toBe(TOPIC_ID);
    expect(await peekResolvedStream(db, input({ key: TOPIC_ID }))).toBeNull();
    const plain = await resolveTrackStream(db, input({ key: TOPIC_ID }));
    expect(plain.videoId).toBe(TOPIC_ID);
    expect(plain.url).toBe(`https://stream.example/${TOPIC_ID}`);
  });

  it('a YouTube-id key whose video died serves the ladder stand-in but never remembers it', async () => {
    installFakeResolver({ dead: [TOPIC_ID] });
    const db = sqliteDb();

    const standIn = await resolveTrackStream(db, input({ key: TOPIC_ID }));

    // A dead video no longer ends the request: the ladder's stand-in
    // serves this caller alone and the key's row stays empty.
    expect(standIn.videoId).not.toBe(TOPIC_ID);
    expect(await peekResolvedStream(db, input({ key: TOPIC_ID }))).toBeNull();
    const again = await resolveTrackStream(db, input({ key: TOPIC_ID }));
    expect(again.cached).toBe(false);
  });

  it('a URL that expired naturally (3h) refreshes off the remembered source — no search (D3)', async () => {
    const first = installFakeResolver();
    const sqlite = sqliteDb();

    await resolveTrackStream(sqlite, input());
    expect(first.searches()).toBe(1);
    // The 3h URL dies; the next play re-enters the remembered recording.
    // (The reset clears the memory cache AND the seams — re-install them so
    // the second pass counts against fresh counters.)
    resetMusicResolverForTests();
    const second = installFakeResolver();
    db.exec(`update music_resolutions set expires_at = 1
             where key = (select key from music_resolutions limit 1)`);

    const repeat = await resolveTrackStream(sqlite, input());

    expect(second.searches()).toBe(0); // the search never ran again
    expect(second.extractions()).toBe(1); // one refresh extraction, by id
    expect(second.seenQueries()).toEqual([watchUrl(TOPIC_ID)]);
    expect(repeat.videoId).toBe(TOPIC_ID);
    expect(repeat.cached).toBe(false);
    // The 3h URL row is rewritten for the next repeat.
    expect(await peekResolvedStream(sqlite, input())).not.toBeNull();
  });

  it('a remembered recording that died is dropped — the full ladder re-earns one (D3)', async () => {
    const fake = installFakeResolver({ freshWinnerOnCall: 2 });
    const db = sqliteDb();

    await resolveTrackStream(db, input()); // remembers TOPIC_ID
    // The remembered video goes private: extraction by id now fails…
    setYtDlpRunnerForTests((query: string) => {
      if (query === watchUrl(TOPIC_ID)) return Promise.reject(new Error('Video unavailable'));
      return Promise.resolve([
        { videoId: FRESH_ID, durationSec: 200, url: `https://stream.example/${FRESH_ID}` },
      ]);
    });

    const afterDeath = await resolveTrackStream(db, input({ fresh: true }));

    expect(afterDeath.videoId).toBe(FRESH_ID); // the ladder re-earned one
    expect(fake.searches()).toBe(2);
  });

  it('a remembered HTTP source re-probes its stored URL — no yt-dlp at all (D7\u2019s 0ms case)', async () => {
    const db = sqliteDb();
    // First resolve: YouTube is bot-walled, the audius fallback wins.
    setYtSearchRunnerForTests(() =>
      Promise.resolve([{ id: 'botFailId12', title: 'Song', duration: 200 }]),
    );
    setYtDlpRunnerForTests(() => Promise.reject(new Error(YT_BOT_WALL_MESSAGE)));
    setHttpFallbackRunnerForTests(() =>
      Promise.resolve([
        {
          videoId: 'au_12345',
          durationSec: 200,
          url: 'https://api.audius.co/v1/tracks/12345/stream',
          source: 'audius',
        },
      ]),
    );
    const first = await resolveTrackStream(db, input({ key: 'it:audius' }));
    expect(first.videoId).toBe('au_12345');

    // The refresh: the stored audius URL is probed and still streams —
    // the yt-dlp runner is gone entirely, and no search ever runs.
    let probes = 0;
    setYtSearchRunnerForTests(() => Promise.reject(new Error('search must not run')));
    setYtDlpRunnerForTests(() => Promise.reject(new Error('yt-dlp must not run')));
    setStreamProbeRunnerForTests(async (cand) => {
      probes += 1;
      return cand.videoId === 'au_12345';
    });
    const repeat = await resolveTrackStream(db, input({ key: 'it:audius', fresh: true }));

    expect(repeat.videoId).toBe('au_12345');
    expect(repeat.cached).toBe(false);
    expect(probes).toBe(1);
  });

  it('resolves an 11-character YouTube id directly by its watch URL', async () => {
    let seenQuery = '';
    setYtDlpRunnerForTests((query) => {
      seenQuery = query;
      return Promise.resolve([
        { videoId: 'dwDns8x3Jb4', durationSec: 430, url: 'https://stream.example/direct' },
      ]);
    });

    const result = await resolveTrackStream(
      sqliteDb(),
      input({
        key: 'dwDns8x3Jb4',
        title: 'Around the World',
        artist: 'Daft Punk',
        durationMs: 430_000,
      }),
    );

    expect(seenQuery).toBe('https://www.youtube.com/watch?v=dwDns8x3Jb4');
    expect(result.videoId).toBe('dwDns8x3Jb4');
    expect(result.url).toBe('https://stream.example/direct');
    expect(result.cached).toBe(false);
  });

  it('the protocol ladder retries the other address family before giving up', async () => {
    // The OS-preferred family gets bot-blocked; the forced-IPv4 retry
    // answers. The seam stands in for every attempt, succeeding on #2.
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([TOPIC_ENTRY]));
    let calls = 0;
    setYtDlpRunnerForTests((_query: string) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('Sign in to confirm you are not a bot'));
      return Promise.resolve([
        { videoId: TOPIC_ID, durationSec: 200, url: 'https://stream.example/v4-retry' },
      ]);
    });

    const result = await resolveTrackStream(sqliteDb(), input({ key: 'ladderTrackId' }));

    expect(result.url).toBe('https://stream.example/v4-retry');
    expect(calls).toBe(2);
  });

  it('a bot-walled host fails fast with the honest message — no second entry burned', async () => {
    let calls = 0;
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([TOPIC_ENTRY, CLIP_ENTRY]));
    setYtDlpRunnerForTests((_query: string) => {
      calls += 1;
      return Promise.reject(new Error(YT_BOT_WALL_MESSAGE));
    });

    await expect(resolveTrackStream(sqliteDb(), input({ key: 'botWallTrackId' }))).rejects.toThrow(
      YT_BOT_WALL_MESSAGE,
    );
    // The ladder exhausted the address families on the FIRST entry
    // (default, -4, -6) and the entry loop stopped there: the bot wall
    // repeats on every video, so the second ranked entry was not asked.
    expect(calls).toBe(3);
  });

  it('live, id-less and duration-less entries cannot be ranked — an honest no-match', async () => {
    setYtSearchRunnerForTests((_q: string) =>
      Promise.resolve([LIVE_ENTRY, { title: 'no id' }, { id: 'too-short' }]),
    );
    let extractions = 0;
    setYtDlpRunnerForTests((_query: string) => {
      extractions += 1;
      return Promise.resolve([]);
    });

    await expect(resolveTrackStream(sqliteDb(), input({ key: 'noMatchTrackId' }))).rejects.toThrow(
      'No playable audio found.',
    );
    expect(extractions).toBe(0);
  });
});

describe('describeYtDlpFailure — the honest stderr mapping', () => {
  it("maps YouTube's bot-wall signature to the diagnosis message", () => {
    const stderr =
      'ERROR: [youtube] K0HSD_i2DvA: Sign in to confirm you\u2019re not a bot. This helps protect our community from misuse. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ';
    expect(describeYtDlpFailure(1, stderr).message).toBe(YT_BOT_WALL_MESSAGE);
  });

  it('maps the straight-ASCII spelling of the bot wall too', () => {
    const stderr = "ERROR: [youtube] K0HSD_i2DvA: Sign in to confirm you're not a bot.";
    expect(describeYtDlpFailure(1, stderr).message).toBe(YT_BOT_WALL_MESSAGE);
  });

  it('keeps the exit code and stderr tail for ordinary failures', () => {
    const error = describeYtDlpFailure(2, 'line one\nERROR: requested format not available');
    expect(error.message).toBe('yt-dlp exited with code 2: ERROR: requested format not available');
  });

  it('a silent failure keeps the bare exit code', () => {
    expect(describeYtDlpFailure(1, '').message).toBe('yt-dlp exited with code 1.');
  });
});

describe('peekResolvedStream — the rate-limit-free cache probe', () => {
  it('answers null when nothing is cached and runs no work', async () => {
    const fake = installFakeResolver();

    const peeked = await peekResolvedStream(sqliteDb(), input());

    expect(peeked).toBeNull();
    expect(fake.searches()).toBe(0);
    expect(fake.extractions()).toBe(0);
  });

  it('answers the cached row after a resolve, without re-running the work', async () => {
    const fake = installFakeResolver();
    const db = sqliteDb();
    const resolved = await resolveTrackStream(db, input());

    const peeked = await peekResolvedStream(db, input());

    expect(peeked?.cached).toBe(true);
    expect(peeked?.url).toBe(resolved.url);
    expect(fake.searches()).toBe(1);
    expect(fake.extractions()).toBe(1);
  });

  it('peeks the SAME query key as the resolver — a different query misses', async () => {
    installFakeResolver();
    const db = sqliteDb();
    await resolveTrackStream(db, input());

    const other = await peekResolvedStream(db, input({ title: 'Not This Song' }));

    expect(other).toBeNull();
  });
});

describe('handleMusicResolve — the client-facing bot-wall copy', () => {
  it('answers a calm retry-later line, with no ops vocabulary', async () => {
    setResolveConfiguredForTests(true);
    setYtSearchRunnerForTests((_q: string) => Promise.resolve([TOPIC_ENTRY]));
    setYtDlpRunnerForTests((_query: string) => Promise.reject(new Error(YT_BOT_WALL_MESSAGE)));

    const request = new Request(
      'http://api.test/api/music/resolve?trackId=it%3A696886431' +
        '&title=Blinding%20Lights&artist=The%20Weeknd&durationMs=200040',
    );
    const response = await handleMusicResolve(sqliteDb(), request);

    // 404 (the existing failure shape) with user-shaped copy: the owner's
    // diagnosis ("bot wall", "IP", remediation) belongs to the boot log,
    // never to a toast a listener reads.
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe(YT_BOT_WALL_MESSAGE);
    expect(body.error).toMatch(/try again/i);
    for (const ops of ['IP', 'YouTube', 'bot', 'server', 'yt-dlp']) {
      expect(body.error).not.toContain(ops);
    }
  });

  it('a bot-walled YouTube-id track gets the same calm copy', async () => {
    setResolveConfiguredForTests(true);
    // The runner seam rejects with the already-mapped message (the raw
    // stderr mapping is describeYtDlpFailure's job, pinned above).
    let ladderCalls = 0;
    setYtDlpRunnerForTests((_query: string) => {
      ladderCalls += 1;
      return Promise.reject(new Error(YT_BOT_WALL_MESSAGE));
    });

    // An 11-char YouTube id — the direct watch-URL resolve path (no flat
    // search); the protocol ladder still exhausts all three attempts.
    const request = new Request(
      'http://api.test/api/music/resolve?trackId=abc123abc12' +
        '&title=Blinding%20Lights&artist=The%20Weeknd',
    );
    const response = await handleMusicResolve(sqliteDb(), request);

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe(YT_BOT_WALL_MESSAGE);
    expect(ladderCalls).toBe(3);
  });
});

describe('exclude, HTTP fallback & signed stream proxy', () => {
  it('skips excluded videoIds cleanly and selects the next ranked candidate', async () => {
    setYtSearchRunnerForTests(() =>
      Promise.resolve([
        { id: 'badCand1234', title: 'Track', channel: 'Artist - Topic', duration: 200 },
        { id: 'goodCand567', title: 'Track', channel: 'Artist - Topic', duration: 201 },
      ]),
    );
    setYtDlpRunnerForTests((query) => {
      const id = new URL(query).searchParams.get('v')!;
      return Promise.resolve([
        { videoId: id, durationSec: 201, url: `https://stream.example/${id}` },
      ]);
    });

    const db = sqliteDb();
    const first = await resolveTrackStream(db, {
      key: 'it:exTest',
      title: 'Track',
      artist: 'Artist',
      durationMs: 200_000,
      fresh: false,
    });
    expect(first.videoId).toBe('badCand1234');
    expect(first.proxyUrl).toMatch(/^\/api\/music\/stream\?s=/);

    const retry = await resolveTrackStream(db, {
      key: 'it:exTest',
      title: 'Track',
      artist: 'Artist',
      durationMs: 200_000,
      fresh: false,
      exclude: ['badCand1234'],
    });
    expect(retry.videoId).toBe('goodCand567');
    expect(retry.cached).toBe(false);
  });

  it('uses HTTP audio fallback to avoid 30s previews when yt-dlp fails', async () => {
    setYtSearchRunnerForTests(() =>
      Promise.resolve([{ id: 'botFailId12', title: 'Song', duration: 200 }]),
    );
    setYtDlpRunnerForTests(() => Promise.reject(new Error(YT_BOT_WALL_MESSAGE)));
    setHttpFallbackRunnerForTests(() =>
      Promise.resolve([
        {
          videoId: 'sc_9988',
          durationSec: 200,
          url: 'https://api-v2.soundcloud.com/media/tr',
          proxyMode: 'sc-hls',
        },
      ]),
    );

    const resolved = await resolveTrackStream(sqliteDb(), {
      key: 'it:fbTest',
      title: 'Song',
      artist: 'Artist',
      durationMs: 200_000,
      fresh: false,
    });
    expect(resolved.videoId).toBe('sc_9988');
    expect(resolved.url).toMatch(/^\/api\/music\/stream\?s=/);
    const token = new URL(`http://padify.local${resolved.url}`).searchParams.get('s')!;
    const payload = verifyStreamToken(token);
    expect(payload?.k).toBe('sc-hls');
    expect(payload?.u).toBe('https://api-v2.soundcloud.com/media/tr');
  });

  it('rejects tampered or missing stream tokens with 403', async () => {
    const missing = await handleMusicStream(new Request('http://padify.local/api/music/stream'));
    expect(missing.status).toBe(403);

    const tampered = await handleMusicStream(
      new Request('http://padify.local/api/music/stream?s=abc.def'),
    );
    expect(tampered.status).toBe(403);
  });

  it('fresh=true evicts stale cache even when exclude is omitted and re-resolve fails', async () => {
    const fake = installFakeResolver();
    const database = sqliteDb();
    await resolveTrackStream(database, input());
    expect(await peekResolvedStream(database, input())).not.toBeNull();

    setYtDlpRunnerForTests(() => Promise.reject(new Error('unavailable')));
    await expect(resolveTrackStream(database, input({ fresh: true }))).rejects.toThrow();
    expect(await peekResolvedStream(database, input())).toBeNull();
    expect(fake.searches()).toBe(2);
  });

  it('skips candidates that fail pre-flight probing and caches the working backup', async () => {
    setYtSearchRunnerForTests(() =>
      Promise.resolve([
        { id: 'deadCand123', title: 'Track', channel: 'Artist - Topic', duration: 200 },
        { id: 'liveCand456', title: 'Track', channel: 'Artist - Topic', duration: 201 },
      ]),
    );
    setYtDlpRunnerForTests((query) => {
      const id = new URL(query).searchParams.get('v')!;
      return Promise.resolve([
        { videoId: id, durationSec: 200, url: `https://stream.example/${id}` },
      ]);
    });
    setStreamProbeRunnerForTests(async (cand) => cand.videoId === 'liveCand456');

    const resolved = await resolveTrackStream(sqliteDb(), input({ key: 'it:probeSkip' }));
    expect(resolved.videoId).toBe('liveCand456');
    expect(resolved.url).toBe('https://stream.example/liveCand456');
  });

  it('detects googlevideo IPv4/IPv6 binding and maps client UAs cleanly', () => {
    expect(
      parseGoogleVideoIpFamily(
        'https://rr1---sn.googlevideo.com/videoplayback?ip=2a00%3Ab6e0%3A1%3A20%3A21%3A%3A1',
      ),
    ).toBe(6);
    expect(
      parseGoogleVideoIpFamily('https://rr1---sn.googlevideo.com/videoplayback?ip=185.181.5.204'),
    ).toBe(4);
    expect(parseGoogleVideoIpFamily('https://cdn.example.com/audio?ip=1.2.3.4')).toBeUndefined();

    expect(uaForClient('IOS_PRODUCER')).toContain('com.google.ios.youtube');
    expect(uaForClient('VISIONOS')).toContain('RealityDevice');
    expect(uaForClient('TVHTML5')).toContain('Cobalt');
    expect(uaForClient('WEB_SAFARI')).toContain('Safari');
  });
});

describe('musicHealthSnapshot — the health truth rides the resolve traffic', () => {
  const resolveRequest = (trackId = 'it%3A696886431') =>
    new Request(
      `http://api.test/api/music/resolve?trackId=${trackId}` +
        '&title=Blinding%20Lights&artist=The%20Weeknd&durationMs=200040',
    );

  it('starts null (no evidence), flips false on a full resolve, true under the wall', async () => {
    setResolveConfiguredForTests(true);
    // No evidence this boot: health claims nothing.
    expect(musicHealthSnapshot().botWalled).toBeNull();

    // A full resolve lands — the wall, if there ever was one, lifted.
    setYtSearchRunnerForTests(() =>
      Promise.resolve([
        { id: 'healthId123', title: 'Track', channel: 'Artist - Topic', duration: 200 },
      ]),
    );
    setYtDlpRunnerForTests((query) => {
      const id = new URL(query).searchParams.get('v')!;
      return Promise.resolve([
        { videoId: id, durationSec: 200, url: `https://stream.example/${id}` },
      ]);
    });
    const ok = await handleMusicResolve(sqliteDb(), resolveRequest());
    expect(ok.status).toBe(200);
    expect(musicHealthSnapshot()).toEqual({ offline: false, botWalled: false });

    // The wall answers — every resolve fails now (post-D1 the client
    // hears the honest "no full version found"), and health must say
    // so instead of a plain `ok: true`.
    setYtDlpRunnerForTests((_query: string) => Promise.reject(new Error(YT_BOT_WALL_MESSAGE)));
    // A FRESH track: the first track's resolve is cached (3h TTL) and a
    // cached answer must not mask the wall.
    const walled = await handleMusicResolve(sqliteDb(), resolveRequest('it%3A999999999'));
    expect(walled.status).toBe(404);
    expect(musicHealthSnapshot()).toEqual({ offline: false, botWalled: true });
  });

  it('an offline server claims nothing about the wall', () => {
    setMusicOfflineForTests(true);
    expect(musicHealthSnapshot()).toEqual({ offline: true, botWalled: null });
  });
});

describe('D6-probation — providers bench themselves on real traffic', () => {
  it('three consecutive failures bench a provider; capabilities says degraded, honestly', async () => {
    setResolveConfiguredForTests(true);
    expect(benchedProviderCount()).toBe(0);

    noteProviderFailureForTests('sc');
    noteProviderFailureForTests('sc');
    expect(benchedProviderCount()).toBe(0); // two is a bad patch, not a bench

    noteProviderFailureForTests('sc');
    expect(benchedProviderCount()).toBe(1); // three straight — benched

    const caps = await handleMusicCapabilities(
      new Request('http://api.test/api/music/capabilities'),
    );
    const body = (await caps.json()) as { search: boolean; resolve: boolean; degraded?: boolean };
    expect(body).toMatchObject({ search: true, resolve: true, degraded: true });
  });

  it('an answering provider resets its count — a bad patch never becomes a bench', () => {
    noteProviderFailureForTests('audius');
    noteProviderFailureForTests('audius');
    noteProviderAnsweredForTests('audius'); // an empty-but-answered resolve

    // Two MORE failures after the reset: the count started from zero,
    // so this is 2/3 — not the 4/3 a sticky counter would bench on.
    noteProviderFailureForTests('audius');
    noteProviderFailureForTests('audius');
    expect(benchedProviderCount()).toBe(0);

    noteProviderFailureForTests('audius'); // 3/3 since the answer — now benched
    expect(benchedProviderCount()).toBe(1);
  });

  it('an unbenched world answers capabilities without the degraded flag', async () => {
    setResolveConfiguredForTests(true);
    const caps = await handleMusicCapabilities(
      new Request('http://api.test/api/music/capabilities'),
    );
    const body = (await caps.json()) as { degraded?: boolean };
    expect(body.degraded).toBeUndefined();
  });
});
