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
  signinBlocked
} from './ratelimit';
import {
  createSession,
  hashPassword,
  verifyPasswordWithCost
} from './auth';
import { asString } from './notes';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  if (password.length < 6 || password.length > 200) {
    // Distinct messages: a password-manager user with a 201-char secret
    // used to be told it was TOO SHORT.
    return json(
      request,
      password.length > 200
        ? { error: 'Password must be 200 characters or fewer.' }
        : { error: 'Password must be at least 6 characters.' },
      400,
    );
  }

  const userId = crypto.randomUUID();
  const now = Date.now();
  try {
    await db.run(
      'insert into users (id, email, password_hash, created_at) values (?, ?, ?, ?)',
      [userId, email, hashPassword(password), now]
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
  if (!verifyPasswordWithCost(password, user ? String(user.password_hash) : null)) {
    recordSigninFailure(email);
    return json(request, { error: 'Wrong email or password.' }, 401);
  }
  if (!user) {
    recordSigninFailure(email);
    return json(request, { error: 'Wrong email or password.' }, 401);
  }

  clearSigninFailures(email);

  const token = await createSession(db, String(user.id));
  return json(request, { token, user: { id: String(user.id), email: String(user.email) } });
}
