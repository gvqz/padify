/**
 * The sheet kit — the one vocabulary every right-side timeline sheet
 * speaks. It was born the day the History sheet absorbed the trash: the
 * two features were the same shape wearing two outfits (a timestamped
 * copy of a note, carrying identity, shown on a day-anchored timeline,
 * with a restore and a two-step-arm destructive action), and every
 * difference between them was hand-copied — four arm/disarm machines,
 * two day groupers, two title/preview derivations, two full row
 * skeletons. The sibling look was enforced by comments; comments drift.
 *
 * The kit owns the shared bones:
 *
 *  • ROW — one model, one renderer. [clock][rail][what] grid, the
 *    title line (name + note chip + Current + the row's chip), one
 *    preview line, the optional diffstat, and an in-place detail card
 *    that owns the actions. Rows are PROVIDER-AGNOSTIC: the manager
 *    maps its data (a snapshot, a trashed note) onto the model and the
 *    kit does the rest — escaping, search highlighting, day runs,
 *    group trims, the accordion, the flash.
 *  • DAYS — one grouper, always anchored (a run of entries needs its
 *    Today / Yesterday / date label even when every entry is from
 *    today), rows newest-first, the rail's line breaking only at day
 *    boundaries.
 *  • CONFIRM — one two-step arm (tap arms, the label turns the
 *    question, the second tap commits, a click elsewhere or a few
 *    seconds of silence disarms). Every destructive button in a sheet
 *    — a row's Delete forever, the footer's Delete all / Empty trash —
 *    is an instance of this, never a dialog stacked over the sheet.
 *
 * The kit renders; it never decides. What a restore means, what a
 * purge sweeps, which rows exist — the provider's call, through the
 * model and the two callbacks (onAction, and the segment the manager
 * keeps for itself).
 */

// ---------------------------------------------------------------------------
// Escaping + highlighting
// ---------------------------------------------------------------------------

import { escapeHtml } from '../lib/escape';

/**
 * Escapes text, then wraps every literal match of the search term in a
 * <mark> — the eye needs to land on WHY a row answered the query. Both
 * the text and the term are HTML-escaped before matching, so the search
 * can never inject markup through the query.
 */
export function highlightMatches(text: string, term: string): string {
  const rawNeedle = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!rawNeedle) {
    return escapeHtml(text);
  }
  const re = new RegExp(rawNeedle, 'gi');
  let out = '';
  let last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const hit = match[0];
    if (hit.length === 0) break;
    out += `${escapeHtml(text.slice(last, start))}<mark>${escapeHtml(hit)}</mark>`;
    last = start + hit.length;
  }
  return out + escapeHtml(text.slice(last));
}

// ---------------------------------------------------------------------------
// Day anchoring
// ---------------------------------------------------------------------------

/**
 * The local calendar day a timestamp falls on, as 'YYYY-MM-DD'. Day
 * grouping keys on this — two entries on the same local day share a
 * header no matter how close to midnight they were taken.
 */
export function sheetDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * The day group's label: 'Today', 'Yesterday', else the calendar date
 * ('October 24', with the year appended when it is not this year — a
 * long-lived history can hold entries from previous years, and a bare
 * 'October 24' next to 'Today' would read as a recent day that simply
 * is not today). English only, matching every other string in the app.
 */
export function sheetDayLabel(timestamp: number, now: number = Date.now()): string {
  const date = new Date(timestamp);
  const nowDate = new Date(now);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  // Yesterday's start via the Date constructor, NOT startOfToday - 24 h:
  // calendar days run 23 or 25 hours on DST transitions, so the flat
  // subtraction mislabeled entries for an hour a year in every timezone
  // (the day after fall-back lost "Yesterday" for early-morning entries;
  // the day after spring-forward handed it to two-days-ago entries).
  const startOfYesterday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime();
  if (timestamp >= startOfToday) {
    return 'Today';
  }
  if (timestamp >= startOfYesterday) {
    return 'Yesterday';
  }
  const sameYear = date.getFullYear() === nowDate.getFullYear();
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

export interface SheetDayGroup<T> {
  key: string;
  label: string;
  rows: T[];
}

/**
 * The day runs a timeline renders — newest first (the caller's order),
 * one group per local day, ALWAYS anchored: a same-day history still
 * gets its 'Today' (a run of entries needs its label even when nothing
 * is older), and the anchor is real information the moment anything
 * from yesterday exists.
 */
export function sheetDayGroups<T extends { timestamp: number }>(
  rows: T[],
  now: number = Date.now(),
): SheetDayGroup<T>[] {
  const groups: SheetDayGroup<T>[] = [];
  for (const row of rows) {
    const key = sheetDayKey(row.timestamp);
    const current = groups[groups.length - 1];
    if (current && current.key === key) {
      current.rows.push(row);
    } else {
      groups.push({ key, label: sheetDayLabel(row.timestamp, now), rows: [row] });
    }
  }
  return groups;
}

/** The row's clock — HH:MM; the day header above it carries the day. */
export function formatSheetClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
}

// ---------------------------------------------------------------------------
// The row model
// ---------------------------------------------------------------------------

/** A chip on the title line — the trash retention countdown today. */
export interface SheetChip {
  text: string;
  /** Danger dress — the retention's last days. */
  danger?: boolean;
  /** Tooltip explaining what the chip counts. */
  title?: string;
}

/** The diffstat under the preview — a version's change against its predecessor. */
export interface SheetDelta {
  delta: number;
  unit: string;
}

// ---------------------------------------------------------------------------
// The line diff — what the detail card shows a version AGAINST
// ---------------------------------------------------------------------------

/** One aligned line of a diff. Context lines are shared text. */
export interface SheetDiffLine {
  kind: 'add' | 'del' | 'ctx';
  text: string;
}

/** A run of lines the card collapsed away — unchanged context, or the
 *  tail of a change run too long to read at a glance. */
export interface SheetDiffGap {
  kind: 'gap';
  count: number;
  /** What the folded lines were: shared context (default), removals,
   *  or additions — the note the row renders says so. */
  tone?: 'ctx' | 'del' | 'add';
}

export type SheetDiffEntry = SheetDiffLine | SheetDiffGap;

/** The diff a version's detail card renders, previous → current. */
export interface SheetDiff {
  entries: SheetDiffEntry[];
  added: number;
  removed: number;
  /** The rendered body stopped at the line cap. */
  truncated: boolean;
}

/** Any side larger than this declines the diff — the LCS table is
 *  O(n·m) and the card is a glance, not a merge tool. The caller falls
 *  back to the full text. */
const DIFF_MAX_SIDE_LINES = 600;

/** Unchanged lines kept on each side of a change run. */
const DIFF_CONTEXT = 2;

/** Rendered lines the card holds before it truncates. */
const DIFF_RENDER_CAP = 160;

/** How many consecutive same-kind change lines render before the run
 *  folds its tail into a counted note. A whole-note replacement is a
 *  wall of one color — the card is a glance, and Copy still carries
 *  every line out. Twelve lines: the run's shape reads, the fold note
 *  and the additions after it stay inside the card's 240px window. */
const DIFF_RUN_CAP = 12;

/**
 * The line diff of two readable projections — additions and deletions
 * aligned against their shared lines (longest-common-subsequence on
 * lines; word-level granularity is a merge tool's job, and this is a
 * card). Null when the texts share every line (nothing to show — the
 * caller renders the full text instead) or when either side is too
 * large to diff honestly.
 *
 * Pure and exported: the unit tests pin the alignment, the collapse
 * and the caps without the manager's DOM wiring.
 */
export function sheetDiff(oldText: string, newText: string): SheetDiff | null {
  const a = oldText === '' ? [] : oldText.split('\n');
  const b = newText === '' ? [] : newText.split('\n');
  if (a.length > DIFF_MAX_SIDE_LINES || b.length > DIFF_MAX_SIDE_LINES) {
    return null;
  }

  // The LCS table, bottom-up. Int32Array over a sparse structure: a
  // 600×600 worst case is 1.4MB that dies at the end of this call.
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const table = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] =
        a[i] === b[j]
          ? table[(i + 1) * w + j + 1] + 1
          : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }

  // Walk the alignment: on a tie the deletion leads (the old text's
  // line leaves before the new one arrives — the order every diff
  // reader already knows).
  const ops: SheetDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'ctx', text: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) {
      ops.push({ kind: 'del', text: a[i] });
      i++;
      removed++;
    } else {
      ops.push({ kind: 'add', text: b[j] });
      j++;
      added++;
    }
  }
  while (i < n) {
    ops.push({ kind: 'del', text: a[i] });
    i++;
    removed++;
  }
  while (j < m) {
    ops.push({ kind: 'add', text: b[j] });
    j++;
    added++;
  }

  if (added === 0 && removed === 0) {
    // Same lines: the difference lives below the line level (a type
    // switch, a drawing whose bytes moved without its text). The card
    // has nothing to say that the full text doesn't say better.
    return null;
  }

  // Long same-kind runs fold their tails FIRST — 37 straight deletions
  // become the first DIFF_RUN_CAP and a counted note. Folding before
  // the context pass keeps every count honest (a fold applied after a
  // render-cap truncation would undercount the tail it summarizes).
  // The stat above the body already speaks the whole truth (+2 −37);
  // the body is for the eye, and the eye wants the shape, not the wall.
  const stream: SheetDiffEntry[] = [];
  let runKind: 'add' | 'del' | null = null;
  let runLen = 0;
  const foldRun = (): void => {
    if (runKind && runLen > DIFF_RUN_CAP) {
      const excess = runLen - DIFF_RUN_CAP;
      stream.length -= excess;
      stream.push({ kind: 'gap', count: excess, tone: runKind });
    }
    runKind = null;
    runLen = 0;
  };
  for (const op of ops) {
    if (op.kind === 'add' || op.kind === 'del') {
      if (op.kind !== runKind) {
        foldRun();
        runKind = op.kind;
      }
      runLen++;
      stream.push(op);
    } else {
      foldRun();
      stream.push(op);
    }
  }
  foldRun();

  // Collapse the context: keep ±DIFF_CONTEXT lines around each change
  // (a folded gap counts as context — it exists to summarize, and only
  // beside its run), fold longer unchanged runs into a counted gap.
  // The card is a window onto WHAT MOVED, not a reprint of the note.
  const keep = new Array<boolean>(stream.length).fill(false);
  let lastChange = -1;
  for (let k = 0; k < stream.length; k++) {
    if (stream[k].kind !== 'ctx' && stream[k].kind !== 'gap') {
      for (
        let c = Math.max(0, k - DIFF_CONTEXT);
        c <= Math.min(stream.length - 1, k + DIFF_CONTEXT);
        c++
      ) {
        keep[c] = true;
      }
      lastChange = k;
    }
  }
  // A change near the head or tail can leave trailing kept context
  // beyond the last change — trim it so the card ends where the story
  // does (context exists to orient a change, not to pad it).
  const keepEnd = Math.min(stream.length - 1, lastChange + DIFF_CONTEXT);

  const entries: SheetDiffEntry[] = [];
  let rendered = 0;
  let truncated = false;
  let gapRun = 0;
  const flushGap = (): void => {
    if (gapRun > 0) {
      entries.push({ kind: 'gap', count: gapRun });
      gapRun = 0;
    }
  };
  for (let k = 0; k <= keepEnd; k++) {
    if (!keep[k] && stream[k].kind === 'ctx') {
      gapRun++;
      continue;
    }
    if (!keep[k] && stream[k].kind === 'gap') {
      // A fold note outside the kept window: its run's survivors were
      // also dropped, so the note would summarize lines the card never
      // shows — drop the note with them.
      continue;
    }
    flushGap();
    if (rendered >= DIFF_RENDER_CAP) {
      truncated = true;
      break;
    }
    entries.push(stream[k]);
    rendered++;
  }
  return { entries, added, removed, truncated };
}

/** The card's when-line — the compact clock a gallery has room for.
 *  Today keeps the clock (the day is trivial); another day keeps the
 *  day; another year drops the clock and names the year. The full
 *  timestamp stays on the row's detail card — the card is a glance,
 *  and a gallery of glances cannot afford “Trashed Nov 11, 2026,
 *  12:03 PM” next to the chip it has to share a line with. */
export function formatCardWhen(timestamp: number, now: number = Date.now()): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) {
    return `Trashed ${formatSheetClock(timestamp)}`;
  }
  const sameYear = date.getFullYear() === today.getFullYear();
  const day = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  return `Trashed ${day}`;
}

/** The diff card's caption — who the version is diffed against. */
export interface SheetRowDiff {
  diff: SheetDiff;
  /** 'Changed since Nov 8, 4:12 PM' — the previous capture's clock. */
  caption: string;
}

export interface SheetRowAction {
  /** The action id the provider's onAction receives. */
  kind: 'restore' | 'copy' | 'delete' | 'compare' | 'view' | 'compare-cancel';
  label: string;
  title?: string;
  /** An action's own operand (a snapshot id to restore inside a compare
   *  card, the note id behind a directory row) — data-sheet-payload. */
  payload?: string;
}

/** One side of a compare card. */
export interface SheetCompareSide {
  /** The side's heading: title + when (and the note's name, in All notes). */
  label: string;
  /** The side's readable text — Copy rides it, the card shows the diff. */
  text: string;
  /** The side's page picture — a drawing's scene, when it has one. */
  thumb?: SheetThumb;
  /** The side's kind label ('Rich Text', 'Drawing', …). */
  kindLabel: string;
}

/**
 * The compare card's payload — an ARBITRARY pair (A → B), not the
 * predecessor chain the row diff rides. Same grammar as the row diff
 * (additions/removals with folded runs and counted gaps), plus the two
 * sides' pictures for the kinds whose truth is visual (drawings compare
 * side-by-side, not line-by-line) and both sides' restore/copy handles.
 */
export interface SheetRowCompare {
  a: SheetCompareSide;
  b: SheetCompareSide;
  /** The line diff of the readable texts — null when there is nothing to
   *  diff (a drawing pair with no text elements, identical lines). */
  diff: SheetDiff | null;
  /** The signed shape/word/task delta — the commit-log unit, A → B. */
  delta?: { delta: number; unit: string };
}

/**
 * One timeline row, provider-agnostic. Everything is PLAIN TEXT — the
 * kit escapes (and highlights) at render, so no caller can smuggle
 * markup in, and every row kind gets the same treatment for free.
 */
export interface SheetRowModel {
  /** Unique row key (dataset.rowKey) — the provider's stable id. */
  key: string;
  timestamp: number;
  title: string;
  /** The source note's NAME, when the row has one worth showing. */
  noteChip?: string;
  preview?: string;
  /** Title-line chip after Current. */
  chip?: SheetChip;
  current?: boolean;
  /** A trash row: the rail dot dresses danger, the row never wears Current. */
  trash?: boolean;
  delta?: SheetDelta;
  /** The detail card's readable text (the kit caps it). */
  detailText?: string;
  /** The detail card's meta segments — [full date, type label]. */
  detailMeta?: string[];
  /** Where the action lands, spelled before the click. */
  hint?: string;
  actions?: SheetRowAction[];
  /** The line diff against this row's predecessor — when present it
   *  REPLACES the full text in the detail card: the card answers “what
   *  changed here?”, and Copy still carries the whole version out. */
  diff?: SheetRowDiff;
  /** The gallery page's PICTURE face — a drawing grave's scene
   *  projected to inline SVG by the drawing domain's pure renderer
   *  (editor/drawing/thumb.ts, vendor-free by design: the gallery must
   *  not be the door the 1–2 MB canvas chunk sneaks through).
   *
   *  This is the ONE field on the model that is pre-built markup
   *  rather than plain text. The trust is earned at the source: the
   *  renderer escapes every string and validates every color the
   *  scene supplies before embedding it, so the kit injects the
   *  markup verbatim inside an aria-hidden page. Absent → the
   *  ruled-lines page (the timeline face ignores it entirely). */
  thumb?: SheetThumb;
  /** The COLLAPSED row's own little page — a drawing's scene, worn on
   *  the rail's face where a text kind wears its preview (issue #182:
   *  a shapes-only chain read as a wall of “Drawing / No content”
   *  rows). Same trust rule as thumb; the timeline renders it inline. */
  rowThumb?: SheetThumb;
  /** The truer face the detail card may wear INSTEAD of its raw text —
   *  markdown rendered by the owned renderer, rich text projected by
   *  the storage subset (with math shells painted). Trusted markup
   *  built at the source; the kit injects it inside the detail region.
   *  Materialized by the provider for the OPEN row only — the cost of
   *  rendering a 20 KB note × 200 rows per keystroke is the math the
   *  rework refuses to pay. */
  detailFace?: { kind: 'markdown' | 'html'; markup: string };
  /** The compare card — replaces the row's body when present (the
   *  reader picked this row as the B of an A→B compare). */
  compare?: SheetRowCompare;
}

/** A picture a gallery card paints its page with — a drawing, seen
 *  whole, on the canvas's own paper. */
export interface SheetThumb {
  /** A complete inline `<svg>` — viewBox-sized to the scene's content,
   *  aspect-preserving. Trusted markup: built by the drawing domain's
   *  pure renderer, escaped at build time (see SheetRowModel.thumb). */
  markup: string;
  /** The scene's own canvas color (validated hex) — the page paints it
   *  behind the drawing; the CSS paper stands in when absent. */
  background?: string;
  /** True when dark mode normalized white/unset canvas paper to #121212
   *  so CSS applies Excalidraw's dark-mode stroke inversion filter. */
  darkPaper?: boolean;
}

/** How much of the readable text the detail card holds. The card is a
 *  240px scrolling window (see 11-snapshots.css) — the cap is a DOM
 *  ceiling, not a visible one, and it sits at the same height as the
 *  search cap so the card never shows less than the search can find.
 *  2000 proved too tight the day the WELCOME note itself outgrew it
 *  (2013 readable chars): the words a user just typed — the ones at
 *  the END — were the first thing the card cut. */
const SHEET_DETAIL_CAP = 20_000;

/**
 * The preview usually opens with the note's own first line — the title
 * the row already shows. The echo spends the row's one preview line
 * saying the same thing twice; strip the title (and the markup glue
 * before it) so the line starts at NEW text. A preview that is
 * entirely its title collapses away.
 */
function previewForDisplay(preview: string, title: string): string {
  const raw = preview.trimStart();
  const cleaned = raw.replace(/^[#>\-*•\s]+/, '');
  const plainTitle = title.trim();
  if (plainTitle && cleaned.toLowerCase().startsWith(plainTitle.toLowerCase())) {
    const rest = cleaned
      .slice(plainTitle.length)
      .replace(/^[\s:：\-–—•*]+/, '')
      .trimStart();
    return rest;
  }
  return raw;
}

// ---------------------------------------------------------------------------
// The two-step confirm
// ---------------------------------------------------------------------------

/** Every live confirm — the click-elsewhere disarm walks this set. */
const liveConfirms = new Set<TwoStepConfirm>();

if (typeof document !== 'undefined') {
  // ONE document listener disarms every armed confirm whose button the
  // click did not land in — the confirm is a gesture on the button, not
  // a state to wander away from. (Runs in the bubble phase, alongside
  // the sheets' own delegated handlers; arming and committing both
  // happen in earlier listeners on the same click.)
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    for (const confirm of liveConfirms) {
      confirm.disarmUnlessTargetInside(target);
    }
  });
}

function isInside(node: HTMLElement | null, element: HTMLElement | null): boolean {
  if (!node || !element) {
    return false;
  }
  return element === node || element.contains(node);
}

/**
 * The two-step inline confirm: the first tap arms (the button's label
 * turns the question, the button dresses danger), the second tap on the
 * same key commits, a tap elsewhere or a few seconds of silence
 * disarms. One armed key at a time — arming another row disarms this
 * one. No dialog ever stacks over the sheet.
 */
export class TwoStepConfirm {
  private armedKey: string | null = null;
  private armedButton: HTMLElement | null = null;
  private quietLabel: string | null = null;
  private timer: number | null = null;

  constructor(
    private readonly opts: {
      /** How long silence keeps the arm alive. */
      ttlMs?: number;
    } = {},
  ) {
    liveConfirms.add(this);
  }

  /** The gesture: true when this tap is the COMMIT. */
  tap(key: string, button: HTMLElement, armedLabel: string): boolean {
    if (this.armedKey === key) {
      this.disarm();
      return true;
    }
    this.arm(key, button, armedLabel);
    return false;
  }

  /** The document's click-elsewhere walk calls this — internal. */
  disarmUnlessTargetInside(target: HTMLElement | null): void {
    if (!isInside(target, this.armedButton)) {
      this.disarm();
    }
  }

  /** The provider re-rendered underneath — drop the arm quietly. */
  disarm(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.armedButton) {
      this.armedButton.classList.remove('is-armed');
      // The label span is DECLARED, not guessed: a button marks the span
      // whose text the arm/disarm swap owns with data-sheet-label (slop
      // ledger: the query used to hardcode three features' class names —
      // one of which, .snap-act-delete-label, no longer exists anywhere —
      // so the "provider-agnostic" kit knew other modules' vocabularies).
      const label = this.armedButton.querySelector('[data-sheet-label]');
      // Icon+label buttons carry their text in a span; a bare text
      // button IS its label.
      if (label instanceof HTMLElement) {
        if (this.quietLabel !== null) {
          label.textContent = this.quietLabel;
        }
      } else if (this.quietLabel !== null) {
        this.armedButton.textContent = this.quietLabel;
      }
    }
    this.armedKey = null;
    this.armedButton = null;
    this.quietLabel = null;
  }

  private arm(key: string, button: HTMLElement, armedLabel: string): void {
    this.disarm();
    this.armedKey = key;
    this.armedButton = button;
    const label = button.querySelector('[data-sheet-label]');
    if (label instanceof HTMLElement) {
      this.quietLabel = label.textContent ?? '';
      label.textContent = armedLabel;
    } else {
      this.quietLabel = button.textContent ?? '';
      button.textContent = armedLabel;
    }
    button.classList.add('is-armed');
    this.timer = window.setTimeout(() => this.disarm(), this.opts.ttlMs ?? 4000);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface RenderSheetOptions {
  /** The live search term — matches highlight in title and preview. */
  term?: string;
  /** The row that just landed — it flashes once and scrolls into view. */
  flashKey?: string | null;
  /** The row that should render EXPANDED — its detail card open, its
   *  row button aria-expanded. A re-render must not snap shut the row
   *  the user is reading: the caller reads the open row's key off the
   *  old DOM and hands it back, so a background refresh (a save that
   *  lands under an open sheet) rebuilds the list around the reader
   *  instead of collapsing it. A key that no longer exists (the row
   *  was purged) quietly renders everything closed. */
  openKey?: string | null;
  /** The rows' face: the day-anchored timeline (the default — every
   *  version view, and the trash's own default) or the card gallery
   *  (the trash's second face: a page thumbnail per grave, its
   *  actions on its face, no rail to anchor — the card carries its
   *  own when-line). */
  layout?: 'timeline' | 'cards';
}

/** The action glyph for the kit's icon-only buttons. */
const COPY_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';

/** Renders one row's action buttons — styled by kind, keyed by data.
 *  The wrapper class follows the face the actions stand on (a detail
 *  card's foot, a gallery card's face) so each can size them its own
 *  way; the buttons themselves stay one vocabulary. */
function renderActions(
  actions: SheetRowAction[] | undefined,
  rowKey: string,
  wrapperClass = 'snap-detail-actions',
): string {
  if (!actions || actions.length === 0) {
    return '';
  }
  const buttons = actions.map((action) => {
    const title = action.title ? ` title="${escapeHtml(action.title)}"` : '';
    const payload = action.payload ? ` data-sheet-payload="${escapeHtml(action.payload)}"` : '';
    if (action.kind === 'restore') {
      return `<button type="button" class="snap-act restore" data-sheet-action="restore" data-row-key="${escapeHtml(rowKey)}"${payload}${title}>${escapeHtml(action.label)}</button>`;
    }
    if (action.kind === 'copy') {
      return `<button type="button" class="snap-act copy" data-sheet-action="copy" data-row-key="${escapeHtml(rowKey)}"${payload}${title} aria-label="${escapeHtml(action.label)}">${COPY_ICON}</button>`;
    }
    if (action.kind === 'compare' || action.kind === 'view') {
      return `<button type="button" class="snap-act quiet" data-sheet-action="${action.kind}" data-row-key="${escapeHtml(rowKey)}"${payload}${title}>${escapeHtml(action.label)}</button>`;
    }
    if (action.kind === 'compare-cancel') {
      return `<button type="button" class="snap-act quiet" data-sheet-action="compare-cancel" data-row-key="${escapeHtml(rowKey)}"${title}>${escapeHtml(action.label)}</button>`;
    }
    return `<button type="button" class="snap-act delete" data-sheet-action="delete" data-row-key="${escapeHtml(rowKey)}"${payload}${title}><span class="confirm-label" data-sheet-label>${escapeHtml(action.label)}</span></button>`;
  });
  return `<div class="${wrapperClass}">${buttons.join('')}</div>`;
}

/** Builds one timeline entry's DOM — the skeleton every sheet shares.
 *  `open` renders the entry expanded (the state wireSheetTimeline's row
 *  click toggles): the accordion is one-open-at-a-time by construction,
 *  so a re-render carrying the open key restores exactly that state. */
function buildItem(row: SheetRowModel, term: string, open = false): HTMLLIElement {
  const li = document.createElement('li');
  li.className = `snap-item${row.trash ? ' is-trash' : ''}${row.current ? ' is-current' : ''}${open ? ' is-open' : ''}`;
  // A grave in its last days — the rail dot dresses danger to match
  // the retention chip beside the title. Red on this rail means
  // "leaving soon"; a plain trash row keeps the neutral dot (see
  // 11-snapshots.css).
  if (row.trash && row.chip?.danger) {
    li.classList.add('is-expiring');
  }
  li.dataset.rowKey = row.key;

  const titleHtml = term ? highlightMatches(row.title, term) : escapeHtml(row.title);
  const noteChip =
    row.noteChip && row.noteChip !== row.title
      ? `<span class="snap-note" title="From the note \u201c${escapeHtml(row.noteChip)}\u201d">${highlightMatches(row.noteChip, term)}</span>`
      : '';
  const chipHtml = row.chip
    ? `<span class="snap-chip${row.chip.danger ? ' is-danger' : ''}"${row.chip.title ? ` title="${escapeHtml(row.chip.title)}"` : ''}>${escapeHtml(row.chip.text)}</span>`
    : '';
  // Current keeps its text pill; the rail's green ring is the scan
  // line. A second dot inside the pill encoded the same fact twice.
  const currentHtml = row.current
    ? '<span class="snap-current" title="This version is what the note holds right now">Current</span>'
    : '';
  const preview = row.preview ? previewForDisplay(row.preview, row.title) : '';
  const previewHtml = term ? highlightMatches(preview, term) : escapeHtml(preview);
  const deltaHtml = row.delta
    ? `<span class="snap-delta ${row.delta.delta > 0 ? 'is-up' : row.delta.delta < 0 ? 'is-down' : 'is-flat'}" title="Change since the previous snapshot of this note">${row.delta.delta > 0 ? '+' : row.delta.delta < 0 ? '\u2212' : '\u00b1'}${Math.abs(row.delta.delta)} ${escapeHtml(row.delta.unit)}</span>`
    : '';

  /** The one style value sheet-kit ever interpolates: a background COLOR,
   *  hex-only or absent (C12). The sole producer (drawing/thumb's
   *  colorOpt) hex-validates its output, but the safety must hold BY
   *  CONSTRUCTION here — an unescaped `style="background:${…}"`
   *  interpolation was one refactor away from CSS injection if a producer
   *  ever relaxed. A non-hex value renders without the style, never with
   *  the raw string. */
  function backgroundStyle(color: unknown): string {
    return typeof color === 'string' &&
      /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color)
      ? ` style="background:${color}"`
      : '';
  }

  const detailText = (row.detailText ?? '').trim();
  // The collapsed row's little page — a drawing's scene where a text kind
  // wears its preview. The preview “No content” it replaces was the wall
  // issue #182 opened: a shapes-only chain has nothing to SAY, but it has
  // everything to SHOW.
  const rowThumbHtml = row.rowThumb
    ? `<span class="snap-row-thumb${row.rowThumb.darkPaper ? ' is-dark-paper' : ''}"${backgroundStyle(row.rowThumb.background)} aria-hidden="true">${row.rowThumb.markup}</span>`
    : '';
  const capped =
    detailText.length > SHEET_DETAIL_CAP
      ? `${detailText.slice(0, SHEET_DETAIL_CAP)}\u2026`
      : detailText;
  const detailId = `sheet-detail-${row.key}`;
  const metaHtml = (row.detailMeta ?? [])
    .map((segment) => `<span>${escapeHtml(segment)}</span>`)
    .join('<span class="snap-detail-sep" aria-hidden="true">\u00b7</span>');
  const hintHtml = row.hint ? `<p class="snap-detail-hint">${escapeHtml(row.hint)}</p>` : '';

  const thumbStyle = backgroundStyle(row.thumb?.background);
  const thumbHtml = row.thumb
    ? `<div class="snap-detail-thumb${row.thumb.darkPaper ? ' is-dark-paper' : ''}"${thumbStyle} aria-hidden="true">${row.thumb.markup}</div>`
    : '';

  // The truer face — markdown rendered, rich text projected. Trusted
  // markup built at the source (the provider renders through the owned
  // renderer / the storage subset); the card shows it INSTEAD of the raw
  // source, above the diff that still answers “what changed here?”.
  const faceHtml = row.detailFace
    ? `<div class="snap-detail-face is-${row.detailFace.kind}">${row.detailFace.markup}</div>`
    : '';

  // The card's body: a COMPARE card when the reader picked this row as
  // the B of an A→B pair; else the DIFF when there is one to show (a
  // version with a predecessor — the question the card exists to answer),
  // else the full readable text (a first version, a trashed note).
  const bodyHtml = row.compare
    ? renderCompare(row.compare)
    : row.diff
      ? renderDiff(row.diff)
      : `<div class="snap-detail-text">${escapeHtml(capped) || 'No content'}</div>`;

  li.innerHTML = `
    <button type="button" class="snap-row" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${detailId}" title="${open ? 'Hide details' : 'Show details'}">
      <span class="snap-when">${escapeHtml(formatSheetClock(row.timestamp))}</span>
      <span class="snap-rail" aria-hidden="true"></span>
      <span class="snap-what">
        <span class="snap-line">
          <span class="snap-name" title="${escapeHtml(row.title)}">${titleHtml}</span>
          ${noteChip}
          ${currentHtml}
          ${chipHtml}
        </span>
        <span class="snap-subline">
          ${rowThumbHtml}
          <span class="snap-preview" title="${escapeHtml(preview)}">${previewHtml}</span>
          ${deltaHtml}
        </span>
      </span>
      <span class="snap-caret" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></span>
    </button>
    <div class="snap-detail" id="${detailId}" role="region" aria-label="Details"${open ? '' : ' hidden'}>
      ${thumbHtml}
      ${faceHtml}
      ${bodyHtml}
      ${metaHtml ? `<div class="snap-detail-meta">${metaHtml}</div>` : ''}
      ${renderActions(row.actions, row.key)}
      ${hintHtml}
    </div>
  `;
  return li;
}

/** The diff card's body — the caption, then the aligned lines. ins/del
 *  carry the semantics for assistive tech; the classes carry the dress. */
function renderDiff(rowDiff: SheetRowDiff): string {
  const { diff, caption } = rowDiff;
  const body = diff.entries
    .map((entry) => {
      if (entry.kind === 'gap') {
        const unit = entry.count === 1 ? 'line' : 'lines';
        const what =
          entry.tone === 'del'
            ? `more removed ${unit}`
            : entry.tone === 'add'
              ? `more added ${unit}`
              : `unchanged ${unit}`;
        return `<div class="snap-diff-gap" aria-hidden="true">\u22ef ${entry.count} ${what}</div>`;
      }
      const tag = entry.kind === 'add' ? 'ins' : entry.kind === 'del' ? 'del' : 'div';
      const sign = entry.kind === 'add' ? '+' : entry.kind === 'del' ? '\u2212' : '';
      const cls = entry.kind === 'ctx' ? 'is-ctx' : entry.kind === 'add' ? 'is-add' : 'is-del';
      const text = entry.text === '' ? '\u00a0' : escapeHtml(entry.text);
      return `<${tag} class="snap-diff-line ${cls}"><span class="snap-diff-sign" aria-hidden="true">${sign}</span><span class="snap-diff-text">${text}</span></${tag}>`;
    })
    .join('');
  const stat = `<span class="snap-diff-stat"><span class="is-up">+${diff.added}</span> <span class="is-down">\u2212${diff.removed}</span></span>`;
  return `
    <div class="snap-diff">
      <div class="snap-diff-cap">${escapeHtml(caption)} ${stat}</div>
      <div class="snap-diff-body" role="region" aria-label="Changes since the previous version">${body}</div>
      ${diff.truncated ? '<div class="snap-diff-gap is-end">Diff truncated \u2014 restore or copy for the full text.</div>' : ''}
    </div>
  `;
}

/** The compare card — the arbitrary A→B pair (see SheetRowCompare):
 *  both sides' headings, the drawings side-by-side when either side is
 *  one, the line diff of the readable texts, and the commit-log delta.
 *  Actions ride the row's own list — restore/copy per side, carried by
 *  data-sheet-payload. */
function renderCompare(compare: SheetRowCompare): string {
  const side = (label: string, thumb: SheetThumb | undefined, kindLabel: string): string => {
    const picture = thumb
      ? `<div class="snap-cmp-thumb${thumb.darkPaper ? ' is-dark-paper' : ''}"${thumb.background ? ` style="background:${thumb.background}"` : ''} aria-hidden="true">${thumb.markup}</div>`
      : '';
    return `
      <div class="snap-cmp-side">
        <p class="snap-cmp-head">${escapeHtml(label)}</p>
        <p class="snap-cmp-kind">${escapeHtml(kindLabel)}</p>
        ${picture}
      </div>
    `;
  };
  const stat = compare.delta
    ? `<span class="snap-delta ${compare.delta.delta > 0 ? 'is-up' : compare.delta.delta < 0 ? 'is-down' : 'is-flat'}" title="The change from the first pick to the second">${compare.delta.delta > 0 ? '+' : compare.delta.delta < 0 ? '\u2212' : '\u00b1'}${Math.abs(compare.delta.delta)} ${escapeHtml(compare.delta.unit)}</span>`
    : '';
  const diffHtml = compare.diff
    ? renderDiff({ diff: compare.diff, caption: 'From the first pick to the second' })
    : '<div class="snap-detail-text is-quiet">The two picks read the same — no line moved between them.</div>';
  return `
    <div class="snap-cmp">
      <div class="snap-cmp-sides">
        ${side(compare.a.label, compare.a.thumb, compare.a.kindLabel)}
        <span class="snap-cmp-arrow" aria-hidden="true">\u2192</span>
        ${side(compare.b.label, compare.b.thumb, compare.b.kindLabel)}
      </div>
      ${stat ? `<div class="snap-cmp-stat">${stat}</div>` : ''}
      ${diffHtml}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// The card gallery — the trash view's second face
// ---------------------------------------------------------------------------

/** How many lines of the page a card paints before it fades. */
const CARD_PAGE_LINES = 8;

/** The page a card paints — the note's readable lines, folded for a
 *  thumbnail. Pure and exported: the tests pin the fold without the
 *  manager's DOM wiring. */
export interface CardPage {
  lines: string[];
  /** The page holds more than it shows — the bottom fades. */
  more: boolean;
}

/** The page's lines: leading blanks dropped (a page that opens with
 *  its own whitespace reads as broken, not blank), runs of blanks
 *  collapsed to one (the rhythm a real page keeps), the first
 *  maxLines kept — and the fade flag only when WORDS remain below,
 *  because a blank tail is the note's own padding, not content the
 *  fade would promise. Trailing blanks on the last kept line trim
 *  away: the page's height ends where its words do. */
export function cardPageLines(text: string, maxLines: number = CARD_PAGE_LINES): CardPage {
  const raw = text.split('\n').map((line) => line.trimEnd());
  let start = 0;
  while (start < raw.length && raw[start].trim() === '') {
    start++;
  }
  const lines: string[] = [];
  let more = false;
  for (let k = start; k < raw.length; k++) {
    const line = raw[k];
    if (line.trim() === '' && lines.length > 0 && lines[lines.length - 1].trim() === '') {
      continue;
    }
    if (lines.length >= maxLines) {
      more = raw.slice(k).some((rest) => rest.trim() !== '');
      break;
    }
    lines.push(line);
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  return { lines, more };
}

/** Drops a leading line that only says the title — the card already
 *  says it, bigger, right below the page. The same prefixes the row's
 *  title derivation strips (markdown hashes, task checkboxes) count as
 *  the echo; a first line that says MORE than the title is content and
 *  stays. */
function stripTitleEcho(text: string, title: string): string {
  const trimmed = title.trim();
  if (!trimmed) {
    return text;
  }
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') {
    i++;
  }
  if (i >= lines.length) {
    return text;
  }
  const first = lines[i].trim().replace(/^[#>\-*\u2022\s]+/, '');
  if (first.toLowerCase() === trimmed.toLowerCase()) {
    lines.splice(i, 1);
  }
  return lines.join('\n');
}

/** Builds one gallery card — the Notability face a grave can wear: a
 *  page thumbnail (the readable lines on faint ruled paper; the page
 *  keeps its paper color in the dark theme, the way a real thumbnail
 *  of a real page does), the title, the when-line with the retention
 *  chip, and the actions the row's detail card owns brought up onto
 *  the face — a card IS its detail, one tap from Restore. The page is
 *  aria-hidden: it decorates the title assistive tech already has, it
 *  does not re-read the note. */
function buildCard(row: SheetRowModel, term: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = `snap-card${row.trash ? ' is-trash' : ''}`;
  // The same red the rail's dot wears in the list: a grave in its last
  // days marks its page's corner, and the retention chip turned danger
  // beside the when-line (see 11-snapshots.css).
  if (row.trash && row.chip?.danger) {
    li.classList.add('is-expiring');
  }
  li.dataset.rowKey = row.key;

  // The page's face. A drawing grave's page is the DRAWING — the scene
  // itself, whole, on the canvas's own paper (no rules to rule, no cut
  // to fade: a drawing is seen entire or not at all). Every other
  // grave paints the readable lines on ruled paper.
  let pageClass = 'snap-card-page';
  let pageStyle = '';
  let pageInner: string;
  if (row.thumb) {
    pageClass += row.thumb.darkPaper ? ' is-drawing is-dark-paper' : ' is-drawing';
    pageInner = row.thumb.markup;
    if (row.thumb.background) {
      pageStyle = ` style="background:${row.thumb.background}"`;
    }
  } else {
    const page = cardPageLines(stripTitleEcho(row.detailText ?? '', row.title));
    if (page.more) {
      pageClass += ' is-cut';
    }
    const pageHtml = page.lines.length
      ? page.lines
          .map((line) => {
            const blank = line.trim() === '';
            const body = blank ? '\u00a0' : term ? highlightMatches(line, term) : escapeHtml(line);
            return `<span class="snap-card-line${blank ? ' is-blank' : ''}">${body}</span>`;
          })
          .join('')
      : '<span class="snap-card-line is-empty">No content</span>';
    pageInner = `<div class="snap-card-lines">${pageHtml}</div>`;
  }
  const titleHtml = term ? highlightMatches(row.title, term) : escapeHtml(row.title);
  const chipHtml = row.chip
    ? `<span class="snap-chip${row.chip.danger ? ' is-danger' : ''}"${row.chip.title ? ` title="${escapeHtml(row.chip.title)}"` : ''}>${escapeHtml(row.chip.text)}</span>`
    : '';
  const when = formatCardWhen(row.timestamp);

  li.innerHTML = `
    <div class="${pageClass}"${pageStyle} aria-hidden="true">${pageInner}</div>
    <div class="snap-card-body">
      <p class="snap-card-title" title="${escapeHtml(row.title)}">${titleHtml}</p>
      <p class="snap-card-meta">
        <span class="snap-card-when" title="${escapeHtml(when)}">${escapeHtml(when)}</span>
        ${chipHtml}
      </p>
      ${renderActions(row.actions, row.key, 'snap-card-actions')}
    </div>
  `;
  return li;
}

/**
 * Renders the sheet's rows in the face the caller chose: the timeline
 * (day runs always anchored, the group trims that break the rail's
 * line at day boundaries) or the card gallery (the trash's second
 * face — a page thumbnail per grave, no rail, no day anchors; the
 * card's own when-line carries its time). The flash on the
 * just-landed row and the scroll that brings it into view belong to
 * both. Rows carry no listeners of their own — wireSheetTimeline's one
 * delegated pair covers every row a render can produce, in either
 * face (a card's actions speak the same data-sheet-action dialect).
 * `opts.openKey` re-opens the row that was open before the rebuild
 * (see RenderSheetOptions) — the gallery has no accordion, so it
 * renders nothing open.
 */
export function renderSheetTimeline(
  list: HTMLElement,
  rows: SheetRowModel[],
  opts: RenderSheetOptions = {},
): void {
  const term = (opts.term ?? '').trim().toLowerCase();
  const openKey = opts.openKey ?? null;
  const layout = opts.layout ?? 'timeline';

  // A rebuild replaces the very nodes that hold focus — a Restore
  // click, a capture, a background persist — and focus used to fall to
  // <body>, killing the keyboard reader's place mid-sheet (Enter-Enter
  // no longer went anywhere). Remember WHERE the focus was (the row,
  // and the action button inside it) and put it back on the
  // counterpart the rebuild painted.
  const active =
    document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement
      : null;
  const focusKey = active?.closest<HTMLElement>('.snap-item, .snap-card')?.dataset.rowKey ?? null;
  const focusAction = active?.dataset.sheetAction ?? null;

  list.textContent = '';

  let flashed = false;
  if (layout === 'cards') {
    // The gallery: one card per row, newest-first down the grid. No
    // day anchors — a gallery groups by document, not by calendar,
    // and the card's when-line carries its own time.
    for (const row of rows) {
      const li = buildCard(row, term);
      if (!flashed && opts.flashKey != null && row.key === opts.flashKey) {
        li.classList.add('is-new');
        flashed = true;
      }
      list.appendChild(li);
    }
  } else {
    for (const group of sheetDayGroups(rows)) {
      const dayHeader = document.createElement('li');
      dayHeader.className = 'snap-day';
      dayHeader.textContent = group.label;
      list.appendChild(dayHeader);

      group.rows.forEach((row, index) => {
        const li = buildItem(row, term, row.key === openKey);
        if (index === 0) {
          li.classList.add('group-start');
        }
        if (index === group.rows.length - 1) {
          li.classList.add('group-end');
        }
        if (!flashed && opts.flashKey != null && row.key === opts.flashKey) {
          li.classList.add('is-new');
          flashed = true;
        }
        list.appendChild(li);
      });
    }
  }

  if (focusKey) {
    const target = focusAction
      ? list.querySelector<HTMLElement>(
          `[data-sheet-action="${CSS.escape(focusAction)}"][data-row-key="${CSS.escape(focusKey)}"]`,
        )
      : list.querySelector<HTMLElement>(
          `.snap-item[data-row-key="${CSS.escape(focusKey)}"] .snap-row`,
        );
    // No scroll: the flash's scroll below owns motion when it is
    // wanted; the reader's row is already where it was.
    target?.focus({ preventScroll: true });
  }

  if (flashed) {
    list.querySelector('.snap-item.is-new, .snap-card.is-new')?.scrollIntoView({
      block: 'nearest',
      // Smooth is a motion; the reduced-motion preference owns it (CSS
      // cannot reach a JS scrollIntoView).
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }
}

export interface SheetTimelineHandlers {
  /** An action button was tapped — restore / copy / delete. */
  onAction: (key: string, kind: string, button: HTMLElement, payload?: string) => void;
  /** First say on a row click, BEFORE the accordion toggles: return true
   *  to own the click (compare-mode picking), false to let the toggle
   *  proceed. The one escape hatch a pick-flow needs without the kit
   *  learning the provider's modes. */
  onRowClick?: (key: string) => boolean;
  /** Called when a row's accordion OPENS (not on close) — the
   *  provider's door for lazy materialization: the truer faces render
   *  into an open card only, and the open state lives here, not in
   *  any render pass. */
  onRowOpen?: (key: string) => void;
}

/**
 * The one delegated pair every sheet's list needs: the row button
 * toggles its detail card (accordion — one open at a time), the action
 * buttons dispatch. Install once per list element; renders can come and
 * go underneath.
 */
export function wireSheetTimeline(list: HTMLElement, handlers: SheetTimelineHandlers): void {
  list.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;

    const action = target.closest<HTMLElement>('[data-sheet-action]');
    if (action) {
      const key = action.dataset.rowKey ?? '';
      handlers.onAction(key, action.dataset.sheetAction ?? '', action, action.dataset.sheetPayload);
      return;
    }

    const rowButton = target.closest<HTMLElement>('.snap-row');
    if (!rowButton) {
      return;
    }
    const item = rowButton.closest<HTMLElement>('.snap-item');
    if (!item) {
      return;
    }
    if (handlers.onRowClick?.(item.dataset.rowKey ?? '') === true) {
      return; // the provider owned this click (compare picking)
    }
    list.querySelectorAll('.snap-item.is-open').forEach((other) => {
      if (other !== item) {
        other.classList.remove('is-open');
        const otherRow = other.querySelector<HTMLElement>('.snap-row');
        otherRow?.setAttribute('aria-expanded', 'false');
        otherRow?.setAttribute('title', 'Show details');
        other.querySelector('.snap-detail')?.setAttribute('hidden', '');
      }
    });
    const open = !item.classList.contains('is-open');
    item.classList.toggle('is-open', open);
    if (open) {
      handlers.onRowOpen?.(item.dataset.rowKey ?? '');
    }
    rowButton.setAttribute('aria-expanded', String(open));
    // The tooltip tells the truth about the NEXT click — a row that
    // already shows its card promising "Show details" is a tooltip
    // lying half the time.
    rowButton.setAttribute('title', open ? 'Hide details' : 'Show details');
    item.querySelector('.snap-detail')?.toggleAttribute('hidden', !open);
  });
}
