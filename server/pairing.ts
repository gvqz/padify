/**
 * Padify API — device pairing ("Link another device").
 *
 * The password-free way to sign a second device in: the signed-in device
 * offers a short-lived 6-digit code (shown on screen AND encoded in a QR
 * the new device can scan), the new device submits it and receives a
 * regular 30-day bearer session — the exact same shape the sign-in route
 * returns, so the client's session plumbing cannot tell them apart.
 *
 * The guarantees, and where they live:
 *  • Short-lived — every pairing expires five minutes after it is offered
 *    (PAIRING_TTL_MS); the boot/hourly sweep deletes the dead rows.
 *  • One-time — the claim is an INSERT into device_pairing_claims, whose
 *    primary key is the code hash. Two devices racing to claim the same
 *    code each attempt the insert; SQLite's UNIQUE constraint lets exactly
 *    one of them win, and the loser sees the same generic failure as any
 *    other invalid code. (The Db interface deliberately exposes no
 *    changes()/rowsAffected — `update ... where claimed_at is null` cannot
 *    be checked portably across the local and Turso backends, while a
 *    UNIQUE violation travels through both identically. The signup route
 *    already leans on this pattern for the duplicate-email race.)
 *  • Unstored secrets — the 6-digit code exists only on screen; the table
 *    keeps sha256(code), the same rule the sessions table applies to its
 *    bearer tokens. 10^6 possibilities sounds small, but the claim route
 *    is paced by its own tight rate bucket ('pair', 10/min per client
 *    address) AND a server-wide failed-claim budget (40 per 5 min — see
 *    CLAIM_FAILURE_BUDGET below, the defense that holds even when the
 *    deployment shape hands a caller fresh bucket keys), a live code
 *    lives 5 minutes, and a guessed code still has to win the one-time
 *    insert — the joint odds of a blind attack are negligible, and a code
 *    observed on screen dies at claim time.
 *  • One live code per account — offering a new code deletes the
 *    account's previous UNCLAIMED pairings, so "click it again" is also
 *    "revoke the old code". Claimed rows stay until their expiry sweeps,
 *    which is what lets the offering device's status poll see the
 *    "linked" flip.
 */

import { createHash, randomBytes } from 'node:crypto';
import { type Db, type Row } from './db';
import { json, readJson } from './http';
import { createSession } from './auth';
import { clientKey } from './ratelimit';
import { asString } from './notes';

/** How long an offered code stays claimable. */
const PAIRING_TTL_MS = 5 * 60_000;

/** The code is exactly six digits — the shape both the display and the
 * QR payload promise. */
const CODE_LENGTH = 6;

// ---------------------------------------------------------------------------
// The failed-claim budgets — the pairing defense that does not depend on
// addresses at all.
//
// The 'pair' bucket (10/min per client key) is the first line, but its key
// is a value the DEPLOYMENT SHAPE can let a caller mint: with
// TRUST_PROXY_HOPS>0 behind a proxy that APPENDS to X-Forwarded-For
// (alwaysdata's edge, nginx's default), every request names a fresh
// rightmost-minus-hops entry and the bucket paces nothing — the 2026-12-14
// audit demonstrated the full 6-digit sweep (~96s at line rate) exactly
// this way, and a 5-minute code life means a sweep is a takeover. The
// GLOBAL line below is keyed on NOTHING the caller controls: failed claims
// server-wide per rolling 5 minutes, anonymous traffic and forged headers
// alike — while a sweep needs 10^6.
// ---------------------------------------------------------------------------

/** Failed claims per window before the claim endpoint refuses everything.
 *
 * The budget is TWO lines since the 2026-12-21 rebalance (the audit
 * follow-up): a per-source line (20 failed claims per client key per
 * window) and the global line (150 server-wide). The global USED to be
 * 40 — which made it an anonymous kill-switch: ONE address spending its
 * 'pair' bucket (10/min) tripped the server-wide refusal in four
 * minutes, and pairing is the DOCUMENTED RECOVERY PATH for lockout
 * victims — the DoS and the brute-force defense were aimed at the same
 * door. The rebalance:
 *
 *  • Brute force stays negligible: the window equals a code's 5-minute
 *    life, so the global caps guesses at 150 per code — 150/1,000,000
 *    ≈ 0.015% per code, the same order as the ~50 guesses the per-key
 *    'pair' bucket already concedes one honest address.
 *  • The kill-switch now needs work: 150 failures at the per-key pace
 *    is EIGHT distinct client keys, not one — a botnet still can, a
 *    typo cluster or one angry address cannot.
 *  • The per-source line is depth, not the bound: clientKey is forgeable
 *    behind an appending proxy (see the header above), so the per-key
 *    budget only catches the shapes that do not forge — its job is
 *    tripping a single loud source LONG before the shared line, so the
 *    global budget stays for the distributed shape it exists for.
 */
const CLAIM_FAILURE_BUDGET = 150;
const CLAIM_FAILURE_BUDGET_PER_KEY = 20;
const CLAIM_FAILURE_WINDOW_MS = 5 * 60_000;
const claimFailureStamps: number[] = [];
const claimFailureStampsPerKey = new Map<string, number[]>();

/** Test hook — wipe both budgets between cases. */
export function resetPairingBudgetForTests(): void {
  claimFailureStamps.length = 0;
  claimFailureStampsPerKey.clear();
}

/** Slide one stamp list to the window; returns the live entries. */
function liveStamps(stamps: number[], now: number): number[] {
  while (stamps.length > 0 && stamps[0]! <= now - CLAIM_FAILURE_WINDOW_MS) {
    stamps.shift();
  }
  return stamps;
}

/** True when the failed-claim budget is exhausted for this source or server-wide. */
export function pairingClaimBlocked(key: string = 'local'): boolean {
  const now = Date.now();
  if (liveStamps(claimFailureStamps, now).length >= CLAIM_FAILURE_BUDGET) {
    return true;
  }
  const keyStamps = claimFailureStampsPerKey.get(key);
  return keyStamps !== undefined && liveStamps(keyStamps, now).length >= CLAIM_FAILURE_BUDGET_PER_KEY;
}

function recordClaimFailure(key: string): void {
  const now = Date.now();
  claimFailureStamps.push(now);
  if (claimFailureStamps.length === CLAIM_FAILURE_BUDGET) {
    // One line per episode — the same visibility rule the sign-in lockout
    // follows: a sustained campaign repeats the line once per window, an
    // honest cluster of typos bursts it once and never again.
    console.warn(
      '[padify-api] pairing claim budget exhausted — failed codes across the server crossed ' +
        `${CLAIM_FAILURE_BUDGET} in 5 minutes. A full 6-digit sweep looks exactly like this; ` +
        'the endpoint refuses further claims until the window slides.',
    );
  }
  const keyStamps = claimFailureStampsPerKey.get(key) ?? [];
  keyStamps.push(now);
  claimFailureStampsPerKey.set(key, keyStamps);
  // Forged-header campaigns can grow the per-key map without bound; the
  // entries are tiny (≤ 20 stamps each), but the map itself needs a
  // sweep — lazily, on the record path, not on every read.
  if (claimFailureStampsPerKey.size > 512) {
    for (const [mapKey, stamps] of claimFailureStampsPerKey) {
      if (liveStamps(stamps, now).length === 0) {
        claimFailureStampsPerKey.delete(mapKey);
      }
    }
  }
}

export interface PairingUser {
  id: string;
  email: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * " 384 - 512 " → "384512". Pasted text picks up spaces, dashes and
 * autocomplete artifacts; the display shows the code grouped, so the
 * claim path accepts any spelling that reduces to the six digits. Anything
 * else is not a code.
 */
export function normalizePairingCode(value: unknown): string | null {
  const digits = asString(value).replace(/\D+/g, '');
  return digits.length === CODE_LENGTH ? digits : null;
}

/**
 * Six decimal digits, uniformly drawn. randomBytes(4) mod 10^6 carries a
 * tiny modulo bias (2^32 is not a multiple of 10^6), so the draw rejects
 * the tail: values at or above floor(2^32 / 10^6) * 10^6 are redrawn and
 * the remainder is taken over an exactly-divisible range.
 */
function generatePairingCode(): string {
  const range = 1_000_000;
  const limit = Math.floor(0x1_0000_0000 / range) * range;
  for (;;) {
    const draw = randomBytes(4).readUInt32BE(0);
    if (draw < limit) {
      return String(draw % range).padStart(CODE_LENGTH, '0');
    }
  }
}

/** POST /api/auth/pair — offer a code (signed-in device). */
export async function handlePairingCreate(
  db: Db,
  request: Request,
  user: PairingUser,
): Promise<Response> {
  // Retire the account's previous unclaimed codes first: the panel shows
  // one code at a time, and an abandoned screenful should not stay
  // claimable behind the user's back. Claimed rows survive — they are the
  // receipt the status poll reads.
  await db.run(
    'delete from device_pairings where user_id = ? and code_hash not in (select code_hash from device_pairing_claims)',
    [user.id]
  );

  const code = generatePairingCode();
  const now = Date.now();
  const expiresAt = now + PAIRING_TTL_MS;
  await db.run(
    'insert into device_pairings (code_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)',
    [sha256(code), user.id, now, expiresAt]
  );

  return json(request, { code, expires_at: expiresAt }, 201);
}

/** POST /api/auth/pair/claim — consume a code (the new device). */
export async function handlePairingClaim(db: Db, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }

  const code = normalizePairingCode(body.code);
  if (!code) {
    return json(request, { error: 'Enter the 6-digit code shown on your other device.' }, 400);
  }

  // The budgets FIRST, before any database work: a burned budget
  // answers every further guess with the same cheap refusal. The
  // message stays the generic invalid-code copy — a sweeper must not
  // learn which refusals are budget refusals.
  //
  // A budget-refused attempt records NOTHING (SEC-4): the old path
  // recorded the refusal as another failure, so every refused attempt
  // extended the exhaustion window — a bounded burst became a
  // self-perpetuating lock held indefinitely by any attacker with a few
  // addresses, on the exact door (account recovery) lockout victims
  // need open. The refusal already costs the attacker everything it
  // will get; recording it only serves them. The lockout is now
  // bounded: it ends when the RECORDED failures slide out of their
  // window, no matter how long the spray continues.
  const sourceKey = clientKey(request);
  if (pairingClaimBlocked(sourceKey)) {
    return json(
      request,
      { error: 'This code is not valid — generate a new one on your signed-in device.' },
      400,
    );
  }

  const codeHash = sha256(code);
  const rows = await db.all(
    `select pairings.user_id as user_id, pairings.expires_at as expires_at,
            users.email as email, claims.code_hash as claimed_hash
     from device_pairings as pairings
     join users on users.id = pairings.user_id
     left join device_pairing_claims as claims on claims.code_hash = pairings.code_hash
     where pairings.code_hash = ?`,
    [codeHash]
  );
  const row: Row | undefined = rows[0];

  // One message for every dead-code shape — unknown, expired, already
  // claimed — so the response never helps anyone distinguish them. The
  // wording points at the fix (generate a fresh code) because every
  // failure here is terminal for this code.
  const invalid = json(
    request,
    { error: 'This code is not valid — generate a new one on your signed-in device.' },
    400,
  );
  if (!row) {
    recordClaimFailure(sourceKey);
    return invalid;
  }
  const expiresAt = Number(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || row.claimed_hash != null) {
    recordClaimFailure(sourceKey);
    return invalid;
  }

  // THE one-time gate: the insert's primary key is the code hash, so a
  // second claimer — same device retrying or a racer — draws the UNIQUE
  // violation and folds into the same generic answer. The session below
  // is created only for the insert that won.
  try {
    await db.run('insert into device_pairing_claims (code_hash, claimed_at) values (?, ?)', [
      codeHash,
      Date.now()
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      recordClaimFailure(sourceKey);
      return invalid;
    }
    throw err;
  }

  const token = await createSession(db, String(row.user_id));
  // The paired device's response is byte-for-byte the sign-in shape — the
  // client stores it through the same session plumbing (src/cloud/sync.ts).
  return json(request, { token, user: { id: String(row.user_id), email: String(row.email) } });
}

/**
 * POST /api/auth/pair/status — the offering device polls while its panel
 * shows the code, so the moment the other device claims it the QR view
 * can flip to "linked". Ownership is checked against the SESSION user:
 * a code you did not offer answers exactly like an unknown one.
 */
export async function handlePairingStatus(
  db: Db,
  request: Request,
  user: PairingUser,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }

  const code = normalizePairingCode(body.code);
  if (!code) {
    return json(request, { valid: false, claimed: false });
  }

  const rows = await db.all(
    `select pairings.user_id as user_id, pairings.expires_at as expires_at,
            claims.code_hash as claimed_hash
     from device_pairings as pairings
     left join device_pairing_claims as claims on claims.code_hash = pairings.code_hash
     where pairings.code_hash = ?`,
    [sha256(code)]
  );
  const row: Row | undefined = rows[0];
  if (!row || String(row.user_id) !== user.id) {
    return json(request, { valid: false, claimed: false });
  }

  const expiresAt = Number(row.expires_at);
  const valid = Number.isFinite(expiresAt) && expiresAt > Date.now();
  return json(request, {
    valid,
    claimed: row.claimed_hash != null,
    expires_at: Number.isFinite(expiresAt) ? expiresAt : undefined,
  });
}

/** The sweep line the boot/hourly maintenance pass runs. Claim rows
 * cascade — the receipt dies with its code. */
export async function sweepExpiredPairings(db: Db): Promise<number> {
  const rows = await db.all(
    'select count(*) as count from device_pairings where expires_at <= ?',
    [Date.now()]
  );
  await db.run('delete from device_pairings where expires_at <= ?', [Date.now()]);
  return Number(rows[0]?.count) || 0;
}
