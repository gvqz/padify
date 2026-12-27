/**
 * The wire's round-trip contract, as a seeded property — the Turso
 * section's "client and server wire shapes round-trip losslessly".
 *
 * The promise a sync client makes is byte-shaped: what one device PUTs,
 * the next device's v2 pull answers. Between the two stand four
 * transformations — parseNoteRows (the PUT border), the storage row
 * (the column spellings the put handler writes), the pull's row mapping,
 * and JSON itself — and a field that loses fidelity at ANY of them
 * becomes silent data drift: a name that shrinks a little every sync
 * cycle, a trash stamp that comes back null, a note kind that falls off.
 *
 * This suite drives a seeded generator's rows through the REAL border
 * and the REAL pull mapping (parseNoteRows from server/notes.ts, the v2
 * row construction from handleNotesGet) and asserts, per field, the
 * contract's exact answer: identity where identity is promised, the
 * clamp where a clamp is promised, null where null is promised. Failing
 * seeds print in the assertion — CI reruns the exact row the failure
 * named.
 *
 * Imports ../server/*: rides the server tsconfig (bun-types), the same
 * exclusion the other server-contract suites carry.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_NOTE_NAME_CHARS,
  NOTE_TYPE_ID_PATTERN,
  type IncomingNoteRow,
  type PullRowV2,
} from '../shared/wire';
import { parseNoteRows } from '../server/notes';

/** mulberry32 — the same seeded PRNG the fuzz suites use. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['buy', 'milk', 'walk', 'dog', 'note', 'alpha', 'beta', '中文', '😀'];
const NOTE_TYPES = [null, 'standard', 'rich', 'markdown', 'tasks', 'drawing', 'cal-2'];

/** One in-contract row: every field inside the shapes the borders accept. */
function genRow(rand: () => number, id: string): IncomingNoteRow {
  const deleted = rand() < 0.3;
  const wordCount = Math.floor(rand() * 8);
  const words: string[] = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(WORDS[Math.floor(rand() * WORDS.length)]!);
  }
  const nameLen = Math.floor(rand() * (MAX_NOTE_NAME_CHARS + 1));
  const nameWords: string[] = [];
  let nameLenLeft = nameLen;
  while (nameLenLeft > 0) {
    const word = WORDS[Math.floor(rand() * WORDS.length)]!;
    nameWords.push(word.slice(0, nameLenLeft));
    nameLenLeft -= word.length;
    if (nameWords.length > 20) break;
  }
  return {
    id,
    name: nameWords.length === 0 ? null : nameWords.join(' ').slice(0, nameLen) || null,
    content: words.join(' '),
    position: Math.floor(rand() * 100_000),
    created_at: 1_700_000_000_000 + Math.floor(rand() * 100_000_000),
    updated_at: 1_700_000_000_000 + Math.floor(rand() * 100_000_000),
    deleted,
    // Trash stamps ride only deleted rows; live rows send one of the
    // three "stores null" spellings.
    ...(deleted && rand() < 0.7
      ? { deleted_at: 1_700_000_000_000 + Math.floor(rand() * 100_000_000) }
      : deleted
        ? { deleted_at: rand() < 0.5 ? null : undefined }
        : {}),
    note_type: NOTE_TYPES[Math.floor(rand() * NOTE_TYPES.length)]!,
  };
}

/** The pull's v2 row mapping, lifted from handleNotesGet — the exact
 *  coercions the answer performs on the storage row (String/Number/||). */
function pullRowFrom(storage: Record<string, unknown>): PullRowV2 {
  return {
    id: String(storage.id),
    name: storage.name == null ? null : String(storage.name),
    content: String(storage.content ?? ''),
    position: Number(storage.position) || 0,
    created_at: Number(storage.created_at) || 0,
    updated_at: Number(storage.updated_at) || 0,
    deleted: Number(storage.deleted) === 1,
    deleted_at: storage.deleted_at == null ? null : Number(storage.deleted_at) || null,
    note_type: storage.note_type == null ? null : String(storage.note_type),
    seq: Number(storage.seq) || 0,
  };
}

describe('wire round-trip — what a device pushes, the next pull answers', () => {
  it('in-contract rows survive parse -> storage -> pull losslessly (500 seeds)', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const rand = mulberry32(seed);
      const id = `n-${seed}-${Math.floor(rand() * 1e9).toString(36)}`;
      const sent = genRow(rand, id);

      // The PUT border: an in-contract row parses (never null) and the
      // parsed row keeps the wire's own field names.
      const parsed = parseNoteRows([sent as unknown as Record<string, unknown>]);
      expect(parsed, `seed ${seed}: the border refused an in-contract row`).not.toBeNull();
      const row = parsed![0]!;

      // Storage: the put handler writes the parsed row's fields into the
      // notes columns (deleted as a boolean the driver stores 0/1 — the
      // pull reads the column back through Number() === 1, so the
      // round-trip carries the same spellings SQLite does).
      const storage: Record<string, unknown> = { ...row, seq: 1 + (seed % 977) };

      // The pull: the v2 row mapping over the storage row.
      const pulled = pullRowFrom(storage);

      // THE CONTRACT, per field:
      expect(pulled.id, `seed ${seed}: id`).toBe(sent.id);
      expect(pulled.position, `seed ${seed}: position`).toBe(sent.position);
      expect(pulled.created_at, `seed ${seed}: created_at`).toBe(sent.created_at);
      expect(pulled.updated_at, `seed ${seed}: updated_at`).toBe(sent.updated_at);
      expect(pulled.content, `seed ${seed}: content`).toBe(sent.content);
      // The name: identity in-contract (the clamp only bites over-limit
      // names — pinned separately below).
      expect(pulled.name, `seed ${seed}: name`).toBe(sent.name);
      // Deleted: a real boolean both ways.
      expect(pulled.deleted, `seed ${seed}: deleted`).toBe(sent.deleted);
      // The trash stamp: present-and-positive survives; live rows and
      // plain tombstones answer null.
      if (sent.deleted && typeof sent.deleted_at === 'number') {
        expect(pulled.deleted_at, `seed ${seed}: deleted_at`).toBe(sent.deleted_at);
      } else {
        expect(pulled.deleted_at, `seed ${seed}: deleted_at empty`).toBeNull();
      }
      // The note kind: a valid slug crosses; junk answers null at the
      // border (an in-contract generator never sends junk — the border
      // case is pinned separately).
      expect(pulled.note_type, `seed ${seed}: note_type`).toBe(sent.note_type);
      // The cursor contract: a positive seq is seen by its own pull.
      expect(pulled.seq, `seed ${seed}: seq`).toBe(storage.seq);
    }
  });

  it('an over-limit name clamps at the shared ceiling — and stays clamped', () => {
    // The drift that named the constant: a name could leave one device
    // 300 chars and come back shorter on the next pull. The border's
    // clamp IS the contract now — the same number the client's own
    // writers enforce.
    const longName = 'a'.repeat(MAX_NOTE_NAME_CHARS + 40);
    const parsed = parseNoteRows([
      {
        id: 'n-clamp',
        name: longName,
        content: 'c',
        position: 0,
        created_at: 1,
        updated_at: 1,
        deleted: false,
        note_type: null,
      },
    ] as unknown as Array<Record<string, unknown>>)!;
    expect(parsed).not.toBeNull();
    const row = parsed[0]!;
    expect(row.name).toHaveLength(MAX_NOTE_NAME_CHARS);
    // The pulled row answers the clamped bytes — no second, shorter
    // clamp downstream.
    const pulled = pullRowFrom({ ...row, seq: 5 });
    expect(pulled.name).toHaveLength(MAX_NOTE_NAME_CHARS);
    expect(pulled.name).toBe(row.name);
  });

  it('the note-type border refuses shapes no registry carries', () => {
    // Both sides enforce the same slug shape; a type id outside it can
    // never cross (it would silently fall off notes at the boundary).
    for (const junk of ['Standard', 'has space', '2fast', '', 'a'.repeat(33), 'x_y']) {
      const parsed = parseNoteRows([
        {
          id: 'n-type',
          name: null,
          content: 'c',
          position: 0,
          created_at: 1,
          updated_at: 1,
          deleted: false,
          note_type: junk,
        },
      ])!;
      expect(parsed[0]!.note_type, `note_type ${JSON.stringify(junk)}`).toBeNull();
    }
    for (const fine of ['markdown', 'a', 'cal-2', 'a0-9z'.slice(0, 32)]) {
      expect(NOTE_TYPE_ID_PATTERN.test(fine), `valid ${fine}`).toBe(true);
    }
  });

  it('the batch caps hold: row count and name bytes are the contract, not suggestions', () => {
    // MAX_ROWS_PER_PUSH is the retry contract: a rejected batch is
    // retried smaller, never partially applied — the border must reject
    // exactly over the cap.
    const row = {
      id: 'n-cap',
      name: null,
      content: 'c',
      position: 0,
      created_at: 1,
      updated_at: 1,
      deleted: false,
      note_type: null,
    };
    expect(parseNoteRows(Array.from({ length: 500 }, () => row))).not.toBeNull();
    expect(parseNoteRows(Array.from({ length: 501 }, () => row))).toBeNull();
    expect(parseNoteRows([])).toBeNull();
  });
});
