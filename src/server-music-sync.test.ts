// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Db } from '../server/db';
import type { SessionUser } from '../server/auth';
import { handleMusicSyncGet, handleMusicSyncPut } from '../server/music-sync';
import { emptyMusicSyncPayload } from '../shared/music-sync';

function createMemoryDb(): Db {
  const rows = new Map<
    string,
    { user_id: string; payload: string; updated_at: number; seq: number }
  >();
  return {
    all: async (sql: string, args: unknown[] = []) => {
      if (sql.includes('from user_music where user_id = ?')) {
        const hit = rows.get(String(args[0]));
        return hit ? [hit] : [];
      }
      return [];
    },
    run: async (sql: string, args: unknown[] = []) => {
      if (sql.includes('insert into user_music')) {
        const userId = String(args[0]);
        const prev = rows.get(userId);
        rows.set(userId, {
          user_id: userId,
          payload: String(args[1]),
          updated_at: Number(args[2]),
          seq: prev ? prev.seq + 1 : Number(args[3]),
        });
      }
      return { rowsAffected: 1 };
    },
    runMany: async () => undefined,
    exec: async () => undefined,
    close: async () => undefined,
  } as unknown as Db;
}

const USER_A: SessionUser = { id: 'user-a', email: 'a@example.com' };
const USER_B: SessionUser = { id: 'user-b', email: 'b@example.com' };

describe('server/music-sync — GET/PUT /api/music/sync', () => {
  it('returns an empty payload initially, merges concurrent device writes, and isolates users', async () => {
    const db = createMemoryDb();

    const emptyRes = await handleMusicSyncGet(
      db,
      new Request('http://padify.local/api/music/sync'),
      USER_A,
    );
    expect(emptyRes.status).toBe(200);
    const emptyJson = (await emptyRes.json()) as { seq: number; payload: { favorites: unknown[] } };
    expect(emptyJson.seq).toBe(0);
    expect(emptyJson.payload.favorites).toEqual([]);

    const trackA = {
      id: 'it:1',
      uri: 'itunes:track:1',
      name: 'Track A',
      artists: [{ name: 'Artist A', uri: '' }],
      album: { id: '', uri: '', name: '', images: [], artists: [] },
      duration_ms: 180_000,
      preview_url: null,
      explicit: false,
      is_playable: true,
    };
    const trackB = { ...trackA, id: 'it:2', uri: 'itunes:track:2', name: 'Track B' };

    // Device 1 pushes Track A.
    const put1 = await handleMusicSyncPut(
      db,
      new Request('http://padify.local/api/music/sync', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          payload: {
            ...emptyMusicSyncPayload(),
            favorites: [trackA],
            favoriteMeta: { 'it:1': { updatedAt: 100 } },
          },
        }),
      }),
      USER_A,
    );
    expect(put1.status).toBe(200);
    expect(((await put1.json()) as { seq: number }).seq).toBe(1);

    // Device 2 pushes Track B without knowing about Track A — server merges both.
    const put2 = await handleMusicSyncPut(
      db,
      new Request('http://padify.local/api/music/sync', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          payload: {
            ...emptyMusicSyncPayload(),
            favorites: [trackB],
            favoriteMeta: { 'it:2': { updatedAt: 200 } },
          },
        }),
      }),
      USER_A,
    );
    expect(put2.status).toBe(200);
    const put2Json = (await put2.json()) as {
      seq: number;
      payload: { favorites: { id: string }[] };
    };
    expect(put2Json.seq).toBe(2);
    expect(put2Json.payload.favorites.map((t) => t.id)).toEqual(['it:2', 'it:1']);

    // User B sees an isolated empty library.
    const userBRes = await handleMusicSyncGet(
      db,
      new Request('http://padify.local/api/music/sync'),
      USER_B,
    );
    const userBJson = (await userBRes.json()) as { payload: { favorites: unknown[] } };
    expect(userBJson.payload.favorites).toEqual([]);
  });

  it('rejects invalid JSON bodies with 400', async () => {
    const db = createMemoryDb();
    const res = await handleMusicSyncPut(
      db,
      new Request('http://padify.local/api/music/sync', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      }),
      USER_A,
    );
    expect(res.status).toBe(400);
  });
});
