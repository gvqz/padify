# UI unification — the doctrine

**Status: DECIDED (2026-12-08, owner-approved in chat).** This file records the owner's
decision on how Padify unifies UI across note types as features are added, so the next
feature doesn't re-litigate it. Companion reading: `VISUAL_REVIEW.md` §11 (the search
consolidation this grew out of), `SANDBOX_QUIRKS.md` §7 (process rules).

---

## The one-line law

**Padify owns every face. Engines live where the substrate is. The registries are the wiring.**

- A **face** is everything the user sees and interacts with: chrome, fields, toggles,
  counts, toasts, animations. Every face speaks the Padify token vocabulary
  (`public/css/vercel/01-tokens.css`). A second design vocabulary never gets born.
- An **engine** is the per-substrate mechanics a face drives: DOM Range walking for
  contenteditable, textarea offsets for markdown, scene-element matching for the drawing
  canvas, row matching for task lists. Engines per substrate are **not duplication** —
  you cannot Range-highlight a canvas. What is banned is duplicating *purpose*: two
  visually-identical-but-separately-written faces, two option stores, two keyboard maps.
- The **registries** are how the two meet: note-projections for reads, the surface
  registry (and its optional capabilities, the `insertText` precedent) for interactions.

## The vendor boundary, precisely

Excalidraw rides in-tree (`vendor/`, pristine baseline at `c91fbd6`), built by this repo's
own vite config — it is forked source the owner controls, not an opaque dependency. The
constraint is a chosen rule, not a cage:

1. **Vendor code never imports app code** (`src/`). The direction is one-way: the app
   mounts vendor components and may style vendor DOM; vendor reaches back only through
   data seams (the `padify.find.options` localStorage key is the canonical example).
2. **Looks are CSS-first.** Restyling vendor chrome happens in scoped app CSS
   (see `16-editor-shell.css`'s `.sidebar.default-sidebar:has(...)` block), never by
   restructuring vendor components. Zero upstream-merge debt.
3. **Vendor TSX patches are precedented and allowed** for: exports, config keys,
   deletions, bug fixes — and small additive markup changes when a feature needs them
   (the SearchMenu match-case/whole-word options). They ride the same "port upstream
   fixes" discipline as everything else; keep them small and keep them listed in the
   commit message.
4. **Every vendor-patched surface keeps its engine.** The canvas search engine stays
   vendor-owned — it was built for the canvas and it is good. The app never rebuilds
   substrate mechanics the vendor already owns.

## The search map (the worked example)

| Surface | Chord | Face | Engine |
|---|---|---|---|
| Workspace palette | Ctrl/Cmd+P (Shift+F alias) | the one modal (`search.ts`) | `notePlainText` over every type |
| In-note find | Ctrl/Cmd+F | ONE Padify card (`find/find-bar.ts`) | DOM walk (html) · textarea offsets (markdown) · canvas matching (vendor SearchMenu, Padify-skinned) |
| Task-list Ctrl+F | Ctrl/Cmd+F | the reminders rail filter (until the owner calls find-vs-filter) | row filter |

Rules this map already obeys, which future features must copy:

- One shared options store (`find/find-options.ts`) — both engines and the vendor read
  the same key; toggling Match case in one room is the same toggle everywhere.
- One face design: the app find bar and the canvas SearchMenu present as the same
  Padify card — same field, same icon toggles (`Aa` / `ab`), same count, same nav.
- The chord dispatcher (`app-shortcuts.ts`) is the ONE place per-type routing lives.

## The pattern for the next feature (the generalization)

1. Pick (or build) the face ONCE, in Padify tokens. One component, one CSS block.
2. Register per-surface engines through the existing seam — surface capability
   (`registerNoteSurfaceForType` + an optional interface member, following
   `insertText`/`focusTarget`) or projection (for reads).
3. Vendor patches: exports/keys/deletions/bugs only. Looks ride CSS.
4. New note types become searchable/exportable/shareable the day they register their
   projection — no consumer code changes.

## Decisions still owed

- **Task-list Ctrl+F: find or filter?** Today it opens the rail filter (a row filter,
  not a find). When the `find` capability lands on `NoteSurface`, the task surface can
  claim the app find bar with a rows engine — decide then, by feel.
