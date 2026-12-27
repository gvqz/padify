import { beforeEach, describe, expect, it } from 'vitest';
import type { Db, Row } from '../server/db';
import { resetRateLimitsForTests } from '../server/ratelimit';
import {
  handlePairingClaim,
  handlePairingCreate,
  handlePairingStatus,
  normalizePairingCode,
  sweepExpiredPairings,
} from '../server/pairing';
import { route } from '../server/routes';

// The device-pairing handlers, against a scripted database. The one-time
// guarantee lives in the claims INSERT's primary key (see server/pairing.ts),
// so the tests pin exactly that shape: the happy claim, every dead-code
// shape folding into the same generic answer, and the UNIQUE race a second
// claimer draws. Scannability and the UI round trip are pinned end-to-end
// by e2e/cloud-api.spec.ts.

class ScriptedDb implements Db {
  readonly kind = 'scripted';
  statements: Array<{ sql: string; args?: unknown[] }> = [];
  sqls: string[] = [];
  failOn: { fragment: string; message: string } | null = null;

  constructor(private scripts: Array<{ match: string; rows: Row[] }> = []) {}

  async all(sql: string): Promise<Row[]> {
    this.sqls.push(sql);
    const script = this.scripts.find((entry) => sql.includes(entry.match));
    return script ? script.rows : [];
  }

  async run(sql: string, args?: unknown[]): Promise<void> {
    this.sqls.push(sql);
    if (this.failOn && sql.includes(this.failOn.fragment)) {
      const message = this.failOn.message;
      this.failOn = null;
      throw new Error(message);
    }
    this.statements.push({ sql, args });
  }

  async runMany(statements: Array<{ sql: string; args?: unknown[] }>): Promise<void> {
    for (const statement of statements) {
      this.sqls.push(statement.sql);
      this.statements.push(statement);
    }
  }
}

const user = { id: 'user-1', email: 'user@example.test' };

function jsonRequest(method: string, body?: unknown): Request {
  return new Request('http://api.test/api/x', {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/** The row the claim/status join returns for a live, unclaimed code. */
function livePairingRow(overrides: Partial<Row> = {}): Row {
  return {
    user_id: 'user-1',
    email: 'user@example.test',
    expires_at: Date.now() + 60_000,
    claimed_hash: null,
    ...overrides,
  };
}

beforeEach(() => {
  resetRateLimitsForTests();
});

describe('normalizePairingCode', () => {
  it('reduces pasted, grouped, dashed text to its six digits', () => {
    expect(normalizePairingCode('384512')).toBe('384512');
    expect(normalizePairingCode(' 384 512 ')).toBe('384512');
    expect(normalizePairingCode('384-512')).toBe('384512');
  });

  it('refuses anything that is not exactly six digits', () => {
    expect(normalizePairingCode('38451')).toBeNull();
    expect(normalizePairingCode('3845121')).toBeNull();
    expect(normalizePairingCode('abcdef')).toBeNull();
    expect(normalizePairingCode(undefined)).toBeNull();
    expect(normalizePairingCode(384512)).toBeNull(); // not a string — never coerce
  });
});

describe('handlePairingCreate — offering a code', () => {
  it('retires the account\u2019s previous unclaimed codes, then inserts the new hash', async () => {
    const db = new ScriptedDb();

    const response = await handlePairingCreate(db, jsonRequest('POST'), user);

    expect(response.status).toBe(201);
    const body = await bodyOf(response);
    // The code is six digits, zero-padded (a draw below 100000 must keep
    // its leading zeros or the display and the claim hash disagree).
    expect(String(body.code)).toMatch(/^\d{6}$/);
    expect(Number(body.expires_at)).toBeGreaterThan(Date.now() + 4 * 60_000);

    const sqls = db.statements.map((statement) => statement.sql);
    expect(sqls[0]).toContain('delete from device_pairings');
    expect(sqls[0]).toContain('code_hash not in');
    expect(sqls[1]).toContain('insert into device_pairings');
    // Only the HASH lands in the database — never the digits.
    const insertArgs = db.statements[1]!.args as string[];
    expect(insertArgs[0]).not.toBe(String(body.code));
    expect(insertArgs[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('handlePairingClaim — consuming a code', () => {
  it('signs the claimant in with the pairing owner\u2019s account', async () => {
    const db = new ScriptedDb([
      { match: 'left join device_pairing_claims', rows: [livePairingRow()] },
    ]);

    const response = await handlePairingClaim(db, jsonRequest('POST', { code: '384512' }));

    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    // Byte-for-byte the sign-in shape — the client stores it through the
    // same session plumbing.
    expect(typeof body.token).toBe('string');
    expect(body.user).toEqual({ id: 'user-1', email: 'user@example.test' });
    const sqls = db.statements.map((statement) => statement.sql);
    // The claim receipt insert is THE one-time gate, and it precedes the
    // session — a lost race never mints a token.
    expect(sqls[0]).toContain('insert into device_pairing_claims');
    expect(sqls[1]).toContain('insert into sessions');
  });

  it('answers the same generic failure for unknown, expired and claimed codes', async () => {
    const shapes: Array<{ name: string; rows: Row[] }> = [
      { name: 'unknown', rows: [] },
      { name: 'expired', rows: [livePairingRow({ expires_at: Date.now() - 1 })] },
      { name: 'claimed', rows: [livePairingRow({ claimed_hash: 'x' })] },
    ];
    for (const shape of shapes) {
      const db = new ScriptedDb([{ match: 'left join device_pairing_claims', rows: shape.rows }]);
      const response = await handlePairingClaim(db, jsonRequest('POST', { code: '384512' }));
      expect(response.status, shape.name).toBe(400);
      // One message for every dead shape — the response must not help
      // anyone distinguish them.
      expect(await bodyOf(response), shape.name).toEqual({
        error: 'This code is not valid — generate a new one on your signed-in device.',
      });
      expect(db.statements, `${shape.name}: no writes`).toEqual([]);
    }
  });

  it('a lost UNIQUE race folds into the generic answer, not a 500', async () => {
    const db = new ScriptedDb([
      { match: 'left join device_pairing_claims', rows: [livePairingRow()] },
    ]);
    db.failOn = {
      fragment: 'insert into device_pairing_claims',
      message: 'UNIQUE constraint failed: device_pairing_claims.code_hash',
    };

    const response = await handlePairingClaim(db, jsonRequest('POST', { code: '384512' }));

    expect(response.status).toBe(400);
    expect(await bodyOf(response)).toEqual({
      error: 'This code is not valid — generate a new one on your signed-in device.',
    });
    // And no session may exist for the loser.
    expect(db.statements.map((statement) => statement.sql)).not.toContain(
      expect.stringContaining('insert into sessions'),
    );
  });

  it('refuses a malformed code before touching the database', async () => {
    const db = new ScriptedDb();
    const response = await handlePairingClaim(db, jsonRequest('POST', { code: '384' }));
    expect(response.status).toBe(400);
    expect(await bodyOf(response)).toEqual({
      error: 'Enter the 6-digit code shown on your other device.',
    });
    expect(db.sqls, 'no reads').toEqual([]);
  });
});

describe('handlePairingStatus — the offering device\u2019s poll', () => {
  it('reports an owned live code as valid and unclaimed', async () => {
    const db = new ScriptedDb([
      { match: 'left join device_pairing_claims', rows: [livePairingRow()] },
    ]);

    const response = await handlePairingStatus(db, jsonRequest('POST', { code: '384512' }), user);

    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toMatchObject({ valid: true, claimed: false });
  });

  it('reports the claim the moment the other device wins', async () => {
    const db = new ScriptedDb([
      { match: 'left join device_pairing_claims', rows: [livePairingRow({ claimed_hash: 'x' })] },
    ]);

    const response = await handlePairingStatus(db, jsonRequest('POST', { code: '384512' }), user);

    expect(await bodyOf(response)).toMatchObject({ valid: true, claimed: true });
  });

  it('answers someone else\u2019s code exactly like an unknown one', async () => {
    const db = new ScriptedDb([
      { match: 'left join device_pairing_claims', rows: [livePairingRow({ user_id: 'user-2' })] },
    ]);

    const response = await handlePairingStatus(db, jsonRequest('POST', { code: '384512' }), user);

    expect(await bodyOf(response)).toEqual({ valid: false, claimed: false });
  });
});

describe('sweepExpiredPairings — the boot/hourly pass', () => {
  it('deletes only the dead rows and reports how many died', async () => {
    const db = new ScriptedDb([{ match: 'count(*)', rows: [{ count: 3 }] }]);

    const swept = await sweepExpiredPairings(db);

    expect(swept).toBe(3);
    // The count read rides all() (db.sqls), the delete rides run()
    // (db.statements) — together: read the dead, then delete the dead.
    expect(db.sqls).toContain(
      'select count(*) as count from device_pairings where expires_at <= ?',
    );
    expect(db.statements.map((statement) => statement.sql)).toEqual([
      'delete from device_pairings where expires_at <= ?',
    ]);
  });
});

describe('route table — the pairing rows', () => {
  it('the claim route is public: no session, no 401, paced by the pair bucket', async () => {
    const db = new ScriptedDb();

    // Eleven claims in a minute is one past the pair bucket (10/min —
    // an honest pairing is two requests; the bucket is for guessers).
    for (let attempt = 1; attempt <= 11; attempt++) {
      const response = await route(
        db,
        jsonRequest('POST', { code: '000000' }),
        '/api/auth/pair/claim',
      );
      const status = response.status;
      if (attempt <= 10) {
        expect(status, `attempt ${attempt}`).toBe(400);
      } else {
        expect(status, 'the 11th attempt').toBe(429);
      }
    }
  });

  it('a wrong method on the offer route answers 401 before it answers 405', async () => {
    // The dispatcher's pinned order: an unauthenticated probe of a
    // signed-in route's method set learns nothing about the methods —
    // auth gates first, 405 only for a session that passed the gate.
    const db = new ScriptedDb();
    const response = await route(db, jsonRequest('GET'), '/api/auth/pair');

    expect(response.status).toBe(401);
    expect(await bodyOf(response)).toEqual({ error: 'Not signed in.' });
  });
});

describe('route — the pairing offer door is rate limited (S13)', () => {
  beforeEach(() => {
    resetRateLimitsForTests();
  });

  const sessionDb = (): ScriptedDb =>
    new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: 'user-1', email: 'user@example.test' }],
      },
    ]);

  const offerRequest = (): Request =>
    new Request('http://api.test/api/auth/pair', {
      method: 'POST',
      headers: { authorization: 'Bearer anything' },
    });

  it('mints ten codes a minute, then answers 429 — the offer door rides the pair bucket, not the api line', async () => {
    // The offering door is signed-in, but "signed in" is not a license to
    // mint codes at line rate (S13): each create retires the previous
    // unclaimed rows and inserts a new hash — database writes a hammer
    // burns for nothing, against a one-live-code-per-account product
    // rule that honest usage (one code per panel open) stays far under.
    const db = sessionDb();

    // The pair bucket's line (10/min): all succeed.
    for (let i = 0; i < 10; i++) {
      const response = await route(db, offerRequest(), '/api/auth/pair');
      expect(response.status, `attempt ${i + 1}`).toBe(201);
    }
    // The next one is told to slow down.
    const response = await route(db, offerRequest(), '/api/auth/pair');
    expect(response.status).toBe(429);
    expect((await bodyOf(response)).error).toContain('Too many requests');
  });

  it('the status poll stays on the api line — the offering panel polls every two seconds', async () => {
    // Deliberately NOT bucketed: honest polling is 30/min per open panel,
    // well over the pair bucket's line, and a throttled poll would only
    // delay the claimed flip the panel exists to show. Thirty honest
    // polls answer 200 — a pair bucket on this route would trip at ten.
    const db = new ScriptedDb([
      {
        match: 'select sessions.expires_at',
        rows: [{ expires_at: Date.now() + 60_000, user_id: 'user-1', email: 'user@example.test' }],
      },
    ]);
    for (let i = 0; i < 30; i++) {
      const response = await route(
        db,
        new Request('http://api.test/api/auth/pair/status', {
          method: 'POST',
          headers: { authorization: 'Bearer anything', 'content-type': 'application/json' },
          body: JSON.stringify({ code: '384512' }),
        }),
        '/api/auth/pair/status',
      );
      expect(response.status, `poll ${i + 1}`).toBe(200);
    }
  });
});
