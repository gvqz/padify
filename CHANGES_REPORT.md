# Changes Report — Topbar & Toolbars Redesign (2026-12-19)

This report lists **every single change** made across the Topbar, Rich Text Note (RTN), and Markdown Note work — clearly separated into **what is currently kept** (topbar + toolbars only) and **what was reverted back to the original code** (all writing surfaces, split divider, and mobile footer) — so you can review, revert, or reiterate on any piece independently.

---

## Summary

- **Kept:** Full-bleed topbar alignment (locked to `#tabRail`), History clock icon, removal of duplicate Markdown preview eye, unified flush single-row RTN & Markdown toolbars, crisp segmented `Source | Split | Preview` control, and fixed paired quote icon.
- **Reverted completely to original:** All `#note` writing-surface changes (padding, reading measure, `line-height`, borders, headings, lists, blockquotes, code blocks, links, horizontal rules, tables), all Markdown writing-surface changes (`.markdown-surface`, `.markdown-source`, `.markdown-preview`, checkboxes, tables, typography, draggable split divider & `localStorage` key), and the mobile `.bottom-line` footer bar.

---

## 1. Changes Currently Kept (Topbar + Toolbars Only)

### A. Topbar

1. **`public/css/vercel/03-topbar.css`**
   - **What changed:**
     - Overrode Bootstrap's fixed centered `1170px` `.navbar.navbar-fixed-top > .container` to `width: 100%; max-width: none; margin: 0; padding: 0; display: flex; align-items: center; justify-content: space-between;`.
     - Disabled Bootstrap clearfix pseudo-elements (`::before`/`::after`) on `.container` and `.navbar-header` so they don't act as ghost flex items.
     - Locked `.brand-menu-wrap` on desktop (`>= 821px`) to `236px` (`208px` when `body.tasks-rail-on` between `821px` and `1120px`) with `border-right: 1px solid var(--vz-border)` so **Padify** aligns seamlessly over `#tabRail`.
     - Removed negative margins (`margin: -6px; padding: 6px;`) from `.icon-container a` and replaced them with centered `32×32` icon chips (`28×28` with `16px` SVGs on mobile `< 768px`).
     - Vertically centered desktop `.navbar-nav > li > a` with flex (`margin: 0;`) instead of `margin: 9px 1px 0;`.
     - Tidied mobile (`<= 767.98px`) ordering (`Padify` left, icons middle, hamburger right) and allowed `.container` to wrap cleanly when the collapse drawer opens.
   - **How to revert:** Restore the original `.navbar.navbar-fixed-top` block in `public/css/vercel/03-topbar.css` (remove the added `> .container`, `.navbar-header`, `.brand-menu-wrap`, `.navbar-brand`, `.icon-container`, `.navbar-collapse`, and `@media (min-width: 821px)` rules, and restore `.icon-container a { padding: 6px; margin: -6px; }` and `margin: 9px 1px 0;`).

2. **`src/ui/topbar.html`**
   - **What changed:** Replaced the floppy-disk SVG paths inside `#snapshotsButton .snapshots-icon-clock` with a clock-arrow history icon. (The class name and trash-flash animation are untouched.)
   - **How to revert:** Restore the original 3 floppy-disk `<path>` elements inside `.snapshots-icon-clock`.

3. **`src/app.ts`**
   - **What changed:**
     - Updated `syncPreviewToggleVisibility` to keep `#previewToggleContainer` hidden (`hidden="hidden"`) for Markdown notes so view switching lives only in `#markdownToolbar`'s segmented `Source | Split | Preview` control.
     - Removed the now-unused `isMarkdownNote` import from line 63.
   - **How to revert:** Restore `isMarkdownNote` in the import from `./editor/note-types` and restore `if (isMarkdownNote(tabManager.getActive())) { notepad.previewToggleContainer.removeAttr('hidden'); } else { ... }` inside `syncPreviewToggleVisibility`.

### B. Toolbars (RTN & Markdown)

4. **`public/css/vercel/16-editor-shell.css`** *(toolbar section only)*
   - **What changed:**
     - Restyled `.rich-toolbar` (shared by `#richToolbar` and `#markdownToolbar`) from a rounded bordered floating box (`border: 1px solid var(--vz-border); border-radius: var(--vz-radius-md); background: var(--vz-bg-elevated); padding: 4px; flex-wrap: wrap;`) into a flush single-row hairline strip (`min-height: 42px; padding: 0 18px; border: 0; border-bottom: 1px solid var(--vz-border); border-radius: 0; background: var(--vz-bg); flex-wrap: nowrap;`).
     - Set `flex: 0 0 auto;` on `.rich-toolbar-group` and `.rich-toolbar-sep` (`height: 16px; margin: 0 7px;`).
     - Added `gap: 4px;` and `white-space: nowrap;` on `.rich-btn` with `padding: 0 6px; border-radius: 6px;`.
     - Added `@media (max-width: 1080px)` single-row horizontal scroll (`overflow-x: auto; scrollbar-width: none;`) with `:has(.rich-menu-panel:not([hidden]), .rich-link-popover:not([hidden])) { overflow: visible; }` and `position: fixed` placement for non-floating link popovers on narrow screens.
   - **How to revert:** Restore the original `.rich-toolbar`, `.rich-toolbar-group`, `.rich-toolbar-sep`, and `.rich-btn` rules and remove the `@media (max-width: 1080px)` block.

5. **`public/css/vercel/18-markdown.css`** *(view toggle section only)*
   - **What changed:**
     - Styled `.markdown-toolbar .markdown-view-toggle` as a subtle rounded segmented track (`padding: 2px; gap: 2px; border-radius: 8px; background: var(--vz-bg-chip);`).
     - Added `gap: 5px; height: 26px; padding: 0 9px; border-radius: 6px; color: var(--vz-fg-muted);` on `.markdown-toolbar .markdown-view-btn`.
     - Styled active `.markdown-toolbar .markdown-view-btn[aria-pressed='true']` with elevated surface (`--vz-bg-elevated` light, `--vz-bg-hover` dark) and subtle lift shadow.
     - Changed `.markdown-view-label` `font-weight` from `550` to `500`.
     - On `@media (max-width: 720px)`, pinned `.markdown-view-toggle` sticky on the right (`right: 0; z-index: 2; margin-left: 8px;`) with a subtle fade mask shadow and compact icon-only buttons.
   - **How to revert:** Restore `.markdown-toolbar .markdown-view-toggle { margin-left: auto; }`, `.markdown-view-btn .markdown-view-label { font-size: 12px; font-weight: 550; line-height: 1; }`, and `@media (max-width: 720px) { .markdown-view-btn .markdown-view-label { display: none; } }`.

6. **`src/ui/editor-shell.html`**
   - **What changed:** Added the missing second quotation-mark `<path>` to the Quote icon (`data-md-action="quote"`) inside `#markdownToolbar` so it displays paired double quotes instead of a single hook.
   - **How to revert:** Remove the second `<path>` inside `data-md-action="quote"`.

---

## 2. Changes Applied Earlier and Fully Reverted to Original

Every single writing-surface, split-pane, and footer edit has been restored verbatim to its original pre-turn state:

| File | What Was Temporarily Changed | Current Status |
| --- | --- | --- |
| `public/css/vercel/02-base.css` | Removed `#e6e4e4` / `#3e3e3e` / `#0d1117` borders on `textarea, #note` | **Reverted to original** |
| `public/css/vercel/16-editor-shell.css` | Added `line-height: 1.65` and centered `740px` padding on `#note` | **Reverted to original** |
| `public/css/vercel/16-editor-shell.css` | Changed `#note` `h1–h3`, `p`, `ul`/`ol`/`li` (`white-space: normal`), `blockquote`, `pre`, `a`, `hr`, `table`/`td`/`th` | **Reverted to original** |
| `public/css/vercel/18-markdown.css` | Removed `-15px -24px -80px` negative margin trick & `#note:has(> .markdown-surface) { padding: 0; }` | **Reverted to original** |
| `public/css/vercel/18-markdown.css` | Centered `740px` measure on `.markdown-source` and `.markdown-preview`, changed mobile padding | **Reverted to original** |
| `public/css/vercel/18-markdown.css` | Added `.markdown-split-divider` grid track, handle styling, and `.is-resizing` state | **Reverted to original** |
| `public/css/vercel/18-markdown.css` | Changed `.markdown-preview` `h1–h6`, `p`, `ul`/`ol`/`li`, custom square checkboxes, `blockquote`, `pre`, `code`, `a`, `hr`, `table`/`td`/`th` | **Reverted to original** |
| `src/editor/markdown/surface.ts` | Inserted `.markdown-split-divider` DOM element, pointer drag listeners, double-click reset, and `padify.mdSplitRatio` `localStorage` persistence | **Reverted to original** |
| `public/css/vercel/09-pills.css` | Docked `.bottom-line` as a full-width mobile footer bar with `border-top` | **Reverted to original** |

---

## 3. Docs Updated

- **`VISUAL_REVIEW.md` (§15):** Records the original audit findings, marks all writing-surface/split-divider/footer changes as reverted per owner direction, and documents the kept topbar + toolbar changes.
- **`CHANGES_REPORT.md` (this file):** Complete change inventory and revert guide.

---

## 4. Easy Ideas to Reiterate On (Optional, One at a Time)

If you want to revisit any specific piece later, each one is completely independent:
- Topbar icon grouping or spacing (e.g., whether to keep the `border-right` hairline beside `Padify` or leave it borderless)
- Toolbar height, padding, or background tint (`--vz-bg` vs `--vz-bg-subtle`)
- Any individual writing-surface tweak (e.g., only fixing dark-mode checkbox contrast, only tightening RTN list spacing, or only adding a draggable split divider)
- Mobile `.bottom-line` word-count pill placement

---

## 5. Round Two — the Owner's Decisions Implemented (2026-12-20)

The owner picked per section from the side-by-side (B = kept topbar/toolbars, C = the rolled-back
writing-surface work) and this round implements every choice, with the refinements from their notes.
The full decision-by-decision record lives in `VISUAL_REVIEW.md` §16. Quick map:

| Owner note | What shipped |
| --- | --- |
| 1. B, but fix the mobile gap; hamburger → one icon | Hamburger retired; History joins the icon row; Insert symbol + Full screen move to the brand menu (mobile-only rows); brand zone gains the hairline seam; 768px breakpoint bug fixed; `ui/behavior/collapse.ts` deleted |
| 2. B; the unicode icon must match the set | `&Omega;` text glyph replaced by a stroked omega SVG (lucide's omega, 18px / 1.8) in the row chip and the menu row |
| 3–5. B | Eye fully removed (`topbar.html`, `selector.ts`, `app.ts`); toolbars stay as shipped |
| 6. C, but centered + line-height as real settings | `body.easy-read` class owns the measure (Easy Read default now ON); line-height default 26px → 30px via the existing select; no CSS re-declaration of line-height anywhere; vocabulary polish unconditional |
| 7. C, same setting discipline | Preview/source measure rides Easy Read; typography mirrors the rich editor |
| 8. C, divider needed | Draggable split divider (10px track, `--md-split-ratio`, 20–80% clamp, dblclick reset, `padify.mdSplitRatio` persistence) |
| 9. B | — |
| 10. C | Mobile 16px measured variant under Easy Read |
| 11. B, save indicator left on very small screens | Floating pills kept; ≤400px the save pill lands bottom-left |
| 12. C + make the checkmark visible | Dark-mode task checkbox fixed: primary-fill chip with `--vz-primary-fg` check ink (white-on-black light, black-on-white dark) |

**Tests updated to pin the new reality:** the mobile-topbar test (offline.spec), the snapshots
mobile path (no drawer), the split geometry (10px track), the segmented-control view tests, the
`li.unicode-icon` selector, and the stale `transcribe-prefs` hint copy ("balanced speed and
accuracy").

---

## 6. Round Three — the Owner's Concept A + Two Fixes (2026-12-20)

| Item | What shipped |
| --- | --- |
| Concept A (desktop) | Count pill + calendar door into the topbar's brand corner (`topbar.html` `topbar-note-tools`, `03-topbar.css`); NOTES row retired ≥768px, search first (`16-editor-shell.css`); both seats driven through shared ids + `data-rail-calendar` attributes (`rail.ts`, `strip-view.ts`) |
| Mobile layout (owner-delegated) | The drawer keeps its labeled head (eyebrow + count + door); the corner pair hides <768px — the phone bar has no room, and a drawer deserves a header |
| Layer race | The hub's layer region now whitelists every door (`hub.ts` `triggerElements` reads `[data-rail-calendar]`) — the topbar door's own opening click was being swept closed by `layers.ts` |
| Floating-Window icon | Closed frame + mini pane inside the corner (the old pip-2 glyph's open corner + overhanging pane merged into a blob at 18px) |
| Update popup | Dedicated update card (`ui/update-card.ts` + `.css`): mark tile + ready-ring, eyebrow, reassuring copy, hairline footnote; same Promise contract; install-pwa switched; 6 unit tests pin the card |
