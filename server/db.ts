/**
 * Padify API — database layer.
 *
 * Two interchangeable backends behind one tiny interface, both speaking the
 * same SQLite dialect (so schema and queries are identical):
 *
 *  • Turso (libSQL) over its HTTP API — used when TURSO_DATABASE_URL points
 *    at a libsql://… or https://… database. This is the production path.
 *  • A local SQLite file via bun:sqlite — used when the URL is file:… (or
 *    unset). This is the zero-setup development path; the database lives at
 *    server/local.db and is created on first boot.
 */

export type SqlValue = string | number | null;
export type Row = Record<string, unknown>;

/** One parameterised statement; results are ignored (write path only). */
export interface SqlStatement {
  sql: string;
  args?: SqlValue[];
}

export interface Db {
  all(sql: string, args?: SqlValue[]): Promise<Row[]>;
  run(sql: string, args?: SqlValue[]): Promise<void>;
  /**
   * Executes many statements in as few round-trips as possible — the
   * local backend runs them in ONE transaction; the HTTP backend sends
   * them as one all-or-nothing batch per ~100-statement chunk (a single
   * Turso pipeline request per chunk, so rows land in one network hop
   * instead of one per row — which matters for sync pushes on an
   * always-on host). A call larger than one chunk is several
   * transactions, not one.
   */
  runMany(statements: SqlStatement[]): Promise<void>;
  /** Human-readable kind for boot logs. */
  readonly kind: string;
  /**
   * Releases backend resources (the local file handle). Optional: the
   * HTTP backend holds nothing to release. Called by the shutdown path
   * after in-flight requests have drained.
   */
  close?(): void;
}

// ---------------------------------------------------------------------------
// Turso over HTTP (POST /v2/pipeline)
// ---------------------------------------------------------------------------

interface TursoStmt {
  type: 'execute' | 'close' | 'batch';
  stmt?: { sql: string; args?: unknown[] };
  batch?: { steps: TursoBatchStep[] };
}

/** One statement inside a batch, optionally gated on an earlier step. */
interface TursoBatchStep {
  condition?: { type: 'ok'; step: number } | { type: 'not'; cond: { type: 'ok'; step: number } };
  stmt: { sql: string; args?: unknown[] };
}

interface TursoArg {
  type: 'null' | 'integer' | 'float' | 'text';
  value?: string;
}

/**
 * A cell as the Hrana-over-HTTP pipeline actually delivers it: a typed
 * object, with numbers serialised as strings ("42"), never the bare JSON
 * scalar a naive reading of the API examples suggests. Plain scalars are
 * still accepted defensively so local mocks keep working.
 */
interface HranaCell {
  type: 'null' | 'integer' | 'float' | 'text' | 'blob';
  value?: string;
  base64?: string;
}

/** Hrana cell → plain SqlValue (integer/float become real numbers). */
function fromTursoCell(cell: unknown): SqlValue {
  if (cell === null || cell === undefined) {
    return null;
  }
  if (typeof cell === 'object' && 'type' in (cell as Record<string, unknown>)) {
    const typed = cell as HranaCell;
    if (typed.type === 'null') {
      return null;
    }
    if (typed.type === 'text') {
      return typeof typed.value === 'string' ? typed.value : String(typed.value ?? '');
    }
    if (typed.type === 'integer' || typed.type === 'float') {
      const parsed = Number(typed.value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (typed.type === 'blob') {
      // No table stores BLOBs (attachments are base64 TEXT — see schema);
      // keep the bytes lossless in text form rather than lying with null.
      return typed.base64 ?? null;
    }
    return null;
  }
  if (typeof cell === 'string' || typeof cell === 'number') {
    return cell;
  }
  return null;
}

function toTursoArg(value: SqlValue): TursoArg {
  if (value === null) {
    return { type: 'null' };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value: String(value) };
  }
  return { type: 'text', value };
}

class TursoHttpDb implements Db {
  readonly kind = 'turso';

  /** Stay well under Turso's per-pipeline-request statement limit. */
  private static readonly CHUNK = 100;

  /**
   * Every request funnels through this one fetch. Without a deadline, a
   * wedged Turso connection hangs every request that touches the database
   * forever (Bun.serve has no per-request timeout of its own) — a panel
   * restart becomes the only recovery, and users see a dead API instead
   * of an error they can retry.
   */
  private static readonly REQUEST_TIMEOUT_MS = 10_000;

  constructor(private endpoint: string, private token: string) {}

  private async pipeline(statements: TursoStmt[]): Promise<Row[][]> {
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ requests: statements }),
        signal: AbortSignal.timeout(TursoHttpDb.REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      // AbortSignal.timeout aborts as a DOMException named TimeoutError
      // (older runtimes may surface AbortError) — and DOMException is not
      // an Error subclass in every runtime, so read the name without
      // instanceof. This fetch is never aborted any other way, so both
      // names mean the deadline hit.
      const name = (error as { name?: unknown } | null | undefined)?.name;
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      throw new Error(
        timedOut
          ? `Turso request timed out after ${TursoHttpDb.REQUEST_TIMEOUT_MS / 1000}s`
          : `Turso is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Turso request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const payload = (await response.json()) as {
      results: Array<{
        type: 'ok' | 'error';
        response?: {
          result?: {
            cols?: Array<{ name: string }>;
            rows?: unknown[][];
            /** A batch answer's per-step errors (null where a step
             *  succeeded or was skipped by its condition). */
            step_errors?: Array<{ message?: string } | null>;
          };
        };
        error?: { message: string };
      }>;
    };

    const tables: Row[][] = [];
    for (const result of payload.results ?? []) {
      if (result.type === 'error') {
        throw new Error(`Turso query failed: ${result.error?.message ?? 'unknown error'}`);
      }
      const query = result.response?.result;
      if (!query || !Array.isArray(query.cols)) {
        // A batch answer carries step_results/step_errors instead of a
        // table. runMany ignores step results but must not swallow a
        // FAILED step: the condition chain already rolled the batch back,
        // and this throw is what tells the caller the write did not land
        // (the bare-execute pipeline used to surface the same failure as
        // a top-level error result).
        const stepErrors = query?.step_errors;
        if (Array.isArray(stepErrors)) {
          const failed = stepErrors.find((entry) => entry != null);
          if (failed) {
            throw new Error(`Turso batch statement failed: ${failed.message ?? 'unknown error'}`);
          }
        }
        tables.push([]);
        continue;
      }
      const names = query.cols.map(column => column.name);
      tables.push((query.rows ?? []).map(row => {
        const rowObject: Row = {};
        names.forEach((name, index) => {
          rowObject[name] = fromTursoCell(row[index]);
        });
        return rowObject;
      }));
    }
    return tables;
  }

  async all(sql: string, args: SqlValue[] = []): Promise<Row[]> {
    const [table] = await this.pipeline([
      { type: 'execute', stmt: { sql, args: args.map(toTursoArg) } },
      { type: 'close' }
    ]);
    return table ?? [];
  }

  async run(sql: string, args: SqlValue[] = []): Promise<void> {
    await this.pipeline([
      { type: 'execute', stmt: { sql, args: args.map(toTursoArg) } },
      { type: 'close' }
    ]);
  }

  async runMany(statements: SqlStatement[]): Promise<void> {
    for (let offset = 0; offset < statements.length; offset += TursoHttpDb.CHUNK) {
      const chunk = statements.slice(offset, offset + TursoHttpDb.CHUNK);
      // All-or-nothing per chunk, by the recipe Turso's own protocol doc
      // prescribes: BEGIN runs unconditionally, every statement is
      // chained on the previous step's ok, COMMIT is chained on the last
      // statement, and ROLLBACK runs exactly when COMMIT did not. The
      // condition chain is the load-bearing part — the pipeline does NOT
      // stop at a failed request, so bare BEGIN/…/COMMIT would keep
      // executing the tail statements after a mid-batch error and commit
      // the partial work; here a failure skips every later statement and
      // the ROLLBACK lands instead. (The step_errors scan in pipeline()
      // then surfaces the failure to the caller.)
      const steps: TursoBatchStep[] = [{ stmt: { sql: 'BEGIN' } }];
      chunk.forEach((statement, index) => {
        steps.push({
          condition: { type: 'ok', step: index },
          stmt: { sql: statement.sql, args: (statement.args ?? []).map(toTursoArg) }
        });
      });
      const commitStep = steps.length;
      steps.push({ condition: { type: 'ok', step: commitStep - 1 }, stmt: { sql: 'COMMIT' } });
      steps.push({
        condition: { type: 'not', cond: { type: 'ok', step: commitStep } },
        stmt: { sql: 'ROLLBACK' }
      });
      await this.pipeline([{ type: 'batch', batch: { steps } }, { type: 'close' }]);
    }
  }
}

// ---------------------------------------------------------------------------
// Local SQLite file (bun:sqlite)
// ---------------------------------------------------------------------------

// Type-only: the runtime import stays dynamic (see createDb) so nothing
// bun-specific loads unless the local backend is actually chosen. The
// field is typed as the real Database instead of a hand-rolled structural
// stand-in — the stand-in drifted from bun-types' signatures.
import type { Database } from 'bun:sqlite';

class LocalSqliteDb implements Db {
  readonly kind = 'sqlite-file';

  constructor(private db: Database) {}

  close(): void {
    this.db.close();
  }

  private normalize(args: SqlValue[]): import('bun:sqlite').SQLQueryBindings[] {
    return args.map(value => (value === undefined ? null : value));
  }

  async all(sql: string, args: SqlValue[] = []): Promise<Row[]> {
    return this.db.query(sql).all(...this.normalize(args)) as Row[];
  }

  async run(sql: string, args: SqlValue[] = []): Promise<void> {
    this.db.query(sql).run(...this.normalize(args));
  }

  async runMany(statements: SqlStatement[]): Promise<void> {
    const execute = (): void => {
      for (const statement of statements) {
        this.db.query(statement.sql).run(...this.normalize(statement.args ?? []));
      }
    };
    if (this.db.transaction) {
      this.db.transaction(execute)();
    } else {
      execute();
    }
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export async function createDb(): Promise<Db> {
  const url = (process.env.TURSO_DATABASE_URL ?? '').trim();

  if (/^(libsql|https?|wss?):\/\//i.test(url)) {
    const token = (process.env.TURSO_AUTH_TOKEN ?? '').trim();
    if (!token) {
      throw new Error('TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL points at a Turso database.');
    }
    const httpUrl = url.replace(/^libsql:\/\//i, 'https://').replace(/^wss:\/\//i, 'https://').replace(/\/+$/, '');
    const endpoint = /\/v2\/pipeline$/.test(httpUrl) ? httpUrl : `${httpUrl}/v2/pipeline`;
    console.log(`[padify-api] database: Turso (${httpUrl})`);
    return new TursoHttpDb(endpoint, token);
  }

  if (url && !/^file:/i.test(url)) {
    throw new Error(`Unsupported TURSO_DATABASE_URL: ${url} (expected libsql://, https:// or file:)`);
  }

  // Dev fallback: a local SQLite file next to this source file.
  // The specifier rides a variable so vite's import analysis (vitest loads
  // this module too) leaves it alone — it only resolves under Bun, where
  // this branch actually runs.
  const bunSqlite = 'bun:sqlite';
  const { Database } = await import(/* @vite-ignore */ bunSqlite);
  const { fileURLToPath } = await import('node:url');
  // URL.pathname yields /C:/... on Windows, which SQLite cannot open;
  // fileURLToPath is the OS-correct spelling of the same file URL.
  const file = url ? url.replace(/^file:/i, '') : fileURLToPath(new URL('./local.db', import.meta.url));
  const db = new Database(file, { create: true });
  db.exec('pragma journal_mode = wal;');
  // SQLite needs PRAGMA foreign_keys = ON per-connection to enforce the
  // `references users(id) on delete cascade` clauses on sessions/notes/shares
  // — without this, deleting a user row orphans every dependent row. Turso
  // (libSQL) enforces FKs by default; this matches the local backend to that.
  db.exec('pragma foreign_keys = on;');
  console.log(`[padify-api] database: local SQLite file (${file})`);
  return new LocalSqliteDb(db);
}

/** Applies server/schema.sql (idempotent — every statement is IF NOT EXISTS). */
export async function applySchema(db: Db): Promise<void> {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  // Same Windows pathname trap as the local database above.
  const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
  const schema = readFileSync(schemaPath, 'utf8');
  // Strip comments first (they may contain semicolons), then split.
  const withoutComments = schema.replace(/--[^\n]*/g, '');
  const statements = withoutComments
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean);

  for (const statement of statements) {
    await db.run(statement);
  }

  await migrateColumns(db);
  await migrateRenames(db);
  await migrateDroppedColumns(db);
  await migrateSyncCounters(db);
  await migrateSeqBackfill(db);
}

/**
 * One-time backfill for pre-v2 rows: seq = 0 means "never written by a
 * seq-stamping build", and the v2 pull re-delivers those rows on EVERY
 * cycle (the cursor's reduce can never advance past 0) — a pre-v2 account
 * re-downloads and re-merges its whole corpus every 30 seconds forever.
 * Stamps each user's seq-0 rows from above their highest stamped seq,
 * then parks the user's counter at the new maximum (reserved numbers may
 * only advance).
 *
 * SELF-SKIPPING (SEC-5/S14): the seq-0 discovery is a full-table pass
 * over an expression no index serves — every boot paid it forever, and
 * a large pre-v2 account paid one UPDATE per row over the HTTP backend,
 * a boot-time outage-shaped stall exactly like the 2026-12-01 incident
 * class. The backfill's population is fixed (only pre-v2 builds wrote
 * seq-0 rows; the stamping writes never produce one), so completion
 * lands in the meta table: the first boot backfills, every boot after
 * skips the whole pass. The UPDATEs go out through runMany in batches —
 * one transaction per 100 rows on the HTTP backend, like every other
 * bulk write — instead of one round trip per row.
 */
export async function migrateSeqBackfill(db: Db): Promise<void> {
  const marker = await db.all("select value from meta where key = 'seq_backfill'");
  if (marker.length > 0) {
    return;
  }

  const users = await db.all('select distinct user_id from notes where seq = 0');
  for (const userRow of users) {
    const userId = String(userRow.user_id);
    const maxRows = await db.all(
      'select coalesce(max(seq), 0) as base from notes where user_id = ?',
      [userId]
    );
    const counterRows = await db.all(
      'select value from sync_counters where user_id = ?',
      [userId]
    );
    const maxRow = maxRows[0];
    const counterRow = counterRows[0];
    let seq = Math.max(Number(maxRow?.base) || 0, Number(counterRow?.value) || 0);
    const zeroRows = await db.all(
      'select id from notes where user_id = ? and seq = 0 order by created_at asc',
      [userId]
    );
    // Batched: the statement list is built first (each row's next seq
    // computed in order), then sent as one runMany — on the HTTP backend
    // one all-or-nothing batch per 100-row chunk instead of one round
    // trip per row.
    const statements: SqlStatement[] = [];
    for (const zeroRow of zeroRows) {
      seq += 1;
      statements.push({ sql: 'update notes set seq = ? where id = ?', args: [seq, String(zeroRow.id)] });
    }
    if (statements.length > 0) {
      await db.runMany(statements);
      await db.run(
        `insert into sync_counters (user_id, value) values (?, ?)
         on conflict(user_id) do update set value = excluded.value`,
        [userId, seq]
      );
    }
  }

  await db.run("insert into meta (key, value) values ('seq_backfill', 'done')");
}

/**
 * Column migrations for databases created before a column existed —
 * `create table if not exists` cannot add columns to an existing table.
 * Each entry runs an ALTER TABLE only when PRAGMA reports the column
 * missing, so startup stays idempotent on every database state.
 */
const REQUIRED_COLUMNS: Array<{ table: string; column: string; definition: string }> = [
  // note_type carries the note kind (rich text, a future type, …); null = standard.
  { table: 'notes', column: 'note_type', definition: 'text' },
  // Shares carry the note's type alongside the denormalised content so the
  // public viewer can render by kind (see public/share/share.js).
  { table: 'shares', column: 'note_type', definition: 'text' },
  // Sync v2's per-user change sequence, stamped on every notes write; the
  // default 0 marks rows a seq-stamping build has never written.
  { table: 'notes', column: 'seq', definition: 'integer not null default 0' },
  // The server's own clock at the last write (SEC-3): the recency guard's
  // second, unforgeable witness. Default 0 = a pre-receive-stamping row;
  // the guard falls back to its old client-clock-only shape for those.
  { table: 'notes', column: 'received_at', definition: 'integer not null default 0' },
  // Trash: when a deleted row was trashed (client epoch ms). Null on live
  // rows and on pre-trash tombstones. Nullable, no default — a 0 would be a
  // 1970 timestamp and sweep fresh tombstones on the first boot.
  { table: 'notes', column: 'deleted_at', definition: 'integer' },
  // When a share was revoked — the dead-link sweep's grace clock (see
  // sweepStaleShares). Nullable: live rows and rows revoked before the
  // column existed carry null.
  { table: 'shares', column: 'revoked_at', definition: 'integer' },
  // The orphan sweep's grace clock — the moment the sweep first saw the
  // attachment unreferenced by any of the owner's notes (see
  // sweepOrphanAttachments). Nullable, no default: a 0 would be a 1970
  // stamp, deleting still-referenced bytes on the first post-migration
  // sweep past grace.
  { table: 'attachments', column: 'orphan_since', definition: 'integer' }
];

export async function migrateColumns(db: Db): Promise<void> {
  for (const { table, column, definition } of REQUIRED_COLUMNS) {
    const rows = await db.all(`pragma table_info(${table})`);
    const exists = rows.some(row => String(row.name) === column);
    if (!exists) {
      await db.run(`alter table ${table} add column ${column} ${definition}`);
      console.log(`[padify-api] schema migration: added ${table}.${column}`);
    }
  }
}

/**
 * Column renames for databases created before a rename — `create table if
 * not exists` cannot rename, and rewriting every row through a temp table
 * would be a migration for what SQLite can do in one statement. Each entry
 * renames only when PRAGMA reports the old name present AND the new name
 * absent, so startup stays idempotent on every database state: fresh
 * installs already have the new name (nothing to do), renamed databases
 * have the new name (nothing to do), and a database that somehow ended up
 * with BOTH keeps its `content` and ignores the stale `html` — the
 * application reads by the new name only.
 */
const RENAMED_COLUMNS: Array<{ table: string; from: string; to: string }> = [
  // The note content column was born `html` (that is all the first Padify
  // stored); the typed content model made the name a lie, and it is
  // `content` now — see src/tabs.ts, NoteTab.content.
  { table: 'notes', from: 'html', to: 'content' },
  // Shares carry the same denormalised content; same story.
  { table: 'shares', from: 'html', to: 'content' }
];

export async function migrateRenames(db: Db): Promise<void> {
  for (const { table, from, to } of RENAMED_COLUMNS) {
    const rows = await db.all(`pragma table_info(${table})`);
    const names = new Set(rows.map(row => String(row.name)));
    if (names.has(from) && !names.has(to)) {
      await db.run(`alter table ${table} rename column ${from} to ${to}`);
      console.log(`[padify-api] schema migration: renamed ${table}.${from} -> ${table}.${to}`);
    }
  }
}

/**
 * Columns the schema no longer carries — `create table if not exists`
 * cannot drop them from databases that predate the removal, and a dead
 * column is a lie the schema keeps telling every boot. Each entry drops
 * only when PRAGMA reports the column present, so startup stays idempotent
 * on every database state (fresh installs never had it; dropped ones no
 * longer report it).
 */
const DROPPED_COLUMNS: Array<{ table: string; column: string }> = [
  // Written on every cache row, read by nothing — expires_at already
  // drives both the re-resolve decision and the boot sweep. Carried from
  // the first cache table; dropped 2026-11.
  { table: 'music_resolutions', column: 'resolved_at' }
];

export async function migrateDroppedColumns(db: Db): Promise<void> {
  for (const { table, column } of DROPPED_COLUMNS) {
    const rows = await db.all(`pragma table_info(${table})`);
    const exists = rows.some(row => String(row.name) === column);
    if (exists) {
      await db.run(`alter table ${table} drop column ${column}`);
      console.log(`[padify-api] schema migration: dropped ${table}.${column}`);
    }
  }
}

/**
 * Seeds sync_counters from each user's highest stamped seq, once per user.
 *
 * The reservation in handleNotesPut only ever INCREASES a counter, so the
 * one thing this must guarantee is that no counter starts BELOW the seqs
 * its user already carries — otherwise a reservation could hand out a
 * number a row already owns, and two different versions would tie forever.
 * `insert or ignore` keeps it idempotent: fresh installs seed empty sets
 * (nothing to do), migrated users seed once, and already-seeded boots are
 * untouched no matter how many times it runs. Users who never wrote a
 * stamped row seed at 0 — their first reservation starts the sequence.
 */
export async function migrateSyncCounters(db: Db): Promise<void> {
  await db.run(
    `insert or ignore into sync_counters (user_id, value)
     select user_id, coalesce(max(seq), 0) from notes group by user_id`
  );
}
