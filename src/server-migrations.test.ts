/**
 * The boot migrations, driven for real.
 *
 * The audit's discovery gap: every migration (migrateColumns, the renames,
 * the dropped columns, the counter seeding, the seq backfill) ran only
 * against real old databases — CI always boots fresh SQLite files, so the
 * ALTER paths never executed in CI, and the one schema-drift outage on
 * record is exactly that class. scripts/verify-seq-backfill.ts proved the
 * backfill by hand; this suite wires the same proof into the run that
 * every push pays.
 *
 * The engine gate follows server-note-meter-poison.test.ts's pattern: a
 * real SQLite (node:sqlite unflagged on Node >= 24, bun:sqlite under Bun)
 * against a throwaway FILE, with the server's own adapter shape; where no
 * engine imports, the suite skips and the source stays pinned by the boot
 * order tests. The migrations are the exported (for-test) functions from
 * server/db.ts, driven exactly as applySchema's boot sequence drives them.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  migrateColumns,
  migrateDroppedColumns,
  migrateRenames,
  migrateSeqBackfill,
  migrateSyncCounters,
  type Db,
  type SqlValue,
} from '../server/db';

type DatabaseSyncLike = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...args: unknown[]): Record<string, unknown>;
    all(...args: unknown[]): Record<string, unknown>[];
    run(...args: unknown[]): unknown;
  };
  close(): void;
};

const require = createRequire(import.meta.url);
let engineCtor: (new (path: string) => DatabaseSyncLike) | null = null;
try {
  // node:sqlite through createRequire: Vite's import analysis does not
  // carry node:sqlite in its builtin list, and a plain import would be
  // statically rewritten (the same dodge server/db.ts uses for bun:sqlite).
  ({ DatabaseSync: engineCtor } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike;
  });
} catch {
  engineCtor = null;
}

let dbFile: string;
let raw: DatabaseSyncLike;
let db: Db;

/** The server's local-SQLite adapter shape, over node:sqlite. */
function sqliteDb(): Db {
  return {
    kind: 'node:sqlite (migrations test)',
    async all(sql: string, args: SqlValue[] = []) {
      return raw.prepare(sql).all(...(args ?? [])) as Record<string, unknown>[];
    },
    async run(sql: string, args: SqlValue[] = []) {
      raw.prepare(sql).run(...(args ?? []));
    },
    async runMany(statements) {
      raw.exec('begin');
      try {
        for (const statement of statements) {
          raw.prepare(statement.sql).run(...(statement.args ?? []));
        }
        raw.exec('commit');
      } catch (err) {
        raw.exec('rollback');
        throw err;
      }
    },
    close() {
      raw.close();
    },
  };
}

beforeEach(() => {
  if (!engineCtor) return;
  const dir = mkdtempSync(join(tmpdir(), 'padify-migrations-'));
  dbFile = join(dir, 'migrations.db');
  raw = new engineCtor(dbFile);
  db = sqliteDb();
});

afterAll(() => {
  if (!engineCtor || !dbFile) return;
  db?.close?.();
  rmSync(join(dbFile, '..'), { recursive: true, force: true });
});

/** Applies the server's REAL schema — same strip-and-split applySchema
 *  runs (its URL-relative read does not resolve under vitest's module
 *  transform, so the test reads schema.sql from the repo root itself). */
async function realSchema(): Promise<void> {
  const schema = readFileSync(resolve(process.cwd(), 'server/schema.sql'), 'utf8');
  const statements = schema
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await db.run(statement);
  }
}

describe('the boot migrations against a real SQLite', () => {
  it('applySchema + every migration on a fresh file ends idempotent', async () => {
    if (!engineCtor) return;
    await realSchema();
    // The whole boot sequence, twice — a fresh install's boots. Every
    // migration is a no-op here (nothing to rename, nothing to backfill);
    // a second run must not drift, duplicate counters, or re-stamp.
    await migrateColumns(db);
    await migrateRenames(db);
    await migrateDroppedColumns(db);
    await migrateSyncCounters(db);
    await migrateSeqBackfill(db);
    const firstCounterRows = await db.all('select * from sync_counters');
    const firstNotes = await db.all('select id, seq from notes');

    await migrateColumns(db);
    await migrateRenames(db);
    await migrateDroppedColumns(db);
    await migrateSyncCounters(db);
    await migrateSeqBackfill(db);

    expect(await db.all('select * from sync_counters')).toEqual(firstCounterRows);
    expect(await db.all('select id, seq from notes')).toEqual(firstNotes);
  });

  it('migrateColumns restores a missing required column', async () => {
    if (!engineCtor) return;
    await realSchema();
    // A database that predates `received_at` (SEC-3's server-clock
    // witness): the ALTER path fires, then idempotently stops.
    raw.exec('alter table notes drop column received_at');
    let columns = (await db.all('pragma table_info(notes)')).map((row) => String(row.name));
    expect(columns).not.toContain('received_at');

    await migrateColumns(db);
    columns = (await db.all('pragma table_info(notes)')).map((row) => String(row.name));
    expect(columns).toContain('received_at');

    // Rows written before the column existed carry the default 0 — the
    // recency guard's pre-stamping shape. (The user rides along so the
    // notes.user_id foreign key holds; both rows go with the cleanup.)
    raw.exec(
      `insert into users (id, email, password_hash, created_at) values ('u-pre', 'x@y.z', 'h', 0)`,
    );
    raw.exec(
      `insert into notes (id, user_id, name, content, position, created_at, updated_at, deleted, seq)
       values ('n-pre', 'u-pre', 'old row', 'c', 0, 100, 100, 0, 0)`,
    );
    const row = await db.all(`select received_at from notes where id = 'n-pre'`);
    expect(Number(row[0]?.received_at)).toBe(0);
    raw.exec(`delete from users where id = 'u-pre'`);
  });

  it('migrateRenames carries html to content — once, and never backwards', async () => {
    if (!engineCtor) return;
    // A database created before the typed content model: the notes table
    // speaks `html`. Built by hand (drop the new-shape table first) —
    // exactly the old shape the rename exists for.
    await realSchema();
    raw.exec('alter table notes rename column content to html');
    await db.run('update notes set html = null');

    await migrateRenames(db);
    const columns = (await db.all('pragma table_info(notes)')).map((row) => String(row.name));
    expect(columns).toContain('content');
    expect(columns).not.toContain('html');

    // Idempotent: a second boot on the migrated shape is a no-op.
    await migrateRenames(db);
    const again = (await db.all('pragma table_info(notes)')).map((row) => String(row.name));
    expect(again).toContain('content');
  });

  it('migrateDroppedColumns sheds a dead column', async () => {
    if (!engineCtor) return;
    await realSchema();
    // music_resolutions carried resolved_at before the drop; a database
    // from that era still reports it.
    raw.exec('alter table music_resolutions add column resolved_at integer');
    await migrateDroppedColumns(db);
    const columns = (await db.all('pragma table_info(music_resolutions)')).map((row) =>
      String(row.name),
    );
    expect(columns).not.toContain('resolved_at');
  });

  it('migrateSyncCounters seeds each user from its highest stamped seq', async () => {
    if (!engineCtor) return;
    await realSchema();
    raw.exec(
      `insert into users (id, email, password_hash, created_at) values ('u1', 'a@b.c', 'h', 0)`,
    );
    raw.exec(
      `insert into notes (id, user_id, name, content, position, created_at, updated_at, deleted, seq)
       values
       ('n1', 'u1', 'one', 'c1', 0, 100, 100, 0, 7),
       ('n2', 'u1', 'two', 'c2', 1, 200, 200, 0, 3)`,
    );

    await migrateSyncCounters(db);
    const counters = await db.all(`select value from sync_counters where user_id = 'u1'`);
    // The highest stamped seq, not the latest: a counter seeded below 7
    // would hand out a number a row already owns.
    expect(Number(counters[0]?.value)).toBe(7);

    // Idempotent: re-seeding never lowers the counter (insert or ignore).
    await migrateSyncCounters(db);
    expect(await db.all(`select value from sync_counters where user_id = 'u1'`)).toEqual(counters);
  });

  it('the seq backfill stamps pre-v2 rows above the max, parks the counter, and self-skips forever', async () => {
    if (!engineCtor) return;
    await realSchema();
    raw.exec(
      `insert into users (id, email, password_hash, created_at) values ('u1', 'a@b.c', 'h', 0)`,
    );
    // The pre-v2 shape: two rows a seq-stamping build never wrote (seq 0),
    // one row a stamped build wrote (seq 5), no counter row.
    raw.exec(
      `insert into notes (id, user_id, name, content, position, created_at, updated_at, deleted, seq)
       values
       ('n1', 'u1', 'old one', 'c1', 0, 100, 100, 0, 0),
       ('n2', 'u1', 'old two', 'c2', 1, 200, 200, 0, 0),
       ('n3', 'u1', 'stamped', 'c3', 2, 300, 300, 0, 5)`,
    );

    await migrateSeqBackfill(db);

    const rows = await db.all(`select id, seq from notes where user_id = 'u1' order by id`);
    const seqs = new Map(rows.map((row) => [String(row.id), Number(row.seq)]));
    // Stamped above the user's max, in created_at order, never colliding
    // with the row that already owned a number.
    expect(seqs.get('n3')).toBe(5);
    expect(seqs.get('n1')).toBeGreaterThan(5);
    expect(seqs.get('n2')).toBeGreaterThan(seqs.get('n1')!);
    const counter = await db.all(`select value from sync_counters where user_id = 'u1'`);
    expect(Number(counter[0]?.value)).toBe(seqs.get('n2'));

    // The self-skip (SEC-5/S14): the meta marker lands, and a second run
    // neither re-stamps nor re-reads the whole table. Even a NEW seq-0 row
    // (which only a pre-v2 writer could produce) stays untouched — the
    // backfill's population is fixed by the marker, not re-scanned.
    const marker = await db.all(`select value from meta where key = 'seq_backfill'`);
    expect(marker).toHaveLength(1);
    raw.exec(
      `insert into notes (id, user_id, name, content, position, created_at, updated_at, deleted, seq)
       values ('n-late', 'u1', 'late', 'c', 3, 400, 400, 0, 0)`,
    );
    await migrateSeqBackfill(db);
    const late = await db.all(`select seq from notes where id = 'n-late'`);
    expect(Number(late[0]?.seq)).toBe(0);
    expect(Number((await db.all(`select seq from notes where id = 'n1'`))[0]?.seq)).toBe(
      seqs.get('n1'),
    );
  });
});
