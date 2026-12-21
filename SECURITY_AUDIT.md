# Security audit — 2026-12-16/17 engagement record

This document is the record of the adversarial white-box audit + exploitation
engagement run against the full stack on 2026-12-16 and re-extended on
2026-12-17 (round 3), following the earlier hardening rounds (SSRF guard v6,
CORS lockdown, CVE sweep, quota work). The method: read every server module
and every security-critical client path, boot the real API (Bun + SQLite),
then attack it as an anonymous stranger, as an authenticated second account,
and at the raw-socket layer.

The goal was not a checklist; it was an attacker's curiosity: enumerate
accounts, lock victims out, steal bytes across the tenant boundary, forge
stream tokens, smuggle requests, smuggle schemes past the sanitizer, and
generally make the server do anything it did not intend.

## Result

**One high-severity finding surfaced and was closed in round 3 (PAD-011
below); otherwise no exploitable high or critical severity findings
remain.** The round-1 engagement had declared the three headline findings
(pairing takeover, stream amplification, notes quota bypass) "closed" based
on a hardened build **ea507be that was never pushed**: the fix commit never
landed on `main`, so HEAD still carried every one of them. The round-2 pass
re-cloned HEAD, re-ran the exploits live, and proved all three resurrected —
80 forged-XFF pairing guesses with zero rate limiting, 1,500 empty-content
CJK-name rows stored against a 25 MB quota reading zero, and a 400-request
unauthenticated stream burst answered without a single 429. The fixes landed
in round 2, in-repo, with tests.

Round 3 (2026-12-17) then re-cloned the round-2 HEAD, re-read every server
module plus the client sync/sanitizer/build/deploy surfaces that had never
been fully swept, and ran a NEW battery (213 live checks: HTTP parser
differentials, auth edge cases, tenant isolation, shares/attachment abuse,
rate-limit boundaries on every bucket, raw-socket smuggling, the pairing
race/budget chain, scrypt timing, the SSRF guard matrix, quota caps and
races, connection-level flood and slowloris). That battery found the quota's
NULL-name poison — round 2's own fix had a bug. It is fixed, pinned three
ways, re-verified live (matrix below), and the repo's full e2e lane (all 44
spec files, 361 tests) walked green against the fixed HEAD.

Round-1's four documented findings (PAD-001…004, all medium/low or
operational) remain addressed below.

## Findings

### Round 3 — the fresh sweep (2026-12-17)

Round 3 re-read every server module from a clean clone, plus the client
surfaces that had never been fully swept (the sync layer's DOM sinks, the
share viewer's sanitizer/renderer pair, the build/deploy/CI pipeline), then
booted the real API in four shapes (default trust, TRUST_PROXY_HOPS=1,
MUSIC_OFFLINE, networked) and ran 213 new live checks. One high-severity
finding; the rest held.

#### PAD-011 (high, storage/availability) — NULL-name rows poisoned the notes byte meter; the 25 MB quota was a no-op

Round 2's own quota fix (PAD-006) summed the meter as
`length(cast(content as blob)) + length(cast(name as blob))` — ONE term.
SQLite's `length(NULL)` is NULL, `NULL + <bytes>` is NULL, and `sum()`
ignores NULL inputs, so **any row whose name is NULL contributed ZERO
bytes to the meter**. Unnamed notes are the client's DEFAULT state
(`tabToRow` sends `name: null` for a note the user never renamed), so an
honest account of unnamed notes metered 0 bytes while holding unlimited
content — and an attacker needed no API tricks at all.

Re-proven live against round-2 HEAD (Bun + local SQLite): **16 rows ×
1.9 MB pushed with every push answering 200 (28.5 MB stored, 13% past the
quota) while `/api/usage` read 0 bytes.** The bound without the fix is the
5,000-row cap × ~1.9 MB body cap ≈ **9.5 GB per account** on hosts whose
whole budget is 128 MB.

Why the round-2 pin missed it: `src/server-round3-guardrails.test.ts`
drives `handleNotesPut` against a `ScriptedDb` whose scripted `total`
answers the standing-total SQL **without ever running the statement** —
the poison lived in the SQL text itself, so no scripted row count could
catch it.

**Fix (commit 0efa6f6):** each term is coalesced INSIDE the sum —
`sum(coalesce(length(cast(content as blob)), 0) + coalesce(length(cast(name
as blob)), 0))` — in both metering queries (`server/notes.ts`
handleNotesPut's standing total, `server/usage.ts`'s per-type slices). The
per-row credit query already had the right shape. Pinned by
`src/server-note-meter-poison.test.ts` three ways: source-shape assertions
(the CI guarantee on the Node 22 the audit ran under — 22 cannot load an
SQLite module; since CI moved to 26.15.0 on 2026-12-19 the engine-backed
checks run in CI too), the poisoned
shape executed against a real in-memory SQLite engine and pinned WRONG
(wherever an engine imports), and the fixed shape verified with NULL-name
and CJK-name rows. Live re-test: the same exploit run now stores 13/16
rows (23.56 MB), refuses the rest with 413, and the next big push 413s;
`/api/usage` reports content+name bytes exactly (15003 for 10000 + 5000
+ a 3-byte CJK name).

#### Round-3 verification matrix (live boots of the fixed HEAD)

| Attack class | Checks | Result |
| --- | --- | --- |
| HTTP parser differentials (15 path shapes, HEAD, OPTIONS, absolute-form, NUL path, 64 KB header line, dup CL, CL.TE, TE.CL, pipelining, slow-body trickle) | 18 | All answered, none desynced, none crashed, server stays live for others |
| Auth edge cases (email/password shapes, bearer variants, body-shape abuse: array/null/form/BOM) | 26 | All sane; timing equalized at ratio 0.983 (30.6 ms vs 30.0 ms real scrypt) |
| Notes parsing + caps (row shapes, type patterns, cursor abuse, duplicate ids, 5,000-row cap, quota race) | 25 | Row cap fires 413 at 5,000; race overshoot bounded; **the pre-fix quota poison re-verified closed** |
| Tenant isolation (cross-user overwrite, v2 pull leak, attachment squat/read) | 5 | 409 on note overwrite, no cross-pull, squat refused, bytes intact |
| Shares (token shapes, traversal, empty-content, days clamps, revoke-vs-dead copy, byte budget) | 17 | Byte budget 413s at ~10 MB; dead links indistinguishable |
| Attachments (CRLF name injection, id shapes, 5.1 MB cap, empty body, ETag) | 10 | No header injection; disposition attachment + nosniff; caps enforced |
| Pairing chain (shapes, replay, 4-way race, status probing, blind sweep, budget burn + recovery, forged XFF) | 21 | One-time gate exact; race yields exactly one session; 80-forged-XFF sweep mints zero sessions; refused claims never consume a live code |
| Rate-limit key discipline (per-key buckets, XFF rightmost-minus-hops, first-entry non-ownership) | 8 | Keys exactly as documented |
| Music SSRF/token guard matrix (29 forged-token shapes, 10 URL-guard forms, 6 DNS-egress shapes, log injection) | 46 | Every private/redirect/scheme form refused; DNS checkpoint trade-off documented |
| Music buckets (peek 240, resolve 60, search 60, direct-search shared) | 9 | All caps fire with 429s |
| Connection abuse (slowloris ×80, 600-request flood, 100-parallel burst, 500-header request, parked idle socket) | 11 | Server serves through all of it; idle sockets reaped; 431 on header flood |
| Full-stack e2e (all 44 spec files — cloud, share, sync, offline, import, music, tasks, editor) | 361 | All green against the fixed HEAD |
| Build/deploy/CI review (headers/CSP/_headers/meta/worker policy, SW api-bypass, Caddyfile, netlify, deploy host-key pin, workflow permissions) | static | Strict CSP with per-inline-script hashes, minimal permissions, no pull_request_target |

Hygiene notes from round 3 (no action required): HEAD on known routes
answers 405 rather than the spec's GET-equivalent behavior — a
monitoring-probe nit, not a security property; `/api/usage`'s row-overhead
constant is charged at admission (per batch) rather than standing, so the
reported figure under-counts stored rows by ≤ 5,000 × 512 B ≈ 2.5 MB —
bounded by the row cap and deliberately advisory-under-race
(`server/quota.ts` documents the argument).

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
- The HLS audio cache holds 2 tracks × 24 MB in memory (`music.ts`, cut
  from 6 by round 2's PAD-007 fix).

## The battery

The runnable evidence for this record lives outside the repo (the
engagement's attack scripts); the matrix above re-runs green against the
code as merged. The in-repo regression coverage added by the rounds:
lockout-trip logging (`src/server-handlers.test.ts`), the boot warning
(`src/server-boot-order.test.ts`), the pairing budget and stream bucket
(`src/server-round3-guardrails.test.ts`), and the meter-poison pin
(`src/server-note-meter-poison.test.ts` — round 3). The full suite — 133
files, 2,543 tests — passes, tsc clean, eslint clean.

---

## Addendum — the 2026-12-21 architecture review

A full review of the repo beyond this audit's rounds found the audit's
own fixes verified line-by-line (every PAD-001…011 claim held against
the code), plus six findings the audit does not record. All six are now
fixed or declared; each is pinned by a test.

**Fixed:**

1. **Sync scrypt on the serve loop** (`server/auth.ts`). Every
   signup/signin ran 30-100 ms of synchronous crypto on Bun's
   single-threaded loop — a burst of auth calls queued unbounded sync
   work and stalled all in-flight requests (music streams included).
   The request-path hashing is async `crypto.scrypt` now; the one sync
   spelling left is the module-load timing dummy. Pinned by a contract
   test that the functions return promises.
2. **The pairing budget was an anonymous kill-switch**
   (`server/pairing.ts`). 40 failed claims server-wide per 5 minutes —
   one address spending its own 'pair' bucket tripped the global
   refusal in four minutes, and pairing is the lockout victim's
   documented recovery path. Rebalanced to two lines: per-source 20
   (depth for non-forging shapes) and a global 150 — brute-force odds
   stay ~0.015% per code (the same order the per-key bucket already
   concedes one address), while the kill-switch needs eight distinct
   client keys.
3. **`/api/health` was unmetered and blind to music** (`server/routes.ts`,
   `server/music.ts`). Anonymous floods drew uncapped stamp reads (the
   read is the staleness signal and stays), and liveness said nothing
   while a bot-walled host degraded every song to 30-second previews.
   The route rides a generous health bucket and carries
   `musicHealthSnapshot()` — bot-wall evidence that rides the resolve
   traffic; the watchdog reads it and files a `music-degraded` issue
   with the remediation (issue #184's visibility).
4. **The share inventory shipped ~10 MB per call** (`server/shares.ts`).
   Up to 200 rows of full share content inside the plain api bucket — a
   read amplification none of the write-side quotas bound (~3 GB/min of
   database reads from one signed-in client). The list ships metadata
   only; content stays on the token URL and the create/update
   responses.
5. **The rich toolbar's open-in-new-tab skipped the scheme gate**
   (`src/editor/rich-toolbar.ts`). The markdown toolbar ran
   `sanitizeHref` before `window.open`; the rich popover handed the
   anchor's raw href to the OS on the renderer's sanitization alone.
   The door now re-checks and refuses loudly — defense-in-depth parity.
6. **The deploy ran SSH trust-on-first-use.** The workflow now passes
   `AD_SSH_KNOWN_HOSTS` (RejectPolicy when the secret exists); the
   header comment carries the one-time `ssh-keyscan`. Set the secret to
   close the MITM race.

**Declared (accepted residuals, now on the record):**

- **Plaintext at rest**: notes, share snapshots, attachment bytes and
  the gzip backups are unencrypted on the host. The account-consent
  framing is tracked with issue #159; E2EE remains on the far-future
  shelf (#176).
- **Backups lived on the same host as the database.**
  `server/backup.sh` now grows `BACKUP_OFFSITE_CMD` (a failed off-site
  copy fails the run); CLOUD_SETUP documents it plus a once-per-host
  restore proof. Configuring an actual remote target is the owner's
  step.
- **`padifyCloudConfig`** — the localStorage API-base override is a
  dev affordance that can retarget all API traffic (including the
  bearer header) from anyone with localStorage write access. Known,
  kept.
- **Rate-limit and lockout state is in-memory** — a restart or deploy
  wipes every bucket and lockout (and now the pairing budgets). The
  accepted trade for a single-process host.
- **`@braintree/sanitize-url` is NOT dead** — the 2026-12-21 review
  initially flagged it (grep found no app imports) and the production
  build disproved the flag within minutes: vendored Excalidraw imports
  it through `common/src/url.ts`. A grep over src/ is not a build graph;
  the build is.

**Also verified while here:** the CORS `access-control-allow-methods`
list (GET/POST/PUT/PATCH/DELETE/OPTIONS) is accurate — every method is
served by a route; the earlier review's "trimmed for scanners" finding
was wrong and no change was made.

**Account lifecycle stage one shipped** (the routes this audit's §auth
said were missing): `POST /api/auth/password` (current password
required, same policy as signup, revokes every other session) and
`POST /api/auth/sessions/revoke` — both pinned in
`src/server-handlers.test.ts`. The client UI rides with #159.
