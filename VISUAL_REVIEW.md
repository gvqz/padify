# Padify — Visual & UX review (music player) + audit addenda

**Status: the written analyses below were each implemented after owner approval — see the
per-section status lines.** The header's original "PROPOSAL / nothing implemented" wording was
stale from 2026-12-06; every §8+ section carries its own outcome line.

- Written: 2026-12-06, against `main` @ `124954b` (post PR #183 `unslopify-music-ui`).
- Inputs: a Gemini 4 (hydrogen, high) screenshot critique supplied by the owner, plus a full
  code audit (`markup.ts`, `rows.ts`, `index.ts`, `helpers.ts`, `music/client.ts`,
  `server/music.ts`, `21-music-player.css`, `01-tokens.css`, `05-dialogs.css`, CI workflows).
- Companion docs: `SANDBOX_QUIRKS.md` (how to work in this repo). The earlier
  vision-model QA brief is retired with the other stale briefs; this file is the visual backlog — extend it, don't re-analyze.

---

## 1. TL;DR verdict on the Gemini review

The screenshot it critiqued **does not match today's `main`**. PR #183 (and the commits it
bundled) already changed or fixed several things it flags as defects. Verified against code,
its findings split three ways:

- **~40% stale or wrong** — the black featured-card border, the cassette icon, the hover
  column jitter, the active-pill collision: none exist in the current code (evidence in §2).
  The screenshot was from an older build (or partly re-imagined).
- **~40% real and current** — the `0:00` durations (root cause found server-side), the
  never-disabled transport controls, the contradictory empty-state copy, pin-over-artwork
  contrast, Home's structural redundancy. These are §3 and are the actual backlog.
- **~20% taste calls** — backdrop blur, icon semantics, palette nitpicks. Listed in §3 P2.

Its four "high-impact remediation" priorities are directionally right but two of the four
target problems that no longer exist. The correct shortlist is M1–M4 below.

## 2. Claim-by-claim verification

| # | Gemini claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Playlists icon is a skeuomorphic cassette | **Not true of current code** | `markup.ts:42-45` — the playlist glyph is note-heads + lines, same 1.7-stroke family as every other icon (`icon()` helper, `markup.ts:21-22`) |
| 2 | Queue icon reads as filters/sliders | Half-true (minor) | `markup.ts:53` — two lines + a ring + a short line; legible but ambiguous at 17px (M6) |
| 3 | Black selection bar collides with the active pill at x=0 | **Not true of current code** | `21-music-player.css:194-198` — `.is-active` is a white pill with an **inset** 2px bar that follows the pill's border-radius |
| 4 | Featured card has a stark 1px `#1F1F1F` outline | **Not true of current code** | `21-music-player.css:498` — `border: 1px solid var(--mp-border)` (`#eaeaea` hairline). A black-stroke build predates PR #183 |
| 5 | Hover reveals actions and shifts the duration ~90px | **Not reproducible in current code** | `rows.ts:37-51` + `css:807-844` — the three action buttons always occupy `30px + 4px` each; hover toggles **opacity only**, never layout. See also M10 for the one real width-shift (the playing row) |
| 6 | Track 5 renders `0:00` | **TRUE — root cause found** | `server/music.ts:361` hardcodes `duration_ms: 0` — Apple's RSS chart feeds carry no durations. Client `formatMs` faithfully prints it (`helpers.ts:24-40`) |
| 7 | Scrollbar thumb ~85%; dock overlaps the scroll viewport | Not reproducible | `css:64-70` (`mp-content` = flex column, `height: min(640px, 100vh-48px)`), `:244-251` (`mp-scroll` with `min-height: 0`), `:947-956` (dock is a **sibling** of the body, not an overlay) |
| 8 | Backdrop is a flat scrim, no blur | TRUE — and deliberate | `05-dialogs.css:917-918` sets `backdrop-filter: none` explicitly; scrim is `#000` at 0.55 (`:1062-1066`) |
| 9 | Transport controls at full contrast with nothing queued | **TRUE** | `markup.ts:270-274` — no `disabled` attribute; no `:disabled` CSS anywhere; `index.ts` never sets `.disabled` |
| 10 | "Search a song to play" contradicts the playable list above | **TRUE** | `markup.ts:263-264`, `index.ts:620-621` |
| 11 | Pin button is low-contrast over artwork and hides the subject | TRUE (minor) | `rows.ts:72`; `css:559-589` — a 26px white circle absolutely positioned over the artwork corner |
| 12 | Home renders the same playlist three times (header/card/list) | Partially true | `markup.ts:126-138` — header says **"Home"**; below it a horizontal rail of **all** chart cards, then the expanded tracklist of the selected chart. The list itself has **no identifying header** — the structure is defensible; the labeling is not (M4) |
| 13 | zinc hexes (`#FAFAFA`, `#F4F4F5`, `#71717A`…) | Close, wrong family | `01-tokens.css` — the real values: `#fafafa` subtle, `#f1f1f1` chip, `#eaeaea` border, `#171717` ink, `#666666` muted. The monochrome system is deliberate ("no mixed hues", `01-tokens.css:126-142`) |

Runtime note: claims 3–5, 7, 12 should get one headless-browser screenshot pass on the current
build before any "fix" work starts, to close the stale-build gap for good.

## 3. The real backlog (confirmed issues → recommended fixes)

### P0 — data honesty

- **M1 · `0:00` durations.** Two-layer fix:
  1. *Server*: the popular pipeline already runs one batch iTunes lookup per storefront
     (`index.ts:1207`'s comment; search path already maps `trackTimeMillis`,
     `server/music.ts:258`) — populate `duration_ms` from that lookup when present.
  2. *Client*: `formatMs`/`formatTime` mask missing or zero as `--:--`; dim such rows until a
     duration resolves.
  Acceptance: no chart row can ever display `0:00`.

### P1 — states & structure

- **M2 · Disabled transport when nothing is queued.** `aria-disabled` + reduced contrast on
  prev / play / next / seek (volume stays live); re-enabled the moment anything is queued.
  Keeps the keyboard focus policy honest.
- **M3 · Empty-state copy.** Replace "Search a song to play" with something that doesn't send
  the user away from five playable rows — e.g. "Pick any song above" plus a quiet
  **Play the charts** chip that queues the top chart.
- **M4 · Home detail header.** Between the cards rail and the expanded tracklist, add a small
  header for the selected chart: *name · song count · Play all · Pin*. This collapses the
  triple-labeling criticism and gives "Play all" a real home.
- **M5 · Pin affordance contrast.** Give the floating pin a subtle scrim/shadow (or invert to a
  filled chip on hover) so it reads over light artwork and stops covering faces at the corner.

### P2 — polish & taste calls

- **M6 · Queue icon.** Swap to a stacked-list + small play-triangle (or filled dot) glyph so it
  reads as "queue" rather than "filters" at 17px.
- **M7 · Icon stroke family.** The modal close buttons use `stroke-width: 2.2`
  (`markup.ts:106,145`) while every icon lives at 1.7 — normalize.
- **M8 · Backdrop blur — recommend keeping the flat scrim.** It is system-consistent and cheap;
  `backdrop-filter` over the workspace costs real GPU time on low-end devices, and the app
  already has a performance complaint on file (§5). If blur is ever wanted: `@supports`
  gated `blur(4px)` on capable hardware only.
- **M9 · Empty-state icon dedup.** `ICONS.waves` doubles as the Ambience title icon and the
  Home empty-state icon — harmless, but a dedicated glyph would stop the visual echo.
- **M10 · Playing-row column swap.** The playing row replaces its duration with the equalizer
  (`css:876-887`), so that row's right edge no longer aligns with its neighbors. Reserve one
  fixed-width slot for duration/equalizer so the column never moves.

## 4. Accessibility (missed by the screenshot review)

- Already good: nav is a real `tablist`/`tab` with `aria-selected`; every row action carries an
  `aria-label`; hover-revealed actions also appear on `:focus-within` (keyboard parity).
- Gaps: M2's disabled state must use `aria-disabled` (not remove from the tab order silently);
  the seek slider ships with a static `aria-valuetext="0:00"` (`markup.ts:278`) — verify the
  controller updates it during playback; confirm the modal's focus trap/restore in
  `ui/behavior/modal.ts` still holds with the player bar inside the dialog.
- Contrast: `#666666` on `#ffffff` ≈ 5.7:1 (AA-ok for the sizes used); the `#eaeaea` borders are
  decorative hairlines — fine as-is.

## 5. Performance — why the player's Home is slow (verified chain)

1. **Serial probes.** Opening the player runs `bootstrap() → checkCapabilities()`
   (`index.ts:788-793`) — one `/api/music/capabilities` round-trip with a **12s timeout and one
   retry** (`music/client.ts:59-95`). On a cold alwaysdata box this alone can burn seconds,
   twice. Only then does `loadHome()` fire `/api/music/popular` (`index.ts:1205-1212`).
2. **Cold chart cache.** The server fetches 4 storefronts (`us,gb,fr,de`) plus one batch lookup
   per storefront, cached 6h (`server/music.ts:67, 387-399`). A cold cache = upstream Apple
   latency from a small host; the code comment itself admits "the charts take a couple of
   seconds".
3. **Session-only client cache.** `fetchPopularMusic` caches per session (`client.ts:187-205`) —
   lost on every reload, so each fresh page load replays the whole chain.

Fix candidates (measure before and after; pick a subset):
(a) fire `popular` in parallel with the capabilities probe — charts don't need capabilities to
render; (b) stale-while-revalidate both server- and client-side (serve the stale chart, refresh
behind it); (c) pre-warm the server chart cache on API boot; (d) persist the client popular
payload in IndexedDB with a short TTL so reloads are instant.

App-level note: the service worker precaches every build artifact
(`scripts/build-sw.mjs`), including the entire `sounds/` library — that's install bandwidth, not
first paint, but audit it if "the app is slow" turns out to mean boot, not the player.

## 6. Already done — do not re-do

- **Spotify fully removed** (`5e33d98`): catalog is iTunes, Home charts are Apple RSS. The
  `free-engine.ts` naming is functional (the no-login path), not marketing.
- **Unslopify merged** (`a5d0706` + PR #183): quiet hero, earned-only badge, honest H:MM:SS
  durations for long mixes.
- **Slop sweep re-run today**: no badges, marketing copy or emoji slop in UI sources. The only
  matches are vendor code, the Unicode picker's character database, and `typing-effects.ts`'s
  deliberate celebration-emoji pool (a feature, not decoration).
- **CI is green** (run #429, 2026-12-06) and the commit-identity workflow now enforces the
  canonical email — the earlier "wrong commits" problem is closed at the enforcement level.

## 7. Suggested execution order (when approved)

1. **M1** (server + client duration fix) — smallest diff, most user-visible.
2. **M2 + M3** (player-bar states + copy) — one commit.
3. **M4** (Home detail header + Play all).
4. **M5, M6, M7, M9, M10** — one polish batch.
5. **Perf** — implement (a)+(b) behind small tests; keep M8's scrim decision out unless
   profiling says it's affordable.

Rules for whoever implements: one concern per commit, conventional commits, and the CI-parity
gates from `SANDBOX_QUIRKS.md` §3 before every push.

---

## 8. Voice card redesign — owner-requested (2026-12-07)

**Status: implemented the same day, at the owner's direct request in chat** ("redesign the
visuals for that audio message thing"). The analysis below is the written record the process
requires; the owner's request was the approval.

The audio message card (`figure.padify-voice`, editor/voice-notes.ts + the voice section of
`16-editor-shell.css`) was a 46px pill with a 7px-pitch repeating-gradient "waveform" — a
progress slider wearing an audio costume — and its failure state was a wall of red text
(the raw engine error, screenshot supplied by the owner). What shipped:

- **The card**: 16px-radius card (not a 999px pill), 56px tall, `--vz-shadow-card` at rest
  and `--vz-shadow-pill` on hover — the shape says "message bubble", the elevation says
  "playable object". Same monochrome system, no new hues.
- **The waveform**: 34 discrete bars, heights deterministic from a 32-bit hash of the
  attachment id (`buildWaveBars`) — decorative (no bytes decoded; paints fully offline),
  but stable per recording so repaints never flicker. Played half flips to ink bar-by-bar
  (`paintWaveProgress` on the existing timeupdate tick); a gentle staggered `scaleY`
  breathing runs only while playing and only under
  `prefers-reduced-motion: no-preference`.
- **The play button**: 38px ink circle (was 34), same glyph pair; the card's whole row now
  breathes at 56px instead of 46.
- **The error state** (the owner's screenshot): a framed `.padify-voice-error` — danger-tinted
  mark + one-line headline ("The transcription could not run") + the engine's raw detail as
  quiet 11.5px monospace. The raw text stays verbatim under `.padify-voice-transcript-text`
  (the class the error contract has always owned); it just stopped being the entire UI.
- **The tier chooser**: real radio dots (ring + inked center) instead of border-only rows.
- **The chip**: quiet filled pill (`--vz-bg-chip`) that inks on done.

Contracts kept deliberately: the stored model is unchanged (the sanitizer still admits only
the bare `<audio>`; the wrapper is live-only chrome), the wrapper's DOM vocabulary is
byte-compatible (`figure.padify-voice` + `.padify-voice-btn/-wave/-time/-transcribe` — bars
are `<i>` children inside the wave, the same element the recording bar's live meter uses),
and every pinned test selector still resolves. The `--p` CSS variable is still written on
the wave (the bars' flip is JS-owned; CSS consumers keep working).

Related fix riding the same request: the transcription wasm failure itself (the
"expected magic word … found 3c 21 44 6f" in the owner's screenshot) was the service worker
answering the ORT runtime's `.wasm` fetch with the cached `index.html` — see the
`fix(sw)` commit; the error panel above is what the *honest* failure now looks like.

---

## 9. The export center's fourth restart — owner-requested (2026-12-08)

**Status: implemented the same day, at the owner's direct request in chat**
("Completely visually redesign the export popup, the one right now is an ugly
visual placeholder"). The owner's request was the approval; this section is
the written record the process requires.

### The verdict on the third face (measured, not tasted)

The third face (the Settings-language restart) was structurally sound —
head/band/body/foot, the fold discipline, honest empty states — and visually
a placeholder. Five reasons, each one a screenshot or a rule:

1. **The formats had no identity.** Six chips, five of them the same file
   glyph (`txt`/`md`/`docx`/`pdf` shared one path; `png`/`svg` shared
   another), all quiet gray, the selection answered only by a hairline. The
   one true identifier — the extension — hid in the name field's suffix.
   Nothing said "these are six different destinations".
2. **The head was dead weight.** The subheading element existed on the face
   (built, styled, wired) and the caller never spoke through it — the head
   carried four words and a ×.
3. **The band ate a band.** A full-width chip row plus the description line
   cost ~90px of vertical budget and read as a form toolbar, not a decision.
4. **The stage had no identity.** A quiet gray slab; for text formats a
   gray-on-gray dump at 11.5px with nothing anchoring it as "this is your
   file's face".
5. **The actions were bare text.** No glyphs; nothing spoke the Enter key
   the name field already honors.

### What shipped (all contracts kept)

- **The body is a format rail + stage zone** (Settings' own two-zone
  language). One row per format, each leading with a TILE that carries the
  format's own identity: the extension letters — TXT, MD, PDF, DOC, HTML,
  PNG, SVG — the Finder/file-icon pattern, drawn as pseudo-element text
  (`content: attr(data-fmt)`) so the chip's accessible name AND its exact
  textContent stay the label alone (the e2e's `toHaveText` contract is
  byte-safe). The two envelopes (Padify file, Whole pad) keep drawn glyphs
  — a box and layers — because they are files-beyond-one-note.
- **Selection = elevation + the tile's ink flip.** The row takes the
  elevated fill + hairline ring + card shadow; the tile flips to ink
  (primary bg, primary-fg text). One loud pixel per selection, exactly
  where the eye should land.
- **The description is the rail's quiet foot** — same element, same
  contract (`export-center-desc`), one voice, under a hairline at the
  rail's bottom. The rail lies down into wrapped chips under 700px (the
  narrow fold), the description returns to flow.
- **The stage gains a live FILE TAG** — the export's own name
  (`stem.ext`), pinned top-left, updating with every keystroke, format
  switch and option flip (the embed double-extension lands live). The
  name field's truth, spoken where the file's face is. Pointer-events
  none; truncates honestly.
- **The head finally carries context**: the caller (download-menu.ts)
  speaks the active note's name through the subheading, derived the way
  the rail derives it (`deriveTabTitle` with the live content flush).
- **Copy/Export wear glyphs + label spans** (clipboard, download). The
  flash swaps the LABEL's text, never the button's children — the glyph
  survives a flash cycle.
- Geometry: dialog 700→720px; 6px controls, 8px cards, 12px dialog — the
  tokens carry light and dark alike. No new hues; the system stays
  monochrome.

### Kept deliberately (do not re-litigate)

- The contract (pure UI; host hands in types), the binding discipline
  (bind once, read the live host), the honesty rules (run() false = the
  dialog stays; close only on reported success/×/Escape — keepOpen
  excluded), the keyboard (arrows walk, Enter in the field exports,
  Escape/× close), the backdrop dismiss exactness, the copy flash's 2s.
- Every test selector: `.export-center-chip` (radio semantics),
  `.export-center-export`, `.export-center-copy`, `.export-center-stem`,
  `.export-center-name-suffix`, `.export-center-desc`,
  `.export-center-stage*` — all e2e and unit pins pass unchanged.

---

## 10. Export center polish — owner-requested (2026-12-08)

**Status: implemented the same day, at the owner's direct request in chat**
("My new export toggle is much much better than before ... but it does need some polish (you'll see once you look at it visually)"). The owner's request was the approval; this section records the visual findings and fixes.

### Findings from browser screenshots (light & dark, text & drawing)

1. **Footer button icon-label collision (`[ ]Copy to clipboard`, `[↓]Export`).**
   `export-center.css` declared `gap: 7px` on `.export-center-copy` and
   `.export-center-export`, while neither those classes nor `.vz-dialog-cancel` /
   `.vz-dialog-confirm` (`dialog.css`) set `display: inline-flex`. `<button>`
   defaulted to `inline-block`, ignoring `gap` completely so the SVG glyphs
   collided at `0px` against the text labels.
2. **Stage file tag (`.export-center-stage-file`) overlaps content & duplicates card title.**
   Pinned at `position: absolute; top: 8px; left: 8px; border-radius: 999px;`,
   the floating pill sat inside the stage padding box right above the first
   line of text previews (and scrolled text passed underneath it), while on
   envelope cards (`Padify file`, `Whole pad`) it repeated the exact filename
   already rendered in bold inside `.export-center-card-title`.
3. **Dark-mode unchecked toggle glare.**
   In dark mode, `.export-center-check::before` used `#ffffff` even when
   unchecked (`background: var(--vz-bg-chip)` = `#1a1a1a`), making OFF switches
   glow almost as loudly as ON switches (`#ededed` track + `#0a0a0a` knob).
4. **Spacing, tile, and hairline polish.**
   - `.export-center--bare .export-center-stage` stopped at `max-height: 208px`,
     leaving a ~24px dead gap above the bottom-pinned `.export-center-name-row`.
   - `.export-center-desc` had no `border-top` hairline above it despite its
     rail-foot layout.
   - `.export-center-option-info` (`ⓘ`) sat slightly low beside its label line
     without flex baseline alignment.
   - `CHIP_LETTERS.docx` rendered `DOC` while `HTML` already rendered 4 letters.

### Fixes applied (all selectors & contracts kept)

- Made `.export-center-copy` and `.export-center-export` `inline-flex` with
  centered alignment and 7px gap (while keeping `[hidden] { display: none }`).
- Converted `.export-center-stage` to a vertical flex window with
  `.export-center-stage-file` as a crisp non-overlapping top header bar
  (border-bottom hairline, `11px` monospace, hidden on `--empty` and `--card`
  states; live filename edits also update `.export-center-card-title`), and
  `.export-center-stage-body` holding the preview viewport cleanly.
- Dimmed dark-mode unchecked `.export-center-check` track/knob (`--vz-bg` /
  `--vz-fg-muted`) so ON vs OFF toggles read at a glance.
- Added the `border-top` hairline on `.export-center-desc` (desktop only),
  expanded `.export-center--bare` stage flex fill so no dead band sits above
  the name row, aligned `(i)` via `inline-flex` on `.export-center-option-label`,
  and changed `DOC` tile text to `DOCX`.

---

## 11. Search consolidation & canvas-find restyle — owner-requested (2026-12-08)

**Status: implemented the same day, at the owner's direct request in chat**
("There's now WAY too many search interfaces ... Not only do the keyboard shortcuts suck for these, but theres also so many ... Ctrl F for the drawingpad (very good searching text inside the drawing, but its interface doesnt match the rest of the app ... the ctrl shift f ... the filter notes section").

### Diagnosis

Three overlapping search surfaces with awkward shortcuts created friction:
1. **Left rail filter (`#tabRailFilterInput`)**: Matched tab titles only, failing
   on words inside note bodies unless the user discovered pressing Enter to
   open a separate modal (`#unifiedSearchModal`).
2. **Unified Search (`#unifiedSearchModal`)**: Bound solely to a 3-key chord
   (`Ctrl/Cmd + Shift + F`) and tucked inside the brand dropdown, competing with
   the rail input rather than acting as the one workspace search.
3. **Drawingpad Find on canvas (`SearchMenu`)**: Functionally strong (live match
   list, viewport pan/zoom to element, Up/Down cycle), but visually foreign —
   a full-height Excalidraw right sidebar with a `#f5f5f9`/`#31303b` tinted
   48px input box, `Assistant` font, oversized 36px nav buttons, and an empty
   full-height void below results.

### Consolidated design

1. **Two clean, non-overlapping search scopes:**
   - **Workspace search & switcher (`Ctrl/Cmd + P`, with `Ctrl/Cmd + Shift + F`
     retained as alias):** Opens the ONE `#unifiedSearchModal` over all notes
     (titles + full content via `notePlainText`, newest-first switcher when
     empty, current note marked subtly).
   - **In-canvas Find (`Ctrl/Cmd + F` inside Drawing):** Stays scoped to
     searching text/frames on the active drawing canvas; native browser
     `Ctrl/Cmd + F` remains undisturbed in text/rich/markdown/task notes.
2. **Rail filter consolidated into one launcher (`#tabRailSearchTrigger`):**
   Replaced the redundant title-only `#tabRailFilterInput` box with a clean
   search launcher button in `#tabRail` displaying `"Search notes…"` and the
   platform-aware `Ctrl P` / `⌘ P` hint, opening `#unifiedSearchModal` directly.
3. **Excalidraw `SearchMenu` restyled to Padify tokens:**
   Scoped via `.excalidraw .sidebar.default-sidebar:has([data-testid="search"][data-state="active"])`
   so Library mode stays untouched while Find-on-canvas renders as a compact
   top-right floating Padify card (`--vz-bg-elevated`, `--vz-border`,
   `--vz-shadow-dialog`), segmented header switch, monochrome `--vz-bg` input,
   compact Up/Down nav buttons, and `--vz-bg-hover` result rows in both light
   and dark modes.


---

## 12. Find faces unified + the spelling door — owner-requested (2026-12-08)

**Status: implemented the same day, at the owner's direct request in chat** ("the two new
options make it look very bad, so make those options icons … make the search for everything
else the same as the drawingpad"; "spellcheck isn't working (when right-clicking)"). The
owner's requests were the approval; this section is the written record.

1. **The find options became icons.** The canvas SearchMenu's labeled CheckboxItem pair
   (Match case / Match whole word) broke the compact card's rhythm. The fork now renders
   `Aa` and an underlined `ab` as 26px icon toggles (`aria-pressed`, vendor i18n tooltips,
   state in the shared `padify.find.options` key) — the exact glyphs the owner's screenshot
   named. The look lives in the app's skin block (16-editor-shell.css) per the new
   `docs/UI-UNIFICATION.md` doctrine: faces are app CSS, vendor patches stay additive.
2. **The in-note find bar adopted the same vocabulary** — the underlined `ab` replaced the
   `ab|` stand-in, and its field rose to the canvas card's 36px/padding geometry, so Ctrl+F
   reads identically on every note type. Verified light + dark in-browser on both faces.
3. **The spelling door (context-menu routing).** The platform menu is the only place the
   browser's spellcheck corrections live (no web API reads the checker), so a right-click
   whose point is a bare caret inside a word now passes through to the platform menu; a
   live selection, a structure target (card/shell/link/table/checkbox) and the empty note
   keep the Padify menu. The math spec's insert gesture selects first. Pinned by
   `e2e/spelling-door.spec.ts` (caret / selection / empty), 13 green in Chromium.

---

## 13. Drawingpad Integration, Unified Find Card, Library Browser & Snapshots Polish (2026-12-08)

**Status: implemented and verified in browser (`1440×900` Light/Dark + `390×844` mobile)**

### Round 0 Audit Findings (Verified at `1440×900` & `1600×900`, Light & Dark)

1. **Drawingpad toolbar / quickmenu horizontal shift on Find:**
   - `DefaultSidebar.tsx` sets `isForceDocked = appState.openSidebar?.tab === CANVAS_SEARCH_TAB`, forcing `isSidebarDockedAtom = true`. At `1600×900`, opening Search shrinks `.layer-ui__wrapper` width by `--right-sidebar-width`, jumping `.App-toolbar-container` 151px left (`647px → 496px`) and hiding `.default-sidebar-trigger` (top-right Library button).
2. **In-note Find vs Drawingpad Search face mismatch & reversed arrows:**
   - Text/Rich/Markdown `.find-bar` renders as a `452×50` single-line horizontal strip without header or match snippet list, whereas Drawingpad `SearchMenu` renders as a `312px` vertical card with header, toggles, count/nav, and clickable match preview list.
   - Inside `SearchMenu.tsx`, `.result-nav` orders Next (`collapseDownIcon`) before Previous (`upIcon`), uses an inline `margin: 1rem auto` "No matches" block, shows Excalidraw's `[🔍 | 📖]` tab-switcher in an empty header, and puts a high-contrast border box around `.layer-ui__result-item.active`.
3. **Excalidraw Libraries Catalog (`library-browser.ts`) gaps:**
   - Live audit of `https://libraries.excalidraw.com/libraries.json` (232 packs) shows **56 of 232 packs omit `id`**. Because `library-browser.ts` keys everything by `entry.id`, Install clicks on those 56 packs fail silently (`data-install-id=""`).
   - Installed state uses `sessionStorage` instead of `localStorage`, search ignores `entry.itemNames` (present on 160+ packs), `sub` in `buildModal()` is never appended to the modal header, and there are no category pills, status toggle, or sort controls.
   - Catalog freshness: `fetchLibraryCatalog()` fetches live JSON directly from `https://libraries.excalidraw.com/libraries.json` and `stats.json` per session (plus an explicit Refresh control), rather than bundling a stale snapshot.
4. **Snapshots (`#snapshotsModal`) Dark Mode & Drawing Timeline gaps:**
   - In Dark Mode Trash Cards, drawing thumbnails paint Excalidraw's default `#ffffff` canvas background as a glaring white card inside the `#171717` frame instead of honoring dark paper (`#121212` + dark-theme stroke inversion matching the live dark canvas).
   - Timeline Version & List-Trash rows for drawing notes show only plain text (`"Drawing — N elements"`) inside `.snap-detail` with no visual preview.
5. **Split button & shell polish + bugs:**
   - `.tab-rail-add-type` uses `1px solid var(--vz-border)` inside a `1px dashed var(--vz-border-strong)` `.tab-rail-add-group`.
   - `Ctrl+Alt+S` over a drawing triggers Excalidraw's `actionSaveToActiveFile` (`keyTest` lacks `!event.altKey`), throwing an unintended file-picker `AbortError` instead of cleanly running Padify's snapshot shortcut.
   - `src/context-menu.ts` calls `.closest(...)` without checking `target instanceof Element` when synthetic/non-Element events fire.

### Planned Implementation

1. **Zero-shift Floating Canvas Search:** Remove `isForceDocked` from `DefaultSidebar.tsx`, suppress dock-pinning on Search, prevent outside canvas clicks from unexpectedly dismissing Search (close on `Escape`, `×`, or Library trigger), and anchor the floating Search card cleanly at `top: 56px; right: 12px` beneath the visible Library button so `.App-toolbar-container` and styles panel move **0px**.
2. **One Unified Ctrl+F Card Face Across Notes & Drawingpad:**
   - Give `.find-bar` (plain/rich/markdown) the exact `312px` vertical card anatomy of Drawingpad's `SearchMenu`: compact `"Find"` header + `×`, `36px` input + `Aa`/`ab` toggles, count + `[↑][↓]` nav row, and a live scrollable `.find-bar-results` snippet preview list with click-to-jump and active accent bar.
   - Align `SearchMenu` header/order (`"Find on canvas"` + `×`, `[↑]` before `[↓]`, clean empty/no-matches copy, soft left-bar active row instead of harsh border).
3. **100%-Installable Filtered Library Browser:**
   - Key packs via `getLibraryEntryId(entry) = entry.id || entry.source` so all 232 packs install; persist installed IDs in `localStorage`; search `itemNames`; add category filter pills, `All`/`Installed` status filter, sort selector (`Popular`, `Trending`, `Newest`, `Updated`, `A–Z`), search clear, refresh, count, and reset-filters empty state.
4. **Snapshots Dark Mode & Drawing Timeline Previews:**
   - Extend `drawingSceneThumb()` + `11-snapshots.css` for dark canvas inversion when default light paper is rendered in Dark Mode (keeping custom canvas colors intact), and render `.snap-detail-thumb` SVG previews inside Timeline detail cards for drawing versions/trashed drawings.
5. **Integrated Drawingpad Chrome, Dashed Split Divider & Bug Fixes:**
   - Restore `1px dashed var(--vz-border-strong)` on `.tab-rail-add-type`, harmonize Excalidraw typography (`font-family: inherit`), subtle borders, and dark Library browse button balance while strictly preserving the `#121212 → #232323 → #333333 → #545454` surface depth ladder, and fix `Ctrl+Alt+S` + `context-menu.ts` Element guard.

---

## 14. Music Player Visual Polish, Dark Mode Sidebar & Playback Smoothness (2026-12-09)

**Status: the three headline fixes below are IN THE CODE (verified 2026-12-21) — the dark `.mp-nav` ladder (`21-music-player.css:169` paints `#151515` over the modal card), the mobile nav strip's scroll fade mask (`21-music-player.css:1945-1946`), and the buffering states (`.is-buffering` in `index.ts:612-637`) — while the finer polish items in the findings list remain open proposals. Originally audited live at `1440×900` Light/Dark + `390×844` Dark.**

### Audit Findings

1. **Dark-mode sidebar surface inversion (`.mp-nav`):**
   - `body.dark #musicPlayerModal .mp-nav` paints `var(--vz-bg-navbar)` (`#0a0a0a`), which is *darker* than the modal card surface `#111111` (`--mp-card`), creating a recessed trench on the left edge. Meanwhile `.mp-nav-item.is-active` uses `#232323` with a `::before` bar sitting at `left: 4px; top: 26%; bottom: 26%`, giving a heavy pill-in-trench look instead of the calm surface ladder used elsewhere in Padify.
   - Aligning the dark sidebar surface to `--mp-well` / `#161616` (or clean subtle elevation matching Light mode's `--mp-well` over `--mp-card`), refining the active row fill + vertical indicator height (`top: 8px; bottom: 8px; width: 2.5px`), and keeping hover states crisp (`rgba(255,255,255,0.06)` hover / `rgba(255,255,255,0.1)` active) restores clear light/dark parity.
2. **Mobile nav strip horizontal cutoff (`390×844`):**
   - At `max-width: 767px`, `.mp-nav` clips `"Playlists"` mid-word (`"Pla..."`) cleanly at the right edge with `1px` outlined pills that feel tight and offer no scroll affordance. Compact pill padding (`6px 10px`, `font-size: 12.5px`, softer active contrast) plus a subtle right-edge horizontal fade mask signals scrollable overflow without clipping harshly.
3. **Playback transition smoothness & buffering feedback:**
   - Track switches currently hide the player-bar/mini artwork (`img.hidden = true`) before the next cover loads, flashing the grey placeholder icon even when cover images are warm or decoding, and surface scary `"Retrying…"` / `"Finding a stream…"` status swaps instead of a calm buffering indicator on the play button / mini bar.
   - Keeping smooth artwork transitions (pre-decoding offscreen when switching non-empty covers and only showing the placeholder if decoding fails), separating quiet `.is-buffering` feedback on `.mp-play` / `.mp-mini`, syncing equalizer bars accurately with `buffering` vs `playing`, and releasing `seekDragging` on window `pointerup`/`pointercancel` eliminate all slider/art/title desyncs.

---

## 15. Topbar Alignment & Rich Text / Markdown Note Interfaces (2026-12-19)

**Status: topbar + toolbars implemented; writing surfaces, split divider, and mobile footer reverted per owner direction (2026-12-19)**

### Audit Findings

1. **Topbar randomly centered over full-bleed shell:**
   - `nav.navbar .container` uses Bootstrap's fixed `1170px` centered container (`x: 135–1305` at `1440px`, `x: 375–1545` at `1920px`) while `#editorShell` spans `100%` viewport width, leaving `Padify` floating past `#tabRail` (`0–236px`).
   - Duplicate Markdown preview eye (`#previewToggleContainer`) duplicates the toolbar's segmented `Source | Split | Preview` control.
   - `#snapshotsButton` ("History") displays a floppy-disk icon instead of a history/clock icon.
   - `.icon-container` uses negative margins (`-6px`) and feels cramped on mobile (`390×844`).
2. **Detached floating toolbar box & mobile wrapping:**
   - `.rich-toolbar` wraps both `#richToolbar` and `#markdownToolbar` in a rounded bordered box (`border: 1px solid; border-radius: 8px`) inside a square full-bleed column, creating curved corner notches and double hairlines against the topbar and `#tabRail`.
   - `.markdown-view-btn` has `gap: normal` (0px gap between icon and text), and the Markdown quote icon draws only a single hook.
   - On `390px` mobile, `#markdownToolbar` wraps into **3 tall rows** (~96px), leaving barely any writing space.

### Current Kept Scope (historical design record; the full revert guide lived in the retired `CHANGES_REPORT.md`, now in git history)

1. **Full-bleed topbar (`03-topbar.css`, `topbar.html`, `src/app.ts`):** Span 100% width with `::before`/`::after` clearfix disabled, align `.brand-menu-wrap` flush with `#tabRail` (`236px` / `208px` with `border-right` hairline continuing up seamlessly), center `32px` icon chips, replace the floppy-disk icon with a clean history clock, keep the duplicate Markdown eye hidden, and tidy mobile spacing/ordering.
2. **Flush single-row toolbars (`16-editor-shell.css`, `18-markdown.css`, `editor-shell.html`):** Dock `#richToolbar` and `#markdownToolbar` flush under the topbar (`min-height: 42px`, no outer box/radius, single bottom hairline), style the Markdown `Source | Split | Preview` control as a soft segmented track with `5px` icon-label gap, fix the paired quote SVG, and use single-row horizontal scroll on mobile with a sticky right toggle.
3. **Reverted:** All `#note` and `.markdown-surface` writing-surface edits (`02-base.css`, `16-editor-shell.css`, `18-markdown.css`, `src/editor/markdown/surface.ts`), the draggable split divider, and the mobile `.bottom-line` footer bar (`09-pills.css`) were reverted verbatim to their original state.


---

## 16. The Owner's Decisions — Side-by-Side Choices Implemented (2026-12-20)

**Status: implemented, tested (2558 unit + 383 e2e green), verified screenshot-by-screenshot**

The owner reviewed a real-screenshot side-by-side of the Dec 19 turn (`padify-visual-comparison.html`:
A = original `1459895`, B = shipped `ff2cbab`, C = the rolled-back writing-surface work) and chose per
section: **B for the topbar/toolbars, C for the writing surfaces** — with explicit refinements. This
section records the choice, the refinement, and what shipped for each of the twelve decisions.

1. **Topbar — B kept, mobile reworked.** The full-bleed bar stays. Two defects fixed by hand:
   the brand→icons dead gap on phone/tablet widths, and the hamburger. The collapse drawer it guarded
   held exactly one reachable row (History) — the legacy `max-width: 768px` block had hidden PiP /
   Unicode / Fullscreen out of the drawer entirely, and at exactly 768px (every iPad portrait) the
   block collided with the `min-width: 768px` desktop chips, rendering a text-only "History" bar.
   **The hamburger is retired** (the owner's "one icon" instinct): History joins the icon row on every
   viewport, Insert-symbol and Full screen move into the Padify brand menu as mobile-only rows, PiP
   stays capability-gated. The mobile brand zone grows and ends in the same hairline seam the desktop
   bar draws against the rail, so the old gap reads as a brand cell, not a hole. The 768px
   double-match is gone (`767.98px`), and the collapse controller (`ui/behavior/collapse.ts`) retired
   with its only consumer.
2. **History icon — B kept** (the clock).
3. **Topbar icon row — B kept, eye fully removed.** The duplicate preview eye (its container was
   permanently `hidden` since the Dec 19 turn) is deleted from `topbar.html`, `selector.ts`, and
   `app.ts`; the segmented control is the single view switcher.
4. **Rich-text toolbar — B kept** (the flush strip).
5. **Markdown toolbar — B kept** (the segmented control).
6. **Rich-text writing surface — C adopted, hardened into the settings it once bypassed.** The old C
   hard-coded its 740px measure and 1.65 line-height as CSS, which would have overridden the panel.
   Now **Easy Read** (the existing `userChosenOptimalLineLengthSelected` setting, default flipped ON)
   owns the measure: its apply path toggles one `body.easy-read` class and the CSS in `02-base` /
   `16-editor-shell` / `18-markdown` does the work — centered 740px columns, borderless surface, and
   the same treatment on markdown source and preview. **Line height**: no CSS re-declaration anywhere;
   the Line-height select keeps its say and the shipped default moves 26px → **30px** (1.65 at the
   18px body) to carry C's rhythm through the existing setting. OFF restores the bordered, full-bleed
   B look verbatim, stored choices win, reset returns to the new default. The vocabulary pass
   (bigger h1–h3, wrapping list items, tinted quotes, boxed code, bordered tables) ships
   unconditionally — it is polish, not preference.
7. **Markdown preview typography — C adopted**, same settings discipline: the measured column rides
   Easy Read; the typography pass mirrors the rich editor's; nothing hard-codes line-height.
8. **Split view — C adopted.** The draggable divider is real: a 10px grid track driven by
   `--md-split-ratio` (pointer-drag clamped 20–80%, double-click resets, ratio persists under
   `padify.mdSplitRatio`), turning into a horizontal track on narrow screens, and standing down
   entirely outside split mode.
9. **Mobile rich toolbar — B kept** (single-row scroll).
10. **Mobile markdown source — C adopted** (the Easy Read 16px measured variant; full-bleed when OFF).
11. **Mobile footer — B kept, with the C-flavored tweak.** The floating pills stay (they keep every
    line writable). On very small screens (≤400px) the save indicator lands on the **left** edge —
    the word-count capsule's existing `margin-left: auto` pins the counts right, the idle-most-of-
    the-time save pill claims the free left.
12. **Dark mode preview — C adopted, plus the checkbox fix the owner flagged.** The dark screenshot's
    checked tasks rendered an invisible white-on-white check (native `accent-color` against dark
    mode's near-white `--primary: #ededed`). Task checkboxes are now the app's own square chip:
    primary fill, check drawn in `--vz-primary-fg` ink — white on near-black in light mode, near-black
    on near-white in dark. Visible in both, always.

**Bootstrap:** still present only as legacy class names in the markup and a folded, inert CSS subset
inside `02-base.css` (Phase 1 consolidation); the dependency was banned from `package.json` by
`architecture.test.ts` long ago. The Dec 20 work deletes the last live Bootstrap behavior (the
collapse controller) and its markup.

**Verification:** `tsc --noEmit`, ESLint, 2558 unit tests, 383 e2e tests (both previously-red lanes
green), `vite build`, plus screenshot passes at 390/540/700/768/820/1000/1280/1440 and the full
state suite (`shots/D/`) covering RTN, markdown source/split/preview, dark preview, and mobile.

---

## 17. Round Three — Header Corner, the PiP Mark, the Update Card (2026-12-20)

The owner approved **Concept A** ("move note count + calendar into the header corner") for desktop,
left the mobile layout to this round's judgment, flagged the broken Floating-Window icon, and asked
for a real redesign of the update popup.

1. **The notes corner (Concept A, desktop).** The rail head's two tools move into the brand zone:
   the count pill (`#topbarNoteCount`, a quiet status chip — tabular numerals, `--vz-bg-subtle`)
   and the calendar door (`#topbarRailCalendar`, the rail chip's own face at bar size) sit
   right-aligned inside the 236px/208px brand zone, before the hairline seam. The rail's NOTES row
   retires at ≥768px (`16-editor-shell.css`) and **search becomes the rail's first row** (the
   head's 14px top padding moves to the search's margin). Both the count (strip-view
   `renderRailCount`) and the door (rail.ts's click binding + `refreshRail`'s dot/attention sync)
   drive **every** instance through shared ids and the `data-rail-calendar` / `data-rail-calendar-dot`
   attributes — the pair exists twice by design, once per seat.
2. **Mobile — the drawer keeps a labeled header (the judgment call).** The concept's phone sketch is
   a generic three-icon bar that doesn't fit this app's real phone row (nine writer's tools + History
   already live there; two more stops beside the wordmark would squeeze it at 360–390px). So
   <768px: the corner pair hides, and the rail head — eyebrow, count, door — stays exactly as it
   was, because a full-height phone drawer *should* have a header, and vertical space there is
   cheap. Desktop = the concept; phone = the drawer's own header. The calendar door's layer
   registration (`hub.ts` triggerElements) now reads `querySelectorAll('[data-rail-calendar]')` —
   the topbar door missing from that list meant its own opening click was swept closed by
   `layers.ts` (found by the tasks e2e; the open/close race is the sweep's exact semantics).
3. **The Floating-Window mark, redrawn.** The old glyph was lucide's `picture-in-picture-2`: the
   frame's bottom-right corner is cut open and the mini pane hangs a hair outside it (right edge
   x=22 vs frame 21, bottom 20 vs 18) — at 18px the two reads merged into one broken blob. The new
   mark is a **closed** frame with the mini pane **inside** the bottom-right corner, the pane being
   the one filled element the icon row carries — the pair stays aligned at any size.
4. **The update card.** The update ask rode the shared confirm dialog (400px, title/body/two
   buttons) — wrong mood for good news. `ui/update-card.ts` + `update-card.css`: its own native
   `<dialog>` on the shared surface recipe — the mark tile (refresh glyph) under a slow ready-ring
   (CSS spin, reduced-motion stills it), an "UPDATE READY" eyebrow in the primary ink, a title that
   states the fact, a body that answers the reload fear ("your notes stay exactly where you left
   them"), the shared actions row (Later / Reload now with the glyph inside), and a hairline-divided
   footnote that sets "Later"'s expectation honestly. Same `Promise<boolean>` contract, Escape and
   backdrop answer cancelled, focus lands on Later (an accidental Enter must never reload), and the
   one-question takeover is scoped to the card. The shared confirm face is untouched — a
   destructive ask standing underneath the card keeps standing; each dialog answers itself.

**Verification:** `tsc --noEmit`, ESLint, prettier, 2564 unit tests (6 new for the card), 383-lane
e2e green on the touched specs (tasks 36/36 after the layer fix, floating-window + smoke 15/15,
offline/platform-shortcuts/snapshots 81/81), `vite build`, screenshot passes at 320/390/768/1000/
1280 in light and dark, and the update card at desktop + phone in both modes.

---

## 18. The update prompt becomes a compact inline toast — owner-requested (2026-12-20)

**Status: implemented the same day, at the owner's direct request in chat** ("After a lot of
brainstorming I have decided on a new update popup … lets add this to the project in
replacement for the old one!", with the final compact-inline-toast prototype supplied). The
owner's request was the approval; this section is the written record the process requires.

### The verdict on §17.4's card (measured, not tasted)

The card fixed the confirm-dialog mood problem but kept the modal's costs for a message that
is the opposite of an interruption: a full backdrop and a one-question takeover over a 460px
face to say "reload when you feel like it". Good news should wait, not arrest — the owner's
prototype replaces the takeover with a 28px-tall pill that docks to the viewport's bottom
edge and lets the editor stay live underneath it.

### What shipped (the prototype's face, the card's contract)

- **The face is the prototype's, verbatim**: `.padify-toast-region` (fixed, `inset: 0`,
  `place-items: end`, `pointer-events: none`) → `.padify-toast-inline` — the `#121212` pill,
  20px radius, the four-layer shadow, "Update available / Fixes & improvements" copy, ghost
  **Later** + ink-on-light **Reload** (28px buttons, 12px radius), entrance animation
  (`translateY(10px) scale(0.98)` → settled, 240/280ms `cubic-bezier(0.16, 1, 0.3, 1)`).
  The region is `role="status" aria-live="polite"`.
- **The card's contract stands**: `ui/update-toast.ts` exports the same `Promise<boolean>`
  — true only from Reload, false from Later and any takeover — with the dialogs'
  single-question discipline (a second ask settles the standing one cancelled; the two
  buttons' bindings are created once and answer whatever ask is standing). The options
  object shrinks to the four slots the face has (title/sub/confirm/cancel);
  `install-pwa.ts`'s call site is otherwise untouched.
- **Reload's busy state** (from the prototype's script): the click flips the button to a
  spinner + "Reloading…" and locks both buttons; the toast stays up because the
  `controllerchange` reload lands underneath it. The prototype's terminal "✓ Updated" state
  has no app mapping — a successful takeover ends in a page reload — so it is not ported.
  The prototype's replay pill is demo chrome, not app code.
- **Two invisible in-app adaptations**: the hidden state drops out of hit testing
  (`visibility: hidden`, delayed until the fade-out finishes — the demo's invisible pill
  would have blocked the bottom-edge controls it floats over), and the stack rides
  `--z-toast` (the ladder's "toasts top everything, always") instead of the demo's bare
  `z-index: 50`. Reduced motion stills the entrance and the spinner, per app convention.
- **What the modal lost, deliberately**: no backdrop, no Escape handler (Later is the
  dismiss), no focus management (nothing is focused — the editor keeps its caret; an
  accidental Enter can only reach a button that was deliberately focused), and the card's
  long-form copy ("your notes stay exactly where you left them", the Later footnote) is
  gone with the space that carried it. The reload-fear answer now lives in the flow itself:
  nothing happens until the user clicks Reload.

Files: `src/ui/update-toast.ts` + `update-toast.css` + `update-toast.test.ts` replace the
`update-card` trio (deleted); `install-pwa.ts` swaps the import.

**Verification:** the update-toast specs pin the contract (copy defaults, both answers, the
takeover, the busy state, the polite region); the §3 gates run before push.

---

## 19. Screenshot fixes — the lingering editor border, the PiP icon, the rail search (2026-12-20)

**Status: implemented the same day at the owner's direct request in chat** (three screenshots:
the red-painted `body.dark textarea, body.dark #note` rule, the right-hand icon row, and the
brand/search corner). The owner's request is the approval; this is the written record.

### 1. The editor border that kept coming back

The owner painted the dark rule's `border-color` / `border-left-color` / `border-right-color` red
in DevTools to prove the hairline came from `body.dark textarea, body.dark #note` — and it did.
The red was only the test. The real frame was three layers of old CSS in `02-base.css`: the
base `textarea, #note { border: 1px solid #e6e4e4 }`, the folded `.dark` block's left/right
`#3e3e3e` hairlines (+ its mobile `#0d1117` variant), and the dark rule recolouring only the
border colour to `var(--vz-border)`. c38f775's `body.easy-read #note { border: none }` hid the
frame only while Easy Read was ON; with Easy Read OFF — the full-bleed look — the boxed surface
came straight back (and the same frame was visible during the brief pre-preference boot), which
is why it felt like the earlier border removal had not stuck.

**Shipped:** the writing surface is borderless unconditionally. The base `textarea, #note`
frame is now `border: none`; the folded `.dark` / mobile border blocks, the dark
border-colour overrides, the generic `border-color` pairing and the Easy Read-only `border: none`
exception are deleted. Easy Read now owns only the centered reading measure (its padding), not
whether a frame exists. Form textareas that want a frame keep their own (`.tk-editor-notes`,
22-tasks.css); the markdown source pane still has its own no-chrome rule.

### 2. The Floating-Window chip riding 9px high

`src/pip-window.ts` showed its wrapper with jQuery `.show()`, which writes an inline
`display: block`. That overrode the `.icon-container > span { display: flex; align-items: center }`
stage contract (03-topbar.css) for this one chip. Its inline-flex anchor then baseline-aligned at
the top of the 50px stage: measured glyph box `y=7..25` (center 16) against `y=16..34` (center 25)
for History, Unicode and Full screen — the 9px lift visible in the owner's crop.

**Shipped:** `syncAvailability()` sets `display: flex` on `#pipContainer` instead of calling
`.show()`. All four right-cluster glyphs now center on y=25 in a 32×32 anchor at y=9..41. The
mobile rule still removes PiP below 768px; the unsupported-browser early return still leaves
the wrapper at its CSS `display: none`.

### 3. The rail search pressed against the topbar hairline

The notes-corner work (c38f775) retired `.tab-rail-head` at ≥768px and gave its top padding to
`.tab-rail-search { margin-top: 12px }` inside a `@media (min-width: 768px)` block near the top
of the rail section. But the base `.tab-rail-search` rule lives ~85 lines *later* with
`margin: 0 10px 8px` at the same specificity — the later shorthand reset the margin-top to 0.
Measured before: search top `y=50`, i.e. glued to the topbar's bottom border, exactly as the
owner's brand/search crop showed. The right edge alignment itself was already correct
(`noteTools`, calendar button and search all ended at x=225 inside the 236px brand cell).

**Shipped:** the desktop media rule moved below the base search rule (after its `kbd` styles),
so it wins by source order. Search top is now `y=62` (12px flow margin, 11px clear air below the
1px topbar border) with the same right edge as the notes corner.

**Verification:** live Playwright measurements at 1440×900 in dark Easy-Read-ON,
dark Easy-Read-OFF and light Easy-Read-OFF (all four note borders `0px none`; search
`margin-top: 12px`; PiP and the other three glyphs centered at 25px); new `e2e/smoke.spec.ts`
regressions for all three (smoke 11/11 green); the affected editor/topbar specs green too
(markdown source/split geometry, drawing canvas, tasks/calendar, offline, theme ink — 86/86).
CI-parity gates: root + server `tsc`, ESLint, Prettier and `npm run build` green. Unit suite on
this Windows box: 2647 passed, 6 skipped, with only the two documented §9 local failures
(`scene-pin.test.ts`'s vendor-import hook timeout and `architecture.test.ts`'s backslash path
comparisons) — both pre-existing and CI-only arbiters.

---

## 20. Why the update popup wasn't arriving — and why it wouldn't have looked right (2026-12-21)

**Status: implemented the same day at the owner's direct report in chat** ("I don't think I've
been getting the update popup" + the reference prototype
`padify_final_compact_inline_toast.html`). The report is the approval; this is the written
record of what was actually wrong and what shipped.

### The two independent defects

**1. The toast's state class collided with Bootstrap's `.show`.** The prototype toggled
`.padify-toast-inline.show`; in the standalone prototype that was harmless. In the app, the
folded Bootstrap base layer in `02-base.css` owns `.show { display: block !important }` (modals,
dropdowns, the legacy toasts). That out-cascaded `.padify-toast-inline { display: flex }`, so the
rendered element computed `display: block`: title/sub stacked above the action row and the pill
collapsed to **143×84px** instead of the prototype's horizontal **267×53px** row (Chromium
production build, 1280×800). It was still docked bottom-right, but as a narrow stacked block —
not the compact inline pill at all.

**Shipped:** the toast's visible state is now `.is-visible` in `update-toast.ts` / `.css`; no
generic app class is involved. The unit test pins that `.show` is never applied, and a
dev-lane browser test (`e2e/update-toast.spec.ts`) opens the real toast under the app's full
cascade and measures it: computed `display: flex`, one row (text block and actions share one
center line), actions to the right of the copy, height under 64px and width > 3× height, docked
24px from the bottom and right edges. Settled production measurement after the fix:
**266.7×56px at x=989.3, bottom=776** in a 1280×800 viewport — pixel-for-pixel the prototype's
width and corner anchors (its height differs by 3px from app line-height).

**2. The detector only listened for one event, once, and only checked hourly.** `updatefound`
fires when a worker STARTS installing — never again for an already-waiting worker. The old code
attached its listener only after `register()` resolved, never inspected `registration.waiting`,
and relied on focus / visibility / a 60-minute timer. Reproduced in a real two-version
production lab: after a deploy, **reloading the page while the update waited showed no toast at
all** (the new page missed `updatefound`; the waiting worker was invisible to it), and a deploy
that completed while the app stayed focused went unnoticed until the next focus or the hourly
tick. `registration.update()` rejections also went uncaught.

**Shipped — `src/sw-update-watcher.ts` is now the single owner of detection** (`install-pwa.ts`
hands it the live registration):

- **Boot sweep:** inspects `registration.installing` / `registration.waiting` immediately and
  watches existing installing workers — a worker that reached `installed` before the listener
  attached, or was left waiting by an earlier page or another tab, is offered at once.
- **`updatefound` + `statechange`:** follows each installing worker to `installed` (never
  offers the first install: no controller = no old build to replace).
- **Missed-event fallback:** every `update()` is followed by a fresh inspection of
  `registration.waiting`, so an event that slipped past still produces the prompt.
- **While focused:** checks on focus, `visibilitychange` (visible), `online`, and every
  **2 minutes** while the document is visible — a deploy that lands while the app stays frontmost
  is noticed without waiting for an hour. Update rejections are swallowed and retried on the
  next tick.
- **Once per worker per page:** the watcher records the worker it offered. Later leaves that
  worker quiet across focus/online/timer checks; a later deploy is a different `ServiceWorker`
  and is offered again. A fresh boot starts with an empty set, so reloading or opening another
  tab onto a waiting worker prompts again. `promptUpdate` keeps the toast answer,
  `SKIP_WAITING`, and the `controllerchange` reload.

### Verification

- **Unit (new):** `src/sw-update-watcher.test.ts` — 8 tests: already-waiting at boot, first
  install never offered, installing→installed once, focus recovers a missed `updatefound`,
  online/visible-interval triggers (hidden interval stays quiet), Later quiet for the same
  worker then a new worker re-prompts, offline rejection safety, `stop()` cleanup. Existing
  toast contract spec updated for `.is-visible` (5 tests).
- **E2E:** `e2e/update-toast.spec.ts` layout regression (1/1 green).
- **Real production lab (new build, 1280×800, three released builds A→B→C):**
  deploy B while open + focus → toast appears in ~0.6s as `display:flex` flex row, computed
  width 266.7px, bottom-right 24px; Later hides it and a following focus stays quiet; deploy C
  + focus re-prompts for the new worker in ~0.23s; clicking **Reload** activates C, reloads,
  and leaves `caches` = `['app-vLAB-vC']` with `waiting:null`, no page errors; reloading while
  an update waits re-offers in ~0.12s, and a new tab opened onto the waiting worker gets the
  toast in ~7ms.
- **Gates:** root + server `tsc`, ESLint, Prettier and `npm run build` green. Unit suite on
  this Windows box: **2655 passed**, 6 skipped, with only the two documented §9 local failures
  (`scene-pin.test.ts`'s vendor-import hook timeout and `architecture.test.ts`'s backslash path
  comparisons). E2E: new toast layout spec 1/1; smoke 11/11; production lane's
  `offline-reload.spec.ts` 2/2 (the worker still registers and serves offline from the built
  artifact after `install-pwa.ts` moved to the watcher).

---

## 21. The update notice becomes a centred two-beat morph — with a real light face (2026-12-21)

**Status: implemented the same day at the owner's direction after reviewing the live local
preview. Superseded in part by §23:** the owner's actual rule is that popups are **inverted**
against the page — light app → dark popups, dark app → light popups, including both update
beats. The geometry, two-beat choreography and copy below stand; the "theme-native" colour
mapping does not. Owner's brief: move the modern update popup to the horizontal centre like the normal
notifications; first show a normal-notification-style popup that says "Fetching update…", then
animate that popup into the modern update popup; and give the modern popup a light mode, since
the first build was dark-only. This section is the written record of that approved direction,
including the same-day refinement after the owner reviewed the preview: the fetching beat is
**theme-native in both modes**, and the copy is **"Downloading update…"** while a worker
installs / **"Preparing update…"** for the boot intro. A second owner correction (the normal
`#toast` itself was also inverted) is recorded in §22 below.
§20's geometry (bottom-right, dark-only, appeared ready immediately) is superseded by this
section; its `.show` collision fix and update-detection watcher remain.

### The two beats and the hand-off

1. **Fetching — the standard Padify notification anatomy, in the theme's own colours.**
   `beginUpdateFetching()` shows `Downloading update…` while a new worker is actually installing
   (the boot intro for an already-waiting worker says `Preparing update…`) in the same bottom-
   centre pill `#toast` wears for formatting and other receipts: 34px from the bottom,
   250×40.6px, 8px radius, 10px 18px padding, 13px/500 app font, hairline border and menu
   shadow. **Colour is theme-native, matching the now-theme-native `#toast` (§22):** light mode gets
   a soft `#fafafa` pill with `#171717` ink and a `rgba(23,23,23,.1)` hairline; dark mode gets a
   `#171717` pill with `#fafafa` ink and a `rgba(255,255,255,.09)` hairline. The first pass had
   copied `#toast`'s inversion, which put a black pill in light mode and a white pill in dark
   mode — the owner flagged that as mixed-up lighting. The e2e spec now compares the fetching
   pill property-for-property against the real `#toast`, including surface, ink and border.
2. **Ready — the modern card, theme-native.** The same element then animates into the
   compact actionable card, still horizontally centred on the same 34px bottom anchor. Dark
   mode keeps the owner's `#121212` / `#fafafa` design. Light mode is new: a crisp white card
   with a soft two-layer lift + hairline ring, ink `#171717`, secondary `#6b6b73`, ghost
   `#52525b` hover wash, and an ink-on-light `#171717` / `#fafafa` primary Reload button — the
   monochrome surface/ink vocabulary already used by the app, not a recoloured dark pill.

### How the morph works

The outer pill is the only thing that changes shape; two content layers crossfade inside its
`overflow: hidden` box. `morphToReady()` in `update-toast.ts` runs two coordinated Web
Animations on the one element for **500ms**:

- **Geometry** (`width`, `height`, `border-radius`, `padding`): 250×40.6 → 268.7×58, radius
  8 → 20px, on `cubic-bezier(0.22, 1, 0.36, 1)`.
- **Surface handshake** (`background-color`, `border-color`, `color`, `box-shadow`): holds the
  fetching face to 18%, settles into the card palette over one 230ms `cubic-bezier(0.4, 0, 0.2, 1)`
  pass (18% → 64%), then holds the ready face. With both beats now in the same theme polarity
  this is a gentle elevation (`#fafafa → #ffffff` light; `#171717 → #121212` dark) plus the
  border/shadow deepening — never a dark-to-light inversion. The fetching copy fades out over
  120ms; the ready copy starts fading in at 80ms and settles by ~320ms, so the two same-ink
  texts crossfade while the pill grows. Both layers stay centred (absolute `inset: 0` overlay →
  static flow) — no transform-based translate(-50%) transition, which had briefly clipped the
  incoming copy at the pill's edge in the first draft.
- **Reduced motion** skips WAAPI and the layer transitions entirely: the pill flips straight
  from fetching to the ready face.

When the watcher announces a new installing worker (`onUpdateInstalling`), `install-pwa.ts`
calls `beginUpdateFetching()`, so the fetching beat is shown for the real download. When the
worker reaches `installed` it calls the existing `promptUpdate` → `openUpdateToast()`, which
reuses that pill, waits only for the remaining minimum dwell (900ms total) and morphs. If the
install goes `redundant`, `onUpdateFailed` withdraws the fetching pill. A worker already waiting
at boot (reload / new tab) has no install to observe, so `openUpdateToast()` supplies the same
fetching beat itself for the minimum dwell before morphing — the hand-off always reads the same.

### Verification

- **Unit:** `src/sw-update-watcher.test.ts` now 11 tests — adds announcing an in-flight / replacing
  installing worker, reporting a failed install exactly once, never reporting after offered, and
  first-install silence. `src/ui/update-toast.test.ts` 8 tests — the fetching beat cannot be
  answered early, dwell timing, reuse of the installing pill, takeover during fetching and while
  ready, Later dismissal, busy Reload, re-ask reset.
- **E2E (`e2e/update-toast.spec.ts`, 3/3):** light and dark each compare the fetching pill
  property-for-property (size, centre, padding, radius, type, shadow, surface, ink, border)
  against the real `#toast`, sample rAF frames to prove width animates (250 → 268.7 with
  running WAAPI), then measure the settled ready card (display flex, one horizontal row,
  centred at x=720 in a 1440 viewport, bottom gap 34px, radius 20px) and pin both themes' exact
  computed colours. The third test pins reduced motion with zero animations and immediate
  ready opacity.
- **Production lab (final build, 1440×900, A→B→C, light mode):** after deploy B + focus the
  `Downloading update…` pill appeared (250×40.6, `#fafafa` surface, ink `#171717`, centre
  x=720, bottom gap 34); the ready card replaced it (268.7×58, white surface, bottom gap 34)
  and the fetched copy never changed during the ready ask. Later hid it and a later focus
  stayed quiet; deploy C showed the `Downloading update…` beat then ready again; clicking
  Reload activated C (`caches` = `['app-vLAB-vC']`, `waiting:null`) with no page errors.
- **Gates:** root + server `tsc`, ESLint, Prettier and `npm run build` green. Unit suite on
  this Windows box: **2661 passed**, 6 skipped, with only the two documented §9 local failures
  (`scene-pin.test.ts`'s vendor-import hook timeout and `architecture.test.ts`'s backslash path
  comparisons). E2E: update notice 3/3 (light, dark, reduced motion); smoke 11/11; production
  lane's `offline-reload.spec.ts` 2/2 against the freshly built artifact.

---

## 22. Owner correction — the dark popup in light mode was the normal notification (2026-12-21)

**Status: corrected again in §23. This section's theme-native `#toast` change was itself the
wrong direction:** the owner wants popups inverted (light app → dark popup), so `#toast` and
the update notice were restored to that palette.

**Original record:** fixed immediately after the owner's correction: "you 'fixed' the wrong thing. if the
theme is light the popups are dark. fix the mess you made." They were right that something was inverted. Both update-notice
passes had assumed `#toast`'s colour inversion was deliberate and only tuned the update popup
around it. The app's own normal notification (`body #toast` in `08-toasts.css`) was hard-coded
inverted: `#171717` surface / `#fafafa` ink in light mode, `#ededed` / `#171717` in dark mode.
So every formatting/receipt toast in a light app was a dark popup; the light fetching pill looked
inconsistent with the very notification it was supposed to echo, and the dark fetching pill
looked like the wrong theme in dark mode. That was the real light/dark mix-up.

**Shipped:** `body #toast` is now theme-native, exactly like every other popup: light mode gets
the soft `#fafafa` surface, `#171717` ink and `rgba(23,23,23,.1)` border with the menu shadow;
dark mode gets `#171717` surface, `#fafafa` ink and `rgba(255,255,255,.09)` border. The update
notice's fetching pill uses the same theme-native palette and anatomy, so in light mode both the
normal notification and both update beats are light; in dark mode all three are dark. The e2e
spec now asserts the fetching pill equals the real `#toast` in every measured property including
colour, in both themes. No other popup (`toast-popup`, break reminder, dialogs) was inverted —
they already used the theme tokens.

**Verification:** `e2e/update-toast.spec.ts` 3/3 (light, dark, reduced motion) with the normal
`#toast` compared property-for-property against the fetching pill; root typecheck, ESLint,
Prettier and the production build green.

---

## 23. The rule, stated plainly: popups are INVERTED against the app theme (2026-12-21)

**Owner: "popups in light mode should look like what the dark mode popups (toasts) look like
right now — and vice versa including the update popup. … white popups on white background does
not look good."** This is the final rule and supersedes the "theme-native" colour mapping in
§21/§22:

| App theme | Normal `#toast` (bold/italics/receipts) | Update fetching beat | Update ready card |
|---|---|---|---|
| **Light** | dark `#171717` pill, `#fafafa` ink | dark `#171717` pill, `#fafafa` ink | dark `#121212` card, `#fafafa` ink, light primary button |
| **Dark** | light `#ededed` pill, `#171717` ink | light `#ededed` pill, `#171717` ink | white `#ffffff` card, `#171717` ink, ink primary button |

Shipped:

- `public/css/vercel/08-toasts.css`: restored `body #toast` to the inverted palette (dark pill
  in a light app, light pill in a dark app), with the explanatory comment corrected so nobody
  "fixes" it back again.
- `src/ui/update-toast.css`: the ready card's token blocks swapped back to the inverted mapping —
  `#121212` dark tokens in the default (light app), white tokens under `body.dark`. The fetching
  pill already mirrors `#toast`'s inverted palette. The morph now stays within one polarity in
  both modes: light app `#171717` dark pill → `#121212` dark card; dark app `#ededed` light pill
  → `#ffffff` light card. No dark↔light inversion mid-morph, so the same-ink copy crossfades
  directly with no grey dead frame.
- `e2e/update-toast.spec.ts`: asserts the fetching pill equals the real `#toast`
  property-for-property (including inverted colours) in both themes, and pins the modern card to
  dark in the light app / light in the dark app. 3/3 green.

**The design principle, recorded so it is not re-litigated:** transient popups carry the
*opposite* surface from the page. That is what makes them stand out without a backdrop — a white
card on the white editor barely reads, while the dark pill/card on the light UI is unmistakable,
and the light pill/card on the dark UI is equally clear. Both are monochrome and use the same
geometry, typography, radius and shadow family; only polarity flips with the app theme.

---

## 24. Offline is a state, not an exit (2026-12-22)

**Owner: "Going offline almost ALWAYS signs the user out… also how it LOOKS when its offline is
really bad too (instead of having an ugly yellow banner just make it a single icon with text that
tells the user they're offline)."** Plus: "Statistics and other things don't work offline."

**Diagnosis (current build — verified against the deployed one, not a stale PWA):**

- **"Signs me out":** an offline (or unreachable-server) boot fails `/api/me`, the engine parks
  in the retryable `error` state — and the cloud panel rendered the SIGN-IN form for it: a live
  session wearing a signed-out face (the `bt21-cloud-offline` evidence shot shows exactly this).
  Worse, nothing ever re-validated the stored token: the `online` listener only fired a sync when
  `currentUserId` was already set, so the app stayed "signed out" until a manual reload.
- **The "ugly yellow banner":** `.cloud-offline` — the panel's boxed amber notice. The icon and
  copy were right; the banner chrome (tinted block, border) read as a warning the state has not
  earned.
- **Stats offline:** the storage card's report cache lived only in memory — an offline boot hid
  the card entirely.

**Shipped (owner-directed in chat, 2026-12-22):**

- `src/cloud/sync.ts`: the session validation is extracted into `restoreStoredSession()`, and the
  `online` / `visibilitychange` recovery paths re-run it whenever a stored session exists but was
  never validated. A 401 remains the only answer that ends a session. New exported predicate
  `sessionAlive(status)` — a retryable error with an email IS a live session.
- `src/cloud/ui.ts` + `share-ui.ts`: every pane decision reads `sessionAlive`, so a
  live-but-offline session keeps the account pane (email row, status line "Offline — changes are
  safe on this device and will sync later."), the share inventory pane, and the Settings
  summary — never the sign-in form.
- `public/css/vercel/19-panels.css`: `.cloud-offline` restyled to the status-bar chip's own
  voice (09-pills.css) — one icon, muted text, no box, no amber. The signed-out+offline case
  keeps the notice: that form genuinely cannot leave the device, and the chip at the bottom of
  the editor still carries the app-wide signal.
- `src/cloud/usage.ts`: the last usage report persists per account in sessionStorage (the sync
  cursor's reload-survival pattern) and renders offline, marked "As of HH:MM".
- `e2e/offline.spec.ts`: new spec — signed in, then offline: the account pane stays, the
  sign-in form never appears; the network returning resumes syncing without a reload.

**Verification:** root typecheck, ESLint, Prettier, the unit suite (usage persistence specs
added) and the production build green locally; the e2e lane's arbiter is CI.

**The principle, recorded so it is not re-litigated:** the network's absence is a state the UI
names quietly (the chip, the status line) — never an error block, never a sign-out. Only the
server saying "no" (a 401) ends a session.

---

## 25. Export popup cleanup — consistency without corporifying (2026-12-24)

**Owner:** "focus on cleaning up the export popup. Its pretty inconsistent right now. Do NOT 'corporify' like you have some of the other ui's."

**Diagnosis (live Chromium screenshots across light, dark, mobile, empty, text, HTML, envelope card, and drawing PNG/SVG with selected elements):**

- **Stage-over-options collision when a drawing element is selected:** Selecting elements mounts `Only selected` above the 4 image rows (`Background`, `Dark mode`, `Embed scene`, `Scale`), making the options block taller. `.export-center-stage` held `min-height: 224px` while `.export-center-preview` shrank inside `.export-center-main`, causing the stage box to spill downward over `.export-center-options` (hiding `Only selected` on desktop and covering two rows + clipping the filename field on mobile).
- **Floating rail divider:** `.export-center-body` carried outer padding while `.export-center-foot` carried `margin-top: 16px`, leaving the `.export-center-rail` vertical hairline floating with 16px gaps above and below instead of spanning edge-to-edge between the header and footer borders like Settings and Shortcuts.
- **Harsh & split focus outlines (`02-base.css` bleed):** Global `body :focus-visible` / `body.dark :focus-visible` rules drew a heavy 2px black/white box around the initially focused format chip and around only the left half of `.export-center-name-row` (leaving the attached `.ext` suffix outside the focus ring).
- **Mixed control geometry & typography in Options:** Switches sat on the left (`[toggle] Label`) while `Scale` sat on the right (`Label [1× 2× 3×]`) with mismatched muted `13px` type, an unrequested all-caps `OPTIONS` eyebrow, and a dark active `1×` segment that sank into `#1a1a1a` on `#111`.
- **Dark-mode surface inversions & text contrast:** Selected rail chips blended into `#111111`, `.export-center-stage-file` inverted against the stage fill, `.export-center-card-glyph` / empty tiles sank instead of elevating, and `.export-center-stage-text` rendered in muted gray while `.export-center-stage-html` rendered in full ink.
- **Stage vertical jump & empty dead band:** `Plain text`, `Markdown`, `PDF`, `DOCX`, and `HTML` duplicated each format's rail description in `.export-center-stage-note`, shifting the stage height by ~26px between tabs; on desktop, `.export-center--bare .export-center-stage--empty` collapsed to `112px` above an empty gap.
- **Mobile footer crush (`<= 700px`):** `door` + `Copy to clipboard` + `Export` sat on one row, crushing the import prompt into a tall narrow column beside the buttons.

**Shipped (preserving the Finder-tile rows, monochrome hairlines, note subheading, checkerboard stage, and quiet door — zero corporate chrome):**

- `src/ui/export-center.ts`: `renderToggle()` now renders `text` left and toggle `input` right (`align-items: center`), matching `Scale` and Settings `.pref-row`; close glyph normalized to `15×15`, `stroke-width="1.8"`.
- `src/download-menu.ts`: removed the redundant stage caption duplicates (`Markdown`, `PDF`, `DOCX`, non-empty `HTML`), reserving `stageNote` for rendering-in-flight, error hints, and empty-HTML guidance.
- `src/ui/export-center.css`: wrapped options + filename in `.export-center-settings { flex: none }`, set `.export-center-preview { flex: 1 1 auto; min-height: 160px }` and `.export-center-stage { flex: 1 1 auto; min-height: 0 }` so the preview flexes cleanly without overlapping options; made `.export-center-rail` flush from header to footer hairline; replaced harsh `02-base.css` outlines with Settings' subtle `2px` `--vz-border-strong` focus ring; joined `.export-center-name-row` into one unified control with `:focus-within` halo across stem + `.ext`; removed the `OPTIONS` eyebrow and aligned switches/Scale typography & dark-mode surface hierarchy (`--vz-bg-hover` / `--vz-bg-subtle` + `--vz-border-strong`); kept desktop empty stages filling their preview zone and stacked the mobile footer (`flex-direction: column-reverse`) with a horizontal rail divider.

---

## 26. Music player bottom bar & animation cleanup (2026-12-26)

**Owner:** "The bottom bar of the music section has started to get crowded and a bit broken after recent updates. Fix up the animations and clean it up."

**Diagnosis (live Chromium screenshots & WebM animation captures across `1440×900`, `920×900`, `768×900`, and `390×844` in light & dark, idle / buffering / playing / crossfade / sleep timer armed / mini player):**

1. **Mobile bottom bar total collapse (`390×844`):** `@media (max-width: 767px)` kept `main` and `side` side-by-side (`"main side" / "center center"`). Once `.mp-pb-side` accumulated Sleep + live countdown + Mute + Volume slider + Crossfade `<select>` (~300px), `.mp-pb-main` collapsed so the track title, artist, heart, and add buttons disappeared (`0px` width) and the Sleep moon overlapped the album artwork box; `#mpSleepMenu` also stayed right-anchored off the left edge when moved, and `#mpToast` (`bottom: 146px`) sat too low above the taller bar.
2. **Tablet collision (`768–919px`):** At `768px`, the 3-column grid collided — `.mp-pb-side`'s Sleep moon overlapped directly onto `#mpRepeat`, and the track title crushed down to a few characters.
3. **Desktop crowding & Crossfade `"resolve"` subtitle bug:** `minmax(140px, 1fr)` with wider volume/margins squeezed `.mp-pb-main` on compact desktop widths; `.mp-playerbar.is-buffering .mp-play` pulsed the entire play circle opacity to `0.52`; `.mp-eq span` animated layout `height` instead of compositor `scaleY` (and `.is-playing > .mp-eq span` failed to match `.mp-mini-eq` inside `.mp-mini-open`, leaving the mini-player equalizer frozen); and `syncPlayerBarCrossfade()` passed `'resolve'` as `loadingText` into `syncPlayerBarFree()`, displaying `"resolve"` instead of the artist name during crossfade.

**Shipped (preserving Padify's monochrome `.mp-*` tokens & layout rhythm):**

- `public/css/vercel/21-music-player.css`:
  - Balanced `.mp-playerbar` (`minmax(0, 1fr) auto minmax(0, 1fr)`, `gap: 12px`, `min-width: 256px` center, `60px` volume slider, crisp hairline-divided `.mp-xfade`) so both sides stay roomy and collision-free on desktop (`>=920px`).
  - Fixed the responsive cascade: added a clean 2-row tablet layout (`@media (max-width: 919px)`: `"main side" / "center center"`, toast `bottom: 136px`) and a structured 3-row mobile dock (`@media (max-width: 767px)`: `"main" / "center" / "side"` with top-hairlined utility row, flexible volume fill, left-anchored `#mpSleepMenu`, and toast `bottom: 196px`).
  - Upgraded playback & control motion: switched `.mp-eq span` to compositor-only `scaleY()` from `bottom center` with staggered organic periods, fixed the selector to animate `.mp-mini.is-playing .mp-mini-eq span`, replaced the blinking `.mp-play` opacity pulse with a crisp rotating outer arc on `.mp-play::after` and `#mpMiniPlay::after`, revealed `.mp-pb-eq` during `.is-buffering`, and added subtle thumb scale/ring, `@keyframes mp-art-in`, `mp-menu-in`, `mp-mini-in`, and `mp-heart-pop` micro-interactions (all respected under `prefers-reduced-motion: reduce`).
- `src/features/music-player/index.ts`: removed the stray `'resolve'` third argument in `syncPlayerBarCrossfade()` so crossfading tracks display `trackArtistNames(track)` truthfully.

**Verification:** Verified live via headless Chromium (`1440×900`, `920×900`, `768×900`, `390×844` light & dark, idle / buffering / playing / crossfade / mini-player / sleep & playlist popovers + `.webm` video recording) with zero overlap, zero horizontal overflow, and zero console/page errors.

---

## 27. Tab-close trash receipt & History/Snapshots/Trash sheet opening (2026-12-27)

**Owner:** "the trash animation doesn't look right(when a tab is closed) and its a bit broken Please fix that / The snapshots/history/trash menu opening also needs some work fix that too it looks horrible"

**Diagnosis (live Chromium `.webm` frame extraction & layout captures across `1440×900` light/dark and `390×844` mobile):**

1. **Broken tab-close trash receipt (`#snapshotsButton.is-trashed`):** `.snapshots-icon-trash` used an asymmetric non-square `width="18" height="21" viewBox="0 -5 24 28"` SVG without `overflow: visible`, so mobile rules forcing `.icon-container a svg` to `16×16` / `15×15` squashed it vertically; the lid detached and floated straight upward while the falling sheet dropped right through the open lid and shrank to `scale(0.1)` across the front bars, reading as an unreadable red pixel cluster; and `TRASH_FLASH_MS = 2400` left a ~750ms dead static red bin tail after animations ended.
2. **Ghostly/flashy History/Snapshots/Trash sheet opening (`#snapshotsModal`):**
   - Bootstrap `.fade` on `.modal.fade.snapshots-sheet-host` transitioned host `opacity: 0 → 1` over `150ms` while `.snapshots-sheet` slid in, making the entire 460px sheet semi-transparent so the topbar icons, editor text, and word-count capsule bled straight through the sheet header and body.
   - `05-dialogs.css` lacked a transition on `.modal-backdrop.fade` and collided in specificity with `body.dark .modal-backdrop`, snapping the backdrop opaque on frame 0 (especially in dark mode).
   - `openSheet()` in `src/snapshots.ts` called `openModal()` before `this.renderRows()`, leaving frame 1 with stale/empty DOM that rebuilt mid-slide.
   - Inside the sheet, horizontal gutters drifted (`22px` / `14px` / `20px` / `18px`), `.snap-search` had `border-color: transparent` (invisible resting boundary in light mode), `.snap-seg` and `.snap-view` had transparent tracks with only the active button boxed, and on `<= 640px` phones `.snap-foot` jammed `.snap-foot-count` beside `Delete this note's versions`.

**Shipped:**

- `src/ui/topbar.html`, `public/css/vercel/03-topbar.css`, `src/trash-flash.ts`, `src/trash-flash.test.ts`:
  - Normalized `.snapshots-icon-trash` to square `18×18` (`viewBox="0 0 24 24"`, `overflow: visible`), added `#snapshotsTrashMouthClip` at `y=8.4` so the falling sheet disappears cleanly behind the front rim, and refined lid/can/paper geometry (`1.8` stroke matching sibling topbar icons).
  - Re-choreographed the 1.32s sequence (`TRASH_FLASH_MS = 1320`): lid hinges wide (`-78deg` around `(4.5, 8.5)`) completely clear to the left while the dog-eared sheet drops cleanly into the right side of the mouth (`cubic-bezier(0.35, 0.05, 0.85, 0.9)`), lid snaps shut with settle catch, can settles `0.8px`, and clock returns cleanly with no frozen tail.
- `src/snapshots.ts`: `openSheet()` now calls `this.renderRows(...)` before `openModal(...)` so frame 1 paints the live subtitle, active segment, and cached timeline/trash rows immediately.
- `public/css/vercel/05-dialogs.css`, `public/css/vercel/11-snapshots.css`, `public/css/vercel/17-accessibility.css`:
  - Kept `.modal.fade.snapshots-sheet-host` at `opacity: 1` (`transition: none`) and slid `.modal-dialog.snapshots-sheet` from `translate3d(100%, 0, 0)` to `translate3d(0, 0, 0)` over `260ms cubic-bezier(0.22, 1, 0.36, 1)` — completely opaque from frame 0 with zero topbar/editor bleed-through.
  - Added specificity-clean `.modal-backdrop.fade` transitions (`220ms` in / `150ms` out) in light and dark themes, honored under `prefers-reduced-motion: reduce`.
  - Unified `20px` horizontal gutters, added a crisp `--vz-border` resting hairline on `.snap-search`, gave `.snap-seg` and `.snap-view` cohesive `32px` `--vz-bg-subtle` tracks with hairline borders, and wrapped `.snap-foot` cleanly on `<= 640px` phones.

**Verification:** Verified live via headless Chromium (`1440×900` light & dark frame-by-frame `.webm` captures + `390×844` mobile layout check, `0` console errors/warnings, `scrollWidth === innerWidth`) plus unit/lint/typecheck/build checks (`src/trash-flash.test.ts` added).
---

## 28. Reminders (tasks) hub — scrapped and rebuilt (2026-12-28)

**Owner:** "Currently the tasks menu is very much broken and has horrible ui/ux. I have decided to scrap it completely and replace it with an entirely new design. you are in charge of making it."

**Diagnosis (live Chromium screenshots: hub views, note page, calendar day/week/month, quick-add NL preview, inline editor, dark, phone; plus DOM probes):**

1. **The date popover is invisible (the worst one):** clicking the quick-add's or a row's `Date` chip opens `.tk-when` DOWNWARD from the top of the page into `overflow:hidden` hosts (`#note:has(>.tkp)`, the hub's scroll well). Measured `y=906` in a 900px viewport — the picker renders entirely clipped. The feature's core action reads as a dead button.
2. **Month grid drops adjacent-month events:** a task due Jan 1 renders an empty Jan 1 cell in December's grid (`tkcal-events` empty) — tasks visibly "disappear".
3. **The rail dead-ends on the calendar:** the desktop rail stands down on the calendar page by design, so the only exit is a small back arrow; the destinations that opened the page vanish the moment it opens.
4. **Fragmented navigation:** three competing sidebars across the feature (the hover rail, the calendar's own sidebar, the notes rail narrowing under `tasks-rail-on`) — the same list of six destinations painted in three different grammars.
5. **Bare/broken view furniture:** the Completed view still shows the quick-add + target chip; empty states hug the top-left with dead space below; the year page is twelve near-empty grids; hover-to-expand rail affordances are undiscoverable at rest.
6. **QA-documented defects carried in:** calendar "+ Add" historically hijacked the editor into a new note (fixed once via background notes — the rebuild keeps the fix as the only path); renamed lists left stale tab titles (fixed at the surface in the meantime — the rebuild keeps the rename-through write).

**The rebuild (one page, one sidebar, one calendar):**

- **One shell replaces three.** `#tasksHub` is now a two-pane Reminders page: a persistent left sidebar (search; Today/Scheduled/All/Flagged/Completed with counts; My Lists from the task notes, color dots; the Calendar card with today's date badge) and the view pane. The hover rail (`#taskRail`, `rail.ts`) and the calendar's private sidebar are deleted — their jobs are the sidebar's now. While the hub is open (`body.tasks-hub-open`) the notes rail stands down so the page spans the app; closing hands the stage back.
- **Popovers portal out of the clipping traps.** A body-level `#tkhPortal` hosts the when-picker, the move menu and the target menu; anchoring is `fixed` off the trigger's rect with flip-up when the space below is short. The note page's controller shares the helper, so the same bug dies on the note page too.
- **The calendar is a view, not a second app.** Month grid + a selected-day agenda panel. Adjacent-month cells keep their events (muted); a cell click selects its day; the agenda lists the day's reminders as the same real rows every view wears, with an inline quick-add that files into the target list dated to the day — no editor hijack, no hour-ruling drag planes. The Day/Week/Year hour grids (and their drag geometry) are retired with the page that hosted them.
- **Rows stay the rows.** The task row markup (`rows.ts`), the inline editor, the quick-add with NL dates, origin chips and the completed-collapse are unchanged in behavior — the note page and every hub view keep speaking the same grammar, now against a shared sidebar instead of three navs.

**Verification:** live Chromium against the dev server across desktop/phone, light/dark, all views + calendar interactions + popovers; unit suite, typecheck, lint, format and production build green; the tasks e2e spec re-based onto the new markup.

---

## 29. Reminders rebuild — the vision pass (2026-12-28, same day)

The rebuild shipped §28; this pass is the screenshot-driven polish round on top of it.
Method: 19 live captures (desktop light/dark × views/states, phone 390px) through a vision
model in three batches (desktop light, interaction states, dark + phone), every claimed
defect re-verified against the full-res pixels before touching code, then a second vision
pass to confirm the fixes and hunt regressions.

**Confirmed and fixed:**

1. **The portal popovers painted with no surface at all.** `#tkhPortal` sits at body level,
   outside every `.tk-scope`, so `.tk-when`/`.tk-menu` resolved every `--tk-*` token to
   nothing — computed style showed `background: transparent`, `border-style: none`. On the
   white page the when-picker was a floating smudge of text (the "flat, invisible popover"
   the review flagged). Fix: the portal mounts with the `tk-scope` class (markup.ts, and the
   fallback creator in portal-popover.ts) — one line, repairs every tasks popover in both
   themes. Surface upgraded to radius 12 + a two-step contact/ambient shadow; presets became
   real tappable cells (quiet fill, hover, full-strength ink) instead of ghosted gray pills.
2. **Two alignment grids in the list views.** The head's title sat at the pane's left edge
   while the quick-add, rows and dates rode a centered 760px measure — "Today" stranded 200px
   away from its own content. Fix: `.tkh-head` now rides the same measure (+ its own inline
   padding) and `.tkh.is-calendar` opts back out — the calendar's month title and Today/prev/
   next belong to the grid's full-bleed edges.
3. **Counts as footnote superscripts.** A bare gray "1" beside a 22px bold title. Fix:
   `.tkh-count` wears the sidebar's badge grammar (chip pill, `:empty` collapses).
4. **"TODAY" repeated under "Today"** (and "Flagged" under "Flagged"). Fix: a lone section
   whose heading equals the page title renders headless (`hub.ts`); Overdue/Today splits and
   the per-list All grouping untouched.
5. **Calendar chips shouted.** Solid saturated blue slabs with no dot, and on a 390px phone
   the ~50px cells clipped labels mid-glyph ("9 AM" → "9 AN") or ellipsized to "C…". Fix:
   desktop chips wear the list color as a tint (16% mix over card, darkened text mix, the
   full-strength color moved into a leading dot); below 640px chips become plain dots (+ "+N")
   — no truncated text anywhere, the day pane under the grid carries the words.
6. **The sidebar's Calendar icon wore danger red** for no semantic reason — red is the
   overdue/today color. Now the shared accent.
7. **Search results didn't show the match.** The query's letters now highlight inside result
   titles (`<mark class="tk-hl">`, accent tint). The highlight is DOM text-node surgery on the
   already-escaped render — the raw query never re-enters any template.
8. **Phone touch targets.** ≤820px: completion circles 24px, row tools 32px, chip buttons and
   the Add pill taller, nav rows and the popover's day cells up to ≥40px.
9. **The drawer's scrim was a whisper** (0.32 against a white page — read as a rendering
   accident). 0.45 now; the drawer reads as a modal layer.

**Verified fixed, left alone (taste, not defect):** the day pane's red "28 · Monday" (the
today semantic is deliberate and consistent with the grid's today badge), the list-colored
note-page titles, the quick-add's always-visible Date/Flag chips (hiding them breaks the
direct-click affordance the e2e and muscle memory rely on).

**Verification:** all 27 tasks e2e green, 2881 unit tests green, typecheck/lint/format green;
second vision pass over the re-captured set confirmed each fix and found no high-impact
regression (desktop light + dark, phone; the flagged "pay rent date mismatch" was the model
miscounting the grid's last row — the chip sits on Jan 1, a Friday, matching "Fri 3:00 PM").

## 30. The calendar restored — the Day/Week/Month/Year pages come back (2026-12-28)

**Owner call, same day as §28:** the calendar is its own feature, not part of the scrapped
tasks menu. The rebuild had folded it down to a month grid + agenda (§28's "calendar as a
view"); the full iCloud-style pages return as they were — the owner will polish them
separately.

What came back, unchanged: the Day sheet (hour ruling, All-Day band, the red now-line, real
rows on the sheet), the Week columns (chips at their hours, cross-day drag), the Year spread
(twelve little months, zoom-into-Month), drag-retiming with the minute bubble, double-click a
bare hour to file a reminder, the page's own right sidebar (list checkboxes, the day
inspector, the mini month), and the page's own toolbar (back arrow, the big label, the mode
control, prev/Today/next).

What the restoration keeps from the rebuild: the doors and the plumbing. The topbar corner
button and the notes rail's head chip still open the calendar (both survived §28); the hub's
sidebar is the feature's whole navigation, so it STAYS on the calendar page — the page's own
inspector sits at the opposite edge (two sidebars, two jobs). On desktop the hub head stands
down (the big month label is the heading, §28's old rule); phones keep the head for the
drawer button. The page renders into the hub's dedicated #tkhCalendar pane, so the hub's
delegated row handlers still serve the day pane's rows; the popover portal (§27/§28's
clipping fix) covers the calendar's inline quick-add and every popover the page paints.

Restoration mechanics, for the record: `calendar.ts` is the pre-rebuild module with three
adaptations (renders into #tkhCalendar, takes the hub's quick-add hook at init, header
updated); `22-tasks.css` section 12 is the pre-rebuild block wholesale, plus a re-aimed
is-calendar shell block and the old 1020px fold (the hub sidebar now shares the row); the
calendar e2e describe is the pre-rebuild block (16 tests) with the door opener the §28 spec
already used. Gates: 2883 unit green, 35/35 tasks e2e green, the affected-surface batch
(probe-geometry, note-types, checklists, editing, context menu, back-nav) green,
typecheck/lint/format/build green. Vision pass over month/day/week/year in light, plus
phone width: pages paint, chips tint, the now-line sits in the current hour, the sidebar
sweeps hidden lists, drag-retime lands.

## 31. Visual overhaul — hub chrome, inline editor, calendar & mobile polish (2026-12-28)

**Owner request:** comprehensive visual refinement across the tasks/Reminders surface
following §28–§30, verified against live headless screenshots (light, dark, 390px mobile).

**Defects found and fixed:**

1. **Unstyled `#tkhTarget` target-list selector:** lacked any CSS rules (cramped dot + name +
   caret jammed against input placeholder), rendered as a `<span>`, and accumulated stale
   `tk-c-*` classes on list switch. Converted to a semantic `<button type="button"
   aria-haspopup="menu">`, styled with a right hairline divider, truncated name, chevron, and
   clean hover/focus states, and cleared prior color classes in `renderTargetChip()`.
2. **Closed mobile drawer shadow bleed:** `.tkh-side` sat offscreen at `translateX(-100%)`
   with `box-shadow` still painting a vertical gray seam down the left edge at 390px. Added
   `visibility: hidden; pointer-events: none` while closed (restored when
   `body.tasks-drawer-open`).
3. **Mobile calendar toolbar overflow & clipped month labels:** at 390px `Day | Week | Month |
   Year` clipped and pushed `< Today >` offscreen, and month cells truncated event pills to
   `"B…"`, `"C…"`. Restored a clean 2-row flex-wrap toolbar and dot-only chips (`<=640px`).
4. **Hidden adjacent-month events:** `calendar.ts` suppressed events on outside cells and
   CSS hid `.tkcal-day.is-outside .tkcal-events`, dropping cross-month reminders (e.g., Jan 1
   in December's grid). Restored muted adjacent-month chips (`opacity: 0.52`).
5. **Triple-nested inline editor & harsh focus rings:** `.tk-editor` floated detached below
   the hovered row with two more bordered inputs inside. Merged `.tk-task-wrap.is-editing`
   into one unified elevated card with soft borderless inner fields, and softened composer/
   field focus rings to subtle `--tk-ring` halos.
6. **Row right-edge misalignment & sorting:** permanently reserved `.tk-rowtools` width
   pushed due dates 56px left of the composer edge. Floated `.tk-rowtools` on the right edge
   on hover/focus-within (inline on `hover: none`), added subtle hairline row dividers, and
   sorted Today's timed reminders chronologically ahead of untimed items.
7. **Sidebar & count hierarchy:** aligned `#tkhCount` with the sidebar's active count,
   recessed `.tkh-side` to a tonal surface step, gave active nav rows subtle elevation,
   styled Calendar's date badge as a bordered mini-calendar numeral chip, softened section
   eyebrows from shouting uppercase, and normalized non-standard font weights.
8. **Calendar surface depth & Day view clarity:** introduced `--tk-cal-cell` and
   `--tk-cal-hairline` so dark mode reads with crisp layered depth instead of pitch black,
   softened selected-day/week washes (`4.5%` + crisp indicator line), refined chips with
   leading `::before` color dots (preserving exact `textContent`), slimmed the red now-line
   (`1.5px` + `6px` dot), renamed right sidebar eyebrow to `"Filter lists"`, deduplicated
   Day view's top-bar title (`monthLabel`) while adding a quiet count summary to the Day
   sheet header, stacked chips neatly in the narrow Day Inspector, and added a bottom scroll
   fade above `.tkcal-mini`.

## 32. Full visual redesign — studio palette, smart tiles, elevated cards & readable calendar (2026-12-28)

**Owner request:** bold visual pass beyond §31 across the Reminders hub, task list note page,
and Calendar (Day/Week/Month/Year), verified across light, dark, and 390px mobile viewports.

**What changed:**

1. **Tonal studio palette (light & dark):** replaced stark flat surfaces and pure `#000`
   dark mode with layered paper-studio light (`#fafafb` canvas, `#f3f3f6` sidebar, `#fff`
   elevated cards) and obsidian-charcoal dark (`#0c0c0f` canvas, `#101014` sidebar,
   `#15151a` cards, `#111116` calendar cells, translucent hairlines, `#f3f3f6` ink).
2. **2×2 smart-view summary tiles & contextual header:** grouped `Today`, `Scheduled`, `All`,
   and `Flagged` into a 2×2 tile grid (tinted circular icons, bold tabular counts, inverted
   active state with specificity-safe icon/count overrides), kept `Completed`, `My lists`,
   and `Calendar` cleanly underneath, and added live contextual subtitles (`#tkhSubtitle`).
3. **Elevated list cards & compact single-line rows:** wrapped primary hub sections and note
   pages in 12px single-elevation rounded cards with hairline row dividers, elevated the
   quick-add composer, moved `.tk-origin` inline beside due/flag chips, added section item
   counts, sorted timed reminders chronologically ahead of untimed items across Scheduled,
   and removed inherited `#note` / Easy Read padding around `.tkp` so note pages span
   edge-to-edge alongside a thin completion progress bar.
4. **Calendar legibility & layout balance:** slimmed the hub sidebar to `216px` in calendar
   mode, rebuilt `.tkcal-top` into a balanced 3-zone toolbar with a collapsible right
   inspector (`[data-cal-inspector]`, hidden below `1020px`), turned list filters into
   compact horizontal-wrap checkboxes, moved `.tkcal-mini` from Month into Day view to remove
   duplication and eliminate Day's empty sidebar void, allowed Month chips to wrap to 2
   readable lines on desktop (dot-only circles on `<=640px`), softened Today's highlight to a
   top red bar + subtle wash, stacked Week chips into 2-line architectural time blocks, styled
   Day rows as tinted schedule cards, and upgraded Year into 12 bordered cards with weekday
   initials, current-month highlight, and colored event dots.

**Verification:** verified in headless Chromium (`1440×900` light/dark across Note Page,
Today, Scheduled, All, Calendar Month/Collapsed/Week/Day/Year; `390×844` mobile Today,
drawer, and Month with `0px` horizontal overflow and zero console errors); CI-parity checks
and production build run after the final CSS tweak.

---

## 33. The Unicode picker — architecture audit + studio redesign (2026-12-30, owner-requested)

**Owner request:** "find and fix the architectural problems with the unicode menu and fix
them — it also needs to be visually redone." This section is the written analysis the §6
process asks for; the owner's own words are the approval, and what shipped follows at the end.

### 33.1 What the picker is today

`src/unicode/picker.ts` (1,110 lines) behind `#unicodePickerTrigger` and Ctrl/Cmd+Shift+O:
a Bootstrap-compatible modal (`unicode-picker-modal.html`, eager-mounted) with a search
header, a category rail (31 dataset categories + Favorites/Recent/All), a virtualized grid
(5,418 cards from the generated dataset), a detail rail, and a status/footer. Dataset
(`symbols-data.ts`, 538 KB) loads lazily. The behavior is pinned by two suites
(`picker.characterization.test.ts`, `picker-insert.test.ts`) — the external contract those
suites observe is preserved by everything below.

### 33.2 The architectural problems (all verified against the code)

1. **A 950-line closure monolith.** `initUnicodePicker` nests ~30 functions sharing ~30
   mutable closure variables: dataset load + index building, query normalization, filtering
   + the category-widening fallback, virtualization math + window rendering, four markup
   builders, keyboard navigation, a six-rung insertion ladder, favorites/recents
   persistence, clipboard fallbacks, modal lifecycle. No seam is importable or testable;
   the characterization suite can only observe the two exported methods.
2. **No single render path — the sequence drifts and has already bit.** The pipeline
   `applyFilters → setGridHeight → scrollTop=0 → renderWindow → renderDetail → renderStatus`
   is hand-assembled at six call sites (search debounce, clear, category click, detail
   category chip, `hidden.bs.modal` reset, keep-open recents refresh). The `hidden.bs.modal`
   site is missing `renderDetail` — and `shown.bs.modal` only calls `ensureReady`, which
   short-circuits when data is already loaded. **Reopening the modal shows a stale detail
   pane** (the symbol inspected before the close) while the grid resets to index 0. Same
   class of drift: `renderCategories()` is remembered by some sites, forgotten by others.
3. **The virtual window rebuilds the DOM on every scroll frame.** `scheduleRender` → rAF →
   `renderWindow` → `gridInnerEl.innerHTML = chunks.join('')` unconditionally: scrolling
   destroys and recreates every visible card (50–100 nodes) per frame, even when the row
   window is unchanged. Card positions derive from `flatIndex` (`row * columns + column`)
   and are therefore STABLE while scrolling — a slot pool makes scrolling O(entering rows),
   not O(window). This is the jank source on the older tablets the picker's own comments
   target.
4. **Layout knowledge duplicated between CSS and JS.** `measure()` scrapes `--ucp-card` /
   `--ucp-gap` from `getComputedStyle`, and `GRID_PAD = 12` re-states the CSS `padding: 12px`
   as a JS constant. The skeleton renders before any measure (columns defaults to 1, the
   `ResizeObserver` callback is gated on `ready`) — first open paints a single vertical
   column of 24 shimmer cards instead of a grid.
5. **The `fe0f` contract is dead end to end.** `UnicodeSymbol.fe0f` documents "Present (1)
   when an emoji variation selector should be appended on insert" — the generator never
   emits it (0 occurrences), and the picker never reads it. Text-presentation symbols
   (❤ ☀ ☂ ☎ … in Dingbats/Misc Symbols) insert monochrome in every editor that honors
   VS16. The repo already knows the answer: `emoji.generated.ts` carries 353 VS16-aware
   values.
6. **The widening fallback triple-scans the dataset per keystroke** (filter the base,
   probe globally with `symbols.some`, re-filter after widening) — one combined pass
   answers both.
7. **The insertion ladder is a god-function detail.** `insertSymbol` knows the TabManager's
   kinds, `insertTextIntoActiveNote`, the EditorPort, `document.execCommand`, and raw
   `Range` splicing + synthesized `input` events — every subsystem the port seam exists
   to hide, inlined into the picker (annotated, and pinned by `picker-insert.test.ts`,
   but structurally in the wrong layer).

### 33.3 The visual problems

The picker still wears the old flat Vercel palette (`--ucp-bg: #ffffff` light /
`#111111` dark) while the app moved on: §32's studio palette layers `#fafafb` canvas /
`#f3f3f6` sidebar / `#fff` elevated cards (light) and `#0c0c0f` / `#101014` / `#15151a`
(dark) with translucent hairlines and soft halos. Concretely:

- **A wall of boxes**: 5,418 bordered 86px cells with a 9.5px name (illegible) — every
  cell carries a 1px border, so the grid reads as noise, not a field.
- **Category glyphs are arbitrary first-members** — the chip icon is the first symbol of
  the category (¡ for Latin-1, ⌂ for Misc Symbols), so the rail's iconography answers to
  no system.
- **The 31-category rail is one flat list** — no grouping (Letters / Symbols / Emoji), no
  way to see the shape of the data.
- **Mobile (<860px) hides the detail rail entirely** — a bare glyph wall with zero
  context; the names disappear too.
- **The close button is the first tab stop** (the `.close` element precedes the title in
  the DOM, ordered only visually).
- Skeleton one-column bug (§33.2.4) above.

### 33.4 The redesign (owner-directed)

- **Palette**: the picker re-tokens onto the studio system — dialog is the elevated card
  (`#fff` / `#15151a`), the rail and grid recess to the sidebar/well steps
  (`#f3f3f6` / `#f2f2f5` light, `#101014` / `#1c1c23` dark), hairlines translucent,
  focus a soft halo (not a hard ring), radius 12px dialog / 8px tiles.
- **Cards**: borderless elevated tiles on the well; hover = lift + shadow; the active
  card inverts (ink fill, inverted text) — one unambiguous "you are here" mark. Name
  10px, one line, muted. Star stays gold and quiet.
- **Category rail**: grouped — Pinned (Favorites, Recent), All, then Letters / Symbols /
  Emoji section labels; curated per-category glyphs (a static map, not first-members);
  active row elevates onto a card chip. Counts as plain tabular numbers.
- **Detail rail**: glyph stage (recessed well), name, chips row (code point, HTML entity,
  category), Insert (primary) / Copy / Favorite. Mobile keeps a compact detail strip
  above the footer instead of losing the pane.
- **Header**: title + subtitle on the left, search field flex, close last in DOM order.
- **Footer**: status left, hints right (quiet), hidden on mobile as today.
- Reduced-motion respected (shimmer + transitions off); focus-visible halos on all
  interactive elements.

### 33.5 What shipped (2026-12-30 / 2027-01-01)

1. `docs`: this section (written analysis first, per §6).
2. `refactor(unicode)`: the monolith split into `data.ts` (dataset + indexes),
   `query.ts` (normalize/tokenize/filter + one-pass widening), `prefs.ts`
   (favorites/recents), `view.ts` (pure markup builders), `virtual-grid.ts` (the slot-pool
   windowing engine — scroll patches only entering rows, no `innerHTML` rebuilds),
   `insert.ts` (the insertion ladder behind one entry), and a thin controller `picker.ts`
   with ONE `refresh()` pipeline — which fixes the stale-detail-after-reopen drift by
   construction. External contract (ids, classes, status strings, keyboard map, insertion
   semantics) unchanged; both suites green untouched (full run 161 files / 2,898).
3. `fix(unicode)`: the generator derives `fe0f: 1` from UCD `emoji-data.txt`
   (`Emoji=Yes ∧ Emoji_Presentation=No`); 199 of 5,418 entries carry the flag; the picker
   appends U+FE0F on insert/copy while recents/favorites keep the base char. Regenerating
   exposed a STALE PIN: the checked-in table claimed Unicode 16.0.0 but already carried
   17.0 additions (U+20C1 Saudi riyal sign, U+1FAEF fight cloud, U+1FACD orca) — 16.0.0
   regeneration DROPPED nine characters. The pin is corrected to 17.0.0 (5,418-entry
   parity restored) and now names the real source.
4. The studio redesign per §33.4: `14-unicode-picker.css` rewritten onto the §32
   palette (recessed rail + well, elevated borderless tiles, inverted active card,
   soft halos, reduced-motion), the modal markup restructured (close last in DOM/tab
   order, title + subtitle, grouped rail with curated glyphs in `view.ts`), and the
   mobile detail strip added (`#unicodeMobileDetail` — the rail's compact stand-in
   below 860px; same markup, one shared click delegation).
   **Verification:** headless Chromium on BOTH the dev stack and the production
   build — light/dark 1440×900 and 390×844 mobile: 0px horizontal overflow, zero
   console errors, the detail strip fully inside the viewport (geometry-probed:
   star button right edge 373 < strip right 389), search highlighting, category
   grouping, empty states and the inverted active card all confirmed in the
   screenshots; e2e (`smoke`, `platform-shortcuts`, `offline` — the three specs that
   assert picker-adjacent chrome) 18/18 green; full unit suite 2,900 green.

---

## 34. One app, one language — the consistency audit (2027-01-01, owner-requested)

**Owner:** "every new change to padify is just adding to the slop mess or ruining something that
was already amazing — the visuals across the app are extremely inconsistent. We need to make
everything consistent and beautiful."

**Status (2027-01-02): IMPLEMENTED — the owner chose option A ("one language") from a
like-for-like screenshot pair of A and B; every step of §34.6 is on `main`.** Commits, in order:
`fix(links)`, `fix(tasks)`, `fix(unicode)`, `fix(css)` (halo alphas), `feat(tasks)`,
`feat(unicode)` (the A chrome), `refactor(css)` ×2 (radii, `--ease-pop`), `fix(dialogs)` (the
slate theme), `fix(css)` (type stacks). A probe over every open surface in both themes now finds
no element painting a value from any of the app's four dead palettes (Bootstrap blue, the cream
page, the slate dark theme, the studio greys). This section does not re-derive §1–§33; it
measures what they produced together.

### 34.1 Method

- **Static:** every stylesheet (`public/css/vercel/*`, `src/ui/*.css`, the drawing skin, the share
  page) — custom-property namespaces, hard-coded hexes, radii, focus treatments, type sizes,
  transition durations and easing curves.
- **Live:** 21 surfaces × light/dark at 1440×900 on the dev stack (editor plain/rich/markdown/
  drawing/task-list, the type menu, the tab menu, the brand menu, Settings, History, the Unicode
  picker, Export, Search, Music, the Reminders hub's five views and the calendar, a toast, the
  focus ring), plus computed-style probes for the values the screenshots can't prove.

### 34.2 The finding: the canonical language is intact and is the majority

Fifteen surfaces speak **one** language — the one `01-tokens.css` and `docs/UI-UNIFICATION.md`
define: flat white / pure-black surfaces, solid 1px hairlines (`#eaeaea` / `#262626`), one ink
(`#171717` / `#ededed`), monochrome 1.7-stroke glyphs, 6/8/12px radii, no shadows at rest, and
one inverted-popup rule (§23). The editor, the rail, the topbar, the type menu, the brand menu,
the tab menu, Settings, the History sheet, Export, Search, Music, the rich/markdown toolbars,
toasts and the confirm dialog all agree with each other. **This is the "already amazing" part;
nothing below touches its values.**

### 34.3 Two surfaces wear a second language

§32 gave the Reminders hub a "studio palette" and §33.3 copied it into the Unicode picker
("the app moved on" — it had not; only Tasks had). Each then grew its own token namespace with
its own values. Measured, the same five jobs:

| Job (dark) | Canonical `--vz-*` | Music `--mp-*` | Tasks `--tk-*` | Unicode `--ucp-*` |
|---|---|---|---|---|
| page | `#000000` | → canonical | `#0c0c0f` | `#0d0d12` |
| raised / card | `#111111` | → canonical | `#15151a` | `#17171d` |
| ink | `#ededed` | → canonical | `#f3f3f6` | `#f3f3f6` |
| hairline | solid `#262626` | → canonical | `rgba(255,255,255,.085)` | same |
| elevation | `--shadow-card` | → canonical | `--tk-elev` (own) | `--ucp-elev` (own) |
| focus (fields) | Settings' 3px halo, α .06 | — | same halo, α .07 | same halo, α .08 |
| radius | 6 / 8 / 12 | — | 7 / 10 literals | 8 / 9 / 10 literals |

The music player is the **correct pattern**: a scoped namespace that *aliases* the canonical
tokens (`--mp-bg: var(--vz-bg)`), so it is consistent by construction. Tasks and the picker
hard-code their values and do not even match each other in dark mode. In use this reads as:

1. **The hub is a different material under the same topbar.** Dark: the editor page is `#000`;
   opening Reminders makes the page `#0c0c0f` with a `#101014` sidebar and `#15151a` cards —
   the notes rail changes colour the moment the hub opens. The picker is a third material
   (`#17171d` slab over a `#0d0d12` well) floating over the black editor.
2. **Hue where the app has none.** The hub's summary tiles carry tinted icon rings (blue
   `--tk-blue` 14%, red, orange; `22-tasks.css:578–597`). The token file's first rule is
   "monochrome … no mixed hues"; the glyph family everywhere else is monochrome. (The blue box
   beside a list's name in the calendar's "Filter lists" is NOT chrome — it is the app's own
   styled box painted with the list's colour, data the user assigns, and it stays.)
3. **Shadow where the app uses hairlines.** The hub's cards and the picker's tiles float on
   `--tk-elev` / `--ucp-elev`; Settings, Export, History and Music are flat with a 1px line.
4. **An inverted active tile.** The hub's selected summary tile is a solid black (light) /
   white (dark) card — and the tinted ring survives inside it (a red clock on black). The app's
   selected-state grammar is the quiet fill (`--vz-bg-hover`) or the Export rail's ink flip on a
   *chip*, never a inverted *card*.
5. **A different focus ring, radius and easing** on both surfaces (table above).

### 34.4 The canonical layer's own debt (smaller, real, not a taste call)

- **Bootstrap blue sits under every anchor (a loaded trap).** The folded Bootstrap subset in
  `02-base.css` still carries `a { color: #337ab7 }` / `a:hover { color: #23527c }`. Measured
  live, every surface that opens already overrides it (the editor, dialogs, the markdown preview,
  dropdowns, toasts each re-colour their own anchors) — so it is latent, not visible: the next
  anchor without a container override turns blue. The one *visible* stray hue is the rich-text
  link chip's URL (`.rich-link-view`): it reads `var(--vz-link, #2563eb)` and `--vz-link` is
  defined nowhere, so it resolves to Tailwind blue-600 (`rgb(37, 99, 235)`) in both themes. The
  owner's link rule is already written in `18-markdown.css:402` ("links read through the
  underline … never through a new hue") — it was applied per surface instead of at the base.
  **Fixed:** `--link` is a token (ink, re-declared under `body.dark`), `--vz-link` aliases it, the
  chip reads it, and the app-owned layer of `02-base.css` overrides the subset's anchor colour
  with `inherit` (the vendored subset itself stays byte-identical — its content-hash pin in
  `architecture.test.ts` is the guard that said so).
- **Field-focus halos that drifted by a few hundredths.** The app has two deliberate focus
  treatments — the base 2px ink ring (`02-base.css`, buttons and rows) and Settings' soft 3px
  halo on fields (`13-settings.css`, α .06 light / .08 dark). The hub's and the picker's field
  halos are Settings' own pattern with different alphas (.07/.12 and .08/.14); they now take
  Settings' values.
- **Radius literals:** 4 / 5 / 9 / 10px appear beside the 6 / 8 / 12 scale.
- **Motion literals:** the token `--ease-out` is used once; a different curve,
  `cubic-bezier(0.16, 1, 0.3, 1)`, is hard-coded 16 times; durations split across
  100/120/140/150/160/180/200ms around the one `--dur-fast` token.

### 34.5 The decision the owner owns

The base fixes (§34.4) are not taste calls and proceed under any direction. The open question is
what "consistent" means for the two drifted surfaces:

- **A — One language (recommended).** Both surfaces keep their structure, copy, behaviour and
  DOM exactly (the sidebar + 2×2 summary + calendar pages, the quick-add and rows; the picker's
  grouped rail, grid, detail rail, mobile strip). Their *chrome* rejoins the app: tokens alias the
  canonical ones (the `--mp-*` pattern), glyphs go monochrome in the topbar's stroke family,
  cards and tiles go flat with hairlines (the grid stays borderless — §33.3's "wall of boxes"),
  the selected state takes the app's own grammar (the quiet fill on rows; the Export rail's
  ring-and-flip on tiles and cards), Settings' field halo, token radii. The list colours
  (`--tk-blue…teal`) stay — they are data the user assigns, not chrome.
- **B — Re-token only.** The two surfaces take canonical palette values so every black and white
  matches, but keep the tinted icon rings, the shadowed cards/tiles and the inverted active tile.
  Closes the palette split; the hub keeps its "studio" character.
- **C — Studio app-wide.** Promote the studio palette into `01-tokens.css` so every surface gets
  the tinted canvas and elevated cards. Not recommended: it re-themes the editor, rail, topbar,
  Settings, Export and History — the surfaces §34.2 found consistent — across twenty sheets.

### 34.6 The execution order (whichever direction; one concern per commit)

1. **Base:** bare anchors → ink; define `--link`/`--vz-link`; the Bootstrap blue and the Tailwind
   fallback leave the codebase. Smallest diff, removes the only stray hue in the canonical layer.
2. **Tasks hub** per the chosen direction (token aliases first, then the chrome).
3. **Unicode picker** per the chosen direction.
4. **The literal sweep:** radius literals → nearest token; the entrance curve becomes a token;
   **one focus grammar per element kind** (the base ring for buttons and rows, Settings' halo for
   fields). Intentional exceptions stay and are named in the commit (§23's inverted popups, the
   owner's 20px update toast, 999px pills, the voice bar's §8 geometry, the Excalidraw skin, list
   colours). Durations were deliberately **not** rewritten — they are tuned per animation and
   several specs sample their frames.

Each phase: the CI-parity gates (`SANDBOX_QUIRKS.md` §2), the specs that pin the touched
surfaces (`tasks`, `smoke`, `platform-shortcuts`, `offline`, `links`), and the §34.1 atlas
re-shot light/dark for a before/after check. Layout, copy, behaviour, DOM contracts and every
e2e selector are unchanged by design.

### 34.7 What the sweep found beyond the plan (2027-01-02)

- **The slate dark theme was still live.** `05-dialogs.css` carried the app's pre-token dark
  theme hard-coded — `#2d3748` surfaces, `#4a5568` borders, `#e2e8f0` text, Tailwind-blue
  switches (`#63b3ed`) and timer buttons (`#2c5282`). The vercel layer had replaced it surface by
  surface, but three rules still won in dark: a dark dialog's footer drew a light slate line
  instead of the `#262626` hairline, and its labels were a blue-tinted white. Measured before:
  `rgb(74, 85, 104)` / `rgb(226, 232, 240)`; after: `rgb(38, 38, 38)` / `rgb(237, 237, 237)`.
  The writing timer's chime label read the same palette's grey token. Those rules now use the
  tokens; the overridden rules and the dead token definitions are gone.
- **Two sheets declared their own font stack** (`system-ui` first — the same face as the app's
  only on macOS and Windows). They inherit now.
- **The music nav's `#151515`** (§14's trench fix) was the one off-token hex left in an otherwise
  canonical sheet; it takes the quiet step above a dialog card.

**The rule for the next surface, so this section does not need a successor:** alias the tokens
(`--mp-*` is the pattern), never restate their values; paint a selected state with the app's
grammar (the quiet fill on a row, the ring-and-flip on a tile); and run the legacy-value probe
before shipping — it caught a palette that weeks of per-surface fixes had left half-alive.
