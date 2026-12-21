/**
 * Music library & taste cloud-sync endpoints (`GET/PUT /api/music/sync`).
 *
 * Stores one bounded, sanitized JSON snapshot per authenticated user in
 * `user_music` (`server/schema.sql`). PUT merges against the server's
 * incumbent row using `mergeMusicSyncPayloads` so two devices syncing
 * concurrently never clobber each other's favorites, playlists, history,
 * or listening counts.
 */

import { type Db } from './db';
import { json, readJson } from './http';
import type { SessionUser } from './auth';
import {
  emptyMusicSyncPayload,
  MAX_MUSIC_SYNC_BYTES,
  mergeMusicSyncPayloads,
  sanitizeMusicSyncPayload,
  type MusicSyncPayload,
} from '../shared/music-sync';

const utf8 = new TextEncoder();

async function ensureUserMusicTable(db: Db): Promise<void> {
  await db.run(
    `create table if not exists user_music (
      user_id    text primary key references users(id) on delete cascade,
      payload    text not null default '{}',
      updated_at integer not null default 0,
      seq        integer not null default 0
    )`,
  );
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

function parseStoredPayload(raw: unknown): MusicSyncPayload {
  if (typeof raw !== 'string' || !raw) return emptyMusicSyncPayload();
  try {
    return sanitizeMusicSyncPayload(JSON.parse(raw)) ?? emptyMusicSyncPayload();
  } catch {
    return emptyMusicSyncPayload();
  }
}

export async function handleMusicSyncGet(
  db: Db,
  request: Request,
  user: SessionUser,
): Promise<Response> {
  let rows: Awaited<ReturnType<Db['all']>>;
  try {
    rows = await db.all(
      'select payload, updated_at, seq from user_music where user_id = ?',
      [user.id],
    );
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    await ensureUserMusicTable(db);
    rows = [];
  }
  const row = rows[0];
  if (!row) {
    return json(request, {
      v: 1,
      payload: emptyMusicSyncPayload(),
      updatedAt: 0,
      seq: 0,
    });
  }
  return json(request, {
    v: 1,
    payload: parseStoredPayload(row.payload),
    updatedAt: Number(row.updated_at) || 0,
    seq: Number(row.seq) || 0,
  });
}

export async function handleMusicSyncPut(
  db: Db,
  request: Request,
  user: SessionUser,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }
  const incoming = sanitizeMusicSyncPayload(body.payload ?? body);
  if (!incoming) {
    return json(request, { error: 'Invalid music sync payload.' }, 400);
  }

  const existingRows = await db.all(
    'select payload, seq from user_music where user_id = ?',
    [user.id],
  );
  const existing = existingRows[0];
  const merged = existing
    ? mergeMusicSyncPayloads(parseStoredPayload(existing.payload), incoming)
    : incoming;

  const serialized = JSON.stringify(merged);
  if (utf8.encode(serialized).length > MAX_MUSIC_SYNC_BYTES) {
    return json(request, { error: 'Music library is too large to sync.' }, 413);
  }

  const updatedAt = Date.now();
  const nextSeq = (Number(existing?.seq) || 0) + 1;

  await db.run(
    `insert into user_music (user_id, payload, updated_at, seq)
     values (?, ?, ?, ?)
     on conflict(user_id) do update set
       payload = excluded.payload,
       updated_at = excluded.updated_at,
       seq = user_music.seq + 1`,
    [user.id, serialized, updatedAt, nextSeq],
  );

  const savedRows = await db.all(
    'select seq from user_music where user_id = ?',
    [user.id],
  );
  const seq = Number(savedRows[0]?.seq) || nextSeq;

  return json(request, {
    ok: true,
    v: 1,
    payload: merged,
    updatedAt,
    seq,
  });
}
