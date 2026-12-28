# Padify — Architecture Review

> **Record status (updated 2026-12-27): historical engagement record; each finding's inline progress note carries it to its current state.** S1–S3 and S6–S8 landed; S4 was a misread (there is one renderer, generated into the share bundle); S5 was decided and documented in `docs/NOTE-HISTORY.md`; S9 is accepted as-is; S10/D5 (the history rewrite) remains parked (issue #188). The dated counts in the original sections describe the review snapshot, not today's tree.

**Date:** November 14, 2026 (post `6770840`, after the Phase 1–4 bug-squash)
**Question asked:** the history/duplicates/architecture/trash/conflicts systems need review — is this a mess by design, and does it need an entire overhaul?
**Method:** every claim below is grounded in a file, a line count, or a commit — read, not guessed. ~52,500 lines of hand-written TS (non-test, non-generated), 87 unit-test files (1,690 tests), 289 e2e tests, 61 MB of git history.

---

## 1. The verdict first

**No to a rewrite. Yes to a phased structural overhaul — of three specific things, not the app.** (Four on the first pass; the fourth, the "twin markdown renderer", turned out not to exist — see S4's correction.)

The honest split: Padify's *engine room* (document model, editor port, storage diffing, sync server, test culture) is the best part of the codebase and is worth every line it occupies. The *superstructure* accreted around it (CSS, the smeared sync state, the god object, the stats module) is where the "extremely big mess" feeling comes from — and it is real, measurable, and fixable layer by layer.

A from-scratch rewrite would discard the one asset that took the longest to build: ~2,000 tests that pin real browser behavior, including the data-loss races fixed in the last three weeks. Those bugs would all come back. The mess is concentrated and separable; that is the key fact.

---

## 2. What is genuinely good (do not touch)

1. **The editor seam is real.** `src/editor/port.ts` (374 lines) is a proper contract — `setHtml` (COMMIT) vs `renderHtml` (RENDER) halves, boolean results, no DOM leakage — and `architecture.test.ts` enforces that only `app.ts` wires the implementation. The unicode picker, voice typing, snapshots, share, statistics all go through it.
2. **The document model is the right design.** `editor/model/` (document, ops, selection, history; ~3,900 lines) is typed, testable without a browser, with one serializer. `model-port.ts`'s "ONE DISCIPLINE" (typing flows natively, structured changes flow through the model) replaced an execCommand-compensating legacy engine — the header lists the eight-plus rewrite paths that used to exist.
3. **Layering is CI-enforced.** `src/architecture.test.ts`: features imported only by composition roots, features never import each other, `src/ui` is passive, no static import cycles (the repo's one lifelong cycle was killed and pinned).
4. **The server is disciplined.** Zero runtime dependencies, schema-light by design (unknown note types survive round-trips), timing-equalized auth, single-statement sweeps, one wire contract (`shared/wire.ts`) compiled under both tsconfigs.
5. **The codebase documents WHY.** Unusually rich rationale comments — every deliberate design has its reason inline. This review leaned on them heavily.

---

## 3. The structural problems, ranked

### S1. Sync state is smeared across five+ structures — the root cause of the data-loss bug *class*

The same two questions — *"have these bytes changed?"* and *"has the cloud seen them?"* — are answered by, and must stay coherent across:

| # | Structure | Lives in | Lifetime |
|---|-----------|----------|----------|
| 1 | `dirtyIds` set | `TabManager` (tabs.ts) | memory |
| 2 | `unpushed` flag | on `NoteTab` / trash rows | durable, rides the record |
| 3 | `lastWritten` signature map | `storage/notes.ts` module global | session |
| 4 | `pendingPush` set | `cloud/sync.ts` module global | memory |
| 5 | `ownEchoes` map | `cloud/sync.ts` module global | memory |

Deletion is *also* tracked five ways: trash rows in the model, graves carrying `syncBase`, `externallyDeletedIds` (storage), `sweptTrashIds`, and the mirror's tombstone handling.

**Consequence, proven:** every data-integrity bug fixed in `b0991d3` (unpushed-vs-dirty-set drift, externallyDeletedIds add-only, failed-write delete loss, clean-merge base pin, trash syncBase, orphaned pendingPush ids) was exactly one of these structures drifting from the others. The bug *class* will keep producing instances as long as the class exists.

**Root cause:** sync metadata lives *inside* the domain object (`NoteTab` carries `syncSeq`, `syncBase`, `conflict`, `unseenChange`, `unpushed`, legacy `copyOf` — 6 of its 11 fields are sync state) and every field must be manually threaded through: `tabs.ts` loadModel → `StoredNoteTab` → the 10-field hand-rolled signature diff in `diffAgainstLastWritten` → `hydrateNotes` → the localStorage mirror → `sync.ts` adoption → the wire shapes. The diff signature alone has three bespoke equality helpers (`sameSyncBase`, `sameUnseen`, `sameConflict`).

**Fix (the single highest-leverage refactor):** extract a per-note **sync ledger** — one module owning `{ baseContent, baseName, seq, lastPushedAt, state: clean|dirty|pushing|conflicted }` keyed by note id. `NoteTab` returns to a pure domain record. The dirty flag, the diff signature, the pending queue and the echo map all become *views* over the ledger instead of parallel structures that can disagree.

**Progress (2026-11-15, tranche one of three — the dirty/pending/echo trio):** `src/sync/ledger.ts` exists and owns what four structures used to own separately: TabManager's in-memory `dirtyIds` set, the sync layer's `pendingPush` queue (fed from the model's payload on every persist, re-seeded at session start, drained on confirmation, cleared at sign-out), and the `ownEchoes` fingerprints. The model marks ids dirty; the sync layer reads the very same set as its push queue; a confirmed push cleans both in ONE call (`manager.confirmPushed` — the old two-step, sync-side queue-drain plus manager-side dirty-clear, is gone); the durable `unpushed` flag is stamped from the ledger in the same write as the content. The queue can no longer disagree with the dirty set — they are the same set. The strand invariant survived explicitly: `armRecoveryForStrands()` (the old `seedPendingFromModel`) reads `hasDirty()` at session start and arms the recover-first cycle, so bytes that outlived a session still merge before they ship. Queue ordering (batch composition on the wire) is pinned by ledger tests to the exact Set semantics the old structures had — re-dirty moves to the back, re-marking a dirty id is a no-op, `requeue` is the trash flow's explicit to-the-back move. The two sync test harnesses' manager stubs now speak the real ledger interface instead of shadowing it with a private Set.

**The remaining tranches (map for the next session):** ~~(2) the `lastWritten` signature map~~ and ~~(3) the seq/base adoption~~ — both landed 2026-11-15 (see the tranche notes below); S1 is complete.

**Progress (2026-11-15, tranche two — the write-side view):** the hand-rolled diff is gone. `src/sync/write-index.ts` owns the question "did this row change since I last wrote it to disk?": ONE canonical signature (`signatureOf` — the single list of persistence-relevant fields, `content` deliberately excluded because `updatedAt` is the change signal), compared structurally. The eleven-field `LastWrittenEntry` interface, the ten-condition comparison chain and the four bespoke equality helpers (`sameSyncBase`, `sameUnseen`, `sameConflict`, `sameGraveBase`) are deleted; `externallyDeletedIds` (the cross-tab delete blacklist) and the swept-trash seeding joined the same structure, so `storage/notes.ts` lost four module globals and now consults one `WriteIndex`. The structural comparison fixed two latent drift instances by construction: a conflict record whose `theirs.name` or `detectedAt` moved alone never re-wrote (the persisted review record went stale), and a `syncSeq` adopted by an echo with no other change never persisted (the reload fell back to an older anchor). The hydrate seed for surviving trash is now faithful (true `deletedAt`/`name`), retiring a once-per-session full rewrite of every grave on the first save. The signature field list is pinned by its own test file (`src/sync/write-index.test.ts`). Gates: typecheck, ESLint, Prettier, 1,740 unit tests, all 289 e2e specs — green.

**Progress (2026-11-15, tranche three — the seq/base adoption, S1 COMPLETE):** `NoteTab` is a pure domain record. `syncSeq`, `syncBase`, `conflict`, `unseenChange` and `unpushed` left the in-memory note for the ledger (its entries now carry seq/base/conflict/unseen beside dirty/echo); the stored row shape (`StoredNoteTab`) and the sync payload keep carrying the fields — they are the persisted and transport spellings — and the two maps between the spellings are exactly two ledger methods: `adoptStoredRow` (hydrate: stored → ledger + dirty-set re-seed) and `project` (persist/export: domain + ledger → stored). `persist()` now builds ONE projection (`exportForSync()`) and feeds the SAME view to `saveNotes` and the sync payload, so the disk, the legacy mirror and the wire cannot see different sync state; `stampUnpushedFlags` is gone (the flag is stamped inside the projection). Because ledger entries are keyed by id and outlive the live↔trash transitions, `requestCloseTab` and `restoreNote` stopped hand-copying seq/base across those borders — the entry simply stays. The ledger now distinguishes note-life state (a parked conflict, an unseen baseline — they die at the trash door, a merge-away, or a resolution: `noteTrashed`/`drop`/`retainOnly` clear them) from id-history state (seq/base/echo — durable, kept for an in-flight pull or a restore). The merge is untouched in its logic: `mergeRemote` arbitrates on the projected rows (typed `StoredNoteTab` now), parks conflicts and pins bases on them as data, and `applyExternalMerge`/`applyExternalTrash` adopt the merged rows' sync state before splitting out the domain half. The review sheet, the note menu and the strip badge read the record through `manager.syncLedger.conflictOf`. The canonical conflict/base/unseen shapes moved to the ledger module (storage re-exports them); `write-index.ts` signatures the very rows `project()` builds — the write-side view of the same projection, as planned. All 15 ledger invariants (queue ordering, the two maps, the note-life rules) are pinned in `src/sync/ledger.test.ts`. Gates: typecheck, ESLint, Prettier, 1,747 unit tests, all 289 e2e specs — green, `sync-conflicts.spec.ts` included (the whole park/review/resolve flow against a real server). S1's five parallel dirty/deletion structures are now ONE ledger + ONE write index, and the drift class they bred has no structures left to drift.

### S2. TabManager is a god object — 1,922 lines, ~45 methods

It is simultaneously: the note model, the persistence orchestrator, the tab-strip view (DOM building, labels, drag, rename UI), focus management (with 120-retry deferred focus), the document title, the trash lifecycle, note-type conversion, legacy migration, and four sync-adapter entry points (`exportForSync`, `confirmPushed`, `adoptPushedRows`, `applyExternalMerge`, `applyExternalTrash`).

Every feature must reach through it (the tasks hub reads `allTabs`, sync holds a `manager` reference at module scope). Its size is why `b0991d3`-class fixes are risky: there is no seam *inside* it.

**Fix:** split into `NotesModel` (pure state + events), `TabStripView` (DOM), `TrashStore` (grave lifecycle), and a thin `SyncAdapter` — TabManager becomes the composition of the four. The architecture test already proves the discipline exists to hold such borders once drawn.

**Progress (2026-11-15, tranche one — the DOM half and the grave lifecycle):** the seams exist now, as a `src/notes/` module family the manager composes. `notes/domain.ts` is the record's own home: `NoteTab` (re-exported by tabs.ts for its ~20 existing importers), the stamp discipline (`nextUpdatedAt`), the domain picks (`domainTabOf`/`domainGraveOf`) and the visible-grave list — pure, no DOM/storage/sync imports. `notes/strip-view.ts` is the tab strip's DOM half: element building (conflict/type/list badges), the delegated events, the inline rename editor, the rail count and the document title — ~370 lines that hold no state and reach the model only through a nine-member `TabStripHost` surface (live model reads + switchTo/close/addTab/focusEditor/commitRename/onConflictReview), wired in the manager's constructor. `notes/trash-store.ts` is the grave lifecycle: the list, the mint-from-tab (with the ledger's trash rules — life state dies, the row requeues behind the live ones), the restore hand-off, the sweeper placeholders, the empty sweep, the merge adoption and the confirmed-push retirement. What deliberately STAYS in the manager for this tranche: the model + events, the editor/focus orchestration, type conversion, legacy migration, and the persist projection — the second tranche's `NotesModel` extraction. tabs.ts: 1,889 → 1,468 lines, three modules beside it. Gates: typecheck, ESLint, Prettier, 1,747 unit tests, all 289 e2e specs — green.

**Progress (2026-11-15, tranche two — the model half, S2 COMPLETE):** the state left the manager. `notes/model.ts` is `NotesModel` — the note list and the active pointer, with the two invariants that were re-implemented by hand at every mutation site now holding by construction: the active id always names a live note (a remove repairs to the left neighbour, a merge swap falls to the first survivor, a switch to an unknown id is refused — the old code poisoned the pointer and let the next boot self-heal), and the list is never empty after its first seed (the mint content is per-call policy: the welcome note on boot and merge, an empty tab on close). The manager lost its `tabs` field, its `activeId` field, and both event registries: the active-note listeners live in the model (with the FIRE TIMING still the manager's call — listeners read surfaces, and a surface reflects the new note only once the orchestrator painted it), and the delete-receipt listeners live in the trash store (the mint IS the moment a note arrives; it still fires before the persist, where the flash's first tick lands clean). The seed-side row validation (`loadModel`'s per-entry coercion — the sanitizer-for-html-kinds-only rule included) is the model module's pure `validatedTabFromRow`, pinned by its own test with corrupt-row, unknown-kind (schema-light: `'made-up-kind'` crosses verbatim) and non-html-verbatim cases. `init()` collapsed its double-persist ceremony (welcome mint + active-id fallback wrote twice, synchronously, unobservably) into one seed call that persists only when it minted or migrated — a normal boot still writes nothing. Two latent simplifications landed as deliberate behavior notes: `switchTo` on an unknown id is now a clean no-op instead of a ghost-active poison, and the merge's active repair happens inside `replaceAll` (the swap's own method) instead of a hand-rolled block after it. Both invariants plus the neighbour policy, the mint policies, the seed fallback and the event timing are pinned in `src/notes/model.test.ts` (25 tests, DOM-free); the borders are pinned in `architecture.test.ts` (the manager may not re-grow a `tabs`/`activeId` field; NotesModel's import set is an explicit allowlist — domain, note-types, the sanitizer, the row spelling — so the model cannot quietly reach a surface, the cloud or the manager). tabs.ts: 1,468 → 1,436 lines of pure orchestration — every method that remains either orchestrates AROUND the four composed modules (persist, editor/focus, type conversion, the legacy migration policy, the merge repaint rules) or delegates; the four modules total ~960 lines beside it, three of them test-pinned without a DOM. The review's "thin SyncAdapter" never needed a fifth module: the adapter surface is five delegating methods plus the ledger, and `applyExternalMerge`'s body is the editor/strip orchestration it always was. Gates: typecheck, ESLint, Prettier, 1,774 unit tests, all e2e specs — green.

### S3. Two full design systems ship on every page — 37 stylesheet links, ~632 KB

`index.html` loads **both** systems at once: 16 legacy sheets *including* `bootstrap.min.css` (121 KB) and *including* files that pair 1:1 with the newer set — `tokens.css` + `vercel/01-tokens.css`, `switches.css` + `vercel/07-switches.css`, `snapshots.css` + `vercel/11-snapshots.css`, `timer.css` + `vercel/12-timer.css`, `unicode-picker.css` + `vercel/14-unicode-picker.css`. Two token systems define the same variables; the cascade order decides. `dead-css-audit.mjs` exists precisely because nobody can say what is live.

**Consequence:** every visual bug is potentially a two-system interaction; theming means overriding twice; the payload is 10× a sane budget.

**Fix:** mechanical consolidation — `vercel/` (the newer, sectioned system) wins; every legacy sheet is either deleted or its few live rules are folded in; bootstrap un-shipped entirely. `dead-css-audit.mjs` already tracks usage. Needs a visual-QA pass across themes/devices — that is why it was deferred, and it is still the right first overhaul item because it is the most mechanical.

**Progress (2026-11-14):** first tranche landed — 1,034 lines of usage-verified dead rules removed across 15 sheets (deleted features: the love wall, changelog timeline, Carbon ads, donate link, cookie notice, SweetAlert leftovers, the bootstrap-grid preferences layout, bootstrap-switch variants, the legacy fork badge, `.statistics-grid`), proven rendering-neutral by a 22-view pixel-diff harness (desktop+mobile × light+dark, `scripts/css-shot.mjs` + `scripts/img-diff.py`) and a new depth-aware usage audit (`scripts/css-usage-audit.mjs`). The override analysis was NOT enough on its own: the audit's `@media` parser initially under-counted, and a pruner bug that ate a comment's closing marker turned a page of editor-shell rules into comment text — caught only by the pixel diff.

**Progress (2026-11-15, tranche two — the consolidation itself):** the two-system state is gone. 36 stylesheet links → 22, all under `vercel/` (01-tokens … 20-tracked-changes + 21-music-player + 22-tasks); every legacy sheet's live rules are folded into the numbered sections they belong to; `snapshots.css` (already a comment-only tombstone) and the vendored `bootstrap.min.css` are deleted. Bootstrap was un-shipped by extraction, not by hand: `scripts/bootstrap-extract.mjs` keeps the rules that either match live DOM (measured by `scripts/css-cascade-audit.mjs` across 10 interactive views) or whose classes the app can still emit (a strict class-attribute/classList corpus test — the naive substring test kept `.item` and `.small` alive on TS prose). 382 of 1,431 rule groups survived (~42 KB, media wrappers preserved); the subset is hash-pinned inside `vercel/02-base.css` by `architecture.test.ts`. Four usage-verified dead rules went with the fold (`#mode`, `#changelog`, `.new-badge`, the `heartbeat` keyframes).

The proof that the fold is rendering-neutral is three-layered, and each layer caught something the previous one could not:

1. **Static** (`scripts/css-fold-check.mjs`): the file mapping flips no same-selector cascade tie (comma-exploded, shorthand-expanded, !important-aware, media treated as co-active). This caught `.bottom-line` (the timer base rule had to stay above 09-pills' mobile override) — and its first version MISSED the `#note` border flip because `border` and `border-color` don't tie at property-name level until shorthands are expanded.
2. **Computed** (`scripts/css-computed-diff.mjs`): two builds served side by side, every element × every computed property × `::before`/`::after` × bounding rect compared across 22 views. This caught the two real bugs the static layer structurally cannot see (equal-specificity different-selector order flips): the `#note`/`.timer-start-btn` re-routings, and — earlier — bootstrap's `@media print` rules being spliced out bare (`.navbar{display:none}` un-conditioned = no topbar anywhere). It also caught its own traps: CSS custom properties enumerate in a randomized per-context order (sort before hashing), and zombie dev-servers from crashed runs silently turn the comparison into A-vs-A (pre-flight port checks now refuse to run).
3. **Pixels** (`css-shot.mjs` + `img-diff.py`): all 22 screenshots byte-identical.

Gates: typecheck, ESLint, Prettier, 1,699 unit tests, all e2e specs — green. What remained of S3 was steady-state hygiene: the bootstrap subset inside 02-base was conservative by design (token-level analysis kept dead groups like `.table-hover` variants), and the folded sections carry `[phase-1 fold]` banners so future pruning knows their provenance.

**Progress (2026-11-16, the steady-state prune — S3 residue cleared):** the conservative keep is gone. `scripts/bootstrap-prune.py` removed 171 of the subset's 382 rule groups outright, stripped dead complex selectors from 38 more, and dropped the now-orphaned `progress-bar-stripes` keyframes — 02-base.css: 54,230 → 29,624 bytes. The criterion is exact, not heuristic: a complex selector died only when it required a class token the app can neither emit (class-attribute literals, classList/className, jQuery-style addClass, `attr('class')`, const-resolved values) nor show on any element across the live view matrix (`scripts/collect-live-classes.mjs` — the same 10 desktop + 4 mobile views × light/dark the cascade audit drives). Note content cannot smuggle classes in: the storage-subset sanitizer strips every attribute but href/style/data-*, so app code is the only class source. Two vocabulary saves kept what a naive token pass would have killed: the owned tooltip module interpolates `data-placement`'s `top|bottom|left|right` into its class list (dormant today, wired at boot, bootstrap-parity contract — all four cardinal placements and their arrows stay; the diagonal placements it never supported go), and the heading aliases `.h1`–`.h6`/`.small` strip to their element parts while `h1`–`h6`/`small` stay (specificity of the kept parts is untouched — comma parts are independent rules). Proof, three layers again: the computed-style diff (22 views, every element × property × pseudo × rect) reports zero differences; the pixel diff is byte-identical on 21/22 shots, and the one differing image's ±1 antialiasing arc was proven environmental by shooting the SAME build twice — the identical bbox and delta reproduce build-vs-itself. Gates: typecheck, ESLint, Prettier (two S1-era test files that had slipped in unformatted were reformatted), 1,774 unit tests, e2e 288+287 passed across two full runs with only rotating real-API timing flakes (each re-run green in isolation — none repeat, none near the CSS). The content-hash pin in `architecture.test.ts` was re-bumped deliberately and now names both the extractor and the pruner.

### S4. ~~The markdown renderer exists twice~~ — CORRECTED: it does not

The review's first pass read `public/share/markdown-render.js` (6,559 lines) as a hand-maintained twin of `src/editor/markdown/render.ts` (3,523 lines). Wrong: the share file is **generated** by `scripts/build-share.mjs` from `render.ts` (bundled, tree-shaken, KaTeX-free), stamped DO NOT EDIT, and pinned by a drift test that regenerates it in memory (`src/share-sanitizer.test.ts`) plus a corpus test running both implementations over the same inputs. There is ONE source of truth; the large committed artifact is the price of the share page being a no-build static island (public/ ships verbatim). No action needed — the residue is only that greps and repo size see the artifact twice.

### S5. A note's past lives in three systems

- **Cloud rows** (synced, seq-ordered, conflict-reviewed)
- **Snapshots** (`NotepadSnapshotsDB` — a *second* IndexedDB database, local-only, 200-entry cap, 2,339-line module with its own schema/upgrade/dedup/views)
- **Trash** (graves inside the notes store, 30-day clock, restore semantics)

Three persistence subsystems, three UI surfaces, three sets of retention rules — and the delete-everything flow must know about all of them. The user-facing symptom: "History" (snapshots), "Trash", and cloud "conflicts" are three different modals with three different mental models for "an old version of my note."

**Fix (decision first):** either declare the split intentional (local safety net vs cloud truth) and *document* it in one place with one shared vocabulary, or unify snapshots into the notes store as a record type. The current state — neither — is the expensive one.

**Progress (2026-11-15): DECIDED — intentional, documented.** `docs/NOTE-HISTORY.md` is the one place: the three questions ("what did it say before?" / "can I get it back?" / "what do my other devices think?"), the shared vocabulary (snapshot / grave / cloud row), each system's rules (caps, retention, restore semantics, sync behavior), the seams where they meet, and the explicit triggers that would reopen the decision (version sync as a product request being the big one). Reversible by design — it is a recorded intent, not a lock.

### S6. Statistics has two definitions of "word" in one file

`lib/text-stats.ts` counts words as whitespace-split + CJK ranges (line ~22-30) but counts *unique* words with a `\p{L}+` unicode match (line 39) — the QA-verified "Unique words 10 > Words 7" impossibility, plus lexical density >100% and URL dots counted as sentences. The module grew field-by-field without one tokenizer.

**Fix:** one `tokenize(text)` function, every stat derived from it. Small, isolated, user-visible.

### S7. Task-land is two layers with a confusing border

`src/editor/tasks/` (3.4k lines — the task *note type*: content serialization, rows, dates, NL parsing, in-editor surface) under `src/features/tasks/` (4.1k lines — the *hub*: calendar 1,528, hub 1,080, rail, migrate, toasts) which imports upward across the "editor/features" boundary. Layered correctly, but the names don't say which is which, both have a `markup.ts`, and the calendar reads like a second app (it creates whole notes as reminder containers — the QA "hijacks the editor" finding is *architectural*: reminders can only exist as task-notes).

**Fix:** rename/move to `tasks/note` and `tasks/hub` under one feature root; decide whether a reminder can exist without a note (that decision, not code, resolves the UX finding).

**Progress (2026-11-15): DONE, in two tranches.** One feature root now: `features/tasks/note/` (the note KIND — model, surface, page markup, projections) and `features/tasks/hub/` (the cross-note feature — rail, views, calendar, sweep), with `index.ts` the feature's composition at the root; the two `markup.ts` files say which layer they belong to in their headers. The move forced the missing seam into existence first: `editor/note-projections.ts` (see S3's sibling tranche notes for the pattern) — the shell's read-only view of note content (share gate, snapshot gate, plain text, unit counting, identity, strip badge, export body). tabs.ts, snapshots.ts, share.ts and share-ui.ts ask the seam; the tasks adapter registers from the note layer at import time (so editor/ still never imports feature code), the drawing adapter registers statically, and architecture.test.ts pins both the allowlist exception (note-convert.ts, the conversion pair-matrix) and the border itself (the shell never imports a kind model directly).

**The open decision (user's to ratify): can a reminder exist without a note?** Today a reminder IS a row in a task note — the calendar's "hijacks the editor" behavior falls out of that. Options: (a) keep reminders note-bound and document it as the model (the rail/hub already read as "your lists"; cheapest, zero sync surface change); (b) allow free-standing reminders as a hub-only record (fixes the hijack, adds a second synced entity + its conflict story); (c) hybrid — reminders stay note-bound but the calendar opens the DATED ROW instead of the whole note (a UX diff, not a model change). Recommendation: (c) first — it resolves the QA finding without touching the sync surface; revisit (b) only if real usage asks for note-less reminders.

**Outcome — option (c), `D1(c)`, implemented.** Reminders stay note-bound; the calendar quick-add and reminder toasts open the note on the dated row (centered and bloomed) instead of creating a note or switching surfaces. Option (b) — free-standing note-less reminders — stays parked unless real usage asks for it. See `src/features/tasks/hub/hub.ts` and `src/features/tasks/note/controller.ts`.

### S8. Legacy compatibility weight

The localStorage blob mirror (`padifyTabs`), the legacy `note` key migration, `copyOf` lineage, the localStorage fallback backend, `reconcileNotesFromMirror` — several hundred lines keeping pre-storage builds alive. Each was justified when written; together they double the storage layer's surface area. The mirror alone accounts for four module globals in `storage/notes.ts`.

**Fix:** a dated amputation policy: the mirror serves only SW-cached pre-storage installs — pick a date, ship one release that migrates on first online boot, delete the mirror.

**Progress (2026-12-25): D4 tranche 2 shipped (`2941739`).** The compatibility-only paths this section lists — the localStorage note mirror and rescue, the one-time legacy import, `copyOf` lineage — were deleted exactly as `docs/STORAGE-AMPUTATION.md` records. The localStorage fallback backend stays deliberately: it is the storage layer when IndexedDB is unavailable, not legacy compatibility. The amputation's accepted cost (the pagehide flush no longer has a synchronous mirror behind it) is recorded in that document.

### S9. Server shares denormalize full note content

`shares.content` is a copy of the note at share time, refreshed by client-driven batches (≤100/refresh, 10 MB live-byte budget — both recent hardening). Correct for a static public page, but it means share lifecycle = a second content lifecycle (revoke grace, sweeps, byte budgets on create *and* refresh).

**Fix:** acceptable as-is; would be re-derived for free if shares ever move to referencing note versions instead of copying bytes. Not urgent.

### S10. Repo weight

61 MB pack (deleted MP3s). Known, deliberate, deferred — needs a coordinated history rewrite + force push, not a drive-by.

---

## 4. How it got this way (the diagnosis)

Accretion without deletion, and *rules that arrived after the growth*:

- The layering test landed 2026-09-25 (`e7b4247`); the Reminders feature 2026-10-14 (`bc87cf2`); the vercel CSS split 2026-10-02. The borders were frozen *after* the interiors had already grown — `architecture.test.ts` could hold the perimeter but not consolidate what was inside it.
- Each feature (tasks, music, share, snapshots) arrived as a new layer on the plain-notepad core and brought its own UI system (→ triple CSS), its own persistence (→ second DB + cloud). (The markdown "twin" initially suspected here is generated, not hand-copied — see S4.)
- Sync was retrofitted onto records that were never versioned (`html` field named for a format that outlived its accuracy "by a year", per its own comment) — hence metadata fields accreting onto `NoteTab` one bug at a time instead of a ledger designed up front.

None of this is carelessness — it is the standard cost of a solo project shipping features faster than it consolidates. The presence of the architecture test, the port seam, and the test culture is why this is recoverable without a rewrite.

---

## 5. The phased plan (order = leverage ÷ risk)

| Phase | Work | Size | Risk |
|-------|------|------|------|
| 1 | **CSS consolidation** — ~~vercel/ wins, legacy 16 + bootstrap deleted or folded~~ **DONE (2026-11-15)**: 36 links → 22 under vercel/, bootstrap extracted-and-unshipped, three-layer rendering-neutrality proof (see S3) | landed in two tranches | Low (visual regressions caught by QA) |
| 2 | ~~One markdown renderer~~ **already the design** — `build-share.mjs` generates the share bundle from `render.ts` with a drift test; no work left | none | none |
| 3 | **Sync ledger extraction** (S1) — the fix for the data-loss bug class; then **TabManager split** (S2) | 2–3 weeks | Medium — this is the one that needs the full test suite green at every step |
| 4 | ~~**Statistics unification** (S6), **tasks-land rename/decision** (S7), **snapshots-vs-trash decision** (S5)~~ **DONE** — S6 in `f32c7d0`, S7 in two tranches (2026-11-15, see S7), S5 decided + documented in `docs/NOTE-HISTORY.md` | ~1 week combined | Low |
| 5 | **Legacy amputation** (S8) after a dated migration release; history rewrite (S10) as a coordinated one-off | small + one event | Low once scheduled |

Phase 1 is pure deletion and immediately shrinks the "mess" feeling. Phase 3 is the real overhaul and pays for itself by retiring a whole bug class. Nothing here requires a big-bang.

---

## 6. What NOT to do

- **Do not rewrite the editor.** The model/port/engine is the most-tested, best-documented part; the legacy execCommand engine it replaced is the cautionary tale sitting in the git log.
- **Do not rewrite the server.** Zero-dependency, schema-light, hardened in the last three weeks.
- **Do not rewrite to "fix UX."** The UX findings (calendar hijack, PiP vanishing, Ctrl+U conflict, stats nonsense) are each a decision plus a small diff, not a symptom of engine rot.
- **Do not start with the sync ledger because it is the deepest.** Start with deletion (CSS) — the codebase gets smaller and the mess feeling drops before the hard refactor begins.

---

## Addendum — 2026-12-08 session review (post `811be36`)

**Scope of this pass:** the full open-issue tracker re-verified against
code; a real-browser abuse round (huge payloads, rapid tab dances, export
per format per theme per viewport, zero-console sweeps); a deep read of
the seams the last review's plan touched — `tabs.ts` (1,468-line
orchestrator post-split), `notes/` (model/domain/strip-view/trash-store),
`sync/ledger.ts` + `sync/write-index.ts`, `editor/model-port.ts` (the ONE
discipline), `editor/note-projections.ts` (the projection seam),
`storage/notes.ts`, `editor/note-content.ts`, `ui/export-center.ts`,
`ui/behavior/modal.ts`, `ui/behavior/layers.ts`, `download-menu.ts`,
`app-shortcuts.ts`, `server/routes.ts`, `server/music.ts`, and the
architecture test itself.

### The verdict on the 2026-11-14 plan

**The plan held.** S1 (the sync ledger), S2 (the TabManager split), S3
(the CSS consolidation), S6 (one tokenizer), S7 (tasks-land) all landed as
specified and their borders are test-pinned. The five-structure drift
class that bred the data-loss bugs has no structures left to drift —
`ledger.ts` + `write-index.ts` answer "did these bytes change" and "has
the cloud seen them" in exactly one place each, and `architecture.test.ts`
enforces that the manager never re-grows a `tabs`/`activeId` field. What
was predicted — that the test culture makes big surgery survivable — is
now proven twice over (the S1–S3 tranches shipped with every gate green at
every step).

### What the deep read found (new observations, ranked)

1. **`model-port.ts` is the codebase's best file and its least forgiving.**
   The ONE discipline (typing flows natively, structured changes through
   the model) collapsed nine legacy rewrite paths into `command()` /
   `mutate()` — and the collapse is why the caret-squash (#162) and the
   table-tail ambiguity (#181) were the LAST remaining engine bugs: the
   ambiguous offset encodings now all funnel through one
   `captureOffsets`/`spotAtStream` pair, so a fix to the tie-break fixes
   every caller at once. **#181 is implemented (Dec 2026):** a table-end
   boundary now resolves to the LINE UNDER the table by default (a
   table's tail lives inside a cell — a different visual line), and the
   capture records a `StreamSide` (`Offsets.anchorSide`/`focusSide`,
   mirrored in `HistoryCaret`) when the caret genuinely sat in the last
   cell's tail; `spotAtStream` takes the side as its tie-break, and
   `reselect` threads it through restore and undo. Follow-up worth
   doing when the engine is next open: the ops' own block resolution
   (`spotAtStream` at a boundary inside ops.ts) still uses the default
   side — a command issued while the caret sits exactly on a cell tail
   targets the line under the table, though the caret itself is restored
   correctly. The #162 caret-squash report predates the unified
   pipeline; re-check it against today's engine before spending a
   session on it.
2. **The projection seam earned its keep this session.** The unified
   search (new) reads every note kind through `notePlainText` and needed
   ZERO kind imports — the tasks projection, the drawing projection and
   the html stripper were already there. That is the S7
   note-projections decision paying rent: a feature crossed five note
   kinds without touching a kind model, and the layering test never
   blinked.
3. **`download-menu.ts` is doing two jobs.** The file is the export
   center's HOST ADAPTER (the ExportCenterType builders — good) and the
   download-button initializer (the topbar wiring — fine), but its
   attachment-collection pass (`collectReferencedAttachments`) is a
   storage-layer concern living in a UI file. When the attachment GC
   story grows (share playback, trash retention interplay), move the
   collect-union pass beside `storage/attachments.ts`'s other sweeps —
   it is already pure of DOM.
4. **The export center's host contract is the right shape — guard it.**
   `ExportCenterType` (preview/run/copy/options + extensionFor) is the
   kind of seam that invites feature creep ("one more option row"). The
   discipline to keep: the center stays pure UI, every format is a
   host-provided type, and the vendor's drawing pipeline keeps delegating
   through the session seam — no vendor import ever moves into
   `export-center.ts`. The architecture test does not pin this one
   (it is a contract, not a layer); the file header carries it.
5. **Server: still zero-dependency and disciplined.** `server/routes.ts`'s
   rate buckets, the timing-equalized auth, the schema-light note rows —
   nothing rotted. The one watch item: `server/music.ts`'s upstream
   chart pipeline is the only server code that talks to the outside
   world on a timer; its cache healing (the `86fea4e` partial-payload
   fix) is the pattern to keep when more upstreams arrive.
6. **The modal kit vs `<dialog>` split is a real inconsistency** — the
   export center is a native `<dialog>` with its own Escape/backdrop
   handling (justified: it must out-run the vendor canvas's global key
   handler), while the other eight rooms ride the bootstrap-compatible
   `openModal`. Both are tested; the cost is two focus-management
   disciplines to remember. Not worth churn — but a new modal should
   default to the modal kit unless it faces the vendor-overlap problem.
7. **Repo hygiene:** the 61 MB MP3 pack (S10/D5) still rides every clone —
   parked as issue #188. The storage amputation tranche 2 (#177) **shipped
   2026-12-25** (`2941739`); see `docs/STORAGE-AMPUTATION.md`.

### What this session shipped (all gates green: 116 unit files / 2,272
tests, full e2e suite, build, lint, format)

- **feat(editor):** the equation popover's silent no-op (the
  placeholder-wearing-a-value trap) and the TeX-leaks-into-titles bug —
  both from the November QA pass (#178's A4), both root-caused today.
  `htmlToText` grew `{ math: 'latex' | 'skip' }` (default unchanged for
  share/export/counts); the title derivation skips math shells.
- **feat(export):** the export center's fourth restart — the format rail
  with tile identity, the live file tag, the head's context — the written
  analysis is §9 of VISUAL_REVIEW.md; every test selector survived.
- **feat(search):** the unified search palette — one search over every
  note's words through the projection seam, by chord (Ctrl/Cmd+Shift+F),
  by brand-menu row, or by Enter in the rail filter. The manager owns a
  `setDeepSearchOpener` hook; no cross-feature imports; the architecture
  test untouched.
- **qa:** `qa/findings-2026-12-08.md` — the tracker re-verification (A4
  fixed, A6/A10/A11/A15 verified shipped-or-fixed, A3 holds) and the
  abuse-round record.
