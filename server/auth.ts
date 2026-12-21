/**
 * Padify API — password hashing and bearer sessions.
 *
 * Passwords: scrypt (node:crypto) with a per-user random salt, stored as
 * "scrypt$<saltHex>$<hashHex>". Verification is constant-time. The
 * REQUEST-PATH hashing is async (crypto.scrypt): scrypt is 30-100ms of
 * CPU, and the server is a single-threaded Bun serve loop — sync scrypt
 * there meant a burst of auth calls could queue unbounded synchronous
 * crypto work and stall every in-flight request (music streams
 * included). The only sync spelling left is the module-load dummy below.
 *
 * Sessions: 32 random bytes handed to the client as a bearer token; only
 * sha256(token) is stored, so a database leak cannot impersonate anyone.
 * Sessions expire after 30 days without a validated /api/me call.
 */

import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  scryptSync,
  timingSafeEqual
} from 'node:crypto';
import type { Db } from './db';

const KEY_LENGTH = 64;
const SESSION_TTL_MS = 30 * 86_400_000;
/** Sessions slide forward when they would expire within two weeks. */
const SESSION_RENEW_THRESHOLD_MS = 15 * 86_400_000;

/** crypto.scrypt promisified — the async spelling the request paths use. */
function scrypt(
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * A fixed, deliberately-wrong hash for the missing-user path. Verifying
 * against it costs the same ~50-100ms of scrypt as a real check, so the
 * sign-in route can equalize the timing between "no such account" and
 * "wrong password" — the `||` short-circuit used to answer missing
 * emails ~100ms faster, a clean enumeration oracle that defeated the
 * uniform error copy.
 *
 * Sync on purpose: this runs ONCE at module load (boot), never on a
 * request path — a boot-time constant is the one place sync scrypt
 * belongs.
 */
const DUMMY_PASSWORD_COMPUTED = ((): string => {
  const salt = randomBytes(16);
  const hash = scryptSync('padify-timing-equalizer', salt, KEY_LENGTH);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
})();

export async function verifyPasswordWithCost(
  password: string,
  stored?: string | null
): Promise<boolean> {
  // A missing or malformed stored hash runs the SAME scrypt work against
  // the dummy before failing — callers must not be able to tell "user
  // absent" from "password wrong" by the clock.
  const target =
    stored && typeof stored === 'string' && stored.split('$').length === 3
      ? stored
      : DUMMY_PASSWORD_COMPUTED;
  const parts = target.split('$');
  const result =
    parts.length === 3 && parts[0] === 'scrypt' ? await verifyAgainst(password, parts) : false;
  return result;
}

async function verifyAgainst(password: string, parts: string[]): Promise<boolean> {
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = await scrypt(password, salt, expected.length || KEY_LENGTH);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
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
