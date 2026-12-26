import { beforeEach, describe, expect, it, vi } from 'vitest';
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

    // One source fires every failure it can: its own line trips at 20 and
    // its FURTHER attempts are refused WITHOUT recording (a blocked
    // attempt must not extend the lock it is trying to hold — SEC-4), so
    // one address can record at most 20 failures and the global line
    // stays open for everyone else.
    for (let i = 0; i < 60; i++) {
      await handlePairingClaim(
        db,
        jsonRequest({ code: String(i).padStart(6, '0') }, '203.0.113.7'),
      );
    }
    expect(pairingClaimBlocked('another-household')).toBe(false);

    // Eight distinct sources (a forged-header botnet) drive the global
    // line past 150 — each records exactly 20 real failures before its
    // own line trips, so 8 x 20 = 160 recorded: the kill-switch still
    // exists for the distributed shape, it just takes eight keys AND
    // 160 database-touching attempts.
    const sources = [
      '198.51.100.1',
      '198.51.100.2',
      '198.51.100.3',
      '198.51.100.4',
      '198.51.100.5',
      '198.51.100.6',
      '198.51.100.7',
      '198.51.100.8',
    ];
    for (const source of sources) {
      for (let i = 0; i < 20; i++) {
        const response = await handlePairingClaim(
          db,
          jsonRequest({ code: String(i).padStart(6, '0') }, source),
        );
        expect(response.status).toBe(400);
      }
    }
    expect(pairingClaimBlocked('a-fresh-honest-source')).toBe(true);
    const blocked = await handlePairingClaim(
      db,
      jsonRequest({ code: '384512' }, 'a-fresh-honest-source'),
    );
    expect(blocked.status).toBe(400);
  });

  it('blocked attempts do not extend the exhaustion window — the lockout is bounded (SEC-4)', async () => {
    vi.useFakeTimers();
    try {
      const db = new ScriptedDb();
      db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 };

      // The distributed shape exhausts the global line (8 x 20 recorded).
      const sources = [
        '198.51.100.1',
        '198.51.100.2',
        '198.51.100.3',
        '198.51.100.4',
        '198.51.100.5',
        '198.51.100.6',
        '198.51.100.7',
        '198.51.100.8',
      ];
      for (const source of sources) {
        for (let i = 0; i < 20; i++) {
          await handlePairingClaim(
            db,
            jsonRequest({ code: String(i).padStart(6, '0') }, source),
          );
        }
      }
      expect(pairingClaimBlocked('a-victim-trying-to-recover')).toBe(true);

      // The spray keeps hammering while the budget is burned — hundreds
      // of blocked attempts. Under the old recording-on-refusal path
      // every one of these pushed a fresh stamp and the window never
      // slid; now they record nothing.
      for (let i = 0; i < 500; i++) {
        const response = await handlePairingClaim(
          db,
          jsonRequest({ code: '777777' }, `203.0.113.${(i % 250) + 1}`),
        );
        expect(response.status).toBe(400);
      }

      // The window slides past the LAST RECORDED failure — the lockout
      // ends even though the spray never stopped. The recovery door
      // opens for the honest victim.
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
      expect(pairingClaimBlocked('a-victim-trying-to-recover')).toBe(false);

      // And the refusals the spray produced carried no stamps: the very
      // next claim reaches the database (the sweep cannot tell a budget
      // refusal from a bad code, but the state behind them is clean).
      const db2 = new ScriptedDb(); // fresh live row: a real claim succeeds
      const ok = await handlePairingClaim(
        db2,
        jsonRequest({ code: '384512' }, 'a-victim-trying-to-recover'),
      );
      expect(ok.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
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
