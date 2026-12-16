import { beforeEach, describe, expect, it } from 'vitest';
import type { Db, Row } from '../server/db';
import { resetRateLimitsForTests } from '../server/ratelimit';
import {
  handlePairingClaim,
  pairingClaimBlocked,
  resetPairingBudgetForTests,
} from '../server/pairing';

/**
 * The server-wide failed-claim budget — the pairing defense that holds
 * when the deployment shape hands a caller fresh rate-bucket keys (a
 * forged X-Forwarded-For per request behind an appending proxy). Pinned
 * here: the budget blocks before any database work, the block is
 * indistinguishable from an ordinary invalid code, and the window slides.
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

function jsonRequest(body?: unknown): Request {
  return new Request('http://api.test/api/auth/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  resetRateLimitsForTests();
  resetPairingBudgetForTests();
});

describe('the server-wide failed-claim budget', () => {
  it('refuses the 41st failed claim without touching the database', async () => {
    const db = new ScriptedDb();

    // 40 failed claims — unknown codes, each answered 400.
    for (let i = 0; i < 40; i++) {
      db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 }; // dead code shape
      const response = await handlePairingClaim(
        db,
        jsonRequest({ code: String(i).padStart(6, '0') }),
      );
      expect(response.status).toBe(400);
    }
    expect(db.allCalls).toBe(40);

    // The 41st: blocked BEFORE the lookup — zero database reads.
    const callsBefore = db.allCalls;
    const blocked = await handlePairingClaim(db, jsonRequest({ code: '123456' }));
    expect(blocked.status).toBe(400);
    expect(db.allCalls).toBe(callsBefore);
    expect(pairingClaimBlocked()).toBe(true);
  });

  it('answers a budget refusal with the same copy as an invalid code', async () => {
    const db = new ScriptedDb();
    db.liveRow = { ...db.liveRow, expires_at: Date.now() - 1 };
    for (let i = 0; i < 40; i++) {
      await handlePairingClaim(db, jsonRequest({ code: String(i).padStart(6, '0') }));
    }
    const blockedBody = await bodyOf(await handlePairingClaim(db, jsonRequest({ code: '999999' })));
    // A sweeper must not learn which refusals are budget refusals.
    expect(blockedBody.error).toBe(
      'This code is not valid — generate a new one on your signed-in device.',
    );
  });

  it('does not count successful claims against the budget', async () => {
    const db = new ScriptedDb(); // live, unclaimed row — every claim succeeds
    for (let i = 0; i < 10; i++) {
      const response = await handlePairingClaim(db, jsonRequest({ code: '384512' }));
      expect(response.status).toBe(200);
    }
    expect(pairingClaimBlocked()).toBe(false);
  });

  it('counts malformed bodies and non-six-digit guesses as nothing', async () => {
    const db = new ScriptedDb();
    await handlePairingClaim(db, jsonRequest({ code: '12345' })); // not a code shape
    await handlePairingClaim(db, jsonRequest({})); // no code at all
    expect(pairingClaimBlocked()).toBe(false);
    // A live code still claims after the noise.
    const response = await handlePairingClaim(db, jsonRequest({ code: '384512' }));
    expect(response.status).toBe(200);
  });
});
