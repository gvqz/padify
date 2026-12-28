/**
 * Padify API — password hashing and bearer sessions.
 *
 * Passwords: scrypt (node:crypto) with a per-user random salt, stored as
 * "scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>" — the cost parameters ride IN
 * the stored format, so raising them later is a constant change plus the
 * transparent rehash on sign-in, never a flag day. Rows written before
 * the versioned format ("scrypt$<saltHex>$<hashHex>", node's default
 * N=2^14) verify against their own cost and upgrade transparently on the
 * next successful sign-in. Verification is constant-time, and the
 * missing-account path runs the same scrypt work against a dummy so the
 * clock cannot separate "no such email" from "wrong password".
 *
 * The REQUEST-PATH hashing is async (crypto.scrypt): scrypt is 30-300ms
 * of CPU, and the server is a single-threaded Bun serve loop — sync scrypt
 * there meant a burst of auth calls could queue unbounded synchronous
 * crypto work and stall every in-flight request (music streams
 * included). No sync scrypt remains anywhere.
 *
 * Sessions: 32 random bytes handed to the client as a bearer token; only
 * sha256(token) is stored, so a database leak cannot impersonate anyone.
 * Sessions expire after 30 days without a validated /api/me call.
 */

import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual
} from 'node:crypto';
import type { Db } from './db';

const KEY_LENGTH = 64;
const SESSION_TTL_MS = 30 * 86_400_000;
/** Sessions slide forward when they would expire within two weeks. */
const SESSION_RENEW_THRESHOLD_MS = 15 * 86_400_000;

/**
 * The scrypt cost parameters. N=2^17, r=8, p=1 is OWASP's interactive
 * floor (128 MiB, ~280ms measured on the deployment target): the server
 * holds plaintext notes for every account, so the offline guessing cost
 * against a leaked hash IS the account's lock, and node's default
 * (N=2^14, ~34ms) falls to a modest GPU rig. Sign-ins are rare and
 * rate-limited; the one-time per-row rehash below is the only ask this
 * makes of the request paths.
 */
const SCRYPT_N = 1 << 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
/** 2x the parameters' own memory (128*N*r = 128 MiB) — node's 32 MiB
 * maxmem default refuses N=2^17 outright, so the option is explicit. */
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

/**
 * The scrypt SLOT — every scrypt the server runs passes through here, one
 * job at a time.
 *
 * scrypt allocates its whole working set up front: 128 MiB at the current
 * cost. The deployment target budgets 256 MB for the whole account (idle
 * RSS ~46 MB, sibling sites sharing the rest), and two scrypts overlapping
 * — the row verify beside the timing dummy, or two clients signing in —
 * peak at ~300 MB RSS (measured 2026-12-29, Bun 1.3.14, standalone script:
 * 301 MB for ONE existing-account sign-in). So jobs are serialized (the
 * peak is one working set, ~180 MB), and the queue is capped: past
 * SCRYPT_QUEUE_LIMIT jobs waiting, a new one is refused fast with
 * ScryptBusyError instead of piling requests (and their memory) up behind
 * a slow one. Honest traffic sits far under the cap — the 'auth' bucket
 * allows 30 sign-ins a minute and one job runs ~280 ms; the cap exists for
 * the shapes the per-address buckets cannot see (ratelimit.ts clientKey).
 * Callers answer the refusal with the rate limiter's own 429 copy.
 */
export class ScryptBusyError extends Error {
  constructor() {
    super('scrypt queue is full');
    this.name = 'ScryptBusyError';
  }
}

const SCRYPT_QUEUE_LIMIT = 8;
let scryptTail: Promise<unknown> = Promise.resolve();
let scryptWaiting = 0;

/** The jobs admitted and not yet finished — the queue's own read. */
export function scryptQueueDepthForTests(): number {
  return scryptWaiting;
}

type ScryptOptions = { N?: number; r?: number; p?: number; maxmem?: number };
type ScryptRunner = (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: ScryptOptions
) => Promise<Buffer>;

let scryptRunnerForTests: ScryptRunner | null = null;

/** Test hook — replaces the crypto call (the slot logic stays real). */
export function setScryptRunnerForTests(runner: ScryptRunner | null): void {
  scryptRunnerForTests = runner;
}

function rawScrypt(
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: ScryptOptions
): Promise<Buffer> {
  if (scryptRunnerForTests) {
    return scryptRunnerForTests(password, salt, keylen, options);
  }
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function scrypt(
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options?: ScryptOptions
): Promise<Buffer> {
  if (scryptWaiting >= SCRYPT_QUEUE_LIMIT) {
    return Promise.reject(new ScryptBusyError());
  }
  scryptWaiting += 1;
  const settled = (): void => {
    scryptWaiting -= 1;
  };
  const job = scryptTail.then(() => rawScrypt(password, salt, keylen, options ?? {}));
  scryptTail = job.catch(() => undefined);
  job.then(settled, settled);
  return job;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/** A parsed stored hash: its own cost parameters plus its bytes. */
interface StoredHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
  /** Cheaper than the current cost — the sign-in route rehashes it. */
  needsUpgrade: boolean;
}

/**
 * Reads a stored hash of either generation. Malformed bytes (a damaged
 * row) return null — the caller falls to the dummy path, never a crash.
 * The parameter bounds are defense in depth: the hash comes from the
 * operator's own database, but a crafted N must not turn one verify into
 * a memory bomb.
 */
function parseStoredHash(stored: string): StoredHash | null {
  const parts = stored.split('$');
  if (parts[0] !== 'scrypt') {
    return null;
  }
  if (parts.length === 3) {
    // Legacy format — node's original defaults (N=2^14, r=8, p=1).
    const salt = Buffer.from(parts[1] ?? '', 'hex');
    const hash = Buffer.from(parts[2] ?? '', 'hex');
    if (salt.length === 0 || hash.length === 0) {
      return null;
    }
    return { N: 1 << 14, r: 8, p: 1, salt, hash, needsUpgrade: true };
  }
  if (parts.length === 6) {
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) {
      return null;
    }
    if (N < 1 << 10 || N > 1 << 22 || (N & (N - 1)) !== 0) {
      return null; // power-of-two within sane bounds
    }
    if (r < 1 || r > 64 || p < 1 || p > 8) {
      return null;
    }
    const salt = Buffer.from(parts[4] ?? '', 'hex');
    const hash = Buffer.from(parts[5] ?? '', 'hex');
    if (salt.length === 0 || hash.length === 0) {
      return null;
    }
    return { N, r, p, salt, hash, needsUpgrade: N < SCRYPT_N || r < SCRYPT_R || p < SCRYPT_P };
  }
  return null;
}

/**
 * A fixed, deliberately-wrong hash for the missing-user path. Verifying
 * against it costs the same scrypt as a real check, so the sign-in route
 * can equalize the timing between "no such account" and "wrong password"
 * — the `||` short-circuit used to answer missing emails ~100ms faster,
 * a clean enumeration oracle that defeated the uniform error copy.
 *
 * Lazy (not the old boot-time constant): the current cost is ~280ms of
 * CPU, and boot must not pay it — the first auth request pays the
 * computation once, every later request reuses the cached hash.
 */
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= hashPassword('padify-timing-equalizer');
  return dummyHashPromise;
}

async function verifyParsed(password: string, target: StoredHash): Promise<boolean> {
  const actual = await scrypt(password, target.salt, target.hash.length, {
    N: target.N,
    r: target.r,
    p: target.p,
    maxmem: Math.max(SCRYPT_MAXMEM, 128 * target.N * target.r * 2),
  });
  return target.hash.length === actual.length && timingSafeEqual(target.hash, actual);
}

export async function verifyPasswordWithCost(
  password: string,
  stored?: string | null
): Promise<boolean> {
  const parsed = stored ? parseStoredHash(String(stored)) : null;
  if (parsed === null) {
    // A missing or malformed stored hash runs the SAME scrypt work
    // against the dummy at the CURRENT cost before failing — callers
    // must not be able to tell "user absent" from "password wrong" by
    // the clock.
    const dummy = parseStoredHash(await dummyHash());
    return dummy === null ? false : verifyParsed(password, dummy);
  }
  // The dummy is what equalizes the cost of a row that is CHEAPER than it
  // (a legacy row verifies in ~34 ms, an absent account costs ~280 ms). A
  // row already AT the current cost is its own equalizer — one scrypt
  // answers it, and the parallel dummy it used to run beside is pure
  // memory (two working sets for one verdict). Sequential now, never
  // concurrent: the dummy runs first, the legacy row's cheap verify after.
  if (!parsed.needsUpgrade) {
    return verifyParsed(password, parsed);
  }
  const dummy = parseStoredHash(await dummyHash());
  if (dummy !== null) {
    await verifyParsed(password, dummy);
  }
  return verifyParsed(password, parsed);
}

/**
 * True when a stored hash verifies but carries cheaper parameters than
 * the current cost. The sign-in route rehashes-and-writes after a
 * successful verify (the plaintext password is in hand and
 * authenticated) — the standard transparent upgrade path, so every
 * legacy row hardens itself the first time its owner signs in.
 */
export function passwordHashNeedsUpgrade(stored: string | null | undefined): boolean {
  const parsed = stored ? parseStoredHash(String(stored)) : null;
  return parsed !== null && parsed.needsUpgrade;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface SessionUser {
  id: string;
  email: string;
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  await db.run(
    'insert into sessions (token_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)',
    [sha256(token), userId, now, now + SESSION_TTL_MS]
  );
  return token;
}

/** Resolves the bearer token to its user, or null when missing/expired. */
export async function userForRequest(db: Db, request: Request): Promise<SessionUser | null> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return null;
  }

  const tokenHash = sha256(match[1].trim());
  const rows = await db.all(
    `select sessions.expires_at as expires_at, users.id as user_id, users.email as email
     from sessions join users on users.id = sessions.user_id
     where sessions.token_hash = ?`,
    [tokenHash]
  );
  const row = rows[0];
  if (!row) {
    return null;
  }

  const expiresAt = Number(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    await db.run('delete from sessions where token_hash = ?', [tokenHash]);
    return null;
  }

  // Sliding renewal — throttled to avoid a write on every request.
  if (expiresAt - Date.now() < SESSION_RENEW_THRESHOLD_MS) {
    await db.run('update sessions set expires_at = ? where token_hash = ?', [
      Date.now() + SESSION_TTL_MS,
      tokenHash
    ]);
  }

  return { id: String(row.user_id), email: String(row.email) };
}

export async function destroySession(db: Db, request: Request): Promise<void> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (match) {
    await db.run('delete from sessions where token_hash = ?', [sha256(match[1].trim())]);
  }
}

/**
 * Signs out EVERYWHERE except the token that made the call: the password
 * change and the explicit "sign out of all devices" both want the other
 * sessions gone while the caller stays signed in.
 */
export async function destroyOtherSessions(
  db: Db,
  request: Request,
  userId: string
): Promise<void> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return;
  }
  await db.run('delete from sessions where user_id = ? and token_hash <> ?', [
    userId,
    sha256(match[1].trim()),
  ]);
}
