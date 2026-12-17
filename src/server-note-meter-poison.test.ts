/**
 * The NULL-name meter poisoning — the regression test for the round-3
 * audit finding (2026-12-17) the scripted quota test could not see.
 *
 * The bug: the notes byte meter summed
 *   length(cast(content as blob)) + length(cast(name as blob))
 * as ONE term. SQLite's length(NULL) is NULL, and NULL + <bytes> is
 * NULL, and sum() ignores NULL inputs — so any row whose NAME is NULL
 * (the client's default for every unnamed note) contributed NOTHING to
 * the meter. An account of unnamed notes metered 0 bytes while holding
 * unlimited content: proven live, 16 rows × 1.9 MB pushed past the
 * 25 MB quota with every push answering 200 and /api/usage reading 0.
 *
 * The guardrail suite that was supposed to pin the meter uses a
 * ScriptedDb whose scripted `total` answers the quota question without
 * ever RUNNING the SQL — the poison lived in the statement itself, so
 * no scripted row count could catch it. This file pins it two ways:
 *
 *  1. SOURCE SHAPE — the meter SQL in server/notes.ts and server/usage.ts
 *     must coalesce EVERY term inside the sum (CI's Node 22 cannot load
 *     node:sqlite, so this is the guarantee the suite carries).
 *  2. REAL SQL — when a SQLite engine is importable (Node >= 22.5 with
 *     the flag, Node 24+, Bun), the EXACT meter statements run against a
 *     real table with a NULL-name row and must report the content bytes.
 *     Where this part runs it is the end-to-end proof; where it cannot
 *     run, part 1 holds the line.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const notesSource = readFileSync(resolve(process.cwd(), 'server/notes.ts'), 'utf8');
const usageSource = readFileSync(resolve(process.cwd(), 'server/usage.ts'), 'utf8');

describe('the notes byte meter cannot be NULL-poisoned (source shape)', () => {
  it('handleNotesPut meters every term inside the sum', () => {
    // The standing-total query is the quota's read of what the account
    // already holds. Each length() must be coalesced on its own — the
    // poisoned shape (one coalesce wrapped around a NULL-able sum) is
    // exactly what the 2026-12-17 finding pushed 28.5 MB past.
    expect(notesSource).toContain('as total');
    expect(notesSource).toContain(
      'coalesce(sum(coalesce(length(cast(content as blob)), 0)'
    );
    expect(notesSource).toContain(
      '+ coalesce(length(cast(name as blob)), 0)), 0) as total'
    );
    expect(notesSource).not.toContain(
      'sum(length(cast(content as blob)) + length(cast(name as blob)))'
    );
  });

  it('handleUsageGet meters every term inside the sum', () => {
    // The usage page reads the same measurement the quota counts — the
    // same poisoned shape made it report 0 bytes for unnamed accounts.
    expect(usageSource).toContain('as bytes');
    expect(usageSource).toContain(
      'coalesce(sum(coalesce(length(cast(content as blob)), 0)'
    );
    expect(usageSource).not.toContain(
      'sum(length(cast(content as blob)) + length(cast(name as blob)))'
    );
  });

  it('the per-row credit query was already per-term (never regresses)', () => {
    expect(notesSource).toContain(
      'coalesce(length(cast(content as blob)), 0)'
    );
  });
});

describe('the notes byte meter against a real SQLite engine', () => {
  type RealDb = {
    exec(sql: string): unknown;
    prepare(sql: string): {
      get(...args: unknown[]): Record<string, unknown>;
      run(...args: unknown[]): unknown;
    };
    close?(): void;
  };

  let enginePromise: Promise<RealDb | null> | null = null;

  /** Lazily opens a real in-memory SQLite, or null when no engine imports. */
  function openEngine(): Promise<RealDb | null> {
    if (enginePromise) {
      return enginePromise;
    }
    enginePromise = (async () => {
      try {
        // Node >= 24 (unflagged) or Node 22.5+ with the experimental
        // flag; Bun answers with bun:sqlite. Specifiers ride variables
        // so esbuild/vite never resolves them statically — the dodge
        // server/db.ts uses. If neither imports, the suite skips; the
        // source-shape tests above still pin the SQL.
        const bunSpecifier = 'bun:sqlite';
        const nodeSpecifier = 'node:sqlite';
        const mod = ((globalThis as { Bun?: unknown }).Bun !== undefined
          ? await import(/* @vite-ignore */ bunSpecifier)
          : await import(/* @vite-ignore */ nodeSpecifier)) as unknown as {
          Database?: new (p: string) => RealDb;
          DatabaseSync?: new (p: string) => RealDb;
        };
        const Ctor = mod.Database ?? mod.DatabaseSync;
        return Ctor ? new Ctor(':memory:') : null;
      } catch {
        return null;
      }
    })();
    return enginePromise;
  }

  it('a NULL-name row contributes its content bytes', async () => {
    const engine = await openEngine();
    if (!engine) {
      console.warn('no SQLite engine importable — source-shape tests carry the pin');
      return;
    }
    engine.exec(
      'create table if not exists notes (id text primary key, user_id text, name text, content text not null default "")'
    );
    engine
      .prepare(
        'insert into notes (id, user_id, name, content) values (?, ?, NULL, ?)'
      )
      .run('a', 'u1', 'x'.repeat(1_900_000));
    engine
      .prepare(
        "insert into notes (id, user_id, name, content) values (?, ?, NULL, '')"
      )
      .run('b', 'u1');

    // The exact meter shape from server/notes.ts (handleNotesPut's
    // standing total) and server/usage.ts (the per-type slice).
    const total = engine
      .prepare(
        `select coalesce(sum(coalesce(length(cast(content as blob)), 0)
                        + coalesce(length(cast(name as blob)), 0)), 0) as total,
                count(*) as row_count
           from notes where user_id = ?`
      )
      .get('u1') as { total: number; row_count: number };
    expect(total.total).toBe(1_900_000);
    expect(total.row_count).toBe(2);

    // …and the poisoned shape it replaced, pinned as WRONG here so a
    // future refactor cannot reintroduce it silently.
    const poisoned = engine
      .prepare(
        `select coalesce(sum(length(cast(content as blob)) + length(cast(name as blob))), 0) as total
           from notes where user_id = ?`
      )
      .get('u1') as { total: number };
    expect(poisoned.total).toBe(0);
  });

  it('named and unnamed rows meter together', async () => {
    const engine = await openEngine();
    if (!engine) {
      console.warn('no SQLite engine importable — source-shape tests carry the pin');
      return;
    }
    engine.exec(
      'create table if not exists notes (id text primary key, user_id text, name text, content text not null default "")'
    );
    engine
      .prepare('insert into notes (id, user_id, name, content) values (?, ?, ?, ?)')
      .run('c', 'u2', '名'.repeat(3), 'y'.repeat(100));
    engine
      .prepare('insert into notes (id, user_id, name, content) values (?, ?, NULL, ?)')
      .run('d', 'u2', 'z'.repeat(50));
    const total = engine
      .prepare(
        `select coalesce(sum(coalesce(length(cast(content as blob)), 0)
                        + coalesce(length(cast(name as blob)), 0)), 0) as total
           from notes where user_id = ?`
      )
      .get('u2') as { total: number };
    // 100 + 50 content bytes + 9 name bytes (3 CJK chars × 3 bytes).
    expect(total.total).toBe(159);
  });
});
