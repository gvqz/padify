# Security audit — 2026-12-16 engagement record

This document is the record of the adversarial white-box audit + exploitation
engagement run against the full stack on 2026-12-16, following the earlier
hardening rounds (SSRF guard v6, CORS lockdown, CVE sweep, quota work). The
method: read every server module and every security-critical client path,
boot the real API (Bun + SQLite), then attack it as an anonymous stranger,
as an authenticated second account, and at the raw-socket layer.

The goal was not a checklist; it was an attacker's curiosity: enumerate
accounts, lock victims out, steal bytes across the tenant boundary, forge
stream tokens, smuggle requests, smuggle schemes past the sanitizer, and
generally make the server do anything it did not intend.

## Result

**No exploitable high or critical severity findings remain.** The engagement
ended with four findings, all medium/low or operational, all addressed
below. The prior hardening rounds held under active attack — the attack
battery re-ran against the fixed code with every defense intact (the full
matrix is at the bottom of this file).

## Findings

### PAD-001 (medium, availability) — targeted sign-in lockout DoS, now visible

The per-account lockout is the brute-force defense that address rotation
cannot dodge — and the same property makes it a weapon: **8 anonymous
wrong-password requests lock any known email for 15 minutes**, and a
campaign of ~32 requests/hour keeps the victim locked out of NEW sign-ins
indefinitely. No email-reset infrastructure exists to recover through
(the signup flow has no verification step by design).

Verified live: after 8 failures the account's CORRECT password answers
429; a second account signs in normally. The lockout expires on its own
15 minutes after the FIRST failure (a new episode needs 8 fresh failures),
so a sustained attack is cheap but constant — and until this engagement,
completely invisible: nothing logged, no signal to distinguish "a typo
burst" from "a campaign against one user".

What survives an attack (the account stays usable): existing sessions are
30-day bearers unaffected by the lockout, and device pairing mints new
sessions through its own path. These are the documented recovery paths.

**Fix (this round): the lockout's own trip wire is now loud.** The
transition into the locked state logs exactly one operator-visible line
per episode — `server/ratelimit.ts`:

```
[padify-api] sign-in lockout: victim@example.com is locked for 15 minutes
after 8 failed attempts. Repeated lines for the same account every window
mean a targeted login-DoS campaign — existing sessions and device pairing
keep the account usable (docs/CLOUD_SETUP.md).
```

Sustained abuse now repeats that line once per 15-minute window; an honest
typo burst emits it once and never again. Pinned by a test
(`src/server-handlers.test.ts` — one line at the transition, never one per
request). Considered and declined: per-address keying (defeats the point
under rotation), exponential delay (a socket-holding DoS of its own),
CAPTCHA (infrastructure the project deliberately does not have).

### PAD-002 (low, privacy — residual, accepted) — signup email enumeration

`POST /api/auth/signup` answers 201 for a free email and 401 "Wrong email
or password" for an existing one, so signup — unlike signin — reveals
which addresses hold accounts. The earlier hardening round closed the
409-vs-201 race (the comment in `auth-routes.ts` documents that), and
this engagement confirmed the residual: a 201-vs-401 differential is
still an enumeration oracle, pacing-limited by the `auth` bucket.

Closing it fully is not possible without email verification (there is no
inbox to write to), and a fake 201 without a session strands a genuine
user who just typed their existing address. This is the industry-standard
residual — Google's and GitHub's signup forms reveal taken addresses the
same way. **Decision: accepted, documented in code** (`auth-routes.ts`
RESIDUAL comment) so the next audit does not re-derive it, with the
lockout logging above as the trip wire for the compounding attack
(enumerate, then lock).

### PAD-003 (low, operations) — MUSIC_STREAM_SECRET was undocumented

The stream proxy's HMAC key falls back to a random per-boot value, but the
cached resolutions in the database carry proxy URLs signed by whichever
boot minted them — every restart invalidated every cached stream URL until
this round's documentation. The player self-heals (one fresh re-resolve per
track), so the cost is latency and yt-dlp quota, not availability — but an
operator could not know to set the key, because no doc mentioned it.

**Fix:** `MUSIC_STREAM_SECRET` is now documented in CLOUD_SETUP.md's
environment list and in CREDENTIAL-ROTATION.md's table (row 6, optional
credential, rotation impact: one ~3 h TTL window of refused cached URLs).

### PAD-004 (low, deployment) — anonymous rate buckets are global without proxy trust

With `TRUST_PROXY_HOPS` unset (the default), every anonymous caller shares
the single `local` bucket — and a prefixed deployment (the box shape) is
by definition behind a front proxy. In that shape one client can 429
signin, pairing, share reads and music for **everyone** simultaneously.
The docs already explained the setting; the gap was that a misconfigured
box stayed silent about it.

**Fix:** the boot now warns exactly when the deployment shape says "a
proxy fronts us" but no proxy is trusted (`server/index.ts`):

```
[padify-api] PATH_PREFIX is set (a proxy fronts this API) but
TRUST_PROXY_HOPS is not — every anonymous caller shares one global rate
bucket. Set TRUST_PROXY_HOPS to the number of trusted proxies so
per-client buckets apply (docs/CLOUD_SETUP.md).
```

Pinned by a source-shape test in `src/server-boot-order.test.ts` (index.ts
cannot execute under the vitest runtime — same pattern as the other boot
assertions).

## What held under attack

Verified live against the booted API (Bun 1.3.14, SQLite backend), then
re-verified after the fixes — the defense matrix from the battery:

- **Auth**: timing equalization measured at ratio 1.000 (30.8 ms vs
  30.8 ms for no-account vs wrong-password); tampered bearer tokens 401;
  the per-account lockout refuses the correct password while held while
  other accounts sign in normally.
- **Rate limiting**: X-Forwarded-For rotation cannot mint fresh buckets
  (hops trust is explicit); authenticated buckets key on the account.
- **Tenant isolation**: cross-user note overwrite 409 (global PK, owner
  pinned by the conflict clause); cross-user attachment read/delete/squat
  never expose or mutate another account's bytes; a share link cannot
  read attachments its snapshot does not reference; revoked links kill
  body and images with the same 404 as never-existed links.
- **Pairing**: one-time claim enforced by the claims-table primary key
  (two racing claims — one session, one generic failure); other accounts
  cannot poll a code's status; 6-digit space is bucket-tight.
- **Music/SSRF**: forged stream tokens 403 (HMAC, timing-safe compare);
  no endpoint accepts an arbitrary URL (only trackId/title/artist shapes
  reach resolvers); the yt-dlp argv is array-form with the query embedded
  in a single `ytsearchN:` argument (no flag injection); every fetch on
  the proxy path passes the literal guard AND the DNS-resolution guard on
  every redirect hop.
- **HTTP layer**: raw-socket probes (no client normalization) —
  `/api/../api/notes`, `%2e`-forms, `//`, wrong case, trailing slashes all
  land on the auth gate (401) or the public 404; a 3 MB chunked body with
  no content-length is dropped at the connection; a content-length lie is
  rejected 400; CL+TE smuggling yields exactly one 400 (no desync).
- **Client surfaces**: the share viewer renders every note kind through
  the generated sanitizer or the owned markdown renderer (rebuild-based
  HTML policy, entity-decoded scheme gating, fuzz/torture suites in CI);
  the app, share viewer and worker each carry a strict CSP; the service
  worker never caches `/api`; `.padify` imports sanitize html-kind content
  at the border.
- **Secrets & pipeline**: no credentials in the tree; CI has no
  `pull_request_target` injection surface and minimal permissions; the
  deploy freshness gate refuses stale-commit rollbacks; the deploy key is
  the automation's only secret.
- **Dependencies** (checked 2026-12-16): vite 6.4.6 is exactly the
  CVE-2026-140097 fix; jspdf 4.2.1 is the fix for CVE-2026-31898 and
  CVE-2026-31938 (and the app never calls the vulnerable `output()`
  overloads — it uses `save()`); katex 0.18.11 is past the CVE-2025-23207
  fix; the server has ZERO npm runtime dependencies (Bun + node:crypto).

## Residual risks, accepted and recorded

- Signup enumeration (PAD-002) — inherent to no-verification signup.
- DNS-rebinding on the stream proxy is a documented checkpoint-not-pin
  trade-off (`assertPublicHttpsHost`); the URLs it guards come from the
  music resolvers, not user input.
- Quota checks are advisory under race by design, bounded by the
  per-request caps (`server/quota.ts` documents the argument).
- The HLS audio cache holds up to 6 tracks × 24 MB in memory
  (`music.ts`), a deliberate constant for a small host.

## The battery

The runnable evidence for this record lives outside the repo (the
engagement's attack scripts); the matrix above re-runs green against the
code as merged. The in-repo regression coverage added by this round:
lockout-trip logging (`src/server-handlers.test.ts`) and the boot warning
(`src/server-boot-order.test.ts`). The full suite — 130 files, 2,529
tests — passes.
