# Padify — speed plan: baseline, budgets and easy wins

**Status: LIVING PLAN — Tranche 1 landed 2026-12-14; statuses updated through 2026-12-27.**
The dated baseline, budgets and phase lists below remain the working reference; where an
early line says "proposal" or calls a now-shipped item open, the dated updates supersede it.
**Baseline date:** 2026-12-14
**Reviewed at:** `main` @ `5a927e6`.
**Companion:** `docs/APP-SHELL.md` (the shell/IA analysis).
**Goal:** improve speed across all fronts — first load, interaction, data, server, build, install and memory — without trading away correctness.

---

## 1. Why this plan exists

The app's feature count grew faster than its delivery model. A first visit currently pays for features most visitors never use: 24 render-blocking stylesheets, all modal markup at boot, and the Excalidraw vendor chunk on idle. The fix is not a rewrite; it is proportional delivery plus a measured budget.

The rule for this plan: **measure first, then remove work from the critical path.** Micro-optimizations without a baseline are guesses.

## 2. Baseline (2026-12-14)

Measured with a local production preview (`vite preview`), headless Edge, 1440×900, no network throttling. The build stopped at the Windows-only `build-headers` step, so these numbers come from the Vite output before headers and the service worker. Treat them as directional; Phase A makes them repeatable.

| Front | Measured |
|---|---|
| FCP / DOMContentLoaded / load | 2.76s / 2.84s / 2.86s |
| Transfer, first load + 9s idle | 1.13MB over 32 requests |
| JS transfer | 892KB total: 349KB main + 542KB Excalidraw |
| CSS | 24 app links + bundled CSS; 596KB raw app CSS, 188KB transfer, 27 CSS requests |
| Boot DOM | 171,911 bytes of modal markup; 309 unique IDs; 451 focusable-capable elements |
| Drawing chunk | 1.68MB raw / 542KB transfer, fetched on idle for a fresh visitor |
| Dist | 85.65MB; two identical 20.6MB ORT wasm files; 18.63MB sounds |
| Shell markup | 78.7KB editor shell + 19.6KB topbar |
| Tests | 126 unit files / ~2,435 cases; 44 e2e specs / ~383 cases |
| Build | fails on Windows at `scripts/build-headers.mjs:360`; no build-time baseline |
| Unmeasured | INP, long tasks, JS heap, server p95, 4× CPU, cold install, SW update |

The build failure is a path bug: `new URL('../dist', import.meta.url).pathname` returns `/C:/...` on Windows. The same idiom is in `scripts/build-sw.mjs`, and the pending `server/db.ts` change fixes the same class. `fileURLToPath` is the fix.

### 2a. Tranche 1 results (2026-12-14)

Landed: the Windows build path, the production CSS bundle, the canvas warm gate, the lazy sound library, the lazy shortcuts reference, the lazy Preferences dialog, the ORT wasm dedupe, the music-cache caps, the perf lab, the API bench and the CI warning job.

Measured after (perf lab: warm static server, fresh browser context, 1440×900):

| Signal | Before | After |
|---|---|---|
| FCP | 2.76s | 176–240ms lab (1.36s server-cold) |
| Requests | 32 | 4 |
| Transfer | 1.13MB | 451–461KB |
| JS transfer | 892KB | 340KB (349KB before the modal splits) |
| CSS | 596KB raw / 188KB / 27 requests | 65KB / 2 requests |
| Drawing chunk | 542KB on idle | not fetched without a drawing |
| Settings / History / Search | not measured | 81–142 / 81–152 / 69–132ms |
| Long task max | not measured | 62–86ms |
| JS heap | not measured | 7.3–10MB |
| Dist | 85.65MB | 64.83MB |

The lab warms the static server; its exact FCP varies by cold-file-cache noise. Use `qa/perf/baseline.json` as the comparable series, not the first-ever run.

A Windows-only CSP bug surfaced in the final production check: `build-headers` hashed the inline theme script with CRLF while the HTML parser hands the CSP matcher LF, so the strict policy blocked the app's own pre-paint script. The fix normalizes line endings before hashing and has a regression test.

The ORT dedupe is proven, not assumed: a worker probe with `wasmPaths=/vendor/ort/` requested only `vendor/ort/ort-wasm-simd-threaded.jsep.wasm`, never the emitted `assets/ort-*.wasm`. The guarded post-build delete leaves the emitted copy in place if the vendor fallback is missing. The Preferences dialog is absent from the boot DOM until opened (verified in a fresh browser context); its stored appearance settings still apply at boot, and its 41KB chunk is precached for the first offline open.

Landed since this section was written (2026-12-20, b088491):

- **Immutable caching.** DONE — the content-hashed trees (`/assets/*`,
  `/css/app-*.css`) now serve `max-age=31536000, immutable` from both
  Netlify's `_headers` and the box's per-directory `.htaccess`; the
  sw.js stays must-revalidate. Pinned by headers-build.test.ts
  ("immutable appears exactly twice"). The vendor trees (fonts, ORT,
  sounds) stay un-hashed by name and deliberately un-annotated — the
  cache-busting audit for those remains their gate.

- **Legacy localStorage mirror — DONE (2026-12-25).** D4 tranche 2 shipped in
  `2941739`: the mirror writes, the boot rescue and the other compat-only paths
  listed in `docs/STORAGE-AMPUTATION.md` are gone. That document also records
  the deliberate trade-off (the pagehide flush no longer has a synchronous
  mirror behind it). No longer a speed-plan item.

Still open, and why:

- **Shell/IA, account lifecycle, music tier.** Product decisions tracked in `docs/APP-SHELL.md`; they are not load blockers.

## 3. Budgets

Proposed starting budgets. Revise after Phase A's repeatable baseline; the point is that they are explicit and CI-checked.

| Front | Budget |
|---|---|
| First load (local preview) | FCP < 1.0s; DOMInteractive < 1.2s |
| First load (4× CPU, Fast 3G) | FCP < 2.5s; TTI < 4.0s |
| Requests | ≤ 15 total |
| Initial JS | ≤ 350KB gzip, without Excalidraw |
| CSS | ≤ 150KB gzip; ≤ 4 requests |
| Surface open | note < 100ms; Settings/History < 200ms; Music < 800ms; Drawing warm < 500ms |
| Typing | p95 input→paint < 50ms; no long task > 200ms |
| Search | first results < 150ms after debounce; 1K-note scan < 300ms |
| Data | boot hydration < 150ms for 200 notes; save write < 50ms; no main-thread block > 50ms |
| Server | health p95 < 100ms; notes pull/push p95 < 300ms; music search p95 < 800ms; resolve p95 < 5s |
| Build | baseline in Phase A; fail on > 10% regression |
| Install/offline | precache < 4MB; offline boot < 1s; install < 5s on Fast 3G |
| Memory | JS heap < 150MB idle; music cache ≤ 10% of quota |

Some targets are provisional until Phase A. Do not treat them as promises to users yet.

## 4. Measure first

- `scripts/perf-lab.mjs`: build/preview, fresh browser context, record navigation timing, resource timing, paint, long tasks and memory; then a scripted tour (fresh note, type, search, Settings, History, Music, Drawing) with per-surface timings. Writes `qa/perf/latest.json`.
- `qa/perf/baseline.json`: committed median of 3 runs; CI fails on a >10% regression or budget breach.
- Profiles: default desktop and 4× CPU + Fast 3G via CDP; three runs, median.
- `scripts/api-bench.mjs`: local Bun server + throwaway SQLite; p50/p95 for health, auth, notes pull/push, share, music capabilities/search (`MUSIC_OFFLINE=1` for deterministic core).
- Build timing and a dist manifest in CI.
- No real-user analytics (privacy is a product rule); lab and synthetic only.

## 5. Work by front

### 5.1 Load and boot

- Bundle/minify the 24 app stylesheets; keep cascade order and the 22-view computed/pixel checks.
- Gate the canvas warm on a drawing note or first intent; keep a loading card instead of a surprise 1.7s wait.
- Lazy-mount modal partials on first open; split their raw strings into lazy chunks.
- Audit the main bundle: what actually needs to be there before first paint?
- Remove duplicate ORT wasm once both paths are verified.
- Preload only first-paint assets; stop preloading the lazy canvas chunk.
- Measure SW precache/install and the update path.

### 5.2 Interaction

- Measure note switches, Settings, History, Music and Drawing opens with the harness.
- Profile search over 1K notes; keep the debounce and result cap honest.
- Check History with 200 snapshots and Tasks with a large hub; memoize faces/thumbs as needed.
- Typing: instrument long tasks around input and save; typing effects and auto-scroll must not block the caret.
- Perceived speed: skeletons for lazy surfaces, no layout shift, optimistic UI only where it is safe.

### 5.3 Data and storage

- Measure IndexedDB hydration at boot for 200 notes and 50 attachments.
- Audit the save pipeline: 500ms input debounce + 400ms persist debounce; do not reduce durability for a faster indicator.
- ~~Ship the legacy localStorage mirror deletion after a migration audit (D4 tranche 2).~~ DONE (2026-12-25, `2941739`; see `docs/STORAGE-AMPUTATION.md`).
- Measure snapshot/history queries and the tasks aggregate.
- Keep sync off the typing path; it already is, but measure the 1.2s debounce and 30s tick under load.

### 5.4 Server and API

- Bench health, auth, notes pull/push, share and attachments on a local throwaway DB.
- Keep music on an isolated path; a yt-dlp stall must not touch core note routes.
- Check indexes for the notes/shares/attachments sweeps and the sync queries.
- Set p95 budgets and alerting-free CI checks; the Box watchdog is for liveness, not latency.

### 5.5 Build and CI

- Fix the Windows path bug in `build-headers.mjs` and `build-sw.mjs`.
- Measure `npm run build` cold and warm; add a CI timing line.
- Add the perf budget job (warning first, blocking after the baseline is stable).
- Audit the Vite config's custom plugins and dist duplication; keep the eval/CSP invariants.

### 5.6 Install and offline

- Count precache entries and bytes; exclude `sounds/` unless a sound is part of the shell.
- Keep the shell precached, lazy chunks runtime-cached; verify offline first-use behavior.
- Measure SW install and update; a 4MB precache should not become 20MB by accident.

### 5.7 Memory

- ~~Cap the music cache (48MB RAM → 16MB; 512MB disk → quota-relative) and surface it in Settings.~~ Done — the tier is quota-relative and the Settings "On this device" card shows it with a clear button.
- ~~Keep Whisper model bytes explicit and clearable; they share the origin quota with notes.~~ Done — the transformers-cache is counted, shown beside offline music, and cleared under the same Settings card + quota-relief valve.
- Measure JS heap after opening every surface; hidden modal DOM is still DOM.

## 6. Easy wins

| # | Change | Expected gain | Risk | Effort |
|---|---|---|---|---|
| 1 | Concatenate + minify the 24 app stylesheets at build time | 27 → ≤4 CSS requests; 596KB raw → ~120–150KB transfer; the largest FCP win | Low | 0.5–1 day |
| 2 | Gate `warmCanvasIsland()` on a drawing note or first intent | Remove 542KB transfer / 1.68MB parse from every non-drawing session; first-load JS ~892KB → ~350KB, total ~1.13MB → ~590KB | Low–medium | 2–3 hours |
| 3 | Fix `fileURLToPath` in build scripts | `npm run build` completes on Windows; enables the local perf lab and CI parity | Low | 30 minutes |
| 4 | Lazy-mount the two biggest modal partials (shortcuts, settings) | Remove ~117KB of boot DOM; split their raw strings into lazy chunks | Medium | ~1 day |
| 5 | Remove the duplicate ORT wasm once both paths are verified | 20.6MB off `dist/` | Low | 30–60 minutes |
| 6 | ~~Cap the music cache (48MB RAM → 16MB; 512MB disk → quota-relative)~~ Done — quota-relative tier + the Settings "On this device" card + the quota-relief valve (note writes evict music/model bytes and retry) | Less memory pressure; notes keep quota headroom | Low | 2–4 hours |
| 7 | Exclude `sounds/` from precache (runtime-cache on first play) | Smaller install; offline playback still works after first use | Low | 30 minutes |
| 8 | Immutable caching for hashed assets, no-cache for `index.html` | Faster repeat visits | Low | ~1 hour |
| 9 | ~~Delete the legacy localStorage mirror after a migration audit~~ DONE 2026-12-25 (`2941739`, D4 tranche 2) | Less per-save JSON serialization and localStorage writes; removes a legacy path | High (data) | 1–2 days + owner approval |
| 10 | Add the perf budget to CI | Prevents all of the above from regressing | Low | 1–2 days |

**Do first:** 3 (unblocks everything), then 1, 2 and 4. Those are the difference between “a 2.8s wall of CSS and JS” and a fast first paint. 5–8 are cheap hygiene. 9 was a scheduled deletion with a data-risk gate and has since shipped. 10 is what keeps the wins.

**Tranche 1:** 1, 2, 3, 4, 5, 6, 7, 8 and 10 landed. **9 also shipped** on 2026-12-25
(D4 tranche 2, `2941739`; see §2a and `docs/STORAGE-AMPUTATION.md`).

## 7. Sequence

### Phase A — measure and unblock (1–2 days)

- Fix the build path; add `perf-lab` and `api-bench`; commit the baseline; add the CI budget as a warning first.
- Define the exact desktop and 4× CPU profiles.

### Phase B — load wins (2–4 days)

- CSS bundle, canvas gate, lazy modals, ORT dedupe. Verify with the harness and the 22-view computed/pixel checks for CSS.

### Phase C — interaction and data (1–2 weeks)

- Surface-open and typing traces; IDB hydration and save pipeline; search/history/tasks; legacy mirror deletion after audit.

### Phase D — server and scale (1 week)

- API bench; music isolation; caching; p95 budgets.

### Parallel — shell/IA (see `docs/APP-SHELL.md`)

- Feature registry, palette, five-destination nav, first run, Back. Do not let it block the load wins.

### Phase E — scope/storage/account (owner decisions)

- Music tier, cache caps, transcription add-on, account lifecycle.

## 8. Definition of done

- Budgets in §3 are met on the local preview and the 4× CPU profile.
- CI fails on a >10% regression or a budget breach.
- No first visit fetches the drawing chunk unless a drawing exists or is opened.
- First load is one shell CSS request plus per-feature CSS on demand; all modal markup is lazy.
- A note switch is <100ms p95; Settings/History open <200ms; typing has no long task >200ms.
- The music cache and model cache are quota-aware and visible in Settings.
- `npm run build` works on Windows and Linux.
- Server p95 targets hold on a local throwaway DB.

## 9. What not to do

- Don't optimize before the harness exists; you will not know whether a change helped.
- Don't rewrite the editor/model/sync/storage/server to chase milliseconds.
- Don't minify or gzip already-compressed MP3/wasm; fix the request/parse path instead.
- Don't trade note durability for cache speed.
- Don't make CI a slot machine: perf checks need medians and a grace band, not one cold run.
- Don't chase FCP by hiding content the user needs immediately; the editor must be usable, not just painted.
