// @vitest-environment node
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { handleNotesGet, handleNotesPut, sweepTrashedNotes } from '../server/notes';
import type { Db, SqlStatement, SqlValue } from '../server/db';

// The recency guards of PUT /api/notes, evaluated by a REAL SQLite engine
// (SEC-3). The ScriptedDb suites pin the SQL's shape; this file pins its
// VERDICTS — the upsert's WHERE clause is the exact place a client clock
// could veto honest edits forever, so the poison scenario, the stale
// window it must keep refusing, the skew budget and the legacy fallback
// all run against a real engine here, not against string expectations.

// node:sqlite through createRequire: Vite's import analysis (vitest rides
// it) does not carry node:sqlite in its builtin list, and a plain import
// would be resolved as a bare module. The require path sidesteps that;
// the same seam server-music-resolve.test.ts uses.
interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...args: SqlValue[]): Record<string, unknown>[];
    run(...args: SqlValue[]): unknown;
  };
}

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

/** The notes slice of the real schema, receive-time column included. */
const NOTES_SCHEMA = `
create table notes (
  id          text primary key,
  user_id     text not null,
  name        text,
  content     text not null default '',
  position    integer not null default 0,
  created_at  integer not null default 0,
  updated_at  integer not null default 0,
  deleted     integer not null default 0,
  deleted_at  integer,
  note_type   text,
  seq         integer not null default 0,
  received_at integer not null default 0
);
create table sync_counters (
  user_id text primary key,
  value   integer not null default 0
);
`;

/** A fresh in-memory SQLite with the schema, plus the Db seam over it. */
function freshDb(): { db: Db; sqlite: DatabaseSyncLike } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(NOTES_SCHEMA);
  const db: Db = {
    kind: 'node:sqlite (test)',
    async all(sql: string, args: SqlValue[] = []) {
      return sqlite.prepare(sql).all(...(args ?? []));
    },
    async run(sql: string, args: SqlValue[] = []) {
      sqlite.prepare(sql).run(...(args ?? []));
    },
    async runMany(statements: SqlStatement[]) {
      for (const statement of statements) {
        sqlite.prepare(statement.sql).run(...(statement.args ?? []));
      }
    },
  };
  return { db, sqlite };
}

const user = { id: 'user-1', email: 'user@example.test' };

const put = (db: Db, rows: unknown[]) =>
  handleNotesPut(
    db,
    new Request('http://api.test/api/notes', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rows }),
    }),
    user,
  );

const seed = (sqlite: DatabaseSyncLike, row: Record<string, SqlValue>) => {
  const keys = Object.keys(row);
  sqlite
    .prepare(`insert into notes (${keys.join(', ')}) values (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map((key) => row[key]!));
};

const readRow = (sqlite: DatabaseSyncLike, id: string): Record<string, unknown> =>
  sqlite.prepare('select * from notes where id = ?').all(id)[0]!;

const MIN = 60_000;
const NOW = Date.now();

describe('the recency guards on a real SQLite (SEC-3)', async () => {
  it('a clock-poisoned incumbent no longer vetoes honest edits', async () => {
    // The device that wrote this row claimed year 2027. Under the old
    // client-clock-only guard, EVERY later edit from every other device
    // was "strictly older" and refused — the note went to merge review
    // on every sync cycle until someone hand-edited the row.
    const poisoned = NOW + 3 * 365 * 86_400_000;
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      content: 'poisoned bytes',
      updated_at: poisoned,
      deleted: 0,
      seq: 4,
      received_at: NOW - 5 * MIN, // the server saw it arrive five minutes ago
    });

    const response = await put(db, [
      { id: 'n1', content: 'honest edit', updated_at: NOW, deleted: false },
    ]);
    expect(response.status).toBe(200);
    const row = readRow(sqlite, 'n1');
    // The honest edit LANDED: its stamp postdates the incumbent's server
    // receive time, which no client can forge.
    expect(row.content).toBe('honest edit');
    expect(row.updated_at).toBe(NOW);
  });

  it('a poisoned tombstone no longer refuses restores forever', async () => {
    // Same poison, on the delete-race arm: a trashed row stamped year
    // 2027 refused every restore ("strictly older than the delete").
    const poisoned = NOW + 3 * 365 * 86_400_000;
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      content: 'trashed bytes',
      updated_at: poisoned,
      deleted: 1,
      deleted_at: poisoned,
      seq: 4,
      received_at: NOW - 5 * MIN,
    });

    const response = await put(db, [
      { id: 'n1', content: 'trashed bytes', updated_at: NOW, deleted: false },
    ]);
    expect(response.status).toBe(200);
    expect(readRow(sqlite, 'n1').deleted).toBe(0);
  });

  it('the stale-window race is still refused — the witness adds, never loosens', async () => {
    // The race the guard exists for: B's newer bytes confirmed at 10:03,
    // A's stale window (edited 10:00, pushed 10:05) arrives — refused,
    // and the client routes the note to merge review.
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      content: 'confirmed newer bytes',
      updated_at: NOW - 2 * MIN, // B edited two minutes ago
      deleted: 0,
      seq: 4,
      received_at: NOW - MIN, // B's write landed one minute ago
    });

    const response = await put(db, [
      { id: 'n1', content: 'stale window bytes', updated_at: NOW - 5 * MIN, deleted: false },
    ]);
    expect(response.status).toBe(200);
    const row = readRow(sqlite, 'n1');
    expect(row.content).toBe('confirmed newer bytes'); // the stale write stayed out
    expect(row.updated_at).toBe(NOW - 2 * MIN);
    expect(row.seq).toBe(4);
  });

  it('honest skew inside the budget lands — the margin must not manufacture conflicts', async () => {
    // A device whose clock lags the server by ~two minutes edits ten
    // seconds behind another device's write: its stamp is older than the
    // incumbent's client stamp (the old guard refused it outright) but
    // inside the receive-time skew budget, so the write lands. Refusing
    // every modestly-skewed edit would turn those devices into
    // merge-review pumps.
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      content: 'incumbent',
      updated_at: NOW - 100_000, // the incumbent's own client stamp
      deleted: 0,
      seq: 4,
      received_at: NOW, // arrived just now
    });

    const response = await put(db, [
      { id: 'n1', content: 'skewed but honest', updated_at: NOW - 110_000, deleted: false },
    ]);
    expect(response.status).toBe(200);
    expect(readRow(sqlite, 'n1').content).toBe('skewed but honest');
  });

  it('legacy rows (received_at = 0) keep the old client-clock-only shape', async () => {
    // Rows written before the receive-time witness existed must behave
    // exactly as they did — the fallback, never a silent behavior change
    // on migrated data.
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      content: 'legacy incumbent',
      updated_at: NOW - MIN,
      deleted: 0,
      seq: 4,
      received_at: 0,
    });

    const response = await put(db, [
      { id: 'n1', content: 'older than the incumbent', updated_at: NOW - 2 * MIN, deleted: false },
    ]);
    expect(response.status).toBe(200);
    expect(readRow(sqlite, 'n1').content).toBe('legacy incumbent'); // still refused
  });

  it('every successful write stamps its own receive time on the row', async () => {
    const { db, sqlite } = freshDb();
    const before = Date.now();
    await put(db, [{ id: 'n1', content: 'first', updated_at: NOW, deleted: false }]);
    const received = Number(readRow(sqlite, 'n1').received_at);
    expect(received).toBeGreaterThanOrEqual(before);
    expect(received).toBeLessThanOrEqual(Date.now());
  });
});

describe('the lineage guard on a real SQLite (base_seq)', async () => {
  // The two-device handoff the clock arms cannot see: the laptop's words
  // are confirmed (seq 5, arrived half a minute ago); the phone, suspended
  // before its push, resumes with bytes edited BEFORE the laptop's and
  // lands them a minute later. Its stamp is older than the incumbent's but
  // inside the receive-skew band, so the recency guard must let it land
  // (honest skew) — and the laptop's next pull adopted the stale bytes
  // with no copy anywhere. The row names the version it was built from;
  // the seq arbitrates where the clock cannot.
  const seedConfirmed = (): { db: Db; sqlite: DatabaseSyncLike } => {
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      name: null,
      content: 'laptop words',
      updated_at: NOW - 20_000,
      deleted: 0,
      seq: 5,
      received_at: NOW - 30_000,
    });
    return { db, sqlite };
  };

  it('a live row built from an older version is refused inside the skew band — the newer words stay', async () => {
    const { db, sqlite } = seedConfirmed();

    const response = await put(db, [
      {
        id: 'n1',
        content: 'phone words, edited earlier',
        updated_at: NOW - 60_000,
        deleted: false,
        base_seq: 4,
      },
    ]);
    expect(response.status).toBe(200);
    const row = readRow(sqlite, 'n1');
    expect(row.content).toBe('laptop words');
    expect(Number(row.seq)).toBe(5);

    // The refusal tell is the stamped answer: the row that STAYED, with
    // its own stamps — the client keeps the note dirty and merges.
    const answer = (await response.json()) as { rows: Array<Record<string, unknown>> };
    const stamped = answer.rows.find((entry) => entry.id === 'n1')!;
    expect(stamped.updated_at).toBe(NOW - 20_000);
    expect(stamped.seq).toBe(5);
  });

  it('a row built from the stored version lands — the guard reads lineage, not age', async () => {
    const { db, sqlite } = seedConfirmed();

    await put(db, [
      {
        id: 'n1',
        content: 'laptop words, edited again',
        updated_at: NOW,
        deleted: false,
        base_seq: 5,
      },
    ]);
    const row = readRow(sqlite, 'n1');
    expect(row.content).toBe('laptop words, edited again');
    // The counter starts at 0 in this fresh DB (the seed bypassed it): the
    // single writable row reserves number 1.
    expect(Number(row.seq)).toBe(1);
  });

  it('a rename built from an older version is refused too — the name is part of the row', async () => {
    const { db, sqlite } = freshDb();
    seed(sqlite, {
      id: 'n1',
      user_id: user.id,
      name: 'Old title',
      content: 'same words',
      updated_at: NOW - 20_000,
      deleted: 0,
      seq: 5,
      received_at: NOW - 30_000,
    });

    await put(db, [
      {
        id: 'n1',
        name: 'Stale title',
        content: 'same words',
        updated_at: NOW - 60_000,
        deleted: false,
        base_seq: 4,
      },
    ]);
    expect(readRow(sqlite, 'n1').name).toBe('Old title');
  });

  it('identical bytes land regardless of the base — a position drift is not an overwrite', async () => {
    const { db, sqlite } = seedConfirmed();

    await put(db, [
      {
        id: 'n1',
        name: null,
        content: 'laptop words',
        position: 7,
        updated_at: NOW,
        deleted: false,
        base_seq: 1,
      },
    ]);
    const row = readRow(sqlite, 'n1');
    expect(row.content).toBe('laptop words');
    expect(Number(row.position)).toBe(7);
    // The counter starts at 0 in this fresh DB (the seed bypassed it): the
    // single writable row reserves number 1.
    expect(Number(row.seq)).toBe(1);
  });

  it('a row without a base_seq keeps the clock-only rule — a pre-upgrade client', async () => {
    const { db, sqlite } = seedConfirmed();

    await put(db, [
      { id: 'n1', content: 'older stamp, no lineage', updated_at: NOW - 60_000, deleted: false },
    ]);
    expect(readRow(sqlite, 'n1').content).toBe('older stamp, no lineage');
  });

  it('a delete never meets the lineage guard — the delete arms rule as before', async () => {
    const { db, sqlite } = seedConfirmed();

    await put(db, [{ id: 'n1', content: '', updated_at: NOW, deleted: true, base_seq: 1 }]);
    expect(Number(readRow(sqlite, 'n1').deleted)).toBe(1);
  });
});

describe('the trash stamp on a real SQLite — a clock weeks behind', async () => {
  const DAY = 86_400_000;

  it('a fresh delete stamped in the past lands as deleted-now and survives the sweep', async () => {
    // The device's clock runs 40 days behind: it trashes a note NOW and
    // stamps the grave 40 days ago — past the 30-day window. Stored
    // verbatim, this server's next boot and every device's own sweep
    // purged it on sight; the undo the user just had was void everywhere.
    const { db, sqlite } = freshDb();
    const before = Date.now();

    const response = await put(db, [
      {
        id: 'n1',
        content: 'restorable words',
        updated_at: NOW - 40 * DAY,
        deleted: true,
        deleted_at: NOW - 40 * DAY,
      },
    ]);
    expect(response.status).toBe(200);
    const row = readRow(sqlite, 'n1');
    expect(Number(row.deleted)).toBe(1);
    expect(Number(row.deleted_at)).toBeGreaterThanOrEqual(before);

    // The sweep has nothing to retire, and the row is still a tombstone.
    expect(await sweepTrashedNotes(db)).toBe(0);
    expect(readRow(sqlite, 'n1').content).toBe('restorable words');
  });

  it('an honest stamp inside the window is stored verbatim', async () => {
    const { db, sqlite } = freshDb();

    await put(db, [
      {
        id: 'n1',
        content: 'x',
        updated_at: NOW - 5 * DAY,
        deleted: true,
        deleted_at: NOW - 5 * DAY,
      },
    ]);
    expect(Number(readRow(sqlite, 'n1').deleted_at)).toBe(NOW - 5 * DAY);
  });

  it('the stamped answer carries the clamped clock, so every device learns the same window', async () => {
    const { db } = freshDb();

    const response = await put(db, [
      { id: 'n1', content: 'x', updated_at: NOW, deleted: true, deleted_at: NOW - 90 * DAY },
    ]);
    const answer = (await response.json()) as { rows: Array<Record<string, unknown>> };
    expect(answer.rows[0]!.deleted).toBe(true);
    expect(Number(answer.rows[0]!.deleted_at)).toBeGreaterThanOrEqual(NOW);
  });
});

describe('the sequence reservation rides the write batch (no cursor can skip a written row)', () => {
  const pull = (db: Db, cursor: number) =>
    handleNotesGet(db, new Request(`http://api.test/api/notes?v=2&cursor=${cursor}`), user).then(
      async (response) =>
        (await response.json()) as { rows: Array<{ id: string; seq: number }>; cursor: number },
    );
  const live = (id: string, content: string) => ({
    id,
    name: null,
    content,
    position: 0,
    created_at: 1,
    updated_at: NOW,
    deleted: false,
    note_type: null,
  });

  it('the counter increment is the first statement of the SAME runMany batch as the rows', async () => {
    const { db } = freshDb();
    const batches: SqlStatement[][] = [];
    const alls: string[] = [];
    const spied: Db = {
      ...db,
      async all(sql, args) {
        alls.push(sql);
        return db.all(sql, args);
      },
      async runMany(statements) {
        batches.push(statements);
        return db.runMany(statements);
      },
    };
    const answer = await put(spied, [live('a', 'one'), live('b', 'two')]);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { rows: Array<{ id: string; seq: number }> };
    // Contiguous numbers, one batch, the reservation inside it.
    expect(body.rows.map((row) => [row.id, row.seq])).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]![0]!.sql).toContain('sync_counters');
    expect(batches[0]).toHaveLength(3);
    // No stand-alone reservation read remains.
    expect(alls.some((sql) => sql.includes('sync_counters'))).toBe(false);
  });

  it('two devices push back to back — a third device’s cursor pull receives every row', async () => {
    const { db } = freshDb();
    await put(db, [live('a', 'one'), live('b', 'two')]); // device one
    await put(db, [live('c', 'three')]); // device two
    const first = await pull(db, 0);
    expect(first.rows.map((row) => row.id).sort()).toEqual(['a', 'b', 'c']);
    expect(first.cursor).toBe(3);
    // A device that pulled between the two pushes stored cursor 2: the
    // later row is above it and arrives on the next pull.
    const second = await pull(db, 2);
    expect(second.rows.map((row) => row.id)).toEqual(['c']);
    expect(second.cursor).toBe(3);
    expect((await pull(db, 3)).rows).toEqual([]);
  });
});
