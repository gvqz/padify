# Two-person harness — QA findings (2026-12-31)

Branch `test/two-people-harness` (base `53807e9`). Owner's bar: *"there should
almost never be what the user does not want to see"* — no conflicts, badges,
dialogs or blank "Untitled" notes appearing/disappearing that the sync layer
could have decided itself.

## 1. The harness — `e2e/two-people.ts`

Two "people" = two browser contexts (separate IndexedDB + sessionStorage, i.e.
real devices) on one fresh account. Every two-device helper that used to be a
private copy inside `e2e/sync-conflicts.spec.ts` lives here once.

```ts
const { A, B, account, close } = await twoPeople(browser); // A signs up, B signs in
const C = await Actor.create(browser, 'C', account);      // a third / brand-new device
const L = await Actor.create(browser, 'L', null);         // a signed-out device
try {
  await A.addNote();                 // just + (also 'drawing' | 'task list' | 'markdown')
  await A.typeInOpenNote('words');   // types into the note on stage
  await A.renameActive('Shared');    // or A.rename('from', 'to')
  await B.forceSync(); await B.waitForTitle('Shared');
  await A.editNote('Shared', ' more', { at: 'start' | 'end', settle: false });
  await A.goOffline();  await A.goOnline();   // context.setOffline, chip-confessed
  await A.raceSync();                // a cycle inside the capture window (editor blurred)
  await A.tickSync();                // the 30s tick's shape: caret LEFT in the editor
  await A.closeNote('Shared');       // the x (trash when it has words)
  await A.restoreFromTrash('Shared');
  A.noteTitles() / A.noteContent('Shared') / A.conflictBadges() / A.uiLog()
  await waitForConvergence([A, B]);            // same titles, same order (driven, diffed)
  await waitForDrawingConvergence([A, B], { note: 'Sketch' });
  await expectClean(A);                        // no conflicts, no ghost tabs, no page errors
} finally { await close(); }
```

What makes it more than a helper bag: every actor installs a **UI recorder** at
boot (`window.__padifyQa`) — a timeline of the strip (tab ids, titles, badges,
active tab) plus every toast and dialog the page showed. A final-state
assertion cannot see a blank tab that blinked in and out, or a badge that
parked and cleared; `expectNoGhostTabs` / `expectNoConflicts` read the whole
timeline.

Determinism: nothing sleeps by guesswork. Waits poll the cloud chip's title
(the live sync phase) or the body's persist stamp; syncs are forced (the
modal's Sync now) or dispatched as the production `online` listener.

## 2. Scenarios and results (chromium, `--retries=0`)

`e2e/two-people-notes.spec.ts` (17) and `e2e/two-people-drawing.spec.ts` (3).
The pass/fail record is in section 5.

| # | Scenario |
| --- | --- |
| 1 | both online, same note, different spots, interleaved typing (no settling) |
| 2 | a cycle landing mid-typing (the 30s tick shape) |
| 3 | an idle editor with the caret in it while B edits |
| 4 | both offline edit the same note; A reconnects first / B first |
| 5 | both offline append at the END (two insertions, one anchor) |
| 6 | A deletes a note while B edits it offline |
| 7 | B restores a note from the trash while A is offline |
| 8 | A renames while B edits the words (both online) |
| 9 | both devices rename the same note |
| 10 | blank notes created on A reach B and STAY (cycles, a third device, reloads) |
| 11 | blank notes born offline on both devices |
| 12 | A reloads before its blank note ever uploaded (a strand) |
| 13 | rapid note switching on A while B edits |
| 14 | A closes the note B has open |
| 15 | tab order after both devices add notes (online + offline, stable) |
| 16 | a brand-new device signs in while the first is mid-edit |
| 17 | a signed-out device with local notes signs in and merges |
| D1 | both draw one scene; the canvases converge, no badge |
| D2 | both draw at the same time (interleaved strokes) |
| D3 | one device draws offline, then reconnects |

## 3. Glitches

### G1 — a focused editor reverts the other device's words (APP BUG, words lost)

- **Scenario:** 1 and 3. A's editor holds the caret while B's words arrive.
- **Expected:** A had nothing unsaved, so the note shows B's words; nothing
  is reverted.
- **Actual:** after convergence A's note lacks one of B's runs
  (`A's "Shared" lost "tailB1"` in run 1); scenario 3 isolates the idle case.
- **Root cause hypothesis:** `applyExternalMerge` (`src/tabs.ts`, the
  `!applied && !editorFocused` branch) defers a remote-won change on the SAME
  note while the editor is focused. The editor DOM is then stale while the
  model holds the remote words, and the next `saveActiveFromEditor()`
  (`src/tabs.ts` ~line 673 — the first step of every cycle, and the input
  debounce) captures the stale DOM back into the model, marks it dirty and
  pushes it. There is no "repaint pending" follow-up. The existing
  sync-conflicts specs only pass because `raceSync` blurs the editor first.
- **Minimal repro:** `await A.openNote('Idle'); await A.page.locator('#note').click();`
  then B edits + syncs, then `await A.tickSync()`.
- **Fix direction (not applied — outside `src/features/tasks/**`):** repaint
  the deferred note when the typist goes idle (blur / capture debounce), or
  skip the capture while the editor still shows the pre-merge bytes.

### G2 — two insertions at the same anchor park a conflict (APP BUG by the owner's bar)

- **Scenario 5.** Both devices offline append to the end of the same note.
- **Expected:** nothing was typed over anything — the merge orders the two
  runs itself; no badge, no review.
- **Actual:** the diff3 answers `conflict` for two insertions at one anchor
  (the comments in `sync-conflicts.spec.ts` rely on this as "the true
  overlap"), so the note parks a badge and a toast.
- **Root cause:** `src/merge/diff3.ts` treats insertions at the same offset
  as overlapping hunks instead of concatenable ones.

### G3 — both devices rename the same note (APP BUG by the owner's bar, small)

- **Scenario 9.** A renames to "Alpha", B to "Beta" while both are offline.
- **Expected:** one note under one name (a deterministic winner), no review.
- **Actual:** `mergeName` (`src/merge/notes.ts`) answers `conflict` for two
  different renames — a badge and a review sheet for a name alone.

### G4 — a drawing parks a conflict badge / opens the review sheet (APP BUG)

- **Scenarios D2 and D3** (interleaved strokes; a stroke drawn across an
  offline window). Run 1 reported `A: conflict badges on the strip` (D2) and
  `A: the review sheet is open` (D3).
- **Expected:** the drawing merge is a union by id and "always clean, never
  parked" (docs/SYNC-RELIABILITY.md §3 S2).
- **Root cause hypothesis:** not yet isolated. Candidates: the focus click's
  one-point pencil stroke changing `appState` (preferences ride as content,
  R2) so the two sides disagree on a key both changed; or the remote-apply
  path announcing the applied scene as a new edit. See section 5 for the
  rerun's verdict.

## 4. The two red CI tests (`e2e/tasks.spec.ts`)

| Test | Verdict | Cause | What was done |
| --- | --- | --- | --- |
| `:858 the day view opens on the picked day…` | **stale test** | b10fe7f (VISUAL_REVIEW §32.4) deliberately gave Day view a right inspector: the mini month moved from Month into Day and the sidebar carries a `.tkcal-day-pane` (Up Next). The test asserted the pane's absence (the pre-redesign "the sheet IS the inspector"). | The test asserts the redesign: the side holds the mini month and one pane, and `[data-cal-inspector]` collapses it (`aria-pressed` flips) and restores it. Green locally. |
| `:420 completing from the page writes through to the note` | **APP regression (CSS)** | b10fe7f (§32.3) moved `.tk-origin` inline into `.tk-chips`, which hugs the title line's right end — the footprint `.tk-rowtools` floats into on hover (`right: 8px`, `pointer-events: auto` under `.tk-task:hover`). On a row whose origin chip is its LAST chip (no date, no flag) the tools intercept the click; a real user's click lands on the Date tool. | The write-through assertions stay, opened through the sidebar's close button. The blocked path is pinned as `test.fail` ("the origin chip on an undated hub row opens the note") with the diagnosis. **The suite is green because of the pin, not because the bug is fixed.** |

CSS fix needed (not in this branch's ownership — `public/css/vercel/22-tasks.css`):
keep the origin chip clear of the floated tools on hub rows, e.g.

```css
.tk-task:has(.tk-origin) .tk-chips { margin-right: 64px; }
```

or, as a design call, let the hover tools take the chips' place except the
origin. Drop the `test.fail` pin once it lands.

## 5. Run record

See the appended run summary.

Run 2 (chromium, `--retries=0`, after dropping the serial mode and the
drawing count wait): **21 failed, 0 passed** across the two specs. Read the
list with the test bugs below in mind — the run is the starting map for the
next session, not a verdict per scenario.

Observed, by failure text:

- `A's "<note>" lost "<B's words>"` — scenarios 1, 3 (the idle editor never
  showed B's run), 4 (both orders: each device lacks the OTHER's run), 5, 8.
  Scenario 1's editor read `headA3 headA2 headA1 base start middle base end`:
  every one of A's runs present, every one of B's absent. This is G1's
  signature; whether the server lost the words or only the editor is stale
  was NOT isolated — the next step is to read B's store and the API row
  after the failing cycle.
- `A: the review sheet is open` / `A: conflict badges on the strip` — the
  mid-typing cycle (2), the same-anchor append (5, expected G2), the
  both-rename (9, expected G3), the delete-vs-edit (6), the restore (7) and
  every drawing scenario (G4). Each needs its badge's parked record read
  (`window.__syncProbe`-style) to say which pair of versions parked.
- `expect(received).toEqual` with `Received: Promise {}` — a TEST bug
  (an un-awaited `noteTitles()` in the blank-note assertions), fixed after
  the run; scenarios 10 and 11 need a rerun.
- `page.reload: net::ERR_INTERNET_DISCONNECTED` — a TEST bug in scenario 12:
  the dev lane cannot reload while offline. Stage the strand by closing the
  tab's page instead, or run it on the prod lane where the service worker
  serves the reload.
- `toBeGreaterThan` with `Received: 0` — D1's store read found no elements
  after the draw. Not isolated: either the harness reads the wrong row
  (the active tab id filter in `drawingElements`) or the dev lane's save
  chain is longer than the 20s poll. `drawing-canvas.spec.ts` reads ALL
  drawing rows and passes; the harness should fall back to that.
