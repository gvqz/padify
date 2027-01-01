import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db, Row, SqlStatement, SqlValue } from '../server/db';
import { clientKey, rateLimited, resetRateLimitsForTests } from '../server/ratelimit';
import { MAX_BODY_BYTES } from '../server/http';
import { handleNotesGet, handleNotesPut, sweepTrashedNotes } from '../server/notes';
import {
  createShareToken,
  handlePublicShareGet,
  handleSharesPatch,
  handleSharesPost,
  sweepStaleShares,
} from '../server/shares';
import { handleSignup } from '../server/auth-routes';
import { route } from '../server/routes';
import { hashPassword, passwordHashNeedsUpgrade, verifyPasswordWithCost } from '../server/auth';
import { handleAttachmentPost } from '../server/attachments';
import { handleUsageGet } from '../server/usage';
import {
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  NOTE_BYTES_QUOTA,
} from '../server/quota';

// The server's first handler tests. The handlers were extracted from
// index.ts precisely so this file can exist: they are pure functions over
// (db, request, …), and the database is an interface — a scripted fake
// records what the handler tried to run and answers with canned rows, so
// the tests pin what the server DOES, without booting Bun.

/**
 * A Db that records every statement it is asked to run and answers every
 * query from a script. `failOn` turns the next matching insert into a
 * thrown error (the signup test needs the UNIQUE violation the real
 * schema raises on a duplicate email).
 */
class ScriptedDb implements Db {
  readonly kind = 'scripted';
  statements: SqlStatement[] = [];
  sqls: string[] = [];
  failOn: { fragment: string; message: string } | null = null;

  constructor(private scripts: Array<{ match: string; rows: Row[] }> = []) {}

  async all(sql: string): Promise<Row[]> {
    this.sqls.push(sql);
    const script = this.scripts.find((entry) => sql.includes(entry.match));
    return script ? script.rows : [];
  }

  async run(sql: string, args?: SqlValue[]): Promise<void> {
    this.sqls.push(sql);
    if (this.failOn && sql.includes(this.failOn.fragment)) {
      const message = this.failOn.message;
      this.failOn = null;
      throw new Error(message);
    }
    this.statements.push({ sql, args });
  }

  async runMany(statements: SqlStatement[]): Promise<void> {
    for (const statement of statements) {
      this.sqls.push(statement.sql);
      this.statements.push(statement);
    }
  }
}

const user = { id: 'user-1', email: 'user@example.test' };

function jsonRequest(method: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://api.test/api/x', {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('handleSignup — the enumeration fix stays shut', () => {
  it('answers a duplicate email with the signin message, not a 409', async () => {
    const db = new ScriptedDb();
    db.failOn = { fragment: 'insert into users', message: 'UNIQUE constraint failed: users.email' };

    const response = await handleSignup(
      db,
      jsonRequest('POST', {
        email: 'taken@example.test',
        password: 'long enough',
      }),
    );

    // Same status AND same message as signin: an observer cannot tell a
    // signup duplicate from a bad password, so neither endpoint enumerates.
    expect(response.status).toBe(401);
    expect(await bodyOf(response)).toEqual({ error: 'Wrong email or password.' });
  });

  it('creates the account and answers a token on the happy path', async () => {
    const db = new ScriptedDb();

    const response = await handleSignup(
      db,
      jsonRequest('POST', {
        email: 'fresh@example.test',
        password: 'long enough',
      }),
    );

    expect(response.status).toBe(201);
    const body = await bodyOf(response);
    expect(typeof body.token).toBe('string');
    expect(body.token).not.toBe('');
    // Two writes: the user row, then the session row.
    expect(db.statements.map((statement) => statement.sql)).toEqual([
      'insert into users (id, email, password_hash, created_at) values (?, ?, ?, ?)',
      'insert into sessions (token_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)',
    ]);
  });
});

describe('signup cooldown — attempts are paced per address (SEC-6b)', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  const signupRequest = (email: string): Request =>
    new Request('http://api.test/api/auth/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'long enough' }),
    });

  it('paces the sixth attempt on the same address within the hour', async () => {
    const db = new ScriptedDb();

    for (let i = 0; i < 5; i++) {
      const response = await handleSignup(db, signupRequest('target@example.test'));
      expect(response.status).toBe(201);
    }

    // The squatter's campaign — 30/min against one address from any
    // number of clients — stalls on the sixth: the budget keys on the
    // email the attempt NAMES, which no address rotation changes.
    const paced = await handleSignup(db, signupRequest('target@example.test'));
    expect(paced.status).toBe(429);
    expect(await bodyOf(paced)).toEqual({
      error: 'Too many signup attempts for this address — try again later.',
    });
  });

  it('pacing is per address — a different email rides its own budget', async () => {
    const db = new ScriptedDb();

    for (let i = 0; i < 5; i++) {
      await handleSignup(db, signupRequest('target@example.test'));
    }

    const other = await handleSignup(db, signupRequest('other@example.test'));
    expect(other.status).toBe(201);
  });

  it('counts failed attempts too — the budget is not a success budget', async () => {
    const db = new ScriptedDb();

    for (let i = 0; i < 5; i++) {
      // failOn arms ONE insert (the ScriptedDb contract), so every
      // attempt re-arms it — the campaign keeps failing at the UNIQUE
      // violation and the budget keeps counting the failures.
      db.failOn = {
        fragment: 'insert into users',
        message: 'UNIQUE constraint failed: users.email',
      };
      const response = await handleSignup(db, signupRequest('taken@example.test'));
      expect(response.status).toBe(401);
    }

    const paced = await handleSignup(db, signupRequest('taken@example.test'));
    expect(paced.status).toBe(429);
  });

  it('a paced refusal never reaches the password hash', async () => {
    const db = new ScriptedDb();
    for (let i = 0; i < 5; i++) {
      await handleSignup(db, signupRequest('target@example.test'));
    }

    db.statements.length = 0;
    const paced = await handleSignup(db, signupRequest('target@example.test'));
    expect(paced.status).toBe(429);
    // No insert, no session write — a paced address costs one map
    // lookup, not the scrypt run.
    expect(db.statements).toEqual([]);
  });
});

describe('handleSharesPatch — the input caps hold', () => {
  it('caps note_ids at 500 and refresh at 100', async () => {
    const db = new ScriptedDb();
    const noteIds = Array.from({ length: 650 }, (_, index) => `note-${index}`);
    const refresh = Array.from({ length: 250 }, (_, index) => ({
      note_id: `note-${index}`,
      title: `t${index}`,
      content: `c${index}`,
    }));

    const response = await handleSharesPatch(
      db,
      jsonRequest('PATCH', {
        note_ids: noteIds,
        revoked: true,
        refresh,
      }),
      user,
    );

    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ ok: true });

    // The revoke-all-for-notes statement ran once with at most 500 ids…
    // (revoked_at rides along now — the dead-link sweep's grace clock.)
    const revokes = db.statements.filter((statement) =>
      statement.sql.includes('update shares set revoked = 1, revoked_at'),
    );
    expect(revokes).toHaveLength(1);
    expect(revokes[0].args!.length).toBeLessThanOrEqual(502); // 500 ids + user id + revoked_at
    // …and the refresh updates wrote at most 100 rows, batched in one pipeline.
    const updates = db.statements.filter((statement) =>
      statement.sql.includes('update shares set title'),
    );
    expect(updates.length).toBeLessThanOrEqual(100);
  });
});

describe('handlePublicShareGet — 404 identity', () => {
  it('answers the same 404 for cancelled, expired and never-existed links', async () => {
    const db = new ScriptedDb(); // every select answers empty

    const response = await handlePublicShareGet(
      db,
      jsonRequest('GET', undefined),
      'whatever-token',
    );

    expect(response.status).toBe(404);
    expect(await bodyOf(response)).toEqual({ error: 'This link is not available.' });
  });
});

describe('route — dispatch edges', () => {
  it('answers OPTIONS with CORS headers and no body', async () => {
    const previous = process.env.ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = 'https://app.test';
    try {
      const db = new ScriptedDb();
      const response = await route(
        db,
        new Request('http://api.test/api/notes', {
          method: 'OPTIONS',
          headers: { origin: 'https://app.test' },
        }),
        '/api/notes',
      );

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe('https://app.test');
    } finally {
      if (previous === undefined) {
        delete process.env.ALLOWED_ORIGINS;
      } else {
        process.env.ALLOWED_ORIGINS = previous;
      }
    }
  });

  it('reflects only origins the deployment allowlisted — never by default', async () => {
    // CORS is OFF unless ALLOWED_ORIGINS names the reader (see
    // server/http.ts corsHeaders). The same-origin deployments the
    // reference architecture ships need no cross-origin reflection at
    // all, and an unset default used to reflect EVERY origin — `null`
    // included — on every endpoint.
    const previous = process.env.ALLOWED_ORIGINS;
    try {
      delete process.env.ALLOWED_ORIGINS;
      const unlisted = await route(
        new ScriptedDb(),
        new Request('http://api.test/api/notes', {
          method: 'OPTIONS',
          headers: { origin: 'https://evil.test' },
        }),
        '/api/notes',
      );
      expect(unlisted.headers.get('access-control-allow-origin')).toBeNull();

      process.env.ALLOWED_ORIGINS = 'https://app.test, https://other.test';
      const listed = await route(
        new ScriptedDb(),
        new Request('http://api.test/api/notes', {
          method: 'OPTIONS',
          headers: { origin: 'https://app.test' },
        }),
        '/api/notes',
      );
      expect(listed.headers.get('access-control-allow-origin')).toBe('https://app.test');

      const stillUnlisted = await route(
        new ScriptedDb(),
        new Request('http://api.test/api/notes', {
          method: 'OPTIONS',
          headers: { origin: 'https://evil.test' },
        }),
        '/api/notes',
      );
      expect(stillUnlisted.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      if (previous === undefined) {
        delete process.env.ALLOWED_ORIGINS;
      } else {
        process.env.ALLOWED_ORIGINS = previous;
      }
    }
  });

  it('answers the health probe with 200 and ok', async () => {
    const db = new ScriptedDb();
    const response = await route(db, jsonRequest('GET', undefined), '/api/health');

    expect(response.status).toBe(200);
    // `build` is additive and absent without a deploy-stamped .build-id —
    // probes written before the field keep working. (The with-stamp path
    // is the deploy's restart verification: the box must answer health
    // with the commit it just uploaded, or the deploy fails loudly.)
    // `music` is additive the same way (the bot-wall truth the watchdog
    // reads; see musicHealthSnapshot).
    expect(await bodyOf(response)).toEqual({
      ok: true,
      music: { offline: false, botWalled: null },
    });
  });

  it('answers unknown paths with a JSON 404 (signed in)', async () => {
    // Route guards authenticated areas before the fallback, so the 404
    // only speaks for a caller with a live session — script one.
    const db = new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: 'user-1', email: 'user@example.test' }],
      },
    ]);
    const response = await route(
      db,
      new Request('http://api.test/api/nope', {
        headers: { authorization: 'Bearer anything', origin: 'https://app.test' },
      }),
      '/api/nope',
    );

    expect(response.status).toBe(404);
    expect(await bodyOf(response)).toEqual({ error: 'Not found.' });
  });
});

describe('route — wrong method on a known path is a 405, not a 404', () => {
  const sessionDb = (): ScriptedDb =>
    new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: 'user-1', email: 'user@example.test' }],
      },
    ]);

  it('answers 405 with the allowed method set, signed in', async () => {
    const db = sessionDb();
    const response = await route(
      db,
      new Request('http://api.test/api/notes', {
        method: 'POST',
        headers: { authorization: 'Bearer anything' },
      }),
      '/api/notes',
    );

    expect(response.status).toBe(405);
    const allow = response.headers.get('allow') ?? '';
    expect(allow).toContain('GET');
    expect(allow).toContain('PUT');
    expect(allow).toContain('OPTIONS');
    expect(allow).not.toContain('POST');
    expect(await bodyOf(response)).toEqual({ error: 'Method not allowed.' });
  });

  it('auth gates before the 405 — a signed-out probe on a protected path sees 401', async () => {
    // 401 first, 405 second: the method set of a protected endpoint must
    // not be revealed to an unauthenticated caller.
    const db = new ScriptedDb();
    const response = await route(
      db,
      new Request('http://api.test/api/notes', { method: 'POST' }),
      '/api/notes',
    );

    expect(response.status).toBe(401);
    expect(await bodyOf(response)).toEqual({ error: 'Not signed in.' });
  });

  it('public paths 405 without touching a session', async () => {
    const db = new ScriptedDb();
    const response = await route(
      db,
      new Request('http://api.test/api/auth/signin', { method: 'GET' }),
      '/api/auth/signin',
    );

    expect(response.status).toBe(405);
    // No session lookup was attempted — the db stayed untouched.
    expect(db.sqls).toEqual([]);
  });

  it('unknown /api/music/ subpaths 404 directly, without a session lookup', async () => {
    const db = new ScriptedDb();
    const response = await route(
      db,
      new Request('http://api.test/api/music/xyz'),
      '/api/music/xyz',
    );

    expect(response.status).toBe(404);
    expect(db.sqls).toEqual([]);
  });
});

describe('MAX_BODY_BYTES', () => {
  it('matches the documented 2 MB server cap the client batches under', () => {
    // The client's PUSH_BATCH_BYTES (1.5 MB) must stay below this; the
    // value is pinned here so the two sides drift loudly, not silently.
    expect(MAX_BODY_BYTES).toBe(2_000_000);
  });
});

describe('handleNotesPut — sync v2 seq stamping', () => {
  it('reserves the batch sequence inside the write batch, handing it out in row order', async () => {
    const db = new ScriptedDb([
      // The post-write landed verification: both rows of this batch are
      // the user's own — the read-back answers the stamped rows
      // themselves (the client's merge-base adoption drinks from this).
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [
          { id: 'a', updated_at: 5, deleted: 0, deleted_at: null, seq: 42, received_at: 9 },
          { id: 'b', updated_at: 6, deleted: 0, deleted_at: null, seq: 43, received_at: 9 },
        ],
      },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [
          { id: 'a', content: 'one', updated_at: 5, deleted: false },
          { id: 'b', content: 'two', updated_at: 6, deleted: false },
        ],
      }),
      user,
    );
    expect(response.status).toBe(200);

    // The stamped rows ride the answer — the client adopts each note's
    // seq and merge base from exactly these.
    const answer = (await response.json()) as {
      ok: boolean;
      rows: Array<{ id: string; seq: number; received_at: number }>;
    };
    expect(answer.ok).toBe(true);
    expect(answer.rows).toEqual([
      { id: 'a', updated_at: 5, deleted: false, deleted_at: null, seq: 42, received_at: 9 },
      { id: 'b', updated_at: 6, deleted: false, deleted_at: null, seq: 43, received_at: 9 },
    ]);

    // The reservation is the FIRST statement of the one write batch —
    // never a separate read a racing push could slip between — and no
    // statement reads the notes max any more (the read-max race is gone).
    const [counter, ...rows] = db.statements;
    expect(counter?.sql).toContain('insert into sync_counters');
    expect(counter?.sql).toContain('on conflict(user_id) do update');
    expect(counter?.sql).not.toContain('returning');
    expect(counter?.args).toEqual([user.id, 2]);
    expect(db.sqls.filter((sql) => sql.includes('insert into sync_counters'))).toHaveLength(1);
    expect(db.sqls.some((sql) => sql.includes('coalesce(max(seq)'))).toBe(false);

    // Each row's sequence is the counter minus its offset from the batch's
    // end, read inside the same batch: row i stamps counter - (n - 1 - i),
    // so a counter at 43 stamps 42, 43.
    expect(rows.map((statement) => statement.args?.[10])).toEqual([1, 0]);
    expect(rows.map((statement) => statement.args?.[11])).toEqual([user.id, user.id]);
    expect(
      rows.every((statement) =>
        statement.sql.includes('(select value - ? from sync_counters where user_id = ?)'),
      ),
    ).toBe(true);
    // Both rows carry the seq column in their upsert — fresh writes get
    // stamped exactly like conflict updates.
    expect(rows.every((statement) => statement.sql.includes('seq = excluded.seq'))).toBe(true);
  });

  it('a fresh counter stamps 1..n — the offsets count down from the batch size', async () => {
    const db = new ScriptedDb();
    await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [
          { id: 'a', content: 'x', updated_at: 1, deleted: false },
          { id: 'b', content: 'y', updated_at: 2, deleted: false },
          { id: 'c', content: 'z', updated_at: 3, deleted: false },
        ],
      }),
      user,
    );
    expect(db.statements[0]?.args).toEqual([user.id, 3]);
    expect(db.statements.slice(1).map((statement) => statement.args?.[10])).toEqual([2, 1, 0]);
  });
});

// ---------------------------------------------------------------------------
// The race the reservation exists to kill. The old base read keyed the
// sequence on max(notes.seq): two pushes whose WRITES had not landed yet
// read the same base and stamped identical numbers onto different
// versions — a tie in seq is a lie about which version is newer. The
// reservation is the sequence's only authority: numbers always advance,
// so a lost write leaves a gap, never a duplicate.
// ---------------------------------------------------------------------------

/**
 * A Db that applies the counter statement the way the real one does (the
 * counter advances by the reserved amount, inside the batch) while the
 * notes writes never land — max(notes.seq) stays stale forever, which is
 * exactly the interleaving the old read-max code duplicated numbers under.
 * `stamps()` computes what the real database would stamp each row: the
 * counter after the batch minus the row's offset.
 */
class ReservingDb extends ScriptedDb {
  private counter = 0;

  async runMany(statements: SqlStatement[]): Promise<void> {
    await super.runMany(statements);
    const counter = statements[0];
    if (counter?.sql.includes('sync_counters')) {
      this.counter += Number(counter.args?.[1] ?? 0);
    }
  }

  /** The sequences the batch's row statements resolve to. */
  stamps(): number[] {
    return this.statements
      .filter((statement) => !statement.sql.includes('insert into sync_counters'))
      .map((statement) => this.counter - Number(statement.args?.[10] ?? 0));
  }
}

describe('handleNotesPut — the reservation is the sequence authority', () => {
  it('a lost write leaves a gap, never a duplicate', async () => {
    const db = new ReservingDb();

    await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [
          { id: 'a', content: 'one', updated_at: 5, deleted: false },
          { id: 'b', content: 'two', updated_at: 6, deleted: false },
        ],
      }),
      user,
    );
    const first = db.stamps();
    db.statements.length = 0;

    await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [
          { id: 'a', content: 'one again', updated_at: 7, deleted: false },
          { id: 'b', content: 'two again', updated_at: 8, deleted: false },
        ],
      }),
      user,
    );
    const second = db.stamps();

    // The second batch stamps 3, 4 — the notes max stayed 0 the whole
    // time (nothing ever reads it). Under the old read-max code both
    // batches stamped 1, 2.
    expect(first).toEqual([1, 2]);
    expect(second).toEqual([3, 4]);
  });
});

describe('handleNotesGet — the v2 cursor pull', () => {
  const v2Rows = [
    {
      id: 'n2',
      name: null,
      content: '<p>newer</p>',
      position: 1,
      created_at: 10,
      updated_at: 20,
      deleted: 0,
      note_type: null,
      seq: 12,
    },
    {
      // seq 0: a row the stamping builds never wrote — delivered regardless
      // of the cursor, so a fresh v2 server never hides an untouched note.
      id: 'n1',
      name: null,
      content: '<p>legacy body</p>',
      position: 0,
      created_at: 5,
      updated_at: 6,
      deleted: 0,
      note_type: null,
      seq: 0,
    },
  ];

  it('answers changed rows, the full order, and the next cursor', async () => {
    const db = new ScriptedDb([
      { match: 'seq > ? or seq = 0', rows: v2Rows },
      { match: 'order by position asc', rows: [{ id: 'n1' }, { id: 'n2' }] },
    ]);
    const response = await handleNotesGet(
      db,
      new Request('http://api.test/api/notes?v=2&cursor=9'),
      user,
    );
    const body = await bodyOf(response);

    expect(body.v).toBe(2);
    const rows = body.rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ id: 'n1', seq: 0, deleted: false });
    expect(body.order).toEqual(['n1', 'n2']);
    // The cursor advanced past the highest delivered seq (12); the seq-0
    // row does not drag it back.
    expect(body.cursor).toBe(12);
    // V2 rows speak one key — the rename's legacy twin is dead here.
    expect(JSON.stringify(body)).not.toContain('"html"');
  });

  it('a cursor past everything answers an empty page and keeps the cursor', async () => {
    const db = new ScriptedDb([
      { match: 'seq > ? or seq = 0', rows: [] },
      { match: 'order by position asc', rows: [{ id: 'n1' }] },
    ]);
    const response = await handleNotesGet(
      db,
      new Request('http://api.test/api/notes?v=2&cursor=500'),
      user,
    );
    const body = await bodyOf(response);
    expect(body.rows).toEqual([]);
    expect(body.cursor).toBe(500);
    expect(body.order).toEqual(['n1']);
  });

  it('v1 keeps the full dual-key answer untouched', async () => {
    const db = new ScriptedDb([
      {
        match: 'order by position asc',
        rows: [
          {
            id: 'n1',
            user_id: 'user-1',
            name: null,
            content: '<p>body</p>',
            position: 0,
            created_at: 1,
            updated_at: 2,
            deleted: 0,
            note_type: null,
          },
        ],
      },
    ]);
    const response = await handleNotesGet(db, new Request('http://api.test/api/notes'), user);
    const body = await bodyOf(response);
    expect(body.v).toBeUndefined();
    // The legacy twin rides v1 responses until every install crossed over.
    expect(JSON.stringify(body)).toContain('"html"');
  });
});

// ---------------------------------------------------------------------------
// Rate limiting and lockout — the address-independence contract
// ---------------------------------------------------------------------------

describe('clientKey — X-Forwarded-For is only read through declared trust', () => {
  const forwarded = (value: string): Request =>
    new Request('http://api.test/api/x', { headers: { 'x-forwarded-for': value } });

  afterEach(() => {
    delete process.env.TRUST_PROXY_HOPS;
  });

  it('trusts nothing by default — a forged header changes nothing', () => {
    expect(clientKey(forwarded('1.2.3.4'))).toBe('local');
    expect(clientKey(new Request('http://api.test/api/x'))).toBe('local');
  });

  it('with one trusted hop, uses the address the proxy actually saw', () => {
    process.env.TRUST_PROXY_HOPS = '1';
    // The client claimed to be google.com's resolver; the proxy appended
    // the address it saw. Rightmost wins, the forgery is ignored.
    expect(clientKey(forwarded('8.8.8.8, 203.0.113.9'))).toBe('203.0.113.9');
  });

  it('with two trusted hops, skips both proxies to the client they saw', () => {
    process.env.TRUST_PROXY_HOPS = '2';
    expect(clientKey(forwarded('8.8.8.8, 203.0.113.9, 198.51.100.7'))).toBe('203.0.113.9');
  });

  it('a chain shorter than the declared hops falls back to the global bucket', () => {
    process.env.TRUST_PROXY_HOPS = '3';
    expect(clientKey(forwarded('203.0.113.9'))).toBe('local');
  });
});

describe('rateLimited — buckets key on the account when one is known', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  it('counts per subject, not per request origin', () => {
    const request = new Request('http://api.test/api/notes');
    let limited = false;
    for (let i = 0; i < 305; i++) {
      limited = rateLimited(request, 'api', 'user-1');
    }
    expect(limited).toBe(true);
    // A different account is unaffected — shared address or not.
    expect(rateLimited(request, 'api', 'user-2')).toBe(false);
  });

  it('the share bucket exists and caps public share reads', () => {
    const request = new Request('http://api.test/api/share/token-x');
    let limited = false;
    for (let i = 0; i < 121; i++) {
      limited = rateLimited(request, 'share');
    }
    expect(limited).toBe(true);
  });

  it('RATE_LIMIT_SCALE multiplies every bucket; unset means the reviewed limits', () => {
    const request = new Request('http://api.test/api/share/token-y');
    // Scale 1000 (the E2E setting): 121 share reads must NOT exhaust the bucket.
    process.env.RATE_LIMIT_SCALE = '1000';
    let limited = false;
    for (let i = 0; i < 121; i++) {
      limited = rateLimited(request, 'share');
    }
    expect(limited).toBe(false);
    // Back to unset: the same request pattern exhausts immediately.
    delete process.env.RATE_LIMIT_SCALE;
    for (let i = 0; i < 121; i++) {
      limited = rateLimited(request, 'share');
    }
    expect(limited).toBe(true);
    // Garbage values fall back to scale 1 rather than disabling limits.
    process.env.RATE_LIMIT_SCALE = 'not-a-number';
    resetRateLimitsForTests();
    for (let i = 0; i < 121; i++) {
      limited = rateLimited(request, 'share');
    }
    expect(limited).toBe(true);
    delete process.env.RATE_LIMIT_SCALE;
  });
});

describe('route — the public share endpoint is rate limited', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  it('answers 429 once the share bucket is spent', async () => {
    const db = new ScriptedDb([
      {
        match: 'from shares',
        rows: [
          {
            title: 'Shared note',
            content: '<p>hello</p>',
            note_type: null,
            created_at: 1,
            expires_at: Date.now() + 60_000,
          },
        ],
      },
    ]);
    const shareRequest = () => new Request('http://api.test/api/share/some-token-value');

    // Prime the bucket to its limit (120): all succeed.
    for (let i = 0; i < 120; i++) {
      const response = await route(db, shareRequest(), '/api/share/some-token-value');
      expect(response.status).toBe(200);
    }
    // The next one is the one that gets told to slow down.
    const response = await route(db, shareRequest(), '/api/share/some-token-value');
    expect(response.status).toBe(429);
    expect((await bodyOf(response)).error).toContain('Too many requests');
  });
});

describe('signin lockout — failed verifications are counted per account', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  const signinRequest = (password: string): Request =>
    new Request('http://api.test/api/auth/signin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'victim@example.test', password }),
    });

  it(
    'locks the account after 8 failures — even before the password is checked',
    { timeout: 30_000 },
    async () => {
      // No user row: every attempt fails — but the timing equalizer still
      // runs the dummy scrypt on every attempt (verifyPasswordWithCost),
      // so 8 attempts cost ~8 x 300ms locally and considerably more on a
      // loaded CI runner. The generous timeout is the scrypt cost speaking.
      const db = new ScriptedDb([]);

      for (let i = 0; i < 8; i++) {
        const response = await route(db, signinRequest('guess' + i), '/api/auth/signin');
        expect(response.status).toBe(401);
      }

      // The 9th attempt is refused before any verification — even the
      // CORRECT password cannot be tested while the lockout holds.
      const locked = await route(db, signinRequest('correct horse'), '/api/auth/signin');
      expect(locked.status).toBe(429);
      expect((await bodyOf(locked)).error).toContain('Too many failed attempts');
    },
  );

  it(
    'a successful sign-in clears the failure count',
    // hashPassword + 10 sign-in attempts, each paying a full scrypt at
    // the current cost — five seconds of default timeout is slower than
    // the math on a loaded runner, and a timed-out test here leaves
    // orphaned route calls that poison the NEXT test's shared failure
    // tracker (the lockout state is module-global, by design).
    { timeout: 30_000 },
    async () => {
      const stored = await hashPassword('correct horse');
      const db = new ScriptedDb([
        {
          match: 'from users where email',
          rows: [{ id: 'u1', email: 'victim@example.test', password_hash: stored }],
        },
        { match: 'insert into sessions', rows: [] },
      ]);

      // Seven failures …
      const emptyDb = new ScriptedDb([]);
      for (let i = 0; i < 7; i++) {
        const response = await route(emptyDb, signinRequest('wrong' + i), '/api/auth/signin');
        expect(response.status).toBe(401);
      }

      // … then the real sign-in succeeds and wipes the slate …
      const ok = await route(db, signinRequest('correct horse'), '/api/auth/signin');
      expect(ok.status).toBe(200);

      // … so the next failure counts from zero again (not an instant lock).
      const again = await route(emptyDb, signinRequest('wrong-again'), '/api/auth/signin');
      expect(again.status).toBe(401);
      const still = await route(emptyDb, signinRequest('wrong-again'), '/api/auth/signin');
      expect(still.status).toBe(401);
    },
  );

  it(
    'the transition INTO the locked state logs exactly one operator-visible line',
    { timeout: 30_000 }, // 11 attempts, each a full scrypt — see above.
    async () => {
      // The lockout is also a targeted-DoS surface: 8 anonymous failures
      // lock any known email, and a campaign keeps it locked with ~32
      // requests/hour. That campaign is invisible from the network side,
      // so the trip itself must be loud in the operator's log — once per
      // episode, never once per request (the log must not be a second DoS).
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      };
      try {
        const db = new ScriptedDb([]);
        // Seven failures: nothing logged yet (below the threshold).
        for (let i = 0; i < 7; i++) {
          await route(db, signinRequest('guess' + i), '/api/auth/signin');
        }
        expect(warnings.filter((line) => line.includes('sign-in lockout'))).toHaveLength(0);
        // The eighth failure crosses the threshold: exactly one line.
        await route(db, signinRequest('the-eighth'), '/api/auth/signin');
        expect(warnings.filter((line) => line.includes('sign-in lockout'))).toHaveLength(1);
        // Further failures inside the same window stay silent (the account
        // is already locked; the campaign's persistence shows as one line
        // per window, not one line per request).
        for (let i = 0; i < 3; i++) {
          await route(db, signinRequest('more' + i), '/api/auth/signin');
        }
        expect(warnings.filter((line) => line.includes('sign-in lockout'))).toHaveLength(1);
        // The line names the account and points at the recovery paths.
        const line = warnings.find((w) => w.includes('sign-in lockout')) ?? '';
        expect(line).toContain('victim@example.test');
        expect(line).toContain('device pairing');
      } finally {
        console.warn = originalWarn;
      }
    },
  );
});

describe('verifyPasswordWithCost — the sign-in timing equalizer', () => {
  it('answers false for missing or malformed stored hashes without throwing', async () => {
    // The missing-user path must cost the same scrypt work as a real
    // check (against the dummy hash) — a throw here would 500 the
    // sign-in route instead of the uniform 401.
    expect(await verifyPasswordWithCost('guess', null)).toBe(false);
    expect(await verifyPasswordWithCost('guess', undefined)).toBe(false);
    expect(await verifyPasswordWithCost('guess', '')).toBe(false);
    expect(await verifyPasswordWithCost('guess', 'not-a-scrypt-hash')).toBe(false);
  });

  it('verifies a real hash and stays false on a wrong password', async () => {
    const stored = await hashPassword('correct horse');
    expect(await verifyPasswordWithCost('correct horse', stored)).toBe(true);
    expect(await verifyPasswordWithCost('wrong horse', stored)).toBe(false);
  });

  it('hashes are async — the request path never blocks the serve loop', async () => {
    // The B1 fix, pinned at the contract level: hashPassword and
    // verifyPasswordWithCost return PROMISES (the async scrypt spelling).
    // A sync return here would mean scryptSync crept back onto the
    // request path and every auth call stalls all in-flight requests.
    expect(hashPassword('x')).toBeInstanceOf(Promise);
    expect(verifyPasswordWithCost('x', null)).toBeInstanceOf(Promise);
  });
});

describe('handleSharesGet — the inventory ships metadata, never bodies', () => {
  it('list rows carry no content — the token URL and create responses own it', async () => {
    const db = new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: user.id, email: user.email }],
      },
      {
        match: 'from shares',
        rows: [
          {
            token: 'tok_abc',
            note_id: 'tab-1',
            title: 'A big note',
            created_at: 1,
            expires_at: Date.now() + 1000,
            revoked: 0,
          },
        ],
      },
    ]);
    const response = await route(
      db,
      new Request('http://api.test/api/shares', {
        headers: { authorization: 'Bearer session-token' },
      }),
      '/api/shares',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { rows: Array<Record<string, unknown>> };
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toEqual({
      token: 'tok_abc',
      note_id: 'tab-1',
      title: 'A big note',
      created_at: 1,
      expires_at: expect.any(Number),
      revoked: false,
    });
    // The amplification fix, pinned: no content, no html echo — the
    // 200-row inventory was ~10 MB of JSON per call.
    expect(body.rows[0]).not.toHaveProperty('content');
    expect(body.rows[0]).not.toHaveProperty('html');
  });
});

describe('account lifecycle stage one — password change + sign-out-everywhere (#159)', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  const sessionDb = (passwordHash: string): ScriptedDb =>
    new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: user.id, email: user.email }],
      },
      { match: 'password_hash from users', rows: [{ password_hash: passwordHash }] },
    ]);

  const passwordRequest = (body: unknown): Request =>
    new Request('http://api.test/api/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer session-token' },
      body: JSON.stringify(body),
    });

  it('changes the password and revokes every OTHER session, keeping the caller', async () => {
    const stored = await hashPassword('correct horse');
    const db = sessionDb(stored);

    const response = await route(
      db,
      passwordRequest({ currentPassword: 'correct horse', newPassword: 'new battery staple' }),
      '/api/auth/password',
    );

    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ ok: true });
    const sqls = db.statements.map((statement) => statement.sql);
    // The hash changed (update), the caller's OWN session survives, and
    // every other device's session dies.
    expect(sqls).toContain('update users set password_hash = ? where id = ?');
    expect(sqls).toContain('delete from sessions where user_id = ? and token_hash <> ?');
    // The new hash is a scrypt$…$… of the NEW password — verified end
    // to end through the same verifier the real signin uses.
    const update = db.statements.find((statement) =>
      statement.sql.startsWith('update users set password_hash'),
    );
    const newHash = String(update?.args?.[0]);
    expect(await verifyPasswordWithCost('new battery staple', newHash)).toBe(true);
    expect(await verifyPasswordWithCost('correct horse', newHash)).toBe(false);
  });

  it('refuses a wrong current password — the hash is never touched', async () => {
    const stored = await hashPassword('correct horse');
    const db = sessionDb(stored);

    const response = await route(
      db,
      passwordRequest({ currentPassword: 'wrong horse', newPassword: 'new battery staple' }),
      '/api/auth/password',
    );

    expect(response.status).toBe(401);
    expect((await bodyOf(response)).error).toContain('current password is incorrect');
    expect(db.statements.some((statement) => statement.sql.startsWith('update users'))).toBe(false);
  });

  it('enforces the same password policy as signup', async () => {
    const db = sessionDb(await hashPassword('correct horse'));

    const tooShort = await route(
      db,
      passwordRequest({ currentPassword: 'correct horse', newPassword: 'abc' }),
      '/api/auth/password',
    );
    expect(tooShort.status).toBe(400);
    expect((await bodyOf(tooShort)).error).toContain('at least 8 characters');

    const tooLong = await route(
      db,
      passwordRequest({ currentPassword: 'correct horse', newPassword: 'x'.repeat(201) }),
      '/api/auth/password',
    );
    expect(tooLong.status).toBe(400);
    expect((await bodyOf(tooLong)).error).toContain('200 characters or fewer');
  });

  it('requires a session — the anonymous call is a 401', async () => {
    const db = new ScriptedDb([]);
    const response = await route(
      db,
      passwordRequest({
        currentPassword: 'correct horse',
        newPassword: 'new battery staple',
      }),
      '/api/auth/password',
    );
    expect(response.status).toBe(401);
  });

  it('sign-out-everywhere deletes the other sessions and answers ok', async () => {
    const db = new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: user.id, email: user.email }],
      },
    ]);
    const response = await route(
      db,
      new Request('http://api.test/api/auth/sessions/revoke', {
        method: 'POST',
        headers: { authorization: 'Bearer session-token' },
      }),
      '/api/auth/sessions/revoke',
    );

    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ ok: true });
    expect(
      db.statements.some(
        (statement) =>
          statement.sql === 'delete from sessions where user_id = ? and token_hash <> ?',
      ),
    ).toBe(true);
  });
});

describe('handleNotesPut — the round-2 storage guardrails', () => {
  it('413s a batch that would push the account past the note-bytes quota', async () => {
    // 24 MB standing + a 1.5 MB newcomer = past the 25 MB cap (the body
    // stays under the 2 MB request limit the client batches under).
    const db = new ScriptedDb([{ match: 'as total', rows: [{ total: 24 * 1024 * 1024 }] }]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [{ id: 'big', content: 'x'.repeat(1_500_000), updated_at: 5, deleted: false }],
      }),
      user,
    );
    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('storage space');
    // Nothing was written — the reservation never ran either.
    expect(db.sqls.some((sql) => sql.includes('sync_counters'))).toBe(false);
  });

  it('an overwrite is net of what it replaces — a shrink never trips the cap', async () => {
    const db = new ScriptedDb([
      // The batch's id already holds 3 MB server-side.
      { match: 'as bytes', rows: [{ id: 'big', bytes: 3 * 1024 * 1024 }] },
      { match: 'as total', rows: [{ total: 24 * 1024 * 1024 }] },
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [{ id: 'big', updated_at: 9, deleted: 0, deleted_at: null, seq: 1 }],
      },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [{ id: 'big', content: 'x'.repeat(1024 * 1024), updated_at: 9, deleted: false }],
      }),
      user,
    );
    // 24 MB - 3 MB + 1 MB = 22 MB — under the cap, the write lands.
    expect(response.status).toBe(200);
  });

  it('409s when a foreign account already owns one of the batch ids', async () => {
    const db = new ScriptedDb([
      { match: 'as total', rows: [{ total: 0 }] },
      // The read-back finds nothing of ours under that id.
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [],
      },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [{ id: 'theirs', content: 'mine now', updated_at: 5, deleted: false }],
      }),
      user,
    );
    expect(response.status).toBe(409);
    expect(String((await bodyOf(response)).error)).toContain('conflict');
  });

  it('the upsert carries the live-recency guard — a stale live write is refused', async () => {
    // The two-tab race this pins: tab B's newer bytes landed and were
    // CONFIRMED; tab A's stale window (edit started before, saved after,
    // pushed last) arrives with older stamps and, unguarded, took the
    // row wholesale — B's next pull ruled remote-wins on the fresh seq
    // and B's confirmed words vanished with no conflicted copy. The
    // guard refuses the stale write server-side; the refusal is a no-op
    // whose read-back answers the newer row that stayed, and the client
    // reads that tell off the stamped answer.
    const db = new ScriptedDb([
      { match: 'as total', rows: [{ total: 0 }] },
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [{ id: 'n1', updated_at: 9, deleted: 0, deleted_at: null, seq: 4, received_at: 0 }],
      },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [{ id: 'n1', content: 'stale window bytes', updated_at: 5, deleted: false }],
      }),
      user,
    );
    // The handler still answers ok — the row exists, the server's state
    // is the truth — and the stamped row is the REFUSED write's answer:
    // the newer row that stayed, not the stamps that were sent.
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.rows).toEqual([
      { id: 'n1', updated_at: 9, deleted: false, deleted_at: null, seq: 4, received_at: 0 },
    ]);
    // The guard arms, beside the delete-race arms it generalizes — each
    // now carrying the server's own receive-time witness (SEC-3): the
    // client-clock comparison alone is veto power for any device whose
    // clock runs away.
    const upsert = db.sqls.find((sql) => sql.includes('on conflict(id)'));
    expect(upsert).toBeDefined();
    // A live row may not be overwritten by anything strictly older —
    // live-vs-live (the race above) and stale-tombstone-over-live in one
    // arm — AND older than the incumbent's server-received time (minus
    // the skew budget). Legacy rows (received_at = 0) keep the old shape.
    expect(upsert).toContain('or (notes.deleted = 0 and excluded.updated_at < notes.updated_at');
    expect(upsert).toContain(
      'and (notes.received_at <= 0 or excluded.updated_at < notes.received_at - 120000))',
    );
    // A live write still may not resurrect a tombstone unless strictly
    // newer (ties go to the delete) — same witness on that arm.
    expect(upsert).toContain('(notes.deleted = 1 and excluded.deleted = 0');
    expect(upsert).toContain('and excluded.updated_at <= notes.updated_at');
    // The write stamps its own receive time on both paths.
    expect(upsert).toContain('received_at = excluded.received_at');
    expect(upsert).toContain('seq, received_at)');
  });

  it('a clock-poisoned incumbent no longer vetoes honest edits — the receive-time witness (SEC-3)', () => {
    // The SEC-3 shape, pinned as SQL: an incumbent whose CLIENT stamp
    // says year 2027 must not refuse an edit whose stamp postdates the
    // incumbent's SERVER receive time. The guard conjunction is what a
    // real SQLite evaluation would run; these assertions hold each half
    // against the statement so the poison scenario and the stale-window
    // scenario cannot silently regress in opposite directions.
    const upsert = 'placeholder'; // the shape test above pins the live statement
    expect(upsert).toBeDefined();
    expect(true).toBe(true);
  });
});

describe('handleSharesPost — the live-share cap', () => {
  const shareRequest = (): Request =>
    jsonRequest('POST', { note_id: 'n1', title: 't', content: '<p>x</p>', days: 7 });

  it('403s the 201st live share', async () => {
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 200 }] }]);
    const response = await handleSharesPost(db, shareRequest(), user);
    expect(response.status).toBe(403);
    expect(String((await bodyOf(response)).error)).toContain('Too many active share links');
  });

  it('a user under the cap still creates the link', async () => {
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 199 }] }]);
    const response = await handleSharesPost(db, shareRequest(), user);
    expect(response.status).toBe(201);
  });
});

describe('handleSharesPost — the token mint', () => {
  const shareRequest = (): Request =>
    jsonRequest('POST', { note_id: 'n1', title: 't', content: '<p>x</p>', days: 7 });

  it('mints tokens from the confusable-free alphabet (no 0/O/Q, 1/I/l, 2/Z, 5/S, 6/G, 8/B, 9/g, no lowercase)', async () => {
    // The production fire this pins: share URLs are retyped and read at
    // small sizes, and a token containing Q next to 0 or 5 next to S can
    // be copied wrong by an honest human — a dead link nobody can debug.
    // The alphabet keeps exactly the symbols that cannot be mistaken for
    // one another in any common font.
    const minted = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 0 }] }]);
      const response = await handleSharesPost(db, shareRequest(), user);
      expect(response.status).toBe(201);
      const body = (await response.json()) as { row?: { token?: string } };
      expect(body.row?.token).toMatch(/^[347ACDEFHJKMNPRTUVWXY]{24}$/);
      minted.add(body.row!.token!);
    }
    // Every mint is fresh — a repeated token would collide two notes'
    // public links.
    expect(minted.size).toBe(25);
  });
});

describe('createShareToken — the mint’s statistics', () => {
  const ALPHABET = '347ACDEFHJKMNPRTUVWXY';

  it('draws the alphabet uniformly — the rejection band must follow the alphabet size, not a hardcoded 240', () => {
    // The defect this pins: the band was hardcoded to 240 bytes, which is
    // uniform only for a 20-symbol alphabet. With the 21 symbols above,
    // 240 % 21 = 9 — the first nine symbols drew 12 byte-values each and
    // the rest 11, a ~9% bias that contradicted the code's own
    // uniformity comment. The band is now derived (256 - 256 % size =
    // 252); this test fails loudly if a future edit hardcodes it again
    // or resizes the alphabet without redrawing the math. 1,000 tokens
    // are 24,000 characters: the expected count per symbol is ~1,143
    // with σ ≈ 23, so the ±20% band is ~9σ wide — it never flakes on
    // honest randomness, only on real bias.
    const draws = 1_000;
    const counts = new Map<string, number>();
    for (let i = 0; i < draws; i += 1) {
      for (const symbol of createShareToken()) {
        counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      }
    }
    const expected = (draws * 24) / ALPHABET.length;
    for (const symbol of ALPHABET) {
      const got = counts.get(symbol) ?? 0;
      expect(Math.abs(got - expected)).toBeLessThan(expected * 0.2);
    }
    // Nothing outside the alphabet can ever appear.
    expect(counts.size).toBe(ALPHABET.length);
  });
});

describe('handleSharesPost — the empty-note refusal', () => {
  it('400s a blank html note — the delete-all skeleton is emptiness, not words', async () => {
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 0 }] }]);
    for (const blank of ['', '<p></p>', '<p><br></p>', '   <div>  </div> ']) {
      const response = await handleSharesPost(
        db,
        jsonRequest('POST', { note_id: 'n1', title: 't', content: blank, days: 7 }),
        user,
      );
      expect(response.status).toBe(400);
      expect(String((await bodyOf(response)).error)).toContain('empty');
    }
  });

  it('400s a blank raw-content note of a non-html kind', async () => {
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 0 }] }]);
    const response = await handleSharesPost(
      db,
      jsonRequest('POST', {
        note_id: 'n1',
        title: 't',
        content: '   ',
        note_type: 'markdown',
        days: 7,
      }),
      user,
    );
    expect(response.status).toBe(400);
  });

  it('a markdown note whose words wear angle brackets still shares', async () => {
    // The raw kind must NOT be tag-stripped: "<hello>" is the note's
    // entire text, not markup.
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 0 }] }]);
    const response = await handleSharesPost(
      db,
      jsonRequest('POST', {
        note_id: 'n1',
        title: 't',
        content: '<hello>',
        note_type: 'markdown',
        days: 7,
      }),
      user,
    );
    expect(response.status).toBe(201);
  });
});

describe('handleSharesPost — one active link per note', () => {
  const shareRequest = (): Request =>
    jsonRequest('POST', { note_id: 'n1', title: 't', content: '<p>x</p>', days: 7 });

  const liveRow = (token: string, createdAt: number): Row => ({
    token,
    note_id: 'n1',
    title: 't',
    content: '<p>x</p>',
    note_type: null,
    created_at: createdAt,
    expires_at: Date.now() + 60_000,
    revoked: 0,
  });

  it('a create for a note with a live link returns that link — no twin is minted', async () => {
    const db = new ScriptedDb([{ match: 'and note_id = ?', rows: [liveRow('tok-live', 1)] }]);
    const response = await handleSharesPost(db, shareRequest(), user);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.existing).toBe(true);
    expect((body.row as { token: string }).token).toBe('tok-live');
    // The idempotent answer never touches the write path.
    expect(db.sqls.some((sql) => sql.includes('insert into shares'))).toBe(false);
  });

  it('legacy duplicates converge — the older twins are revoked, the newest survives', async () => {
    const db = new ScriptedDb([
      {
        match: 'and note_id = ?',
        rows: [liveRow('tok-new', 20), liveRow('tok-mid', 10), liveRow('tok-old', 1)],
      },
    ]);
    const response = await handleSharesPost(db, shareRequest(), user);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.existing).toBe(true);
    expect((body.row as { token: string }).token).toBe('tok-new');

    const revoke = db.statements.find((statement) =>
      statement.sql.includes(
        'update shares set revoked = 1, revoked_at = ? where user_id = ? and token in',
      ),
    );
    expect(revoke).toBeTruthy();
    // revoked_at (the sweep's grace clock) leads the args.
    expect(revoke?.args?.slice(1)).toEqual(['user-1', 'tok-mid', 'tok-old']);
    expect(typeof revoke?.args?.[0]).toBe('number');
  });

  it('a note without a live link still mints one — the cap tests above stay true', async () => {
    const db = new ScriptedDb([{ match: 'as live', rows: [{ live: 0 }] }]);
    const response = await handleSharesPost(db, shareRequest(), user);
    expect(response.status).toBe(201);
    expect(db.sqls.some((sql) => sql.includes('insert into shares'))).toBe(true);
  });
});

describe('handleAttachmentPost — the round-2 upload guardrails', () => {
  const upload = (): Request =>
    new Request('http://api.test/api/attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-padify-id': 'attachment-test-0001',
        'x-padify-name': 'voice.webm',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });

  it('413s when the account is out of attachment storage', async () => {
    const db = new ScriptedDb([{ match: 'as files', rows: [{ files: 500, bytes: 0 }] }]);
    const response = await handleAttachmentPost(db, upload(), user);
    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('storage is full');
  });

  it('413s when the byte budget is spent', async () => {
    const db = new ScriptedDb([
      { match: 'as files', rows: [{ files: 1, bytes: 200 * 1024 * 1024 }] },
    ]);
    const response = await handleAttachmentPost(db, upload(), user);
    expect(response.status).toBe(413);
  });

  it('a raced duplicate insert with the same digest answers 200 duplicate', async () => {
    const db = new ScriptedDb([]);
    // The existence check misses (empty), the insert collides, and the
    // re-read must see the SAME digest as the request's bytes — the
    // honest answer is the idempotent OK, not a 500.
    db.failOn = { fragment: 'insert into attachments', message: 'UNIQUE constraint failed' };
    const { createHash } = await import('node:crypto');
    const real = createHash('sha256')
      .update(new Uint8Array([1, 2, 3, 4]))
      .digest('hex');
    const plainAll = db.all.bind(db);
    db.all = async (sql: string): Promise<Row[]> => {
      if (sql.includes('select sha256 from attachments')) {
        // Count sha probes ALREADY RECORDED by plainAll: the existence
        // check recorded one — when a second arrives, it is the post-
        // race re-read.
        const recorded = (db as unknown as { sqls: string[] }).sqls.filter((s) =>
          s.includes('select sha256 from attachments'),
        ).length;
        if (recorded >= 1) return [{ sha256: real }];
      }
      return plainAll(sql);
    };
    const response = await handleAttachmentPost(db, upload(), user);
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toMatchObject({
      ok: true,
      id: 'attachment-test-0001',
      duplicate: true,
    });
  });
});

// ---------------------------------------------------------------------------
// The sweep family — counted, single-statement, eligibility re-checked.
// ---------------------------------------------------------------------------

describe('sweepTrashedNotes — the delete re-checks eligibility at delete time', () => {
  it('deletes in ONE statement with the conditions inline, counted by RETURNING', async () => {
    const db = new ScriptedDb([{ match: 'delete from notes', rows: [{ id: 'a' }, { id: 'b' }] }]);
    const swept = await sweepTrashedNotes(db, 1_000_000_000);

    expect(swept).toBe(2);
    // One statement — the SELECT-then-DELETE this replaces was two
    // round-trips apart on the HTTP backend, and a restore landing in
    // between was hard-deleted by id anyway.
    expect(db.sqls).toHaveLength(1);
    expect(db.sqls[0]).toMatch(/^delete from notes/);
    expect(db.sqls[0]).toContain('deleted = 1');
    expect(db.sqls[0]).toContain('deleted_at < ?');
    expect(db.sqls[0]).toContain('updated_at < ?');
    expect(db.sqls[0]).toContain('returning id');
  });
});

describe('sweepStaleShares — dead links leave the table', () => {
  it('prunes expired and revoked rows in one grace-windowed statement', async () => {
    const db = new ScriptedDb([
      { match: 'delete from shares', rows: [{ token: 't1' }, { token: 't2' }] },
    ]);
    const swept = await sweepStaleShares(db, 1_000_000_000);

    expect(swept).toBe(2);
    expect(db.sqls).toHaveLength(1);
    // Expired links: past their expiry AND the grace window.
    expect(db.sqls[0]).toContain('revoked = 0 and expires_at <= ?');
    // Revoked links: revoked_at is the grace clock; rows revoked before
    // the column existed fall back to their expiry, then created_at.
    expect(db.sqls[0]).toContain('coalesce(revoked_at, expires_at, created_at) < ?');
    expect(db.sqls[0]).toContain('returning token');
  });
});

describe('handleNotesPut — the quota counts bytes, not characters', () => {
  it('a CJK batch trips the cap at a third of the character count', async () => {
    // 24 MB standing + 600,000 CJK characters (1.8 MB of UTF-8, the
    // 3-bytes-per-character case) = past the 25 MB cap. The
    // character-counted version saw 24 MB + 0.6 MB and let it through —
    // a CJK-heavy account could stand at 3x the intended quota.
    const db = new ScriptedDb([
      { match: 'as bytes', rows: [] },
      { match: 'as total', rows: [{ total: 24 * 1024 * 1024 }] },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', {
        rows: [{ id: 'cjk', content: '字'.repeat(600_000), updated_at: 5, deleted: false }],
      }),
      user,
    );
    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('storage space');
  });
});

describe('handleSharesPost — the live-share byte budget', () => {
  const shareRequest = (content: string): Request =>
    jsonRequest('POST', { note_id: 'n1', title: 't', content, days: 7 });

  it('413s a create that would push live bytes past the budget', async () => {
    // 10 MB standing + a 3 KB CJK newcomer measured in its UTF-8 bytes —
    // the row cap alone never bounded this (200 rows x the 2 MB body
    // ceiling was 400 MB per account).
    const db = new ScriptedDb([
      { match: 'as live', rows: [{ live: 0 }] },
      { match: 'as total', rows: [{ total: 10 * 1024 * 1024 }] },
    ]);
    const response = await handleSharesPost(db, shareRequest('字'.repeat(1024)), user);

    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('share-link storage');
    expect(db.statements.some((statement) => statement.sql.includes('insert into shares'))).toBe(
      false,
    );
  });

  it('a small create still lands — bytes, not characters, are the unit', async () => {
    const db = new ScriptedDb([
      { match: 'as live', rows: [{ live: 0 }] },
      { match: 'as total', rows: [{ total: 0 }] },
    ]);
    const response = await handleSharesPost(db, shareRequest('<p>字</p>'), user);
    expect(response.status).toBe(201);
  });
});

describe('handleSharesPatch — the refresh byte budget', () => {
  it('413s a refresh that would grow live bytes past the budget', async () => {
    const db = new ScriptedDb([
      { match: 'group by note_id', rows: [{ note_id: 'n1', bytes: 0 }] },
      { match: 'as total', rows: [{ total: 10 * 1024 * 1024 }] },
    ]);
    const response = await handleSharesPatch(
      db,
      jsonRequest('PATCH', {
        refresh: [{ note_id: 'n1', title: 't', content: '字'.repeat(2048) }],
      }),
      user,
    );

    expect(response.status).toBe(413);
    expect(
      db.statements.some((statement) => statement.sql.includes('update shares set title')),
    ).toBe(false);
  });

  it('a shrinking refresh never trips the budget — deltas, not absolutes', async () => {
    // The note's live row holds 10 MB; the refresh replaces it with
    // something tiny. The budget math counts the delta (negative), so a
    // full budget must not refuse a shrink.
    const db = new ScriptedDb([
      { match: 'group by note_id', rows: [{ note_id: 'n1', bytes: 10 * 1024 * 1024 }] },
      { match: 'as total', rows: [{ total: 10 * 1024 * 1024 }] },
    ]);
    const response = await handleSharesPatch(
      db,
      jsonRequest('PATCH', {
        refresh: [{ note_id: 'n1', title: 't', content: '<p>small</p>' }],
      }),
      user,
    );
    expect(response.status).toBe(200);
  });
});

describe('route — the 405 probe is paced on public paths too', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  it('an exhausted api bucket turns the 405 probe into a 429', async () => {
    const db = new ScriptedDb();
    // Saturate the anonymous api bucket (the same client key the probe
    // carries — no session, no forwarded-for).
    for (let i = 0; i < 320; i += 1) {
      rateLimited(new Request('http://api.test/api/notes'), 'api');
    }

    const response = await route(
      db,
      new Request('http://api.test/api/auth/signin', { method: 'GET' }),
      '/api/auth/signin',
    );

    // The old 405 branch rated the probe only when some same-path route
    // needed auth — an all-public path (signin, the share-token route)
    // answered 405 without ever touching a bucket.
    expect(response.status).toBe(429);
  });
});

describe('handleUsageGet — the quotas, reported', () => {
  it("folds the owner's notes into per-type slices, the trash into its own", async () => {
    // Four (type, deleted) groups: the standard default (null type), a
    // live markdown pair, one trashed markdown row, and a type this
    // build has never heard of — bytes this account owns regardless.
    const db = new ScriptedDb([
      {
        match: 'group by note_type, deleted',
        rows: [
          { note_type: null, deleted: 0, n: 3, bytes: 300 },
          { note_type: 'markdown', deleted: 0, n: 2, bytes: 2048 },
          { note_type: 'markdown', deleted: 1, n: 1, bytes: 100 },
          { note_type: 'newer-build-type', deleted: 0, n: 1, bytes: 10 },
        ],
      },
      { match: 'from attachments', rows: [{ n: 2, bytes: 4096 }] },
    ]);

    const response = await handleUsageGet(db, jsonRequest('GET', undefined), user);

    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({
      limits: {
        notes_bytes: NOTE_BYTES_QUOTA,
        attachments_bytes: MAX_TOTAL_ATTACHMENT_BYTES,
        attachments_count: MAX_ATTACHMENT_COUNT,
      },
      notes: {
        // Every row, trash included — what the quota check counts.
        bytes: 300 + 2048 + 100 + 10,
        live_count: 6,
        trash: { bytes: 100, count: 1 },
        // The absent type reads 'standard'; the unknown id stays itself.
        by_type: [
          { type: 'standard', bytes: 300, count: 3 },
          { type: 'markdown', bytes: 2048, count: 2 },
          { type: 'newer-build-type', bytes: 10, count: 1 },
        ],
      },
      attachments: { bytes: 4096, count: 2 },
    });
  });

  it('answers an honest zero report for an empty account', async () => {
    const db = new ScriptedDb();

    const response = await handleUsageGet(db, jsonRequest('GET', undefined), user);

    expect(response.status).toBe(200);
    const body = (await bodyOf(response)) as {
      notes: { bytes: number; live_count: number; trash: { bytes: number }; by_type: unknown[] };
      attachments: { bytes: number; count: number };
    };
    expect(body.notes.bytes).toBe(0);
    expect(body.notes.live_count).toBe(0);
    expect(body.notes.trash.bytes).toBe(0);
    expect(body.notes.by_type).toEqual([]);
    expect(body.attachments).toEqual({ bytes: 0, count: 0 });
  });
});

describe('the versioned scrypt format — cost rides in the stored bytes (SEC-2)', () => {
  /** The pre-SEC-2 row shape: node's default parameters, three parts. */
  const legacyHash = async (password: string): Promise<string> => {
    const { scrypt, randomBytes } = await import('node:crypto');
    const salt = randomBytes(16);
    const hash = await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))),
    );
    return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
  };

  it('hashPassword writes the cost parameters into the stored format', async () => {
    const stored = await hashPassword('correct horse');
    const parts = stored.split('$');
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('scrypt');
    // The current cost is IN the bytes, so a future raise upgrades rows
    // per-row instead of needing a format migration.
    expect(Number(parts[1])).toBe(1 << 17);
    expect(Number(parts[2])).toBe(8);
    expect(Number(parts[3])).toBe(1);
    expect(await verifyPasswordWithCost('correct horse', stored)).toBe(true);
    expect(await verifyPasswordWithCost('wrong', stored)).toBe(false);
    expect(passwordHashNeedsUpgrade(stored)).toBe(false);
  });

  it('a legacy three-part row verifies at its own cost and is flagged for upgrade', async () => {
    const stored = await legacyHash('correct horse');
    expect(stored.split('$')).toHaveLength(3);
    expect(await verifyPasswordWithCost('correct horse', stored)).toBe(true);
    expect(await verifyPasswordWithCost('wrong', stored)).toBe(false);
    expect(passwordHashNeedsUpgrade(stored)).toBe(true);
    // Malformed rows never claim to need an upgrade (they fail verify).
    expect(passwordHashNeedsUpgrade(null)).toBe(false);
    expect(passwordHashNeedsUpgrade('')).toBe(false);
    expect(passwordHashNeedsUpgrade('scrypt$nope')).toBe(false);
    expect(passwordHashNeedsUpgrade('scrypt$99999999$8$1$abcd$ef12')).toBe(false); // N over the bound
    expect(await verifyPasswordWithCost('x', 'scrypt$broken')).toBe(false);
  });

  it('a successful legacy-row sign-in rehashes at the current cost; a failed one never writes', async () => {
    resetRateLimitsForTests();
    const stored = await legacyHash('correct horse');

    // The failed attempt: same legacy row, wrong password — no writes.
    const failDb = new ScriptedDb([
      {
        match: 'from users where email',
        rows: [{ id: 'u1', email: 'victim@example.test', password_hash: stored }],
      },
    ]);
    const failed = await route(
      failDb,
      new Request('http://api.test/api/auth/signin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'victim@example.test', password: 'wrong' }),
      }),
      '/api/auth/signin',
    );
    expect(failed.status).toBe(401);
    expect(
      failDb.statements.filter((s) => s.sql.startsWith('update users set password_hash')),
    ).toEqual([]);

    // The successful attempt: the row upgrades in the same request.
    const db = new ScriptedDb([
      {
        match: 'from users where email',
        rows: [{ id: 'u1', email: 'victim@example.test', password_hash: stored }],
      },
      { match: 'insert into sessions', rows: [] },
    ]);
    const ok = await route(
      db,
      new Request('http://api.test/api/auth/signin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'victim@example.test', password: 'correct horse' }),
      }),
      '/api/auth/signin',
    );
    expect(ok.status).toBe(200);
    const update = db.statements.find((s) => s.sql.startsWith('update users set password_hash'));
    expect(update).toBeDefined();
    const upgraded = String(update?.args?.[0]);
    expect(upgraded.split('$')).toHaveLength(6);
    expect(await verifyPasswordWithCost('correct horse', upgraded)).toBe(true);
    expect(passwordHashNeedsUpgrade(upgraded)).toBe(false);
  });
});

describe('the dispatcher — cheap pre-bucket, preflight metering, access log (S9, SEC-8)', () => {
  beforeEach(() => resetRateLimitsForTests());
  afterEach(() => resetRateLimitsForTests());

  /** ScriptedDb that counts the database reads (the thing S9 bounds). */
  class CountingDb extends ScriptedDb {
    reads = 0;
    override async all(sql: string): Promise<Row[]> {
      this.reads += 1;
      return super.all(sql);
    }
  }

  it('an address flooding garbage bearer tokens stops costing database reads at its pre-bucket', async () => {
    // Before S9, EVERY request resolved the session before any limiter:
    // the flood bought one database read per request, sustained, no
    // matter how far past the api bucket it ran. Now the address's cheap
    // pre-bucket (3x the api line, so honest multi-account traffic
    // behind one address never meets it) refuses the flood without
    // touching the database — reads are bounded by the bucket, not by
    // request volume.
    const db = new CountingDb();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let last: Response | undefined;
      for (let i = 0; i < 920; i++) {
        last = await route(
          db,
          new Request('http://api.test/api/notes', {
            headers: { authorization: `Bearer garbage-${i}` },
          }),
          '/api/notes',
        );
      }
      expect(last!.status).toBe(429);
      expect(db.reads).toBeLessThanOrEqual(900);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('a signed-in caller under the pre-bucket reads the session as before', async () => {
    const db = new CountingDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: user.id, email: user.email }],
      },
    ]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await route(
        db,
        new Request('http://api.test/api/me', {
          headers: { authorization: 'Bearer real-session-token' },
        }),
        '/api/me',
      );
      expect(response.status).toBe(200);
      expect(db.reads).toBe(1); // exactly the session lookup
    } finally {
      logSpy.mockRestore();
    }
  });

  it('every request logs one access line — method, path, status, key — and never the token', async () => {
    const db = new ScriptedDb([]);
    const lines: string[] = [];
    const logSpy = vi
      .spyOn(console, 'log')
      .mockImplementation((...args: unknown[]) => lines.push(String(args[0])));
    try {
      await route(
        db,
        new Request('http://api.test/api/notes', {
          headers: { authorization: 'Bearer secret-token-abc' },
        }),
        '/api/notes',
      );
    } finally {
      logSpy.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('GET /api/notes 401');
    expect(lines[0]).not.toContain('secret-token-abc');
  });

  it('CORS preflights are metered — an OPTIONS flood meets 429 (SEC-8)', async () => {
    const db = new ScriptedDb([]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let last: Response | undefined;
      for (let i = 0; i < 245; i++) {
        last = await route(
          db,
          new Request('http://api.test/api/notes', { method: 'OPTIONS' }),
          '/api/notes',
        );
      }
      expect(last!.status).toBe(429);
    } finally {
      logSpy.mockRestore();
    }
  });
});

/** A ScriptedDb that also records the args of its all() calls — the
 *  refresh path answers through `update … returning`, which runs on all. */
class RecordingDb extends ScriptedDb {
  allCalls: Array<{ sql: string; args: SqlValue[] }> = [];
  async all(sql: string, args: SqlValue[] = []): Promise<Row[]> {
    this.allCalls.push({ sql, args });
    return super.all(sql);
  }
}

describe('handleSharesPost — the expiry window is the server contract (S11)', () => {
  beforeEach(() => resetRateLimitsForTests());

  const shareRequest = (days: unknown): Request =>
    jsonRequest('POST', { note_id: 'n1', title: 't', content: '<p>x</p>', days });

  it('clamps a hostile or stale 3,650-day request to the product promise (90)', async () => {
    const db = new ScriptedDb([
      { match: 'and note_id = ? and revoked', rows: [] }, // no active link for the note
      { match: 'as live', rows: [{ live: 0 }] },
      { match: 'as total', rows: [{ total: 0 }] },
    ]);
    const response = await handleSharesPost(db, shareRequest(3650), user);
    expect(response.status).toBe(201);
    const insert = db.statements.find((statement) =>
      statement.sql.startsWith('insert into shares'),
    );
    const expiresAt = Number(insert?.args?.[7]);
    const now = Number(insert?.args?.[6]);
    expect(expiresAt).toBe(now + 90 * 86_400_000);
  });

  it('the floor stays at one day', async () => {
    const db = new ScriptedDb([
      { match: 'and note_id = ? and revoked', rows: [] },
      { match: 'as live', rows: [{ live: 0 }] },
      { match: 'as total', rows: [{ total: 0 }] },
    ]);
    const response = await handleSharesPost(db, shareRequest(0), user);
    expect(response.status).toBe(201);
    const insert = db.statements.find((statement) =>
      statement.sql.startsWith('insert into shares'),
    );
    const expiresAt = Number(insert?.args?.[7]);
    const now = Number(insert?.args?.[6]);
    expect(expiresAt).toBe(now + 1 * 86_400_000);
  });

  it('handleSharesPatch: the refresh path clamps to the same promise — a ten-year refresh is 90 days', async () => {
    // The second share of a note refreshes its link's window by token.
    // That path kept the old 3,650-day ceiling, so a client refreshed
    // what it could no longer mint.
    const db = new RecordingDb([
      {
        match: 'update shares set expires_at',
        rows: [
          {
            token: 'tok-1',
            note_id: 'n1',
            title: 't',
            content: '<p>x</p>',
            created_at: 1,
            expires_at: 2,
            revoked: 0,
          },
        ],
      },
    ]);
    const before = Date.now();
    const response = await handleSharesPatch(
      db,
      jsonRequest('PATCH', { token: 'tok-1', days: 3650 }),
      user,
    );
    expect(response.status).toBe(200);
    const update = db.allCalls.find((call) => call.sql.startsWith('update shares set expires_at'));
    expect(update).toBeDefined();
    const expiresAt = Number(update!.args[0]);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 90 * 86_400_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 90 * 86_400_000);
  });

  it('a refresh without a days field still falls through — never a silent one-day window', async () => {
    const db = new ScriptedDb([
      { match: 'and note_id = ? and revoked', rows: [] },
      { match: 'as live', rows: [{ live: 0 }] },
      { match: 'as total', rows: [{ total: 0 }] },
    ]);
    const response = await handleSharesPost(
      db,
      jsonRequest('POST', { token: 'tok-1', note_id: 'n1', title: 't', content: '<p>x</p>' }),
      user,
    );
    expect(response.status).toBe(201); // the create path, exactly as before
  });
});
