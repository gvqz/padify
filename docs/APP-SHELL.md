# Padify — the app shell, information architecture and feature admission

**Status: PROPOSAL — written analysis only. No UI or code changed.**
**Date:** 2026-12-14
**Reviewed at:** `main` @ `5a927e6`, plus a local production build and a real browser at 1440×900, 390×844, 360×700 and 320×700.
**Companions:** `docs/SPEED.md` (baseline, budgets and easy wins), `docs/UI-UNIFICATION.md` (the faces/engines doctrine), `docs/ARCHITECTURE-REVIEW.md` (the internal review whose S1–S3 work held).

---

## 1. Verdict

Do not rewrite the engine. Overhaul the shell.

Padify's engine room — the editor seam, document model, sync ledger, storage layer, server route table and test culture — is the strongest part of the codebase. The debt is in the product layer: the app still presents itself as one notepad while shipping a note workspace plus six substantial side-products (Tasks, Drawing, Music/Ambience, Voice, History, Cloud/Share), and the shell has no model of what a feature is.

This is not a re-run of `docs/ARCHITECTURE-REVIEW.md`. S1–S3 held. The new problem is that internal correctness was solved while product-surface growth remained ungoverned.

## 2. What is genuinely good (do not touch)

- **The editor seam.** `src/editor/port.ts`, `src/editor/model/` and `src/editor/model-port.ts` keep one canonical document model behind a narrow contract; typing flows natively, structured mutations go through the model. It is the best-tested part of the repo.
- **Sync.** `src/sync/ledger.ts` and `src/sync/write-index.ts` answer “did these bytes change?” and “has the cloud seen them?” in one place each.
- **Storage honesty.** Save-health, quota warnings, pagehide flushing and the localStorage fallback backend are better than most notepads.
- **Server discipline.** A route table, zero runtime dependencies, timing-equalized auth, hourly sweeps and one wire contract.
- **Tests.** 126 unit-test files (~2,435 cases) and 44 e2e specs (~383 cases), with layering enforced in CI.
- **Registries.** `note-projections` and the surface registry let a feature cross five note kinds without importing a kind model.

## 3. Baseline signals

Details and method are in `docs/SPEED.md`. The short version:

| Signal | Current |
|---|---|
| Visible topbar controls | **12** desktop, **9** on a 390px phone; overlap at 320px |
| Shortcut surface | **~120 rows / 267 keycaps** in one sheet |
| CSS | **24 blocking stylesheets**, 596KB raw, 27 CSS requests |
| First load + idle | **1.13MB / 32 requests**; 892KB JS |
| “Lazy” drawing canvas | **1.68MB Excalidraw** (542KB transfer) fetched on idle for every visitor |
| Boot DOM | **171,911 bytes** of modal markup mounted; 309 unique IDs |
| Local FCP | **2.76s** in a production preview with no network latency |
| Music | 6.7K client + 2.4K server lines; 18.6MB sounds; quota-clamped cache (16MB RAM + ≤ 128MB disk, see §5.4) |

## 4. The diagnosis

Padify is a note workspace plus six side-products wearing the same topbar. Only **Notes** has a designed entry point. The others were attached wherever there was room: topbar icon, rail glyph, brand menu, note-type chevron, context menu or keyboard chord.

The shell has no model of what a feature *is*. Adding one today means editing `src/ui/topbar.html`, `src/boot.ts`, `src/app.ts`, `src/ui/modals/keyboard-shortcuts-modal.html`, a CSS section and the e2e suite. Nothing declares “this is a feature, here is its door, here is when it loads.”

That is why the chrome says “minimal notepad” while the information architecture says “everything app.”

## 5. What is poorly designed

### 5.1 The front door is a wall of unlabeled icons

Eight icons sit left, four right; each is 30px with 2px gaps; only History carries visible text. Tasks — 6.2K lines — enters through a 28px calendar glyph in the rail. Drawing enters through the chevron beside “New note”. Statistics hides inside the word-count pill. There are two clock-like icons: the writing timer and History.

At 320px the last icon overlaps the hamburger. The Preferences and Floating Window buttons have no accessible name (the `title` sits on a parent that does not name the anchor). On a 390px phone, 14 of 15 visible targets are below the 44px touch guideline.

First run is a blank note, a long placeholder, “0 words” and twelve icons. The old welcome note was a feature tour; it was removed (`src/editor/note-content.ts`), leaving the About modal as the only orientation surface — and it still calls Padify a “no-frills notepad” that “loads almost instantly” (`src/ui/modals/about-modal.html`).

### 5.2 Modals are the navigation model, but the browser does not know

The app has 11 modal partials, a native `<dialog>` export center, a docked History sheet, a full-screen music player and a Tasks hub: four container models for “a big surface”.

None pushes history. Open Settings and press browser/Android Back: the app is replaced by `about:blank`, not returned to the note. There are no deep links to a note or a view. In a long-lived PWA where overlays are the primary navigation, Back is a one-way exit.

### 5.3 Every feature ships to every visitor

`index.html` links 24 stylesheets in strict cascade order; because they live under `public/`, they are copied verbatim and never minified. That is 596KB raw / 188KB transfer before the bundled app CSS.

`src/ui/modals/index.ts` mounts all 171,911 bytes of modal markup at boot. The music engine is lazy, but its markup and 96 controls are not. Most aggressively, `warmCanvasIsland()` unconditionally imports the drawing canvas on idle (`src/editor/drawing/surface.ts`), pulling the 1.68MB Excalidraw vendor chunk for users who will never draw. The comment says the vendor rides a lazy chunk “instead of the boot payload”; the idle warm makes that untrue in practice.

The result is a 2.76s first contentful paint on localhost and an 85.65MB `dist/` — including two byte-identical 20.6MB ORT wasm copies. There is no performance budget in CI; the tests enforce import direction, not payload or experience invariants.

### 5.4 The optional features compete with the notes for storage

The audio cache has a 16MB RAM tier and a quota-clamped disk tier — at most 128MB, never more than a quarter of the browser's grant, floored at 32MB (`src/features/music-player/music/audio-cache.ts`). Whisper models add 77–250MB. Separate IndexedDB databases do not get separate quota: they share the origin.

An offline note-taking app can therefore fill its origin with music and model bytes, then fail a note write and turn the save indicator red. The code handles that honestly, and the priority now runs the notes' way: the quota-relief valve (`src/storage/persistence.ts`) clears the music disk tier and the model caches when a note write bounces off the ceiling and retries it once; the Settings "On this device" card (`src/ui/local-usage.ts`) shows the origin estimate plus both caches with clear buttons.

### 5.5 The view layer is a global-ID grab bag

The app is 68K non-test TypeScript lines built around one document, with 309 unique IDs, ~340 `innerHTML` sites, ~872 `querySelector` calls, a 78.7KB hand-written editor shell and 171.9KB of hand-written modal HTML. `src/ui/contract.ts` asserts that a list of IDs exists at boot — a useful band-aid, but it catches drift without creating ownership.

The previous review split TabManager successfully, but the pattern re-grew in the new features: `src/features/music-player/index.ts` is 2,898 lines, `src/snapshots.ts` 2,875 and `src/editor/voice-notes.ts` 1,810. Every large surface is a module that owns its DOM, state, persistence and keyboard handling. That works at this scale; it will not survive another three features.

## 6. The overhaul plan

### Phase 0 — write the doctrine and decide the tiers

`docs/UI-UNIFICATION.md` defines how a feature's face is built. There is no document defining which features exist, at what tier, and how they enter the shell. This file is the start; the decisions still owed are:

- Is Padify a notepad with tools, or a suite with a notepad? Pick one.
- Feature tiers: **Core** (notes, search, history, settings), **Tools** (tasks, drawing, export, unicode), **Companions** (music, transcription, cloud/share).
- Nav budget: no more than five visible destinations at any width.
- First-run promise: what a new user sees and can do in 30 seconds.
- Storage budget and performance budget (see `docs/SPEED.md`).

### Phase 1 — rebuild the shell around a feature registry

Add `src/features/registry.ts` with one entry per feature: id, title, icon, tier, entry points, lazy open function, settings pane, shortcuts, capability check. Render the topbar overflow, command palette, shortcuts sheet and “More” menu from it.

- Primary row: **New, Search, History, Settings, More**. Move export, copy, voice, timer, Unicode, floating window, cloud and share into the palette/overflow.
- Turn Ctrl+K into a real command palette: notes, views, actions, settings, recent files. Ctrl+P stays the note search.
- First run: a short starter note with three actions (write, make a task list, draw something) and a “What can Padify do?” link. Do not resurrect the 15-bullet welcome prose.
- Make layers history-aware: Back closes the top sheet/modal, then the app exits.
- Mobile: one overflow sheet, 44px targets, visible labels or accessible names for every control.

Acceptance: no overlap at 320px; ≤5 visible topbar controls; every icon named; Back closes the top layer; first run has a path.

### Phase 2 — make delivery proportional to use

- Concatenate and minify the 24 static stylesheets into one shell bundle (cascade order preserved), or split into a critical shell sheet plus per-feature sheets loaded on open.
- Lazy-mount modal partials on first open. Keep the markup contract, but stop parsing 171.9KB of settings/shortcuts/music DOM at boot.
- Gate the canvas warm: warm only when a drawing note exists on the device or the user opens/creates one. Remove the unconditional idle import.
- Deduplicate the ORT wasm and account for the 18.6MB sound library in the deploy budget.
- Add CI budgets: CSS/JS request count and bytes, FCP on a local preview, 320px overlap, Back behavior and accessible names for every icon button.

Targets: one render-blocking shell CSS request, <350KB initial JS gzip without Excalidraw, no canvas fetch unless needed, FCP under 1.5s locally. See `docs/SPEED.md` for the full budget.

### Phase 3 — separate scope and protect the notes

- ~~Decide the music tier.~~ **Done (Dec 2026):** the cache is quota-relative (≤ 128MB disk / ≤ 25% of the grant, 16MB RAM), note writes clear it under pressure via the quota-relief valve, and Settings shows "On this device" — the origin estimate, offline music and transcription engine files, each clearable.
- Treat transcription as an explicit add-on: show the download size, the storage cost and a clear action before any bytes move.
- Finish the account lifecycle: password recovery or recovery codes, email verification, account deletion and explicit “your synced notes are plaintext on the server” consent. Today the server has no reset/verification/deletion route.

Acceptance: ~~a note save can never fail because of a music/model cache; the cache is visible and clearable~~ (done); the account can be recovered and deleted.

### Phase 4 — modernize the big surfaces (deferred)

Migrate Music, Tasks, History and Settings to typed view modules with scoped roots and lazy markup, rather than global IDs and boot-time HTML strings. Use the existing sheet-kit/dialog vocabulary. Do not add a framework to the whole app; do not rewrite the editor.

## 7. What not to do

- Don't rewrite the editor/model/port, sync, storage or server core.
- Don't unify snapshots, trash and cloud rows. `docs/NOTE-HISTORY.md` records why the split is intentional.
- Don't add a global listener registry or a component framework as the first move. The feature registry and proportional delivery give most of the benefit at a fraction of the risk.
- Don't start with visual polish. These are structure and hierarchy problems; restyling the same 12 icons will not fix the front door.
- Don't ship Phase 1 without Phase 0's tier decision; otherwise the registry just encodes the current sprawl.

## 8. Next step

Approve the tier decision and the Phase 1 shape, then implement in this order: feature registry + five-destination nav (user-visible), CSS/modal/canvas delivery (measurable speed), scope/storage isolation (product decision), view-module migration (last). The written analysis is the gate; no UI code should move before it is approved.
