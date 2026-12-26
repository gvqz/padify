-- ===========================================================================
-- Padify API — database schema (SQLite / Turso dialect)
--
-- Apply to a Turso database with:
--   turso db shell <database-name> < server/schema.sql
--
-- The API server also runs this schema automatically at startup, so manual
-- application is only needed when the database user differs from the one the
-- server uses.
--
-- Tables:
--   users     email + scrypt password hash (auth is handled by the API)
--   sessions  bearer tokens (stored hashed) — one per signed-in device
--   device_pairings / device_pairing_claims  short-lived "link another
--             device" codes: one row per offered 6-digit code, one claim
--             row when a second device consumes it
--   notes     one row per note tab (tombstoned on delete)
--   shares    read-only share links with expiry + revoke
--   attachments  user-scoped binary blobs (voice notes and future media)
-- ===========================================================================

create table if not exists users (
  id            text primary key,
  email         text not null unique,
  password_hash text not null,
  created_at    integer not null
);

create table if not exists sessions (
  token_hash text primary key,
  user_id    text not null references users(id) on delete cascade,
  created_at integer not null,
  expires_at integer not null
);

create index if not exists sessions_user_id_idx on sessions(user_id);
-- Boot-time sweep (delete from sessions where expires_at <= ?) is a full table
-- scan without this index; sessions grow by one row per login.
create index if not exists sessions_expires_at_idx on sessions(expires_at);

-- ---------------------------------------------------------------------------
-- Device pairing ("Link another device" — sign a second device in without
-- typing the password there).
--
-- The signed-in device offers a 6-digit code (device_pairings); the new
-- device types or scans it (device_pairing_claims is the one-time receipt).
-- The code itself is never stored — only its sha256 (same rule as session
-- tokens), so a database leak yields no live codes. A code expires after
-- five minutes, is consumable exactly ONCE (the claims table's primary key
-- IS the one-time guard: a second claim insert loses the UNIQUE race and
-- answers the same generic failure), and offering a new code retires the
-- account's previous unclaimed one, so an account holds at most one live
-- code. Claimed and expired rows are swept (see sweepExpiredPairings) and
-- their claims cascade.
-- ---------------------------------------------------------------------------

create table if not exists device_pairings (
  code_hash  text primary key,
  user_id    text not null references users(id) on delete cascade,
  created_at integer not null,
  expires_at integer not null
);

create table if not exists device_pairing_claims (
  code_hash  text primary key references device_pairings(code_hash) on delete cascade,
  claimed_at integer not null
);

-- ---------------------------------------------------------------------------
-- Notes (the tabs on the main page) — created_at/updated_at are client epoch
-- milliseconds; deleted rows are TRASH entries (content kept, deleted_at
-- stamped) that the boot sweep retires after TRASH_RETENTION_MS.
-- ---------------------------------------------------------------------------

create table if not exists notes (
  id         text primary key,
  user_id    text not null references users(id) on delete cascade,
  name       text,
  content    text not null default '',
  position   integer not null default 0,
  created_at integer not null default 0,
  updated_at integer not null default 0,
  deleted    integer not null default 0,
  -- Trash (recently deleted): WHEN the note was trashed, in client epoch
  -- ms. Null on live notes and on rows written by pre-trash builds (those
  -- are plain tombstones — the boot sweep retires them on the retention
  -- clock using updated_at as the best-available stamp). The trash keeps
  -- the note's content, so a restore is the same row with deleted_at
  -- cleared and deleted=0 — the id, and every share link keyed to it,
  -- survives the round trip.
  deleted_at integer,
  note_type  text,
  -- Sync v2: a per-user monotonic sequence, stamped by the server on every
  -- write. Ordering and incremental pulls key off it (see handlers.ts);
  -- 0 = never written by a seq-stamping build (delivered unconditionally).
  seq        integer not null default 0,
  -- The server's own clock at the moment this row last arrived from a
  -- client (SEC-3). The recency guards must not trust client
  -- updated_at alone: a device with a runaway clock (or a hostile
  -- client) can stamp year 2027 and veto every other device's edit
  -- forever. The guard refuses an overwrite only when the incoming
  -- stamp is older than BOTH the incumbent's client stamp AND the
  -- incumbent's server-received time (minus a small skew budget);
  -- 0 = never written by a receive-time-stamping build (the old guard
  -- shape applies — the fallback keeps pre-migration rows behaving
  -- exactly as they did).
  received_at integer not null default 0
);

create index if not exists notes_user_id_idx on notes(user_id);
-- Sync v2's incremental pull filters on (user_id, seq) and the position
-- convergence read walks (user_id, position).
create index if not exists notes_user_id_seq_idx on notes(user_id, seq);
create index if not exists notes_user_id_position_idx on notes(user_id, position);

-- ---------------------------------------------------------------------------
-- Sync v2's sequence source — the CAS counter the stamping build deferred.
--
-- Every PUT reserves its batch's numbers with ONE atomic statement
-- (insert … on conflict do update … returning — see handlers.ts), so two
-- racing pushes can never read the same base and hand out identical
-- numbers. Reserved numbers always advance, even if a batch's writes
-- never land: the sequence may gap, but it can never repeat — a gap is
-- invisible to a cursor, a repeat is a lie about which version is newer.
--
-- Seeded from max(notes.seq) per user by the boot migration (see
-- db.ts migrateSyncCounters); users cascade like their notes do.
-- ---------------------------------------------------------------------------
create table if not exists sync_counters (
  user_id text primary key references users(id) on delete cascade,
  value   integer not null default 0
);

-- ---------------------------------------------------------------------------
-- Migration markers (db.ts): a boot-time backfill records its completion
-- here so work over a fixed, shrinking population runs once — not a full
-- scan on every boot forever. Generic key/value; rows are written only by
-- migrations, never by request paths.
-- ---------------------------------------------------------------------------
create table if not exists meta (
  key   text primary key,
  value text not null
);

-- ---------------------------------------------------------------------------
-- Shares (read-only note links — /share/?t=<token>).
--
-- The content column is a denormalised copy of the note at share time and
-- note_type carries the note's type, so the public viewer can render by
-- kind (sanitized HTML for the classic types, raw text for everything
-- else — see public/share/share.js); the app keeps both fresh while the
-- note is edited. Viewers are anonymous: the public endpoint only ever
-- returns rows that are neither revoked nor expired.
-- ---------------------------------------------------------------------------

create table if not exists shares (
  token      text primary key,
  user_id    text not null references users(id) on delete cascade,
  note_id    text,
  title      text not null default '',
  content    text not null default '',
  note_type  text,
  created_at integer not null default 0,
  expires_at integer not null,
  revoked    integer not null default 0,
  -- When the revoke happened: the prune sweep's grace clock. Null on
  -- live rows and on rows revoked before the column existed (the sweep
  -- falls back to their expiry).
  revoked_at integer
);

create index if not exists shares_user_id_idx on shares(user_id);
create index if not exists shares_note_id_idx on shares(note_id);

-- ---------------------------------------------------------------------------
-- Free music stream resolutions (yt-dlp → googlevideo URLs).
--
-- Keyed by catalog track id (an `it:` id, a YouTube video id, or a
-- legacy snapshot id). The cached URL is a time-limited googlevideo
-- link (~6h lifetime), so expires_at drives both the re-resolve decision
-- and the boot-time sweep. Rows are tiny (~1 KB) and capped in practice by
-- usage + the daily cleanup in server/index.ts. (A resolved_at provenance
-- column lived here once, written on every row and read by nothing — it
-- left with the drop-column migration in db.ts.)
-- ---------------------------------------------------------------------------

create table if not exists music_resolutions (
  key          text primary key,
  video_id     text not null,
  url          text not null,
  duration_sec integer,
  expires_at   integer not null
);

-- The D3 split (docs/MUSIC-DECISIONS.md §3.2): the recording a track
-- resolved to is remembered long-term (months — re-verified only when it
-- dies), while music_resolutions above stays the short-lived URL cache
-- (3h, safely inside googlevideo URL lifetimes). Every repeat play,
-- second device, or shuffle revisit becomes a URL refresh off this row
-- instead of a search — and playback stays consistent: the same
-- recording every time.
create table if not exists track_sources (
  key          text primary key,
  video_id     text not null,
  source       text not null,             -- 'yt' | 'sc' | 'audius'
  url          text,                      -- raw candidate URL (HTTP providers; yt URLs die in hours)
  proxy_mode   text,                      -- 'sc-hls' when the proxy must stitch HLS
  mime         text,
  duration_sec integer,
  chosen_at    integer not null
);

-- ---------------------------------------------------------------------------
-- Attachments (user-scoped binary blobs — voice notes and future media).
--
-- The bytes are stored base64-encoded in a TEXT column on purpose: the
-- Turso HTTP pipeline in db.ts speaks string/number/null arguments only,
-- and base64 text provably round-trips through BOTH backends (local
-- bun:sqlite and Turso) with one code path. The 4/3 size penalty is
-- bounded by the upload cap (see attachments.ts); if native BLOB
-- arguments ever get wired into the Turso layer, migrating data → BLOB
-- is a mechanical one-off.
--
-- `id` is chosen by the CLIENT (x-padify-id) so an upload retry after a
-- dropped connection is idempotent: the server answers 200 for an
-- identical (id, sha256) pair and 409 for a collision. There is no
-- note→attachment COLUMN — the linkage is defined by content (the
-- shared/att-refs.ts grammar reads `padify-att:` refs and scene fileIds
-- out of note content) and enforced by the orphan sweep (see
-- sweepOrphanAttachments in attachments.ts); deleting a user cascades.
--
-- `orphan_since` is the sweep's grace clock: the moment the sweep FIRST
-- saw the attachment unreferenced by any of the owner's notes (live or
-- trashed). Null on referenced rows (and rows never yet judged); the
-- sweep deletes a row only after it has stayed unreferenced past the
-- shared grace window (ATTACHMENT_ORPHAN_GRACE_MS) — a second device
-- that reconnects inside the window and re-pushes its referencing copy
-- resets the clock instead of losing the bytes.
-- ---------------------------------------------------------------------------

create table if not exists attachments (
  id           text primary key,
  user_id      text not null references users(id) on delete cascade,
  name         text not null default '',
  mime         text not null default 'application/octet-stream',
  size         integer not null,
  sha256       text not null,
  data         text not null,
  created_at   integer not null,
  orphan_since integer
);

create index if not exists attachments_user_id_idx on attachments(user_id, created_at);

-- ---------------------------------------------------------------------------
-- Synced music library & taste stats (favorites, playlists, recent plays,
-- lifetime song stats — never the ephemeral session vector). One bounded
-- row per user; merged conflict-free on PUT.
-- ---------------------------------------------------------------------------

create table if not exists user_music (
  user_id    text primary key references users(id) on delete cascade,
  payload    text not null default '{}',
  updated_at integer not null default 0,
  seq        integer not null default 0
);
