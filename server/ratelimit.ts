/**
 * Padify API — rate limiting and sign-in lockout.
 *
 * Fixed-window, per key, in memory. Two defenses with different keys:
 *
 *  • Rate buckets pace endpoints per client (or per account, when the
 *    caller is signed in). Which proxy hop is trusted is explicit — see
 *    clientKey.
 *  • Sign-in lockout counts FAILED VERIFICATIONS per account, so it
 *    outlives any address rotation: the account being guessed at is the
 *    one thing the attacker cannot change.
 *  • Sign-up pacing counts ATTEMPTS per address for the same reason —
 *    the address being claimed is the one thing a squatter cannot
 *    rotate (SEC-6b's per-email signup cooldown).
 */

const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

// Buckets for keys that never come back would otherwise sit in the map for
// the lifetime of the process; sweep expired entries so memory stays flat
// on a long-lived always-data host.
const rateSweep = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateBuckets) {
    if (entry.resetAt <= now) {
      rateBuckets.delete(key);
    }
  }
  for (const [key, entry] of authFailures) {
    if (entry.resetAt <= now) {
      authFailures.delete(key);
    }
  }
  for (const [key, entry] of signupAttempts) {
    if (entry.resetAt <= now) {
      signupAttempts.delete(key);
    }
  }
}, 5 * 60_000);
// Never keep a process alive for the sweeper (tests import this module).
rateSweep.unref?.();

/** Test hook — forget every bucket, lockout and signup budget between tests. */
export function resetRateLimitsForTests(): void {
  rateBuckets.clear();
  authFailures.clear();
  signupAttempts.clear();
}

/**
 * The key a rate-limit bucket hangs on.
 *
 * x-forwarded-for is client-forgeable end to end: any hop that appends
 * instead of replacing lets a spoofed value ride the whole chain, and with
 * no proxy in front at all the header is just attacker text. The chain is
 * therefore only read when TRUST_PROXY_HOPS declares how many proxies in
 * front of this server are trusted to append truthful addresses — and the
 * value taken is the one the CLOSEST trusted proxy observed (rightmost
 * minus hops), never the first entry. With the default 0 nothing is
 * trusted and every caller shares the one 'local' bucket: over-strict,
 * never spoofable. Deployments behind the repo's Caddyfile (which sets
 * X-Forwarded-For to the address it actually saw) set TRUST_PROXY_HOPS=1
 * to get honest per-IP buckets back; see docs/CLOUD_SETUP.md.
 */
export function clientKey(request: Request): string {
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? '0');
  if (Number.isFinite(hops) && hops > 0) {
    const forwarded = request.headers.get('x-forwarded-for');
    const parts = forwarded?.split(',').map((part) => part.trim()).filter(Boolean) ?? [];
    const index = parts.length - Math.floor(hops);
    if (index >= 0 && index < parts.length) {
      return parts[index]!;
    }
  }
  return 'local';
}

export function rateLimited(
  request: Request,
  bucket:
    | 'auth'
    | 'api'
    | 'api-pre'
    | 'preflight'
    | 'music-search'
    | 'music-stream'
    | 'music-resolve'
    | 'music-peek'
    | 'share'
    | 'pair'
    | 'health',
  subject?: string,
): boolean {
  const limits: Record<string, number> = {
    auth: 30,
    api: 300,
    // The authed routes' CHEAP pre-bucket (S9): paced on the client key
    // BEFORE the session lookup, so spraying garbage bearer tokens costs
    // an address its own window instead of one database round trip per
    // request at the api line. Sized 3x the api bucket: honest traffic
    // (an account at its own 300/min, several accounts behind one
    // address) stays far under it, and the account-keyed api bucket
    // remains the real pace for signed-in callers.
    'api-pre': 900,
    // CORS preflights (SEC-8): metered per address — an app boot fires a
    // handful, a page load a dozen; the line exists so an anonymous
    // OPTIONS flood cannot draw header builds at unbounded rate.
    preflight: 240,
    'music-search': 60,
    // The stream proxy: tokens are replayable for their 4h life, so the
    // route needs its own pace even though every request carries a signed
    // token. 240/min matches the peek line — a scrubbing player's Range
    // seeks stay far under it, a replay flood does not.
    'music-stream': 240,
    // Actual yt-dlp WORK only (cached answers never charge the bucket —
    // see handleMusicResolve): 60 resolutions/min is still a heavy load
    // cap, but it no longer counts plays.
    'music-resolve': 60,
    // The resolve cache PEEK — one database read per request, paced on
    // its own generous line so cached answers stay effectively free for
    // real listeners (several users sharing a proxy bucket stay well
    // under it) while an anonymous caller spraying unknown ids cannot
    // draw one free database round-trip per request.
    'music-peek': 240,
    share: 120,
    // Liveness: the watchdog probes twice an hour, a human never; the
    // pace only exists so an anonymous scanner is bounded (each probe
    // reads the build-id file — that read IS the staleness signal and
    // cannot be cached away).
    health: 60,
    // Device-pairing claims: the anonymous endpoint consumes a 6-digit
    // code, so its bucket is the tightest on the server — 10/min per
    // address gives an honest pairing a wide margin (it is two requests)
    // while a blind guesser sees at most 50 tries across a code's
    // five-minute life: ~1 chance in 20,000 of landing one.
    pair: 10
  };
  // Deployment-scale knob: RATE_LIMIT_SCALE multiplies every bucket. The
  // E2E suite drives the whole app through ONE localhost address with many
  // parallel workers, so the per-address buckets (30 sign-ins/min!) made
  // the suite flap on whatever spec crossed the line that minute. Tests
  // set RATE_LIMIT_SCALE=1000; production leaves it unset and every limit
  // stays exactly as reviewed here.
  const scale = Math.max(1, Number(process.env.RATE_LIMIT_SCALE ?? '1') || 1);
  const limit = (limits[bucket] ?? 300) * scale;
  // Authenticated traffic keys its bucket on the account, not the address:
  // a shared or spoofed IP then cannot pace someone else's requests, and
  // a signing-in stranger cannot get fresh buckets by rotating addresses.
  const key = subject ?? clientKey(request);
  const now = Date.now();
  const entry = rateBuckets.get(`${bucket}:${key}`);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(`${bucket}:${key}`, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

// ---------------------------------------------------------------------------
// Sign-in lockout — the brute-force defense that does not depend on
// addresses at all: failed verifications are counted PER ACCOUNT. A lockout
// outlives any IP rotation because it keys on the one thing the attacker
// cannot change: the account being guessed at.
// ---------------------------------------------------------------------------

const AUTH_FAILURE_WINDOW_MS = 15 * 60_000;
const AUTH_FAILURE_LIMIT = 8;
const authFailures = new Map<string, { count: number; resetAt: number }>();

// Sign-up pacing (SEC-6b's per-email cooldown): signup has no inbox to
// verify against, so the one asset a squatter needs — an address the
// script can hammer — is paced on the ADDRESS ITSELF. The dispatcher's
// 'auth' bucket keys on the client, and a rotating caller multiplies
// that; this budget keys on the email, which cannot be rotated. Five
// signup attempts per address per hour: a genuine user (or their typo
// retries) never sees it, a 30/min squatting script stalls on the
// sixth. The refusal's copy stays shapeless about the address's state —
// pacing must not become a second enumeration oracle.
const SIGNUP_WINDOW_MS = 60 * 60_000;
const SIGNUP_ATTEMPT_LIMIT = 5;
const signupAttempts = new Map<string, { count: number; resetAt: number }>();

/** True when this address's signup attempts burned its hourly budget. */
export function signupBlocked(email: string): boolean {
  const entry = signupAttempts.get(email);
  return !!entry && entry.resetAt > Date.now() && entry.count >= SIGNUP_ATTEMPT_LIMIT;
}

/** One more signup attempt against this address. */
export function recordSignupAttempt(email: string): void {
  const now = Date.now();
  const entry = signupAttempts.get(email);
  if (!entry || entry.resetAt <= now) {
    signupAttempts.set(email, { count: 1, resetAt: now + SIGNUP_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

/** True when this account burned through its failed-verification budget. */
export function signinBlocked(email: string): boolean {
  const entry = authFailures.get(email);
  return !!entry && entry.resetAt > Date.now() && entry.count >= AUTH_FAILURE_LIMIT;
}

/** One more failed verification against this account. */
export function recordSigninFailure(email: string): void {
  const now = Date.now();
  const entry = authFailures.get(email);
  if (!entry || entry.resetAt <= now) {
    authFailures.set(email, { count: 1, resetAt: now + AUTH_FAILURE_WINDOW_MS });
    return;
  }
  entry.count += 1;
  // THE LOCKOUT'S OWN ATTACK SURFACE, made visible. The lockout is the
  // brute-force defense that cannot be dodged by rotating addresses —
  // but the same property makes it a targeted availability weapon: 8
  // anonymous failures lock ANY known email for the window, and a
  // campaign of ~32 requests/hour keeps the victim locked out of NEW
  // sign-ins indefinitely (existing 30-day sessions and device pairing
  // keep the account usable — the documented recovery paths). That
  // campaign is cheap, silent and invisible from the network side, so
  // the TRANSITION into the locked state gets exactly one log line per
  // episode: sustained abuse repeats the line once per window, an
  // honest typo bursts it once and never again. The email rides the
  // operator's own log, like every other auth event on a single-tenant
  // host — the one place the campaign must be seen.
  if (entry.count === AUTH_FAILURE_LIMIT) {
    console.warn(
      `[padify-api] sign-in lockout: ${email} is locked for ${AUTH_FAILURE_WINDOW_MS / 60_000} minutes after ${AUTH_FAILURE_LIMIT} failed attempts. ` +
        'Repeated lines for the same account every window mean a targeted login-DoS campaign — existing sessions and device pairing keep the account usable (docs/CLOUD_SETUP.md).',
    );
  }
}

/** A successful sign-in clears the account's failure count. */
export function clearSigninFailures(email: string): void {
  authFailures.delete(email);
}
