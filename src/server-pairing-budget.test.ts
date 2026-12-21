import { beforeEach, describe, expect, it } from 'vitest';
import type { Db, Row } from '../server/db';
import { resetRateLimitsForTests } from '../server/ratelimit';
import {
  handlePairingClaim,
  pairingClaimBlocked,
  resetPairingBudgetForTests,
} from '../server/pairing';

/**
 * The failed-claim budgets — the pairing defense that holds when the
 * deployment shape hands a caller fresh rate-bucket keys (a forged
 * X-Forwarded-For per request behind an appending proxy). Pinned
 * here: the budgets block before any database work, the block is
 * indistinguishable from an ordinary invalid code, the window slides,
 * and — since the 2026-12-21 rebalance — a single loud source trips ITS
 * OWN line long before the shared one, so one address can no longer
 * refuse pairing for everyone (pairing is the lockout victim's
 * documented recovery path; the kill-switch and the brute-force
 * defense must not aim at the same door).
 */
class ScriptedDb implements Db {
  readonly kind = 'scripted';
  allCalls = 0;

  async all(): Promise<Row[]> {
    this.allCalls += 1;
    return [this.liveRow];
  }

  liveRow: Row = {
    user_id: 'user-1',
    email: 'user@example.test',
    expires_at: Date.now() + 60_000,
    claimed_hash: null,
  };

  async run(): Promise<void> {
    /* the successful claim's insert */
  }

  async runMany(): Promise<void> {
    /* not exercised by the claim path */
  }
}

function jsonRequest(body?: unknown, clientKeyHeader?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (clientKeyHeader) {
    headers['x-forwarded-for'] = clientKeyHeader;
    process.env.TRUST_PROXY_HOPS = '1';
  }
  return new Request('http://api.test/api/auth/pair/claim', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  resetRateLimitsForTests();
  resetPairingBudgetForTests();
  delete process.env.TRUST_PROXY_HOPS;
});

describe('the per-source failed-claim line', () => {
  it('trips for one loud source after 20 failures — without touching the global line', async () => {
    const db = new ScriptedDb();

    // 20 failed claims from ONE source — unknown codes, each answered 400.
    for (let i = 0; i < 20; i++) {
      db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 }; // dead code shape
      const response = await handlePairingClaim(
        db,
        jsonRequest({ code: String(i).padStart(6, '0') }, '203.0.113.7'),
      );
      expect(response.status).toBe(400);
    }
    expect(db.allCalls).toBe(20);

    // The 21st from the SAME source: blocked BEFORE the lookup — zero
    // database reads.
    const callsBefore = db.allCalls;
    const blocked = await handlePairingClaim(db, jsonRequest({ code: '123456' }, '203.0.113.7'));
    expect(blocked.status).toBe(400);
    expect(db.allCalls).toBe(callsBefore);

    // The global line is NOT tripped — one loud source must not refuse
    // pairing for everyone else.
    expect(pairingClaimBlocked('some-other-source')).toBe(false);
    // A different source still reaches the database (and its dead code
    // fails the ordinary way).
    const other = await handlePairingClaim(db, jsonRequest({ code: '654321' }, '198.51.100.9'));
    expect(other.status).toBe(400);
    expect(db.allCalls).toBe(callsBefore + 1);
  });

  it('answers a budget refusal with the same copy as an invalid code', async () => {
    const db = new ScriptedDb();
    db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 };
    for (let i = 0; i < 20; i++) {
      await handlePairingClaim(
        db,
        jsonRequest({ code: String(i).padStart(6, '0') }, '203.0.113.7'),
      );
    }
    const blockedBody = await bodyOf(
      await handlePairingClaim(db, jsonRequest({ code: '999999' }, '203.0.113.7')),
    );
    // A sweeper must not learn which refusals are budget refusals.
    expect(blockedBody.error).toBe(
      'This code is not valid — generate a new one on your signed-in device.',
    );
  });
});

describe('the global failed-claim line', () => {
  it('needs a distributed campaign now — one source cannot trip it alone', async () => {
    const db = new ScriptedDb();
    db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 };

    // One source fires every failure it can (its own line trips at 20 and
    // its further attempts stay refusals, but they still RECORD — an
    // attacker's own budget refusals count toward the campaign).
    for (let i = 0; i < 60; i++) {
      await handlePairingClaim(
        db,
        jsonRequest({ code: String(i).padStart(6, '0') }, '203.0.113.7'),
      );
    }
    expect(pairingClaimBlocked('another-household')).toBe(false);

    // Eight distinct sources (a forged-header botnet) drive the global
    // line to 150 — the kill-switch still exists for the distributed
    // shape, it just takes eight keys instead of one.
    const sources = ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4'];
    for (let round = 0; round < 5; round++) {
      for (const source of sources) {
        for (let i = 0; i < 5; i++) {
          const response = await handlePairingClaim(
            db,
            jsonRequest({ code: String(round * 10 + i).padStart(6, '0') }, source),
          );
          expect(response.status).toBe(400);
        }
      }
    }
    // 60 (one source, past its own line) + 100 (four sources x 5 x 5)
    // = 160 recorded failures — the global line is exhausted, for
    // everyone.
    expect(pairingClaimBlocked('a-fresh-honest-source')).toBe(true);
    const blocked = await handlePairingClaim(
      db,
      jsonRequest({ code: '384512' }, 'a-fresh-honest-source'),
    );
    expect(blocked.status).toBe(400);
  });

  it('does not count successful claims against the budget', async () => {
    const db = new ScriptedDb(); // live, unclaimed row — every claim succeeds
    for (let i = 0; i < 10; i++) {
      const response = await handlePairingClaim(db, jsonRequest({ code: '384512' }, '203.0.113.7'));
      expect(response.status).toBe(200);
    }
    expect(pairingClaimBlocked('203.0.113.7')).toBe(false);
    expect(pairingClaimBlocked('anyone')).toBe(false);
  });

  it('counts malformed bodies and non-six-digit guesses as nothing', async () => {
    const db = new ScriptedDb();
    await handlePairingClaim(db, jsonRequest({ code: '12345' }, '203.0.113.7')); // not a code shape
    await handlePairingClaim(db, jsonRequest({}, '203.0.113.7')); // no code at all
    expect(pairingClaimBlocked('203.0.113.7')).toBe(false);
    // A live code still claims after the noise.
    const response = await handlePairingClaim(db, jsonRequest({ code: '384512' }, '203.0.113.7'));
    expect(response.status).toBe(200);
  });
});
