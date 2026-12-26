// @vitest-environment node
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { applySchema } from '../server/db';
import { sweepOrphanAttachments } from '../server/attachments';
import type { Db, Row, SqlStatement, SqlValue } from '../server/db';

// The server's two full-corpus walks, on a REAL SQLite engine (SEC-5):
// the attachment orphan sweep's content scans must stream in keyset
// windows (not one giant in-memory load per hourly pass), and the boot
// seq-backfill must run once — batched updates, then a marker row that
// skips the pass on every boot after.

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

/** A Db over in-memory SQLite that counts the queries matching a probe. */
function countedDb(sqlite: DatabaseSyncLike, probe: string): { db: Db; count(): number } {
  let hits = 0;
  const db: Db = {
    kind: 'node:sqlite (test)',
    async all(sql: string, args: SqlValue[] = []) {
      if (sql.includes(probe)) {
        hits += 1;
      }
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
  return { db, count: () => hits };
}

const SWEEP_NOW = 1_700_000_000_000;
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

describe('the orphan sweep streams its content scans (SEC-5)', () => {
  it('judges refs that sit in later windows — and really walks several windows', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`create table notes (
      id text primary key, user_id text not null, content text not null default '',
      position integer not null default 0, created_at integer not null default 0,
      updated_at integer not null default 0, deleted integer not null default 0,
      note_type text, seq integer not null default 0, received_at integer not null default 0
    )`);
    sqlite.exec(`create table shares (
      token text primary key, user_id text not null, content text not null default '',
      created_at integer not null default 0, expires_at integer not null,
      revoked integer not null default 0, note_type text
    )`);
    sqlite.exec(`create table attachments (
      id text primary key, user_id text not null, size integer not null default 0,
      orphan_since integer
    )`);

    // 250 notes: a reference in the FIRST window, one in the LAST, and a
    // share-snapshot reference between. A batching regression (a window
    // skipped, a keyset that stalls) loses one of these — the sweep
    // would stamp a live attachment's clock and delete it a week later.
    const insert = sqlite.prepare(
      'insert into notes (id, user_id, content) values (?, ?, ?)',
    );
    insert.run('note-1', 'user-1', '![first](padify-att:att-first)');
    for (let i = 2; i <= 249; i++) {
      insert.run(`note-${i}`, 'user-2', `filler ${i}`);
    }
    insert.run('note-250', 'user-1', '![last](padify-att:att-last)');
    sqlite
      .prepare('insert into shares (token, user_id, content, expires_at) values (?, ?, ?, ?)')
      .run('tok', 'user-1', '![shared](padify-att:att-shared)', SWEEP_NOW + 60_000);
    for (const [id, userId, orphanSince] of [
      ['att-first', 'user-1', null],
      ['att-last', 'user-1', null],
      ['att-shared', 'user-1', null],
      ['att-orphan', 'user-1', null],
    ] as Array<[string, string, number | null]>) {
      sqlite
        .prepare('insert into attachments (id, user_id, orphan_since) values (?, ?, ?)')
        .run(id, userId, orphanSince);
    }

    const { db, count } = countedDb(sqlite, 'from notes where rowid');
    const deleted = await sweepOrphanAttachments(db, SWEEP_NOW);

    // 250 notes at a 100-row window: three scans.
    expect(count()).toBe(3);
    expect(deleted).toBe(0); // nothing past grace — the clock only stamps
    const rows = sqlite.prepare('select id, orphan_since from attachments order by id').all();
    expect(rows).toEqual([
      { id: 'att-first', orphan_since: null }, // referenced in window 1
      { id: 'att-last', orphan_since: null }, // referenced in window 3 — the late ref held
      { id: 'att-orphan', orphan_since: SWEEP_NOW }, // unreferenced: stamped, not deleted
      { id: 'att-shared', orphan_since: null }, // the live share is a tenant
    ]);
  });

  it('a past-grace orphan still dies through the batched path', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`create table notes (
      id text primary key, user_id text not null, content text not null default '',
      created_at integer not null default 0, updated_at integer not null default 0,
      deleted integer not null default 0, note_type text,
      seq integer not null default 0, received_at integer not null default 0
    )`);
    sqlite.exec(`create table shares (
      token text primary key, user_id text not null, content text not null default '',
      created_at integer not null default 0, expires_at integer not null,
      revoked integer not null default 0, note_type text
    )`);
    sqlite.exec(`create table attachments (
      id text primary key, user_id text not null, orphan_since integer
    )`);
    sqlite.prepare('insert into notes (id, user_id) values (?, ?)').run('n', 'user-1');
    sqlite
      .prepare('insert into attachments (id, user_id, orphan_since) values (?, ?, ?)')
      .run('att-gone', 'user-1', SWEEP_NOW - GRACE_MS - 1);

    const { db } = countedDb(sqlite, 'from notes where rowid');
    const deleted = await sweepOrphanAttachments(db, SWEEP_NOW);
    expect(deleted).toBe(1);
    expect(sqlite.prepare('select count(*) as n from attachments').all()[0]!.n).toBe(0);
  });
});

describe('the seq backfill runs once, batched (SEC-5/S14)', () => {
  /** The pre-SEC-3 database shape: seq exists, the stamping build wrote
   *  zeros (the rows the backfill exists for), received_at is missing. */
  const OLD_NOTES = `create table notes (
    id text primary key, user_id text not null, name text,
    content text not null default '', position integer not null default 0,
    created_at integer not null default 0, updated_at integer not null default 0,
    deleted integer not null default 0, deleted_at integer,
    note_type text, seq integer not null default 0
  )`;

  it('stamps every seq-0 row, parks the counter, marks completion — then skips', async () => {
    const sqlite = new DatabaseSync(':memory:');
    // sync_counters references users(id), so the owners must exist.
    sqlite.exec(
      'create table users (id text primary key, email text not null unique, password_hash text not null, created_at integer not null)',
    );
    const insertUser = sqlite.prepare(
      'insert into users (id, email, password_hash, created_at) values (?, ?, ?, ?)',
    );
    insertUser.run('user-1', 'u1@example.test', 'h', 0);
    insertUser.run('user-2', 'u2@example.test', 'h', 0);
    sqlite.exec(OLD_NOTES);
    const insert = sqlite.prepare(
      'insert into notes (id, user_id, content, created_at) values (?, ?, ?, ?)',
    );
    insert.run('u1-a', 'user-1', 'a', 3);
    insert.run('u1-b', 'user-1', 'b', 1);
    insert.run('u1-c', 'user-1', 'c', 2);
    insert.run('u2-a', 'user-2', 'a', 5);
    insert.run('u2-b', 'user-2', 'b', 4);

    const { db, count } = countedDb(sqlite, 'select distinct user_id from notes where seq = 0');
    await applySchema(db);

    // First boot: the scan ran, the rows are stamped oldest-first per
    // user, the counters parked at their users' new maxima.
    expect(count()).toBe(1);
    const stamped = sqlite
      .prepare('select id, seq from notes order by user_id, created_at')
      .all() as Row[];
    expect(stamped).toEqual([
      { id: 'u1-b', seq: 1 },
      { id: 'u1-c', seq: 2 },
      { id: 'u1-a', seq: 3 },
      { id: 'u2-b', seq: 1 },
      { id: 'u2-a', seq: 2 },
    ]);
    expect(
      sqlite.prepare('select user_id, value from sync_counters order by user_id').all(),
    ).toEqual([
      { user_id: 'user-1', value: 3 },
      { user_id: 'user-2', value: 2 },
    ]);
    expect(
      sqlite.prepare("select value from meta where key = 'seq_backfill'").all(),
    ).toHaveLength(1);

    // Second boot: the marker skips the whole pass — a fresh seq-0 row
    // (which only pre-v2 builds can write, and none runs anymore) is
    // left untouched rather than re-scanned on every boot forever.
    insert.run('u1-new', 'user-1', 'new', 9);
    await applySchema(db);
    expect(count()).toBe(1); // the discovery scan never ran again
    expect(sqlite.prepare('select seq from notes where id = ?').all('u1-new')).toEqual([
      { seq: 0 },
    ]);
  });
});
