# Two-person harness — QA findings (2026-12-31)

Branch `test/two-people-harness` (base `53807e9`, with `fix/sync-engine-audit`
merged at `5396804`). Owner's bar: *"there should almost never be what the
user does not want to see"* — no conflicts, badges, dialogs or blank
"Untitled" notes appearing/disappearing that the sync layer could have decided
itself.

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
  await A.cutApi();     await A.restoreApi(); // the API alone cut — the page still loads
  await A.raceSync();                // a cycle inside the capture window (editor blurred)
  await A.tickSync();                // the 30s tick's shape: caret LEFT in the editor
  await A.closeNote('Shared');       // the x (trash when it has words)
  await A.restoreFromTrash('Shared');
  A.noteTitles() / A.noteContent('Shared') / A.storedWords('Shared') / A.serverNotes()
  A.conflictBadges() / A.conflictReport() / A.uiLog()
  await waitForConvergence([A, B]);            // same titles, same order, after a settling round
  await quiesce([A, B]);                       // every device has pulled everything
  await waitForDrawingConvergence([A, B], { note: 'Sketch' });
  await expectClean(A, [B]);                   // no conflicts, no ghost tabs, no page errors
} finally { await close(); }
```

What makes it more than a helper bag:

- **The UI recorder.** Every actor keeps a timeline of the strip (tab ids,
  titles, badges, the active tab) plus every toast and dialog the page
  showed (`window.__padifyQa`), so a blank tab that blinks in and out or a
  badge that parks and clears is caught after the fact. The review sheet and
  the away-peek are lazy dialogs; the recorder attaches to each when it mounts.
- **Evidence on failure.** A conflict badge opens the sheet and records its
  subtitle, meta, struck words and kept words. A missing word is read three
  ways — the editor, the device's store, the server's row — so
  lost-everywhere, lost-on-one-device and a stale display are distinct. A
  drawing that never lands dumps the store. A sync phase that never lands
  reports the device's last toasts and the cloud modal's text.
- **Determinism.** Nothing sleeps by guesswork: waits poll the cloud chip's
  title (the live sync phase) or the body's persist stamp; syncs are forced
  (Sync now) or dispatched as the production `online` listener.

## 2. Verdict table (chromium, `--retries=0`, run 7 + a one-test rerun)

**19 of 21 scenarios pass.** The two red ones are behaviors the engine branch
is still changing (marked in the spec; left red by the coordinator's rule).

| # | Scenario | Verdict | Evidence |
| --- | --- | --- | --- |
| 1 | both online, same note, different spots, interleaved typing | PASS | — |
| 2 | a cycle landing mid-typing (the 30s tick shape) | PASS | — |
| 3 | an idle editor with the caret in it while B edits | PASS | fixed by the engine's `ca36c75` (the focused editor repaints) |
| 4 | both offline edit the same note; A reconnects first / B first | PASS / PASS | — |
| 5 | both offline append at the END (two insertions, one anchor) | **RED — engine change in flight** | server row: `the shared list A appended` (seq 7); the server lacks `B appended`; B parks a conflict. Becomes a union when that lands. |
| 6 | A deletes a note while B edits it offline | PASS | the edit (newer) keeps the note on both; no badge |
| 7 | B restores a note from the trash while A is offline | PASS | — |
| 8 | A renames while B edits the words (both online) | PASS | fixed by the engine's `c385559` |
| 9 | both devices rename the same note | **RED — engine change in flight** | B: badge + toast `"Beta" was changed on two devices — both versions are kept for review.` Sheet: subtitle `It changed on another device while this one had unsynced edits.`, meta `Their edit landed 12/31/2026, 9:16:54 AM.`, struck words: none, body `shared base words The two versions carry the same words — only the formatting differs. The name differs too: “Beta” here, “Alpha” there.` A name-only conflict. Converges by sequence when that lands. |
| 10 | blank notes created on A reach B and STAY (cycles, a third device, reloads) | PASS | four "Untitled" tabs on A, B and a brand-new C, through reloads; no ghost |
| 11 | blank notes born offline on both devices | PASS | five "Untitled" tabs after the reconnect |
| 12 | A reloads before its blank note ever uploaded (a strand) | PASS | staged by cutting the API, so the page still reloads |
| 13 | rapid note switching on A while B edits | PASS | observation O1 below |
| 14 | A closes the note B has open | PASS (invariant) | observation O2 below |
| 15 | tab order after both devices add notes (online + offline, stable) | PASS | — |
| 16 | a brand-new device signs in while the first is mid-edit | PASS | — |
| 17 | a signed-out device with local notes signs in and merges | PASS | — |
| D1 | both draw one scene; the canvases converge, no badge | PASS | the element union lands on both stores; no badge, no toast |
| D2 | both draw at the same time (interleaved strokes) | PASS | — |
| D3 | one device draws offline, then reconnects | PASS | — |

### Observations (not failures; the owner's call)

- **O1 — the away-peek opens in the middle of switching tabs.** When A came
  back to a note B had edited while A was elsewhere, `dialog "Changed while
  you were away"` opened over the strip. It is the designed once-per-change
  peek (`e2e/sync-conflicts.spec.ts`, "while you're away"), and it blocked the
  next tab click until dismissed. Whether a dialog belongs in a
  rapid-switching flow is a design question: the merge had already decided
  everything the sheet shows.
- **O2 — when another device closes the open note, the stage moves to the
  FIRST tab, not the neighbour.** `src/notes/model.ts` `replaceAll()` sets
  the active tab to `tabs[0]` when the active note did not survive a merge;
  the local close (`remove()`) picks the neighbour. In scenario 14 B's next
  words landed in the blank seed note — the strip then read
  `["typed after the close", "Other"]`. Fix direction: use the neighbour
  policy in `replaceAll` too.
- **O3 (unverified) — the note page looked stale after closing the hub with
  the sidebar button.** Completing a task from the hub and then leaving via
  `.tkh-side-close` left the note page showing the task uncompleted, while
  the original flow (opening the note through its origin chip) showed it
  completed. Not isolated: the page may simply not repaint while hidden.

### Harness bugs found by the triage (all fixed in `9f91a96`)

- The review sheet and the peek are lazy dialogs; a locator read of
  `#conflictModal` waited forever on a device that never parked — every
  passing scenario timed out at its final bar in runs 3 and 4 — and the
  recorder never saw a sheet open.
- The session token lives only in the kv store (no localStorage mirror); the
  server read returned nothing until it was read from IndexedDB.
- A title match is not content convergence: the first red in scenarios 1 and
  4 was a device that had not yet pulled the other's merge (the server held
  every word). `waitForConvergence` now settles a round and `quiesce` runs
  before words are read.
- `settle()` waited for a sync phase on a signed-out device (scenario 17
  never reached its sign-in).
- A drawing read right after a stroke raced the save (the "0 elements"); a
  note closed by another device read as a ghost tab.
- An offline `page.reload` cannot load on the dev server; the API alone is
  cut instead.

## 3. The two red CI tests (`e2e/tasks.spec.ts`)

| Test | Verdict | Cause | Fix |
| --- | --- | --- | --- |
| `:858 the day view opens on the picked day…` | **stale test** | b10fe7f (VISUAL_REVIEW §32.4) deliberately gave Day view a right inspector: the mini month moved from Month into Day and the sidebar carries a `.tkcal-day-pane` (Up Next). The test asserted the pane's absence. | The test asserts the redesign: the side holds the mini month and one pane, and `[data-cal-inspector]` collapses and restores it. |
| `:420 completing from the page writes through to the note` | **APP regression (CSS), fixed in `c8a3bf5`** | b10fe7f (§32.3) moved `.tk-origin` inline at the title line's right end, and floated `.tk-rowtools` over that same end. On a row whose origin chip is its last chip (no date, no flag) the click landed on the Date tool. | While the row is hovered or focused — the only time the tools can take a pointer — the tools join the row in flow (`position: static`), so the chips make room for the tools' real width. Nothing is reserved at rest (the tools stay out of flow and transparent), no width is guessed, and touch already used the in-flow rule. |

Verified on an undated done row and a dated Today row, light and dark, with
screenshots viewed: at rest the chips sit flush right with no tools; hovered,
the tools sit to the right of the origin chip. The `test.fail` pin is gone;
the original `:420` flow (the chip's click on the undated done row) is
restored and a new test pins the geometry on both rows
(`e2e/tasks.spec.ts`: 37/37 green on chromium).

## 4. Run record

- Run 1 (base engine, serial mode): 3 passed; the serial setting skipped 17.
- Run 2 (base engine): 21 failed — a map, not verdicts (see the harness bugs).
- Runs 3–4 (merged engine): timeouts from the lazy-dialog locator wait.
- Run 5 (merged engine, harness fixed): 13 passed, 8 failed — the first
  evidence (the server held every word in 1 and 4; the sheet's words in 9).
- Run 6: 17 passed, 4 failed. Run 7: 18 passed, 3 failed; the last
  (a stray reference in the spec) fixed and rerun green.
