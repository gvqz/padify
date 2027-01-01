/**
 * Padify API — the signup and signin routes.
 *
 * Session and password primitives live in auth.ts; this module is the
 * route-shaped glue around them: body validation, the per-account lockout,
 * and the email-enumeration-closing error messages.
 */

import { type Db } from './db';
import { json, readJson } from './http';
import {
  clearSigninFailures,
  recordSigninFailure,
  signinBlocked,
  recordSignupAttempt,
  signupBlocked
} from './ratelimit';
import {
  createSession,
  destroyOtherSessions,
  hashPassword,
  passwordHashNeedsUpgrade,
  ScryptBusyError,
  verifyPasswordWithCost
} from './auth';
import { asString } from './notes';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The scrypt slot's refusal (auth.ts): one job at a time, a short queue —
 * a full queue answers the caller at once with the rate limiter's own
 * copy, not a 500 and not a request held hostage behind the pile.
 */
function tooBusy(request: Request): Response {
  return json(request, { error: 'Too many attempts — wait a moment and try again.' }, 429);
}

async function scryptOrBusy<T>(request: Request, job: () => Promise<T>): Promise<{ value: T } | { busy: true }> {
  try {
    return { value: await job() };
  } catch (error) {
    if (error instanceof ScryptBusyError) {
      return { busy: true };
    }
    throw error;
  }
}

export function normalizeEmail(value: unknown): string | null {
  const email = asString(value).trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return null;
  }
  return email;
}

export async function handleSignup(db: Db, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }

  const email = normalizeEmail(body.email);
  const password = asString(body.password);
  if (!email) {
    return json(request, { error: 'Enter a valid email address.' }, 400);
  }
  const policyError = passwordPolicyError(password);
  if (policyError) {
    return json(request, { error: policyError }, 400);
  }

  // The per-address signup cooldown (SEC-6b) runs before the scrypt
  // hash: a paced address costs the caller one map lookup, not the
  // expensive hash. Pacing keys on the address the attempt NAMES — the
  // one thing a squatting script cannot rotate when the 'auth' bucket
  // (which keys on the client) is multiplied across addresses. The
  // attempt is recorded whether the insert lands or dies on UNIQUE:
  // the budget paces the campaign, and the honest user's retry after a
  // typo has the whole five-per-hour budget to itself.
  if (signupBlocked(email)) {
    return json(
      request,
      { error: 'Too many signup attempts for this address — try again later.' },
      429,
    );
  }
  recordSignupAttempt(email);

  const userId = crypto.randomUUID();
  const now = Date.now();
  const hashed = await scryptOrBusy(request, () => hashPassword(password));
  if ('busy' in hashed) {
    return tooBusy(request);
  }
  try {
    await db.run(
      'insert into users (id, email, password_hash, created_at) values (?, ?, ?, ?)',
      [userId, email, hashed.value, now]
    );
  } catch (err) {
    // UNIQUE violation on email — the schema's `email text not null unique`
    // constraint is the source of truth. Catching it here returns the same
    // generic "Wrong email or password" message the signin endpoint
    // returns, closing the 409-vs-201 race the previous SELECT-then-INSERT
    // had (an attacker could enumerate valid emails by observing the two
    // distinct codes). Also resolves the TOCTOU between the SELECT and
    // INSERT.
    //
    // RESIDUAL, accepted: signup still distinguishes "email in use" (401)
    // from "email free" (201) — enumeration survives through this route,
    // because a no-email-verification signup cannot say "maybe we made
    // the account, check your inbox" without an inbox to write to, and a
    // fake 201 without a session would strand a genuine user who just
    // typed their existing address. This is the industry-standard residual
    // (Google and GitHub's signup forms reveal taken addresses the same
    // way); signin stays fully closed, the 'auth' rate bucket paces the
    // probe, and the lockout log line (ratelimit.ts) surfaces the
    // campaigns that would compound it into a login-DoS.
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      return json(request, { error: 'Wrong email or password.' }, 401);
    }
    throw err;
  }
  const token = await createSession(db, userId);
  return json(request, { token, user: { id: userId, email } }, 201);
}

export async function handleSignin(db: Db, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }

  const email = normalizeEmail(body.email);
  const password = asString(body.password);
  if (!email || !password) {
    return json(request, { error: 'Wrong email or password.' }, 401);
  }

  // The lockout check runs before the scrypt verify: a locked account
  // costs the caller one cheap map lookup, not the expensive hash — the
  // brute-forcer's own budget is what gets spent, not the server's.
  if (signinBlocked(email)) {
    return json(request, { error: 'Too many failed attempts for this account — try again in a few minutes.' }, 429);
  }

  const rows = await db.all('select id, email, password_hash from users where email = ?', [email]);
  const user = rows[0];
  // Timing-equalized: a missing account runs the same scrypt cost against
  // a fixed dummy hash, so "no such email" and "wrong password" answer in
  // the same window (verifyPasswordWithCost). The old `||` short-circuit
  // leaked account existence to anyone with a stopwatch.
  const checked = await scryptOrBusy(request, () =>
    verifyPasswordWithCost(password, user ? String(user.password_hash) : null)
  );
  if ('busy' in checked) {
    return tooBusy(request);
  }
  const passwordOk = checked.value;
  if (!passwordOk || !user) {
    recordSigninFailure(email);
    return json(request, { error: 'Wrong email or password.' }, 401);
  }

  // The transparent cost upgrade (SEC-2): a row hashed at older, cheaper
  // scrypt parameters rehashes at the current cost the first time its
  // owner proves they know the password. After the verdict, before the
  // session — a failed or refused sign-in never writes a hash.
  if (passwordHashNeedsUpgrade(String(user.password_hash ?? ''))) {
    await db.run('update users set password_hash = ? where id = ?', [
      await hashPassword(password),
      String(user.id),
    ]);
  }

  clearSigninFailures(email);

  const token = await createSession(db, String(user.id));
  return json(request, { token, user: { id: String(user.id), email: String(user.email) } });
}

/** The password policy's one spelling — signup and the change route share it. */
function passwordPolicyError(password: string): string | null {
  // Distinct messages: a password-manager user with a 201-char secret
  // used to be told it was TOO SHORT.
  //
  // Eight, not six: there is no email verification and no breach-list
  // check, so this floor is the ONLY credential-quality control that
  // exists (SEC-6/S10), and accounts hold plaintext notes — six
  // characters was below every contemporary default for this data class.
  // The hash cost (auth.ts) carries the rest; the floor exists for the
  // single-character-and-a-dictionary range.
  if (password.length < 8) {
    return 'Password must be at least 8 characters.';
  }
  if (password.length > 200) {
    return 'Password must be 200 characters or fewer.';
  }
  return null;
}

/**
 * POST /api/auth/password — change the password, revoke every OTHER
 * session. The current password is required (there is no email
 * infrastructure to verify identity any other way), the caller's own
 * token survives so the device that made the change stays signed in,
 * and every other device signs out — the exact moment those sessions
 * should die. The account-lifecycle stage one of issue #159.
 */
export async function handlePasswordChange(
  db: Db,
  request: Request,
  user: { id: string }
): Promise<Response> {
  const body = await readJson(request);
  if (!body) {
    return json(request, { error: 'Invalid request body.' }, 400);
  }
  const currentPassword = asString(body.currentPassword);
  const newPassword = asString(body.newPassword);

  const policyError = passwordPolicyError(newPassword);
  if (policyError) {
    return json(request, { error: policyError }, 400);
  }

  const rows = await db.all('select password_hash from users where id = ?', [user.id]);
  const stored = rows[0] ? String(rows[0].password_hash) : null;
  if (!currentPassword) {
    return json(request, { error: 'Your current password is incorrect.' }, 401);
  }
  const checked = await scryptOrBusy(request, () =>
    verifyPasswordWithCost(currentPassword, stored)
  );
  if ('busy' in checked) {
    return tooBusy(request);
  }
  if (!checked.value) {
    return json(request, { error: 'Your current password is incorrect.' }, 401);
  }

  const hashed = await scryptOrBusy(request, () => hashPassword(newPassword));
  if ('busy' in hashed) {
    return tooBusy(request);
  }
  await db.run('update users set password_hash = ? where id = ?', [hashed.value, user.id]);
  await destroyOtherSessions(db, request, user.id);
  return json(request, { ok: true });
}

/**
 * POST /api/auth/sessions/revoke — sign out of every OTHER device: all
 * the account's sessions die except the token that made the call. The
 * stolen-laptop answer that never needed a password round-trip.
 */
export async function handleSessionsRevoke(
  db: Db,
  request: Request,
  user: { id: string }
): Promise<Response> {
  await destroyOtherSessions(db, request, user.id);
  return json(request, { ok: true });
}
