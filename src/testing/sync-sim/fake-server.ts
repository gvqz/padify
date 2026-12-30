/**
 * The in-memory v2 notes server the simulator talks to — the REAL server
 * handlers (server/notes.ts handleNotesPut / handleNotesGet) over a REAL
 * SQLite engine (node:sqlite, :memory:) with the real schema and the real
 * boot migrations (server/db.ts applySchema).
 *
 * WHY THE REAL HANDLERS. A re-implemented fake would drift from the server
 * the day either changed: the seq reservation, the lineage guard
 * (builtFromStaleVersion), both recency arms with the server's own
 * received_at witness and skew budget, the trash-clock clamp, the stamped
 * PUT answer — every one of them is a rule the CLIENT depends on, and the
 * only way the simulator can vouch for them is to run them. Nothing about
 * the notes protocol is reimplemented here. What IS fake is everything
 * around the notes routes: HTTP (a Request object built per call), the
 * session (bearer tokens map to the one account), and the clock (the
 * handlers read Date.now() through the simulator's switchboard, so the
 * server's "now" is the simulation's, not the wall clock's).
 *
 * The handlers are loaded through a dynamic import whose specifier is a
 * variable on purpose: the root tsconfig excludes every file that imports
 * the Bun-typed server program, and this module sits under src/ where the
 * root typecheck walks. The module shape is pinned structurally below.
 */

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...args: unknown[]): Record<string, unknown>[];
    run(...args: unknown[]): unknown;
  };
}

/** The slice of server/db.ts's Db the handlers use (structural). */
export interface SimDb {
  kind: string;
  all(sql: string, args?: Array<string | number | null>): Promise<Record<string, unknown>[]>;
  run(sql: string, args?: Array<string | number | null>): Promise<void>;
  runMany(statements: Array<{ sql: string; args?: Array<string | number | null> }>): Promise<void>;
}

export interface ServerUser {
  id: string;
  email: string;
}

/** One PUT row as the client sent it (shared/wire.ts IncomingNoteRow). */
export interface SentRow {
  id: string;
  name: string | null;
  content: string;
  position: number;
  created_at: number;
  updated_at: number;
  deleted: boolean;
  deleted_at?: number | null;
  note_type: string | null;
  base_seq?: number;
}

/** One stamped row of the PUT answer (shared/wire.ts NotesPutV2). */
export interface StampedRow {
  id: string;
  updated_at: number;
  deleted: boolean;
  deleted_at: number | null;
  seq: number;
}

/** The v2 pull answer (shared/wire.ts NotesPullV2). */
export interface PullV2 {
  v: 2;
  rows: StampedRow[];
  order: string[];
  cursor: number;
}

/** A PUT /api/notes request as the server saw it. */
export interface PutEvent {
  readonly kind: 'put';
  readonly device: string;
  readonly rows: readonly SentRow[];
  readonly status: number;
  /** The rows that LANDED — the answer echoed the stamps the client sent
   *  (the client's own `landedHere` tell). A refused write is not here. */
  readonly landed: readonly SentRow[];
  readonly answer: readonly StampedRow[];
}

/** A GET /api/notes pull as the server saw it. */
export interface GetEvent {
  readonly kind: 'get';
  readonly device: string;
  readonly cursor: number;
  readonly rows: readonly StampedRow[];
  readonly order: readonly string[];
}

export type ServerEvent = PutEvent | GetEvent;

interface NotesHandlers {
  handleNotesGet(db: unknown, request: Request, user: unknown): Promise<Response>;
  handleNotesPut(db: unknown, request: Request, user: unknown): Promise<Response>;
}

interface ServerDbModule {
  migrateColumns(db: unknown): Promise<void>;
  migrateRenames(db: unknown): Promise<void>;
  migrateDroppedColumns(db: unknown): Promise<void>;
  migrateSyncCounters(db: unknown): Promise<void>;
  migrateSeqBackfill(db: unknown): Promise<void>;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

async function loadServerModule<T>(file: string): Promise<T> {
  const path = resolve(process.cwd(), 'server', file);
  // A variable specifier: TypeScript must not resolve it (see the header).
  const module = (await import(/* @vite-ignore */ path)) as T;
  return module;
}

/**
 * Applies server/schema.sql the way applySchema does — strip comments,
 * split on semicolons, run each statement — reading the SQL from the repo
 * root (under vitest the server module's import.meta.url is not a file URL,
 * so applySchema itself cannot run here; the migrations it chains run below).
 */
async function applySchemaSql(db: SimDb): Promise<void> {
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

export interface FakeServerOptions {
  /** The one account both devices sign into. */
  readonly user?: ServerUser;
}

export class FakeNotesServer {
  readonly user: ServerUser;
  private readonly sqlite: DatabaseSyncLike;
  private readonly db: SimDb;
  private readonly handlers: NotesHandlers;
  /** Every notes request in arrival order — the monotone-push invariant's
   *  evidence and a scenario's trace. */
  readonly events: ServerEvent[] = [];
  private readonly tokens = new Map<string, string>();

  private constructor(
    sqlite: DatabaseSyncLike,
    db: SimDb,
    handlers: NotesHandlers,
    user: ServerUser,
  ) {
    this.sqlite = sqlite;
    this.db = db;
    this.handlers = handlers;
    this.user = user;
  }

  /** Boots the schema and the migrations exactly as the API does. */
  static async create(options: FakeServerOptions = {}): Promise<FakeNotesServer> {
    const sqlite = new DatabaseSync(':memory:');
    const db: SimDb = {
      kind: 'node:sqlite (sync-sim)',
      async all(sql, args = []) {
        return sqlite.prepare(sql).all(...args);
      },
      async run(sql, args = []) {
        sqlite.prepare(sql).run(...args);
      },
      async runMany(statements) {
        for (const statement of statements) {
          sqlite.prepare(statement.sql).run(...(statement.args ?? []));
        }
      },
    };
    await applySchemaSql(db);
    // The boot migrations, in applySchema's order (server/db.ts).
    const dbModule = await loadServerModule<ServerDbModule>('db.ts');
    await dbModule.migrateColumns(db);
    await dbModule.migrateRenames(db);
    await dbModule.migrateDroppedColumns(db);
    await dbModule.migrateSyncCounters(db);
    await dbModule.migrateSeqBackfill(db);
    const handlers = await loadServerModule<NotesHandlers>('notes.ts');
    const user = options.user ?? { id: 'sim-user', email: 'two-devices@example.test' };
    // The real schema pins notes.user_id to users(id) and node:sqlite
    // enforces it — the account needs its row, as it has in production.
    const columns = sqlite.prepare('pragma table_info(users)').all();
    const names: string[] = [];
    const values: unknown[] = [];
    for (const column of columns) {
      const name = String(column.name);
      if (column.dflt_value !== null && column.dflt_value !== undefined) continue;
      const required = Number(column.notnull) === 1 || name === 'id' || name === 'email';
      if (!required) continue;
      names.push(name);
      values.push(
        name === 'id'
          ? user.id
          : name === 'email'
            ? user.email
            : /int/i.test(String(column.type))
              ? 0
              : '',
      );
    }
    sqlite
      .prepare(
        `insert into users (${names.join(', ')}) values (${names.map(() => '?').join(', ')})`,
      )
      .run(...values);
    return new FakeNotesServer(sqlite, db, handlers, user);
  }

  /** The session a device's sign-in buys: a token naming the device. */
  tokenFor(device: string): string {
    return `sim-token-${device}`;
  }

  deviceOf(token: string | null): string | null {
    if (token === null) {
      return null;
    }
    return this.tokens.get(token) ?? null;
  }

  /**
   * Answers one API call. `device` is the caller's label (its token is
   * registered on sign-in); the body is the parsed JSON of a PUT.
   */
  async handle(
    device: string,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const request = new Request(`http://api.test${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (path === '/api/me' && method === 'GET') {
      return { status: 200, json: { user: this.user } };
    }
    if (path === '/api/auth/signin' && method === 'POST') {
      const token = this.tokenFor(device);
      this.tokens.set(token, device);
      return { status: 200, json: { token, user: this.user } };
    }
    if (path === '/api/auth/signout' && method === 'POST') {
      return { status: 200, json: { ok: true } };
    }
    if (path.startsWith('/api/notes') && method === 'GET') {
      const response = await this.handlers.handleNotesGet(this.db, request, this.user);
      const json = (await response.json()) as Partial<PullV2>;
      const cursor = Number(new URL(request.url).searchParams.get('cursor') ?? 0);
      if (json.v === 2) {
        this.events.push({
          kind: 'get',
          device,
          cursor,
          rows: json.rows ?? [],
          order: json.order ?? [],
        });
      }
      return { status: response.status, json };
    }
    if (path === '/api/notes' && method === 'PUT') {
      const rows = ((body as { rows?: SentRow[] } | undefined)?.rows ?? []) as SentRow[];
      const response = await this.handlers.handleNotesPut(this.db, request, this.user);
      const json = (await response.json()) as { ok?: boolean; rows?: StampedRow[]; error?: string };
      const answer = json.rows ?? [];
      // The client's landedHere tell, computed server-side for the trace:
      // a row that landed answers the stamps the client sent.
      const landed = rows.filter((sent) =>
        answer.some(
          (row) =>
            row.id === sent.id &&
            row.updated_at === sent.updated_at &&
            row.deleted === !!sent.deleted,
        ),
      );
      this.events.push({
        kind: 'put',
        device,
        rows,
        status: response.status,
        landed,
        answer,
      });
      return { status: response.status, json };
    }
    return { status: 404, json: { error: 'Not found (sync simulator).' } };
  }

  /** The notes table, for invariants and failure messages. */
  rows(): Array<Record<string, unknown>> {
    return this.sqlite
      .prepare(
        'select id, name, content, position, deleted, deleted_at, seq, updated_at from notes order by seq asc',
      )
      .all();
  }

  /** The live order the v2 pull would answer. */
  liveOrder(): string[] {
    return this.sqlite
      .prepare('select id from notes where deleted = 0 order by position asc')
      .all()
      .map((row) => String(row.id));
  }

  liveRow(id: string): Record<string, unknown> | undefined {
    return this.sqlite.prepare('select * from notes where id = ?').all(id)[0];
  }

  /** Every PUT the given device made, in arrival order. */
  putsOf(device: string): PutEvent[] {
    return this.events.filter(
      (event): event is PutEvent => event.kind === 'put' && event.device === device,
    );
  }

  /** The latest PUT arrival index overall — a "did anything ship" probe. */
  eventCount(): number {
    return this.events.length;
  }

  dispose(): void {
    this.sqlite.exec('drop table if exists notes');
    this.sqlite.exec('drop table if exists sync_counters');
  }
}
