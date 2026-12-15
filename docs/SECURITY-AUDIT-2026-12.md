# Security audit — 2026-12-15

A full adversarial white-box + hands-on black-box engagement against the API
(`server/`), the PWA client (`src/`, `public/share/`), the build pipeline
(`vite.config.ts`, `scripts/build-*.mjs`) and the deployment tooling
(`scripts/deploy_box.py`, `.github/workflows/`).

Method: complete manual code review of every server module; live attacks
against a locally booted API (two accounts, cross-account probes, quota races
under 30-way concurrency, header/CORS/mime abuse, pairing brute-force
economics); real-browser XSS batteries (Playwright/Chromium, 50+ payloads
across every note type — `onerror` handlers, `javascript:` spellings, entity
and control-character smuggles, all major mXSS shapes, DOM clobbering —
against both the dev and production `vite preview` builds of the share
viewer); dependency and secret scanning of the working tree and 745 commits
of history; deployment-script review. Every finding below was verified by
execution, and every fix was verified to defeat the original PoC and keep the
full unit suite (2,525 tests) and the cloud/share/music e2e lanes green.

## Findings and resolutions

### A-1 [High, fixed] 95 dependency vulnerabilities (6 critical, 47 high)

`bun audit` at the audit start: **95 vulnerabilities (6 critical, 47 high,
35 moderate, 7 low)**. The worst shipped-to-client item was `jspdf 2.5.2`
(critical: HTML injection in new-window paths, LFI/path traversal, PDF object
injection → arbitrary JavaScript in PDF viewers; plus `dompurify<3.2.4`
XSS advisories riding jspdf's dependency tree). After the upgrades below the
count is **41 (0 client-facing; the remainder are dev/build-time tooling and
install-time optional natives — see A-1 note)**.

| Dependency | Before | After | Why |
| --- | --- | --- | --- |
| `jspdf` | 2.5.2 | **4.2.1** | All shipped-code advisories cleared (fix versions: 3.0.1/4.2.0/4.2.1). The export path (`new jsPDF`, `splitTextToSize`, `text`, `addPage`, `internal.pageSize`, `save`) is API-stable across the jump. |
| `nanoid` (direct) | 3.3.3 | 3.3.8 | Advisory-hardened patch. |
| `vite` | 5.4.11 | **6.4.6** | Dev-server path traversal (`GHSA-4w7w-66w2-5vf9` fixed in 6.4.2), esbuild dev-server disclosure, `server.fs` ranges. |
| `vitest` | 2.1.9 | 3.2.7 | Arbitrary file read when the UI server listens (`GHSA-5xrq-8626-4rwp` fixed in 3.2.6). |
| transitive (via `bun update`) | — | — | `undici` (jsdom), `@vitest/mocker` in-range, etc. |

Remaining audit entries (tinypool/vitest `<4.1.11`, `esbuild`, `cross-spawn`,
`source-map-js`, `nanoid@4` via mermaid, `tar`/`sharp` via
`@huggingface/transformers`' node-side optionals) are **not reachable from
production code**: they are dev/test/build tooling, or install-time optional
native modules the browser bundle never ships (the browser uses the vendored
ORT wasm runtime). Follow-ups worth scheduling: vitest 4 (its new
`Path2D` teardown interop currently trips one unhandled rejection), and
`@huggingface/transformers` when it pins `sharp>=0.35`/`tar>=8`.

### A-2 [Medium, fixed] SSRF guard bypass in the music stream proxy

`isSafePublicHttpsUrl` rejected non-HTTPS, `localhost`, `.local`, and a
handful of IPv6 prefixes — but the URL the stream proxy fetches is
defense-in-depth territory, and the audit proved two classes slipped through
the literal checks:

1. **IPv4-mapped IPv6 loopback.** `https://[::ffff:127.0.0.1]:9999/` parses
   to hostname `::ffff:7f00:1`, which matches none of the old prefix rules
   (`::1`, `fe80:`, `fc`, `fd`). Verified end-to-end: a stream token minted
   for that URL passed verification (the proxy answered 502 "fetch attempted",
   not 403 "guard rejected"), the proxy completed the TCP+TLS connection to a
   loopback HTTPS service through the mapped address (the PoC's only
   failure was the self-signed cert's name validation), and curl to the same
   URL returns the internal service's marker. With the PoC's certificate
   SAN extended to the mapped address the proxy streams the internal
   service's bytes.
2. **Private IP ranges reachable by name.** `metadata.google.internal`,
   `localhost.attacker.tld`, or any rebinding domain passes the literal
   guard because it is a DNS name; only resolution time sees the private
   answer.

**Fixes** (`server/music.ts`):

- The literal guard now parses IPv6 to 128 bits and rejects the full
  special-purpose set: unspecified/loopback, IPv4-mapped (the embedded IPv4
  must itself be public), IPv4-compatible, NAT64 `64:ff9b::/96`,
  discard-only `100::/64`, documentation, ULA `fc00::/7`, link-local
  `fe80::/10`, multicast. IPv4 literals additionally reject CGNAT
  `100.64/10`, benchmarking `198.18/15`, multicast and reserved — and
  `.localhost` names now die with `localhost`/`.local`.
- New `assertPublicHttpsHost()` egress gate: the stream proxy resolves the
  target's DNS name and requires every answered address to be public before
  any byte moves — applied to the `direct` proxy on **every redirect hop**
  and to the `sc-hls` manifest lookup. (A deliberate checkpoint, not a pin:
  short-TTL rebinding can still race the second resolution inside fetch —
  full pinning is an engineering follow-up, not a guard patch.)
- While there: the `direct` proxy's response now clamps the content type to
  `audio/*` (everything else answers `application/octet-stream`) and stamps
  `nosniff` — the upstream type is attacker-influenced territory, and
  passing `text/html` through would let the API origin render a page of the
  upstream's choosing.

Verified: the PoC token for `[::ffff:127.0.0.1]:9999` now answers **403 at
verification**, exactly like the plain-IPv4 form. Pinned by
`src/server-music-url-guard.test.ts` (44 cases: every mapped/compatible/
NAT64/special spelling, every private IPv4 range, the DNS-name resolution
gate with injected lookups).

Reachability honesty: minting a stream token requires the HMAC secret
(`MUSIC_STREAM_SECRET`, random per boot when unset), so the pre-fix bypass
needed a resolver path willing to emit an attacker-chosen URL — no such path
exists today (the resolvers only emit URLs minted by the four upstream
providers' own responses). This was a broken promise in a load-bearing
guard, fixed as such, with the severity kept honest.

### A-3 [Low, fixed] CORS reflected every origin by default

`corsHeaders` read an unset `ALLOWED_ORIGINS` as `*` and reflected ANY
requesting origin — `null` (sandboxed iframes, `data:` URLs) included — on
every endpoint, including preflights that advertise the `authorization`
header. The auth model is bearer tokens (a browser never attaches them
cross-origin by itself), so this was not a direct account-takeover
primitive; it invited arbitrary-site scripting against the public endpoints
and would have graduated into a real leak the day a cookie ever rode these
responses.

**Fix** (`server/http.ts`): CORS is **off by default** — an unset
`ALLOWED_ORIGINS` reflects nothing. Deployments that genuinely need
cross-origin reads set `ALLOWED_ORIGINS='https://site.example'` (comma
separated; an explicit `*` still reflects, as an operator's considered
choice). The reference deployments (Netlify `/api` proxy, box host) are
same-origin and need none of it. Pinned by the new CORS cases in
`src/server-handlers.test.ts`.

### A-4 [Low, fixed] Deploy SSH trusted any answering host

`scripts/deploy_box.py` connected with `AutoAddPolicy` — a network-path
attacker who wins the race on the first connection is silently trusted on
every later deploy.

**Fix**: `AD_SSH_KNOWN_HOSTS` (a known_hosts blob or a file path) pins the
host key under `RejectPolicy`; unset keeps first-use behavior but prints a
loud line saying so. (The workflows can carry the entry as a secret.)

### A-5 [Informational, accepted] Sign-in lockout is a per-account DoS

Eight failed verifications lock an account for 15 minutes — by design, and it
works (verified). An attacker who knows a victim's email can lock the victim
out of signing in by spamming wrong passwords; the alternative (address-based
limits only) was correctly rejected as spoofable. If this ever matters in
practice, the standard escalation is incremental per-account delay or a
CAPTCHA at the edge — both beyond a notepad's threat model. Documented here
so the trade-off is a decision, not an accident.

### A-6 [Informational, verified] Quota races behave as documented

The per-user quotas are advisory under race by design (the comment in
`server/quota.ts` says so). Stressed with 30 concurrent 1.9 MB pushes: 13
landed (23.6 MB against the 25 MB cap), the rest refused, and a post-race
push of a fresh note was still refused. No overshoot materialized at all —
the local backend serializes fast enough that the check is effectively
atomic in practice.

### Verified-clean surfaces (attacked, nothing broke)

- **Auth**: email enumeration closed on message AND timing (scrypt
  dummy-hash equalization verified at ~29 ms both paths); duplicate signup
  answers the signin copy; sessions are 32-byte bearers stored only as
  SHA-256.
- **Cross-tenant isolation**: note reads/writes, attachment reads/uploads,
  share refresh/revoke, share-attachment reads — all 404/409 under
  cross-account probes; the notes upsert's `WHERE notes.user_id = excluded.user_id`
  held against a cross-user id collision.
- **Share links**: 24-char confusable-free tokens (~105 bits), uniform 404
  for dead/unknown/expired, one-live-link-per-note converges, byte + row
  quotas enforced.
- **Pairing**: 6-digit code (uniformly drawn, rejection-sampled), hash-only
  storage, one-time claim via UNIQUE, 10/min claim bucket, 5-minute life;
  the status poll is owner-scoped.
- **XSS**: 50+ payload real-browser battery across every note type (raw
  `onerror`, every `javascript:` spelling — case, tab, entity, `&colon;`,
  percent-encoding — `data:` URLs, `vbscript:`, SVG `<use>`/`<animate>`,
  `noscript`/`<style>`/`<form>`/`<math><mtext>` mXSS, `<template>` smuggling,
  `annotation-xml`, `<select><noembed>`, `<plaintext>`, foster parenting,
  400-deep nesting, DOM clobbering of `shareState*`) — zero executions in dev
  AND production builds. The sanitizer allowlist, the markdown renderer's
  href gates, and the `escapeHtmlAttr` discipline all hold. The session
  token lives in IndexedDB, not localStorage.
- **Attachments**: served `Content-Disposition: attachment` + `nosniff`
  (a stored `text/html` attachment cannot render), idempotent uploads,
  owner-scoped everywhere.
- **Rate limiting**: proxy-trust is opt-in (`TRUST_PROXY_HOPS`), per-account
  keys for authed traffic; `x-forwarded-for` spoofing with the default 0
  hops changes nothing.
- **CSP**: hashed inline script, no `unsafe-eval`, tight `connect-src`, and
  the build refuses to ship `new Function(` anywhere in dist.
- **Secrets**: no credentials in the tree or in 745 commits of history (the
  one `ghp_` hit is a usage-comment placeholder).

## Fix commits

Everything above is covered by this audit's commits (dependency upgrades,
guard hardening, CORS default, SSH pinning, the guard test suite, and this
document). Regression status at the time of writing: unit suite 129 files /
2,525 tests green; e2e `cloud-api`, `share-links`, `music-mini` lanes green
(22 specs); production build green.
