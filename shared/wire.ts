/**
 * The note-sync wire contract — the ONE place both sides of the HTTP
 * boundary read from: the client sync layer (src/cloud/sync.ts) and the
 * API (server/notes.ts, server/http.ts).
 *
 * Before this module, each side hand-copied the shapes and they drifted:
 * the client's row carried user_id (which the server's v2 pull never
 * sends and its PUT parser deliberately ignores — the owner comes from
 * the session, never the payload), and the request-body ceiling was
 * mirrored as two constants kept equal by hope.
 *
 * Rules for this file, so it compiles under BOTH tsconfigs (client: DOM
 * libs; server: Bun): types, pure constants and pure FUNCTIONS only — no
 * imports, nothing platform-specific (no document, no fetch — JSON.parse
 * and regular expressions are the whole toolbox). The client imports the
 * runtime pieces (Vite bundles them); the server imports them too (Bun
 * resolves the path). Neither side imports the other.
 */

/**
 * A row of a PUT /api/notes body — what the server's parseNoteRows
 * accepts. The owner (user_id) is NOT a field: it comes from the session,
 * never from the payload — a client that could name its owner would be a
 * cross-user write.
 *
 * The note's body travels under `content` only. The rename transition's
 * legacy twin: v1 clients may send `html` instead; the server's parser
 * reads either and prefers `content`. Modern clients emit `content` only.
 */
export interface IncomingNoteRow {
  id: string;
  name: string | null;
  content: string;
  position: number;
  created_at: number;
  updated_at: number;
  deleted: boolean;
  /**
   * Trash: when the note was trashed (client epoch ms), carried only by
   * deleted rows from trash-aware builds. Live rows send null/0/undefined —
   * any of the three stores null. Pre-trash clients sent nothing and their
   * deletes stay plain tombstones (content-less, swept on updated_at).
   */
  deleted_at?: number | null;
  /** The note kind; null = the default (standard). */
  note_type: string | null;
  /**
   * Sync v2 lineage: the seq of the row version this LIVE row was built
   * from — the client's syncSeq for the note, the number its last push,
   * adoption or merge stamped. A write whose base_seq is below the stored
   * row's seq never saw that row's bytes, so when the two differ the
   * server refuses the write (the clock-only recency guard cannot catch a
   * stale push that lands inside its receive-skew band) and the client
   * merges the two versions. Identical bytes land regardless; a client
   * that sends no base_seq keeps the clock-only rule.
   */
  base_seq?: number;
}

/** A row of a v2 pull's answer. user_id never crosses the wire. */
export interface PullRowV2 {
  id: string;
  name: string | null;
  content: string;
  position: number;
  created_at: number;
  updated_at: number;
  /** v2 answers a real boolean (v1 answered 0|1; the client normalizes). */
  deleted: boolean;
  /** Trash: when the note was trashed (epoch ms); null on live rows and
   *  on pre-trash tombstones. */
  deleted_at?: number | null;
  note_type: string | null;
  /** The server's sequence for this version of the row. */
  seq: number;
  /** The server's clock (epoch ms) when this version arrived — a stamp no
   * client can forge, where updated_at is the writing device's own clock.
   * Absent on servers that predate receive stamping. */
  received_at?: number;
}

/** The GET /api/notes?v=2 answer: changed rows, the full order, the
 * next cursor. (See server/notes.ts handleNotesGet for the v1 shape —
 * it is the legacy transition and stays undocumented on purpose.) */
export interface NotesPullV2 {
  v: 2;
  rows: PullRowV2[];
  /** The full remote position order by id, unchanged rows included. */
  order: string[];
  /** The client's next cursor: everything at or below it has been seen. */
  cursor: number;
}

/**
 * The request-body ceiling the server enforces on JSON routes
 * (server/http.ts readJson). The client batches its pushes under it —
 * previously as a hand-mirrored constant whose sameness only e2e runs
 * would catch.
 */
export const MAX_BODY_BYTES = 2_000_000;

/**
 * The most rows one PUT /api/notes body may carry (server/notes.ts
 * parseNoteRows rejects anything over). The client's push batcher splits
 * on BOTH this cap and the byte cap: a queue of >500 small notes must
 * become several bodies, or the single oversized-count body would be
 * rejected on every sync cycle forever with no code path that shrinks it.
 */
export const MAX_ROWS_PER_PUSH = 500;

/**
 * The note-name ceiling, in UTF-16 code units, that every writer honors:
 * the rename input's maxlength, renameTab's clamp, the duplicate's
 * prefixed name, the .padify envelope's imported names and the server's
 * PUT parser all read this one number. The limit used to live only in
 * the rename path — the duplicate's "Copy of" prefix (and a crafted
 * .padify envelope) grew names past it without bound, and the server's
 * parser silently sliced at a different, larger number, so a name could
 * leave one device 300 chars long and come back shorter on the next
 * pull. One number, one definition: a cap that drifts between its
 * enforcers is a name one door accepts and the next refuses.
 */
export const MAX_NOTE_NAME_CHARS = 60;

/**
 * The byte ceiling one attachment honors, everywhere it is enforced:
 * the server's upload route (server/attachments.ts), the .padify
 * envelope's embedded pass (padify-file.ts), the canvas's insert gate
 * and scene bridges (drawing/canvas-images.ts, canvas.ts), and the
 * markdown note's capture pipeline (editor/note-images.ts). One
 * number, one definition — a cap that drifts between its enforcers is
 * a file one door accepts and the next refuses.
 */
export const MAX_ATTACHMENT_BYTES = 5_000_000;

/**
 * The byte ceiling the .padify importer will READ. The slop ledger's
 * finding: the import path slurped `file.text()` before any size check,
 * so a dragged-in 4 GB file was fully read into memory just to be told
 * no. The honest ceiling is the account's whole note quota — a single
 * file bigger than the store it could ever sync into (25 MB, the
 * server's NOTE_BYTES_QUOTA) cannot be legitimate. The importer checks
 * file.size against this BEFORE the read; the parse layer keeps its own
 * structural caps (attachment sizes, row counts) for whatever fits.
 */
export const MAX_PADIFY_IMPORT_BYTES = 25 * 1024 * 1024;

/**
 * The most note ids one PATCH /api/shares revoke body may carry
 * (server/shares.ts caps the array — an unbounded IN-clause builds a
 * multi-megabyte SQL statement). The client chunks its tombstone list
 * on it: past the cap the server drops the excess SILENTLY, and a
 * tombstone the client then marks confirmed would never be re-sent —
 * the deleted note's public link stayed live forever.
 */
export const MAX_SHARE_PATCH_NOTE_IDS = 500;

/**
 * The most entries one PATCH /api/shares refresh body may carry
 * (server/shares.ts — every entry is a write, and an unbounded list
 * held the rate-limit slot for the whole sequential run). The client
 * chunks its refresh list on it for the same silent-truncation reason.
 */
export const MAX_SHARE_REFRESH_ENTRIES = 100;

/**
 * The GET /api/usage answer — the account's storage usage against the
 * quotas that cap it. The server enforced 25 MB of notes and 200 MB of
 * attachments before the app could see either; this shape is how the
 * client sees them (rendered by src/cloud/usage.ts). The quota numbers
 * themselves stay owned by server/quota.ts — they travel to the client
 * inside the answer, never as a mirrored constant.
 */
export interface UsageTypeSlice {
  /** The note type id; 'standard' for the absent type (the default). */
  type: string;
  /** UTF-8 content bytes — the same measurement the quota check counts. */
  bytes: number;
  /** How many live notes of this type the account holds. */
  count: number;
}

export interface UsageReport {
  limits: {
    notes_bytes: number;
    attachments_bytes: number;
    attachments_count: number;
  };
  notes: {
    /** Every row, trashed included — the bytes the notes quota counts. */
    bytes: number;
    /** Live (untrashed) note count. */
    live_count: number;
    /**
     * The trash's own slice. It is NOT folded into a type: the trash
     * keeps its content on purpose (that is what makes it restorable),
     * so it occupies exactly the storage it looks like — the account
     * page names it instead of burying it.
     */
    trash: { bytes: number; count: number };
    /** Live rows only, one slice per type. */
    by_type: UsageTypeSlice[];
  };
  attachments: { bytes: number; count: number };
}

/**
 * The PUT /api/notes answer for trash-aware servers: the rows exactly as
 * they landed (id, seq, updated_at, deleted, deleted_at), so the client
 * can adopt its pushed state without waiting for the next pull to echo it
 * back. Pre-trash servers answered `{ ok: true }` — readers treat a missing
 * `rows` as "no adoption data" and fall back to the pull echo.
 */
export interface NotesPutV2 {
  ok: true;
  rows: Array<
    Pick<PullRowV2, 'id' | 'updated_at' | 'deleted' | 'deleted_at' | 'seq'> & {
      /** The server's clock when the landed row arrived (PullRowV2's
       * receive stamp); absent on older servers. */
      received_at?: number;
    }
  >;
}

/**
 * How long a trashed note stays restorable, on both sides of the wire.
 * The server sweeps its rows on boot; the client sweeps its local store the
 * same way, so a note trashed anywhere disappears everywhere after the
 * window passes — unless a device was offline the whole time, in which case
 * its local copy re-uploads on reconnect (the resurrect-on-sync edge case,
 * accepted: a 30-day-old recovery beating a clean slate is the safer tie).
 */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Note type ids are url-safe slugs. Both sides enforce the same shape —
 * the client registry (src/editor/note-types.ts) and the server's border
 * parser (server/notes.ts) — or types would silently fall off notes at
 * the boundary. This constant is the one definition; the sides re-export
 * it from here.
 */
export const NOTE_TYPE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The id border — the shapes every parameterized id must carry, defined
 * once here because they were once spelled independently on each side and
 * drifted (the attachment shape alone lived in six files). The SOURCE
 * strings exist for composition — the attachments route path and the
 * `padify-att:` gates embed them; the patterns exist for testing.
 */

/** Attachment ids: client-chosen, tight and URL-safe. */
export const ATTACHMENT_ID_SOURCE = '[A-Za-z0-9_-]{8,64}';
export const ATTACHMENT_ID_PATTERN = new RegExp(`^${ATTACHMENT_ID_SOURCE}$`);

/** Music track ids (YouTube's 11 chars, catalog ids like `it:696886431`,
 *  legacy snapshot ids — the resolver treats anything that is not a
 *  YouTube id as a title/artist lookup). */
export const MUSIC_TRACK_ID_PATTERN = /^[A-Za-z0-9:_-]{6,64}$/;

/** Note ids: opaque client strings, bounded so an IN-clause stays sane. */
export const MAX_NOTE_ID_CHARS = 100;

/**
 * The wire's minimal emptiness gate for share creation — the check the
 * SERVER keeps on its own (shares.ts), so a stale client cannot mint a
 * link the current UI would refuse to build. The client's own gate
 * (src/editor/note-projections.ts, noteContentIsEmpty) stays the primary
 * and the finer one; this one refuses only what both sides can agree is
 * nothing:
 *
 *  • html-like types (null/standard/rich) read through a tag strip — a
 *    bare <p></p> or <br> is emptiness wearing markup;
 *  • the structured kinds this wire ships (a task list, a drawing scene)
 *    read their envelope's one payload array — empty array = an empty
 *    note. Unparseable bytes answer NOT empty: content this gate cannot
 *    understand must never become unshareable (the same rule the
 *    client's registry follows for unknown kinds);
 *  • everything else (markdown's source is its own text, unknown future
 *    kinds) is its raw bytes.
 */
export function shareContentIsEmpty(noteType: string | null, content: string): boolean {
  const htmlLike = noteType === null || noteType === 'standard' || noteType === 'rich';
  if (htmlLike) {
    return content.replace(/<[^>]*>/g, '').trim() === '';
  }
  if (noteType === 'tasks' || noteType === 'drawing') {
    // The one fact each envelope guarantees: its payload rides a top-level
    // array. A missing or non-array payload is not this build's empty
    // shape — it stays shareable, same as unparseable JSON.
    try {
      const parsed = JSON.parse(content) as { tasks?: unknown; elements?: unknown } | null;
      const payload = noteType === 'tasks' ? parsed?.tasks : parsed?.elements;
      return Array.isArray(payload) && payload.length === 0;
    } catch {
      return false;
    }
  }
  return content.trim() === '';
}
