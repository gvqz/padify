import { beforeEach, describe, expect, it } from 'vitest';
import type { Db, Row, SqlStatement, SqlValue } from '../server/db';
import { resetRateLimitsForTests } from '../server/ratelimit';
import { handleNotesPut } from '../server/notes';
import { MAX_NOTE_ROWS, NOTE_ROW_OVERHEAD_BYTES } from '../server/quota';

/**
 * The round-3 guardrails — the 2026-12-16 re-test's resurrected findings,
 * pinned so they can never quietly come back:
 *
 *  • H2: the notes quota meters NAME bytes and per-row overhead, and caps
 *    ROW COUNT (a corpus of empty-content, 300-char-name rows reads zero
 *    on a content-only meter — 1,500 such rows sailed past the 25MB cap).
 *  • H1: /api/music/stream carries its own rate bucket (the unthrottled
 *    replay amplifier).
 */
class ScriptedDb implements Db {
  readonly kind = 'scripted';
  statements: SqlStatement[] = [];
  sqls: string[] = [];

  constructor(private scripts: Array<{ match: string; rows: Row[] }> = []) {}

  async all(sql: string): Promise<Row[]> {
    this.sqls.push(sql);
    const script = this.scripts.find((entry) => sql.includes(entry.match));
    return script ? script.rows : [];
  }

  async run(sql: string, args?: SqlValue[]): Promise<void> {
    this.sqls.push(sql);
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

function jsonRequest(method: string, body: unknown): Request {
  return new Request('http://api.test/api/x', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  resetRateLimitsForTests();
});

describe('handleNotesPut — the round-3 quota meter', () => {
  const nameRow = (name: string) => ({
    id: 'hoard',
    name,
    content: '',
    position: 0,
    created_at: 1,
    updated_at: 1,
    deleted: false,
    deleted_at: null,
    note_type: null,
  });

  it('meters name bytes and per-row overhead, not content alone', async () => {
    // The standing total (content+name) sits 512 bytes under the cap; the
    // incoming row's content is EMPTY but its 300-char CJK name (900
    // bytes) + the overhead constant tip the meter — exactly the corpus
    // the re-test pushed 1,500 rows of.
    const db = new ScriptedDb([
      { match: 'as total', rows: [{ total: 25 * 1024 * 1024 - 512, row_count: 1 }] },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', { rows: [nameRow('字'.repeat(300))] }),
      user,
    );
    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('storage space');
    expect(db.sqls.some((sql) => sql.includes('sync_counters'))).toBe(false);
  });

  it('charges the per-row overhead only on rows the account does not hold', async () => {
    // The same id already exists: its old bytes are credited back and no
    // overhead accrues — a re-push of existing rows never falsely trips.
    const db = new ScriptedDb([
      { match: 'as bytes', rows: [{ id: 'hoard', bytes: 10_000 }] },
      { match: 'as total', rows: [{ total: NOTE_ROW_OVERHEAD_BYTES - 1, row_count: 1 }] },
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [{ id: 'hoard', updated_at: 1, deleted: 0, deleted_at: null, seq: 1 }],
      },
    ]);
    const response = await handleNotesPut(db, jsonRequest('PUT', { rows: [nameRow('')] }), user);
    expect(response.status).toBe(200);
  });

  it('caps live row count at MAX_NOTE_ROWS — bytes were never the whole story', async () => {
    const db = new ScriptedDb([
      { match: 'as total', rows: [{ total: 0, row_count: MAX_NOTE_ROWS }] },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', { rows: [nameRow('new row')] }),
      user,
    );
    expect(response.status).toBe(413);
    expect(String((await bodyOf(response)).error)).toContain('too many notes');
  });

  it('a re-push of existing ids at the row ceiling changes nothing and passes', async () => {
    const db = new ScriptedDb([
      { match: 'as bytes', rows: [{ id: 'hoard', bytes: 10 }] },
      { match: 'as total', rows: [{ total: 10, row_count: MAX_NOTE_ROWS }] },
      {
        match: 'select id, updated_at, deleted, deleted_at, seq, received_at from notes',
        rows: [{ id: 'hoard', updated_at: 1, deleted: 0, deleted_at: null, seq: 1 }],
      },
    ]);
    const response = await handleNotesPut(
      db,
      jsonRequest('PUT', { rows: [nameRow('renamed')] }),
      user,
    );
    expect(response.status).toBe(200);
  });
});

describe('handleMusicStream — the replay bucket', () => {
  it('carries a rate bucket: a burst of unauthenticated stream hits 429s', async () => {
    // The route owns the bucket (routes.ts) and charges it per request —
    // a tokenless burst must not be free forever. Drive the ROUTE so the
    // dispatcher's bucket check runs exactly as in production.
    const { route } = await import('../server/routes');
    const db = new ScriptedDb();
    const statuses: number[] = [];
    for (let i = 0; i < 250; i++) {
      const response = await route(
        db,
        new Request('http://api.test/api/music/stream?s=garbage.AAAA'),
        '/api/music/stream',
      );
      statuses.push(response.status);
    }
    const four04 = statuses.filter((s) => s === 403).length;
    const four29 = statuses.filter((s) => s === 429).length;
    expect(four04).toBe(240); // the bucket's line: 240 pass, then it holds
    expect(four29).toBe(10);
  });
});
