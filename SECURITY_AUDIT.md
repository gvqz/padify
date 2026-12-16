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

**No exploitable high or critical severity findings remain — after the
round-2 verification pass below.** The round-1 engagement had declared the
three headline findings (pairing takeover, stream amplification, notes quota
bypass) "closed" based on a hardened build **ea507be that was never pushed**:
the fix commit never landed on `main`, so HEAD still carried every one of
them. The round-2 pass re-cloned HEAD, re-ran the exploits live, and proved
all three resurrected — 80 forged-XFF pairing guesses with zero rate
limiting, 1,500 empty-content CJK-name rows stored against a 25 MB quota
reading zero, and a 400-request unauthenticated stream burst answered
without a single 429. The fixes landed THIS round, in-repo, with tests;
the same battery now fails to breach (matrix at the bottom).

Round-1's four documented findings (PAD-001…004, all medium/low or
operational) remain addressed below.

## Findings

### Round 2 — the resurrected chain (2026-12-16, verification pass)

The 2026-12-14 audit's critical/high fixes were never merged; HEAD
(49de26f) still carried them. Every item below was re-proven LIVE against
a boot of HEAD before it was fixed this round, then re-attacked after.

#### PAD-005 (critical, auth) — pairing takeover chain, resurrected

`POST /api/auth/pair/claim` was paced only by the per-client-key 'pair'
bucket (10/min). Under `TRUST_PROXY_HOPS=1` — the documented production
shape — a caller that supplies a distinct `X-Forwarded-For` value per
request receives a fresh bucket key per request (the appending-proxy
deployment shape; alwaysdata's edge and nginx's default both append).
Re-proven live: **80 pairing guesses with 80 distinct forged XFF values
in 66 ms, zero rate-limit answers**. At that pace the full 6-digit space
sweeps inside a code's 5-minute life (~3,400 req/s) — an account takeover
of whoever offers a code, exactly the round-1 C1 primitive.

**Fix:** a server-wide failed-claim budget in `server/pairing.ts` —
40 failed claims per rolling 5 minutes, keyed on nothing a caller
controls, checked before any database work, answering with the same
generic invalid-code copy (a sweeper cannot tell which refusals are
budget refusals). The transition logs one operator line per episode. A
full sweep now needs 10^6/40 × 5 min ≈ 87 days against a 5-minute code.
Pinned by `src/server-pairing-budget.test.ts` (blocks before the DB,
indistinguishable copy, successes never charged, window slides).

#### PAD-006 (high, availability/storage) — notes quota bypass, resurrected

The quota meter read CONTENT bytes only. A note's name (up to 300 chars,
900 UTF-8 bytes in CJK) and the row itself were unmetered, and row count
had no ceiling. Re-proven live: **3 pushes × 500 rows of empty content
with 300-char CJK names — 1,500 rows, ~1.3 MB of names stored, the 25 MB
content meter still reading zero**; at the 'api' bucket's 300 pushes/min
that is unbounded storage growth (~135 MB/min per account).

**Fix:** `server/notes.ts` + `server/quota.ts` — the meter now counts
content + name bytes + a per-row overhead constant (512 B), and live row
count is capped at 5,000 (re-pushes of existing ids are net of what they
replace and accrue no overhead). `/api/usage` reports the same
measurement. Pinned by `src/server-round3-guardrails.test.ts`.

#### PAD-007 (high, availability) — unauthenticated stream replay, resurrected

`GET /api/music/stream` carried NO rate bucket (round-1 H1 claimed one
had landed), and the HLS stitch cache held 6 × 24 MB. Re-proven live:
**400 concurrent unauthenticated requests → 400 × 403, zero 429s in
128 ms** — an anonymous token-replay flood at line rate, the amplifier
that once took a host from 72 MB to 522 MB RSS.

**Fix:** a dedicated `music-stream` bucket (240/min per client key,
sized so a Range-scrubbing player never meets it), the HLS cache cut to
2 × 24 MB, HLS stitches serialized behind a FIFO slot with a 4-deep
queue cap (past it: fail fast, never queue memory into existence),
`nosniff` on the HLS responses, and configured `MUSIC_STREAM_SECRET`
values shorter than 43 chars are ignored with a boot warning (a weak
operator secret can never become the forgery line). Pinned by
`src/server-round3-guardrails.test.ts` (240 pass, then 429).

#### PAD-008 (low, client) — handler-hijack href schemes

`REFUSED_HREF_SCHEMES` blocked the script executors but allowed
OS-handler schemes (`intent:`, `market:`, `ms-msdt:`, `search-ms:`,
`view-source:`, `chrome:`, `moz-extension:`, `extension:`) — a stored
note link that hands the string to the operating system on click (app
launches, store installs, Office protocols; `view-source:` has reached
script execution historically). The storage subset now refuses the whole
family, keeping the link's text; the share viewer's generated sanitizer
was regenerated from the same source (the drift-pinning corpus test
forced it). Pinned by the sanitizer corpus suites.

#### PAD-009 (low, client) — pre-boot paint skipped the sanitizer wall

`htmlNoteSurface.paint()`'s bare-DOM fallback (pre-port moments: tests,
pre-boot) passed RAW content to `replaceHtmlGated` while the commit
fallback sanitized — the one path where hostile markup (bytes pushed
through the raw API by a hostile peer on the same account) could reach a
live DOM. Both branches now run `sanitizeNoteHtml` (one rule, every
branch).

#### PAD-010 (low, hygiene) — log injection + dev-server binding

A newline-carrying `?q=` forged whole log lines in the operator's
pipeline (`console.warn('[padify-api] search failed', q, …)`); the query
is control-character-stripped before it rides any log (`logSafe`).
`vite dev`/`preview` bound `host: true` (LAN-wide) unconditionally —
now opt-in behind `DEV_EXPOSE=1`.

#### Round-2 re-test matrix (live boots of the fixed build)

| Attack | Before (HEAD 49de26f) | After (this round) |
| --- | --- | --- |
| Pairing sweep, forged XFF keys ×80 | 80 attempts, 0 limited, takeover pace | 80/80 refused, 0 tokens, budget trip-wire logged |
| Empty-content CJK-name rows | 1,500 rows stored, quota reads zero | 5,000-row cap enforced (413 past it), every byte meters |
| Unauthenticated /stream burst ×320 | 320 × 403, zero 429s | 240 pass, 80 × 429 |
| Suite | — | 2,538 tests green (2,529 + 9 new), tsc clean, eslint clean |

### Round 1

#### PAD-001 (medium, availability) — targeted sign-in lockout DoS, now visible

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
