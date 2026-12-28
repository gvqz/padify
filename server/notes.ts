/**
 * Note rows — the contract between the client sync layer (src/cloud/sync.ts)
 * and storage.
 *
 * The server is deliberately schema-light about note types: it stores any
 * well-formed type id verbatim and never interprets what a type MEANS —
 * the client's registry (src/editor/note-types.ts) owns that. A type this
 * server has never heard of must survive the round trip, because the note
 * belongs to a newer build and has to arrive home intact.
 *
 * Extracted from index.ts (which boots Bun.serve at import time) so the
 * parsing rules can be pinned by tests without starting a server.
 */

import { type Db, type Row } from './db';
import { json, readJson } from './http';
import type { SessionUser } from './auth';
import {
  MAX_NOTE_ID_CHARS,
  MAX_NOTE_NAME_CHARS,
  MAX_ROWS_PER_PUSH,
  NOTE_TYPE_ID_PATTERN,
  TRASH_RETENTION_MS,
  type IncomingNoteRow,
  type NotesPullV2,
  type NotesPutV2,
} from '../shared/wire';
// The per-user note-byte quota — one home, one boundedness argument
// (quota.ts).
import { NOTE_BYTES_QUOTA, NOTE_ROW_OVERHEAD_BYTES, MAX_NOTE_ROWS } from './quota';

// The PUT row contract lives in shared/wire.ts — the one definition the
// client (src/cloud/sync.ts) and this parser both read from. Re-exported
// here for existing importers.
export type { IncomingNoteRow };

// The slug shape a note type id must carry — NOTE_TYPE_ID_PATTERN — is
// likewise defined once in shared/wire.ts and re-exported here for the
// server's tests and importers.
export { NOTE_TYPE_ID_PATTERN };

/**
 * The skew budget in the recency guards (SEC-3): a refusal requires the
 * incoming stamp to predate the incumbent's SERVER-received time by more
 * than this. Device clocks lag the server by seconds; a refusal routes
 * the note to merge review, so the budget must absorb honest skew without
 * manufacturing conflicts — while still defusing a client whose clock
 * runs years ahead (a year-2027 stamp vetoes nothing: the next edit's
 * stamp postdates the incumbent's receive time, so the write lands).
 */
const RECEIVE_SKEW_MS = 120_000;

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Measures UTF-8 bytes — the unit every quota and body cap counts in. */
const utf8 = new TextEncoder();

export function asInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : fallback;
}

export function asBool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** A well-formed note type id passes through; anything else reads as null. */
export function parseNoteType(value: unknown): string | null {
  return typeof value === 'string' && NOTE_TYPE_ID_PATTERN.test(value) ? value : null;
}

/**
 * The trash stamp a row carries: a positive integer epoch-ms on a trashed
 * row, null everywhere else (live rows, junk, negatives, fractional).
 */
export function parseDeletedAt(value: unknown, deleted: boolean): number | null {
  if (!deleted || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value);
}

/**
 * Validates a PUT /api/notes body into storable rows. One malformed row
 * rejects the whole batch — the client batches by size AND row count (see
 * shared/wire.ts MAX_ROWS_PER_PUSH), so a rejected batch is retried as
 * smaller batches, never partially applied.
 */
export function parseNoteRows(value: unknown): IncomingNoteRow[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ROWS_PER_PUSH) {
    return null;
  }
  const rows: IncomingNoteRow[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') {
      return null;
    }
    const row = entry as Record<string, unknown>;
    const id = asString(row.id);
    // The id border's one note-id bound (shared/wire.ts) — ids are opaque
    // client strings, bounded so an IN-clause stays sane.
    if (!id || id.length > MAX_NOTE_ID_CHARS) {
      return null;
    }
    rows.push({
      id,
      // The SHARED name ceiling — this slice used to be a private 300, so
      // a name could leave a client 300 chars long, land here, and come
      // back silently shorter on the next pull (see MAX_NOTE_NAME_CHARS).
      name:
        row.name === null || row.name === undefined
          ? null
          : asString(row.name).slice(0, MAX_NOTE_NAME_CHARS),
      // The rename transition: clients built before it send `html`, clients
      // after it send `content`, some send both with the same value. Either
      // key is accepted; a deploy gap between site and API must never cost
      // a note its body. Readers prefer `content`.
      content: asString(row.content ?? row.html),
      position: asInt(row.position, 0),
      created_at: asInt(row.created_at, 0),
      updated_at: asInt(row.updated_at, 0),
      deleted: asBool(row.deleted),
      deleted_at: parseDeletedAt(row.deleted_at, asBool(row.deleted)),
      note_type: parseNoteType(row.note_type),
      base_seq: parseBaseSeq(row.base_seq),
    });
  }
  return rows;
}

/** The lineage stamp of a pushed row: a positive integer seq, or nothing
 *  (absent, 0, junk, a pre-upgrade client). */
function parseBaseSeq(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

/**
 * True when a live row was BUILT FROM an older version of the live row it
 * would overwrite: its base_seq (the client's last synced seq for the note
 * — shared/wire.ts) is below the stored row's seq and the bytes differ.
 * Such a row never saw the stored words. The LIVE-recency guard cannot
 * catch it inside the receive-skew band — a phone suspended before its
 * push resumes a minute later and lands stale bytes over a confirmed newer
 * version, which every other device then adopted silently — but the seq
 * can: the number is the server's own. Identical bytes (a position drift,
 * an echo) land regardless; rows without a base_seq (pre-upgrade clients,
 * trash rows) and every delete keep the clock-only rule.
 */
function builtFromStaleVersion(row: IncomingNoteRow, incumbent: Row | undefined): boolean {
  if (!row.base_seq || row.deleted || !incumbent || Number(incumbent.deleted) === 1) {
    return false;
  }
  if (row.base_seq >= (Number(incumbent.seq) || 0)) {
    return false;
  }
  return (
    row.content !== String(incumbent.content ?? '') ||
    (row.name ?? null) !== (incumbent.name ?? null)
  );
}

// ---------------------------------------------------------------------------
// Route handlers — the notes SQL lives with its contract, above.
// ---------------------------------------------------------------------------

export async function handleNotesGet(db: Db, request: Request, user: SessionUser): Promise<Response> {
  const query = new URL(request.url).searchParams;

  // Sync v2: incremental pull. The client sends its last-seen sequence and
  // receives only what changed past it, plus the full position order (the
  // strip's convergence sort needs every note's place, not just the
  // changed ones'). Rows the seq-stamping builds have never written
  // (seq = 0 — the migration's default, or a v1-only server's history)
  // are delivered unconditionally, so a fresh v2 server never hides an
  // untouched row behind an old cursor.
  if (query.get('v') === '2') {
    const cursorParam = Number(query.get('cursor'));
    const cursor = Number.isFinite(cursorParam) && cursorParam > 0 ? Math.floor(cursorParam) : 0;

    const rows = await db.all(
      `select id, name, content, position, created_at, updated_at, deleted, deleted_at, note_type, seq
       from notes where user_id = ? and (seq > ? or seq = 0) order by seq asc`,
      [user.id, cursor]
    );
    const order = await db.all(
      `select id from notes where user_id = ? and deleted = 0 order by position asc`,
      [user.id]
    );
    const nextCursor = rows.reduce(
      (max, row) => Math.max(max, Number(row.seq) || 0),
      cursor
    );
    const payload: NotesPullV2 = {
      v: 2,
      rows: rows.map(row => ({
        id: String(row.id),
        name: row.name == null ? null : String(row.name),
        content: String(row.content ?? ''),
        position: Number(row.position) || 0,
        created_at: Number(row.created_at) || 0,
        updated_at: Number(row.updated_at) || 0,
        deleted: Number(row.deleted) === 1,
        deleted_at: row.deleted_at == null ? null : Number(row.deleted_at) || null,
        note_type: row.note_type == null ? null : String(row.note_type),
        seq: Number(row.seq) || 0
      })),
      // The full remote position order, by id — unchanged rows included.
      order: order.map(row => String(row.id)),
      // The client's next cursor: everything at or below this has been seen.
      cursor: nextCursor
    };
    return json(request, payload);
  }

  const rows = await db.all(
    `select id, user_id, name, content, position, created_at, updated_at, deleted, note_type
     from notes where user_id = ? order by position asc`,
    [user.id]
  );
  return json(request, {
    // Dual-key during the rename transition (see handleSharesGet): rows
    // built before the rename read `html`, everything after it reads
    // `content`, and a deploy gap must never blank a note on pull. V2
    // clients stop emitting the twin (their pulls answer through the v2
    // path above); v1 clients keep receiving it until every install has
    // crossed over.
    rows: rows.map(row => ({ ...row, html: row.content, deleted: Number(row.deleted) === 1 }))
  });
}

export async function handleNotesPut(db: Db, request: Request, user: SessionUser): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }

  const rows = parseNoteRows(body.rows);
  if (!rows) {
    return json(request, { error: 'Invalid notes payload.' }, 400);
  }

  // The trash stamp is a CLIENT clock, and the undo window is 30 days. A
  // device whose clock runs weeks BEHIND stamps a fresh delete in the
  // past — past retention — so this server's sweep and every device's own
  // sweep purged the note on sight: the 30-day undo was void everywhere
  // for a delete the user made a second ago. (The SEC-3 witness already
  // defuses clocks that run AHEAD; this is the other direction.) A stamp
  // older than the receive time minus the skew budget reads as "deleted
  // now": the window starts when the delete lands here. An honest
  // long-offline delete that outlived its window lives the window once
  // more — its own device already purged it, and the row is a tombstone
  // either way. Only stamps already PAST the window are clamped: an
  // honest delete made days ago keeps its clock (the window it leaves is
  // the honest one).
  const trashClock = Date.now();
  for (const row of rows) {
    if (row.deleted_at != null && row.deleted_at < trashClock - TRASH_RETENTION_MS) {
      row.deleted_at = trashClock;
    }
  }

  // ---- per-user storage quota ---------------------------------------------
  // One authenticated account used to be able to store unlimited 2 MB
  // note bodies — a cheap way to exhaust a small host's storage. The cap
  // counts every stored byte, trashed rows included: the trash KEEPS the
  // note's content on purpose (that is what makes it restorable), so a
  // trash full of big notes occupies exactly the storage it looks like.
  // Both sides count BYTES: SQLite's length() on TEXT counts characters
  // and JS .length counts UTF-16 code units, so the character-counted
  // version let a CJK-heavy account stand at 3x the intended cap (4x for
  // astral text) while every check passed. cast(content as blob) and the
  // TextEncoder both count what the disk actually holds.
  //
  // The meter also counts NAME bytes and a per-row overhead constant
  // (quota.ts): a name-only corpus — empty content, 300-char names —
  // reads ZERO on a content-only meter while holding real storage, and
  // the 2026-12-16 re-test pushed 1,500 such rows past a 25MB quota that
  // never noticed. Content, names and rows all count now, and the row
  // count itself has a ceiling (MAX_NOTE_ROWS) because bytes alone never
  // bounded COUNT.
  const incomingIds = rows.map((row) => row.id);
  const placeholders = incomingIds.map(() => '?').join(', ');
  const existingRows = await db.all(
    `select id, coalesce(length(cast(content as blob)), 0)
            + coalesce(length(cast(name as blob)), 0) as bytes,
            seq, content, name, deleted
       from notes where user_id = ? and id in (${placeholders})`,
    [user.id, ...incomingIds]
  );
  const existingById = new Map(existingRows.map((row) => [String(row.id), Number(row.bytes) || 0]));
  // The lineage guard (builtFromStaleVersion): a live row built from an
  // older version than the stored one is a no-op — the write that stayed
  // answers the stamped answer, and the client merges the two versions.
  const incumbentById = new Map(existingRows.map((row) => [String(row.id), row]));
  const writable = rows.filter((row) => !builtFromStaleVersion(row, incumbentById.get(row.id)));
  const incomingBytes =
    rows.reduce(
      (total, row) => total + utf8.encode(row.content).length + (row.name == null ? 0 : utf8.encode(row.name).length),
      0
    ) +
    // Overhead accrues only on rows the account does not already hold —
    // a re-push of existing ids replaces rows and adds no bookkeeping.
    new Set(incomingIds.filter((id) => !existingById.has(id))).size * NOTE_ROW_OVERHEAD_BYTES;
  const replacedBytes = rows.reduce(
    (total, row) => total + (existingById.get(row.id) ?? 0),
    0
  );
  const totalsRows = await db.all(
    // Every term is coalesced INSIDE the sum: a NULL name (the client's
    // DEFAULT for an unnamed note) makes length(NULL) → NULL, and NULL +
    // content-bytes = NULL — the row then contributed NOTHING to the sum,
    // so an account of unnamed notes metered 0 bytes while holding
    // unlimited content (proven live: 16 × 1.9 MB rows, every push 200,
    // usage reading 0). The per-term coalesce is the whole fix; the
    // coalesce-around-the-sum only answers an EMPTY table.
    `select coalesce(sum(coalesce(length(cast(content as blob)), 0)
                        + coalesce(length(cast(name as blob)), 0)), 0) as total,
            count(*) as row_count
       from notes where user_id = ?`,
    [user.id]
  );
  const currentTotal = Number(totalsRows[0]?.total ?? 0) || 0;
  if (currentTotal - replacedBytes + incomingBytes > NOTE_BYTES_QUOTA) {
    return json(request, { error: 'This account is out of storage space — delete some notes to sync more.' }, 413);
  }

  // The row-count ceiling on top of the byte quota: an account of
  // empty-content rows stands under any byte cap at ANY count. Only NEW
  // ids grow the count — a re-push of existing ids replaces rows and
  // changes nothing.
  const currentRowCount = Number(totalsRows[0]?.row_count ?? 0) || 0;
  const newRowCount = new Set(incomingIds).size - incomingIds.filter((id) => existingById.has(id)).length;
  if (currentRowCount + newRowCount > MAX_NOTE_ROWS) {
    return json(
      request,
      { error: 'This account holds too many notes — delete some before syncing more.' },
      413,
    );
  }

  // Sync v2 stamping: every write reserves its batch's numbers from the
  // user's sequence counter in ONE atomic statement — fresh inserts and
  // conflict updates alike, so a re-push, a position drift and a delete
  // all surface to cursored pulls. The reservation is the sequence's only
  // authority: reserved numbers always advance (a batch whose writes never
  // land leaves a gap, never a repeat), and two racing pushes get
  // disjoint ranges — the read-max race this replaces could hand
  // identical numbers to two different versions, and a tie in seq is a
  // lie about which version is newer.
  const reserved =
    writable.length > 0
      ? await db.all(
          `insert into sync_counters (user_id, value) values (?, ?)
           on conflict(user_id) do update set value = sync_counters.value + excluded.value
           returning value`,
          [user.id, writable.length]
        )
      : [];
  let base = Number(reserved[0]?.value ?? 0) - writable.length;
  if (!Number.isFinite(base) || base < 0) {
    // A backend that cannot answer RETURNING (none of the two we ship,
    // but this handler must never stamp garbage): fall back to reading
    // the user's highest stamped seq — the old, racy base. Duplicates
    // under a lost race are recoverable; seq 0 on a conflict update is
    // an unconditional re-delivery on every pull.
    const seqRows = await db.all(
      'select coalesce(max(seq), 0) as base from notes where user_id = ?',
      [user.id]
    );
    base = Number(seqRows[0]?.base ?? 0) || 0;
  }

  // The owner comes from the session, never from the payload; the conflict
  // clause pins updates to rows the user already owns (no cross-user writes).
  // All rows go out as one batched write — locally one transaction; on the
  // HTTP backend one all-or-nothing batch per 100-row chunk (a >100-row
  // push is several transactions, see runMany) — instead of one round-trip
  // per row.
  //
  // The delete-race guard: the upsert used to take ANY incoming row
  // wholesale, so a live row re-published after a delete (another window's
  // stale position-drift push, an offline device's wake-up flush)
  // un-deleted the note — the closing device watched the tab reopen on
  // every sync cycle. Now a live write may not resurrect a tombstone
  // unless it is strictly NEWER than the delete (a real edit made after
  // it — the "a delete may not bury a newer edit" rule, enforced at the
  // one place every client version passes through), and a tombstone may
  // not bury a strictly newer live row. Ties go to the delete, exactly as
  // the client merge already rules. A refused row is a no-op: it still
  // answers ok (the row exists, the server's state is the truth being
  // pushed), and its reserved seqs simply leave a gap.
  //
  // The LIVE-recency guard (same shape): a live write may not overwrite a
  // live row it is strictly OLDER than. The old arrival-ordered upsert let
  // a stale window (an edit started before, saved after, pushed last)
  // clobber a confirmed newer version — the newer device's pull then saw
  // a fresh seq over stale bytes, ruled remote-wins, and the words a
  // device watched sync simply vanished, no conflicted copy anywhere.
  // The stale push is now a no-op here; the client reads the refusal off
  // the stamped answer (its write did not become the row) and hands the
  // note to the three-way merge instead of confirming its own echo.
  //
  // BOTH recency arms carry the server's own witness (SEC-3): updated_at
  // is a CLIENT clock, accepted verbatim — a device with a runaway clock
  // (or a hostile client) could stamp year 2027 and turn the guards into
  // a permanent veto over every other device's edit, restores included.
  // received_at is THIS server's clock at the incumbent's last arrival —
  // a stamp no client can forge. The refusal now requires the incoming
  // stamp to be older than BOTH the incumbent's client stamp AND the
  // incumbent's receive time minus a small skew budget (device clocks
  // lag the server by seconds, and a refusal routes the note to merge
  // review, so the budget must absorb honest skew without manufacturing
  // conflicts). Rows a receive-stamping build never wrote (received_at
  // = 0, the pre-migration default) keep the old client-clock-only
  // shape — the fallback, never a behavior change on legacy data.
  //
  // The LINEAGE guard runs before either arm, on the rows themselves
  // (builtFromStaleVersion above): a live row carrying a base_seq below the
  // stored row's seq, with different bytes, never saw that row — inside
  // the skew band the clock arms must let it land (honest skew), and the
  // newer device's pull then adopted the stale bytes with no copy
  // anywhere. A v2 client stamps every pushed row with the seq it built
  // from, so the refusal needs no clock at all; it answers exactly like a
  // recency refusal (the stamped answer carries the row that stayed, the
  // client keeps the note dirty and merges the versions on the pull).
  const receivedAt = Date.now();
  if (writable.length > 0) {
    await db.runMany(
      writable.map((row, index) => ({
      sql: `insert into notes (id, user_id, name, content, position, created_at, updated_at, deleted, deleted_at, note_type, seq, received_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         name = excluded.name,
         content = excluded.content,
         position = excluded.position,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         deleted = excluded.deleted,
         deleted_at = excluded.deleted_at,
         note_type = excluded.note_type,
         seq = excluded.seq,
         received_at = excluded.received_at
       where notes.user_id = excluded.user_id
         and not (
           (notes.deleted = 1 and excluded.deleted = 0
             and excluded.updated_at <= notes.updated_at
             and (notes.received_at <= 0 or excluded.updated_at < notes.received_at - ${RECEIVE_SKEW_MS}))
           or (notes.deleted = 0 and excluded.updated_at < notes.updated_at
             and (notes.received_at <= 0 or excluded.updated_at < notes.received_at - ${RECEIVE_SKEW_MS}))
         )`,
      args: [
        row.id,
        user.id,
        row.name,
        row.content,
        row.position,
        row.created_at,
        row.updated_at,
        row.deleted ? 1 : 0,
        row.deleted_at ?? null,
        row.note_type,
        base + index + 1,
        receivedAt
      ]
      }))
    );
  }

  // Honest accounting: the upsert's WHERE pins updates to rows the user
  // owns, but a cross-user id collision made the write a silent NO-OP
  // while the response still said ok — the client dropped the row from
  // its push queue and the note existed on exactly one device forever,
  // with no error anywhere. Verify what actually landed — and hand the
  // STAMPED ROWS back: the client adopts each note's fresh seq and merge
  // base from this answer instead of fingerprint-matching its own echo
  // on the next pull (the pre-trash answer said only { ok: true }, and
  // the whole ownEchoes apparatus exists to work around that silence).
  const landedRows = await db.all(
    `select id, updated_at, deleted, deleted_at, seq from notes
     where user_id = ? and id in (${placeholders})`,
    [user.id, ...incomingIds]
  );
  const landed = landedRows.length;
  if (landed < rows.length) {
    // Some rows didn't land (a different account owns those ids —
    // near-impossible with the client's random ids, but no longer
    // invisible when it happens).
    return json(
      request,
      { error: 'Some notes could not be stored — their ids conflict with another account.' },
      409
    );
  }

  // The answer is typed as the wire's NotesPutV2 — the same type the
  // client adopts its pushed state from (src/cloud/sync.ts), so a field
  // drifting between the two sides is a compile error here, not a silent
  // shape change the client only notices on the next pull.
  const answer: NotesPutV2 = {
    ok: true,
    rows: landedRows.map(row => ({
      id: String(row.id),
      updated_at: Number(row.updated_at) || 0,
      deleted: Number(row.deleted) === 1,
      deleted_at: row.deleted_at == null ? null : Number(row.deleted_at) || null,
      seq: Number(row.seq) || 0
    }))
  };
  return json(request, answer);
}

// ---------------------------------------------------------------------------
// The trash retention sweep
// ---------------------------------------------------------------------------

/**
 * Retires trashed rows whose retention window closed — the server half of
 * TRASH_RETENTION_MS (the client sweeps its local store the same way).
 *
 * A trashed row stamps deleted_at; a pre-trash tombstone carries none, so
 * its updated_at (the delete's own clock) stands in — those are already
 * long-gone deletes on any upgraded install, and the sweep clears them on
 * the first boot instead of keeping content-less rows alive forever.
 *
 * Hard-deleting means a device that never saw the trash row (offline past
 * the whole window) re-uploads its still-live local copy on reconnect:
 * the note returns. That resurrect edge is accepted deliberately — the
 * opposite (the sweep waiting on every device's acknowledgement) is an
 * unbounded distributed-consensus problem for a notepad.
 */
export async function sweepTrashedNotes(db: Db, now: number = Date.now()): Promise<number> {
  const cutoff = now - TRASH_RETENTION_MS;
  // ONE statement, deliberately. The SELECT-then-DELETE this replaces
  // re-checked nothing at delete time, and on the HTTP backend the two
  // statements are two round-trips apart — a restore landing in between
  // (the upsert's delete-race guard accepts it: a strictly newer
  // updated_at) was hard-deleted by id anyway, taking the just-restored
  // note with it on every device. The eligibility conditions are
  // re-evaluated atomically here, and RETURNING hands back what went —
  // the same pattern the seq reservation and the share expiry update
  // already use for counted writes.
  const retired = await db.all(
    `delete from notes
      where deleted = 1 and (deleted_at is not null and deleted_at < ?
                           or deleted_at is null and updated_at < ?)
      returning id`,
    [cutoff, cutoff]
  );
  return retired.length;
}
