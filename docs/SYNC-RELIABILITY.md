# Sync reliability — cross-device editing without the noise

> **Status (2026-12-31): the plan and its landing record.** The owner's
> brief: *"the whole app is NOT ready for cross device editing and there is
> CONSTANT problems — everything from untitled notes messing up during sync
> to the drawingpad and notes being conflicted … there should almost never
> be what the user does not want to see."* This document is the diagnosis,
> the design and the record of what shipped. Each phase names its commit.

## 1. The principle

A notepad with two devices is not a code-review tool. Every surface that
asks the user to arbitrate ("which version?") is a failure of the merge
layer to decide something the system could have decided itself. The bar:

> **Two devices editing one account should converge without a dialog, a
> badge or a toast that the user did not cause.** The only things a user
> should ever be asked about are the few that are genuinely theirs —
> whether to overwrite words they typed with words someone else typed at
> the same spot, and whether to delete a note that moved underneath them.

The sync engine already believes this for prose (`src/merge/` — a real
diff3, auto-merge on complementary edits, parking only true overlap). The
two systems this document is about did not: the **seed-twin drop** (which
ate blank notes) and the **drawing note** (which could not merge at all).

## 2. Diagnosis — what the user was seeing, and why

### D1. "Untitled notes messing up during sync" — the seed-twin drop under v2 pulls

`mergeRemote` (cloud/sync.ts) drops "boilerplate" notes: a blank, unnamed,
default-type, clean note the pull did not deliver is treated as a fresh
install's boot seed and spliced out of the model (`dropSeedTwins`).

That rule was written for v1 pulls, which deliver the **whole** account
every cycle — "not delivered" really meant "not on the server". Sync v2
delivers only the rows that changed past the window's cursor. Under v2,
"a clean blank note this pull did not deliver" is simply **a blank note
nobody touched since the last pull** — the user's own `+` note, pushed
and confirmed in an earlier cycle. The merge deleted it locally anyway:

* the strip lost the note (`changed: true` → `applyExternalMerge` → the
  active tab could even move);
* the server still held it (nothing pushed a delete), so the next full
  pull — a new window, a reloaded tab, a cursor reset — delivered it
  again as a "fresh remote" note.

The result is exactly the report: blank "Untitled" notes that blink in
and out across devices and windows, and reappear after being "gone".

**Fix (Phase 1).** A v2 pull carries the account's full live order
(`order`, by id — unchanged rows included). The drop now asks the pull
what the account HOLDS, not what it changed: a seed whose id appears in
`order` (or in the delivered rows) is the account's own note and stays.
Only a seed in neither set is boilerplate — the original v1 meaning,
restored. When `order` is absent (v1), the row set stands in, as before.

### D2. The drawing pad could not merge — every cross-device touch parked a conflict

The drawing note was wired into sync as an opaque JSON string
(`DRAWINGPAD_PLAN.md`: "the merge compares strings"). Consequences:

1. **No merge.** `mergeNoteVersions` refuses every non-prose kind
   (`unmergeable`), so two devices that touched the same drawing — even
   at opposite corners — always parked a conflict. For a canvas, where
   one stroke rewrites the whole scene envelope, that is nearly every
   concurrent session.
2. **An unreadable review.** The conflict sheet word-diffs the two JSON
   strings (`renderTrackedDiff` with the text tokenizer). The user was
   shown a wall of `{"type":"rectangle","id":…}` and asked to choose.
3. **A hostile live apply.** When a merged or remote-won drawing is the
   open note, `applyExternalMerge` repainted it through the note-switch
   path: `display()` → `feedLiveScene()` → the vendor's `updateScene`
   plus **`clearHistory()` and a re-center on content**. A stroke in
   flight could be interrupted, the undo stack was wiped, and the
   viewport jumped — mid-draw, with no user action.
4. **Volatile bytes treated as content.** Excalidraw elements carry
   `version`, `versionNonce` and `updated`, which move on every pointer
   twitch; the announce guard compared raw bytes, so a vendor
   normalization on open (WebKit fires `onChange` at mount; legacy
   scenes get their fractional indices repaired in place) could file a
   save nobody made — and a save is a push, and a push is a divergence
   for the other device.
5. **Preferences ride as content.** The whitelisted `appState` (zen
   mode, grid, snap, the current pen) is note content by decision
   (R2). With no per-key merge, toggling a preference on one device
   "edited" the drawing against the other.

**Why the vendor is not the problem — and where it had to be met
halfway.** Excalidraw is built for concurrent scenes: elements have
stable ids, a monotonic `version` and a tombstone (`isDeleted`), its own
`bumpElementVersions` reconciles duplicate ids by version, and
`updateScene(…, { captureUpdate: CaptureUpdateAction.NEVER })` is the
documented remote-update path that leaves the undo stack alone. The
integration used none of that: it loaded the scene once, declared the
canvas the owner, and re-fed the whole scene on every model change with
a history wipe. The vendor needed no heavy alteration; the **seam
between the model and the canvas** did.

### D3. The architectural gap behind both

There was no seam where a note KIND could answer "how do two versions of
me merge?" or "how should a remote change land on my live surface?".
The merge module hard-coded prose; the manager hard-coded "repaint from
the model". Every new kind would have repeated the drawing's fate.

## 3. The design

### S1. A merge-strategy seam (kind-owned three-way merges)

`src/merge/strategy.ts` is a tiny registry: a kind registers a
`MergeStrategy` under its note type, and `mergeNoteVersions` consults
it **before** the prose guard. A strategy answers the same
`NoteMergeResult` the prose path does, so the sync layer's handling
(clean → push; conflict → park) is unchanged. The drawing registers
statically from `editor/drawing/merge.ts` (the same discipline as its
projection and surface registrations); `src/merge` stays free of kind
imports, so the architecture border holds.

### S2. The element-wise scene merge (what Excalidraw collab does, in ours)

`mergeDrawingScenes(base, mine, theirs)`:

* **Elements: union by id.** An element present on one side only is
  kept. An element present on both sides resolves by the vendor's own
  rule — the higher `version` wins; equal versions with different
  `versionNonce`s are divergent edits of one element and resolve
  deterministically by `versionNonce`, then by bytes (every device
  computes the same winner, so no review is needed). A side that did
  not change an element from the base yields to the side that did.
* **Deletions are tombstones.** `isDeleted: true` is a version like any
  other — a delete on one side and an edit on the other resolve by
  version, exactly as the vendor's collab does.
* **Order.** The result is sorted by the elements' fractional `index`;
  the vendor repairs any duplicate index itself on the next scene
  replacement (`syncInvalidIndices`).
* **appState: per-key three-way.** Base → mine/theirs per whitelisted
  key: a key only one side changed takes that side; both changed → the
  higher-`version` side's whole appState wins (deterministic, and
  preferences are not worth a review).
* **Always clean, never parked** — unless a side does not parse as a
  scene (a newer build's format, junk), in which case the strategy
  answers `unmergeable` and the existing park path stands: the envelope
  rule ("never rewrite what this build cannot interpret") outranks
  merging.

The merge is pure, deterministic and idempotent: merging the same three
inputs on every device yields byte-identical scenes, which is what makes
a park unnecessary.

### S3. The remote-apply path (the model changes under a live canvas)

`NoteSurface` grows an optional `applyRemote(host, note)`: "the note's
bytes changed elsewhere while you paint the host — show them without
taking the stage". The default (absent) is the old repaint. The drawing
surface implements it:

* the incoming scene is **reconciled with the live scene** by the same
  element-wise union (a stroke in flight is never replaced away);
* it lands through the vendor's own remote path —
  `updateScene(…, { captureUpdate: NEVER })` — so the undo stack
  survives and the viewport does not move;
* if a pointer gesture is in progress, the apply waits for pointer-up
  (the vendor's own collab discipline for mid-gesture updates);
* the announce guard's baseline moves with the applied scene, so the
  vendor's `onChange` for the apply is never mistaken for a user edit.

`applyExternalMerge` prefers `applyRemote` for the open note whenever
the change is a content change (auto-merged or remote-won); an identity
change (the open note deleted elsewhere) still repaints.

### S4. The announce guard reads content, not bytes

`capture()` and the announce debounce compare the live scene's
**content identity** — the visible elements and the whitelisted
appState with `version`, `versionNonce` and `updated` normalized away —
against the fed scene. Vendor normalization on open is adopted silently;
a user edit (geometry, text, style, z-order, deletion) still announces.
Unchanged scenes still answer the fed bytes themselves, so "open never
writes" stays byte-exact.

### S5. An honest review sheet for kinds without a text diff

When a non-prose kind does park (the unparseable-side case above), the
sheet no longer word-diffs JSON. It shows the kind's plain-text
projection for each side (for a drawing, its text elements or a shape
count) under the existing three resolutions. The resolutions already
operate on whole note bytes, so they need no change.

## 4. What this deliberately does NOT do

* **Tasks (the other `json` kind) still park.** Row-wise merge for task
  lists is the same pattern as S2 and the seam now exists for it
  (`registerMergeStrategy('tasks', …)`); it is a follow-up, not a
  side-effect of this work.
* **View preferences are the device's, not the note's (reversed
  2026-12-31).** R2 made zen mode and snap-to-objects note content; the
  glitch hunt showed what that means to a person — toggling zen mode on
  the phone hides the laptop's navbar — so both are device-local settings
  now (`userChosenDrawingZenMode`, `userChosenDrawingSnapToObjects`), and
  a remote scene can never flip them. Grid and background colour stay
  note content (they change what the drawing looks like), and S2 merges
  those per key.
* **True overlaps still park** — for prose, words typed over the same
  words; for drawings, nothing (the element rule is total). That is the
  honest residue of "almost never".
* **The vendor is not forked further.** Every vendor behaviour this
  design relies on (`CaptureUpdateAction.NEVER`, `version`-based
  reconciliation, in-place index repair) already ships in the tree.

## 5. Landing record

All six phases landed 2026-12-31; every gate (root + server typecheck,
lint, format, the full unit suite, build) was green at each commit.

| Phase | Commit | What landed |
| --- | --- | --- |
| 1 — the seed-twin drop reads the live order under v2 (D1) | `8c949e8` | `mergeRemote` asks the pull's `order` what the account holds; only a seed in neither rows nor order is boilerplate. Six pinned cases. |
| 2 — the merge-strategy seam (S1) | `0ae19a5` | `src/merge/strategy.ts` (the registry, the result types' new home), `mergeNoteVersions` consults it before the prose guard and merges the name around it; `architecture.test.ts` pins that `src/merge` imports no kind model. |
| 3 — the element-wise scene merge (S2) | `22b80aa` | `src/editor/drawing/merge.ts`: union by id, version/nonce/bytes arbitration, delete-vs-edit, per-key appState, deterministic order and stamp; registered from the drawing's own module. 26 pinned cases. |
| 4 + 5 — the remote-apply path (S3) and the content-identity guard (S4) | `75d7c77` | `NoteSurface.applyRemote?`; the drawing reconciles the incoming scene with the live one, lands it through `CaptureUpdateAction.NEVER`, defers mid-gesture; the manager prefers the quiet path for same-note changes; the announce guard reads `drawingSceneIdentity`. Pinned in `surface.test.ts` and `tabs.characterization.test.ts`. |
| 6 — the kind-aware review sheet (S5) | `3f92394` | `renderTrackedDiff` renders a non-text kind's plain-text projection, never raw JSON; the away-peek inherits it. |

### The second landing (2026-12-31, the two-device sweep)

Four parallel tracks — a real-browser two-person harness, a sync-engine
audit, a drawing-pad glitch hunt and an in-process two-device simulator
(`src/testing/sync-sim/`, the real engine twice against the real server
handlers; every invariant holds on 40 seeded runs) — found and fixed:

| Concern | Fix |
| --- | --- |
| Notes with no merge base parked on any concurrent edit | a clean stamped row earns its base at hydration and on identical re-delivery |
| A typed title lost to another device's content edit | the merge runs on any difference |
| A remote win on the open note reverted by the next keystroke | the focused editor repaints when its bytes move under it |
| Same-point insertions parked ("both appended a line") | they merge as a union, ordered by content so every device agrees |
| Two renames parked or vanished | each device ships its title; the push order settles it |
| A tab reorder could land stale bytes over newer words | the position-drift push never carries bytes the pull did not confirm |
| A server sequence gap could leave a note pending forever | the reservation rides the write batch |
| An oversized note re-published every later note every cycle | unshippable rows leave the drift test |
| A device with a slow clock kept stale trashed words | graves refresh by server sequence |
| A word converged on both devices vanished after a reload | pinned by the simulator (S1) — fixed with the base pinning |
| A note closed elsewhere sent the stage to the first tab | the merge swap follows the neighbour policy |
| Drawings: a pending remote scene leaked into the next note | it dies with the note it belonged to |
| Drawings: colliding fractional indices caused phantom saves | the merge re-keys them with the vendor's generator |
| Drawings: a deleted container orphaned its bound text | the merge repairs bindings the way the vendor's loader does |
| Drawings: zen/snap synced as content | device-local settings (§4) |

Records: `qa/findings-2026-12-31-two-people.md` (the browser scenarios
with evidence), `qa/findings-2026-12-31-sync-sim.md` (the simulator),
`docs/DRAWINGPAD_PLAN.md` (the drawing hunt).

**Left for a follow-up:** a row-wise merge for task lists through the
strategy seam; the echo fingerprint surviving a reload and the client
half of the clock-ahead delete rule (`received_at` is on the wire); a
selection-preserving `applyRemote` for prose; the `currentItem*` pen
defaults as the next device-local candidates; the vendor's sticky-note
and elbow-arrow repairs mirrored in the drawing merge.

## 6. Test map

| Concern | File |
| --- | --- |
| A clean blank note the account holds survives an incremental pull; a true boot seed is still dropped | `src/cloud/sync-merge.test.ts` |
| The strategy seam: registered kinds route, prose guard intact for the rest | `src/merge/notes.test.ts`, `src/merge/strategy.test.ts` |
| Element union, version arbitration, tombstones, appState, determinism, idempotence, unparseable sides | `src/editor/drawing/merge.test.ts` |
| `applyRemote` reconciles with the live scene, waits for pointer-up, moves the baseline | `src/editor/drawing/surface.test.ts` |
| The manager prefers `applyRemote` for the open note's content changes | `src/tabs.test.ts` |
| The announce guard ignores vendor normalization, still announces real edits | `src/editor/drawing/surface.test.ts` |
| The review sheet renders a kind's projection, never raw JSON | `src/conflicts.test.ts` |
