/**
 * The Markdown surface — the 'text' content kind's editing surface: the
 * note's SOURCE and its PREVIEW, in one column or two.
 *
 * WHAT THE USER SEES. The note's markdown text (stored byte-exact like
 * every 'text' note) edits in the SOURCE mode — a textarea with
 * GitHub-source-editor keyboard behavior (lists continue on Enter, Tab
 * indents, Ctrl+B/I/E wrap, Ctrl+Shift+X strikes; the primitives live in
 * source-edit.ts). The SPLIT mode keeps that textarea on the left and
 * renders the owned renderer's output beside it on the right, live —
 * typing settles the render a beat behind. The PREVIEW mode swaps to
 * the renderer's output alone — the same pipeline share links and HTML
 * export use, so "preview" always means "the truth". All panes stay
 * mounted; the mode is a visibility flip, so the textarea's value,
 * selection and native undo stack survive every round trip.
 *
 * WHY NO VISUAL EDITOR. The WYSIWYG layer (Milkdown over ProseMirror)
 * is gone: what-you-see was a THIRD grammar between the source and the
 * preview, and every divergence between the three was a bug the user
 * paid for. Source is the truth, preview is the truth rendered — the
 * editor is the textarea in between, and its keyboard grammar is
 * GitHub's own source mode. Split is not a third grammar: it is the
 * source and the preview, side by side, both owned by the same truth.
 *
 * THE PANE GEOMETRY. The three modes are panes, not pages: the surface
 * tiles the note host's entire padding box (the host's own padding and
 * scrollbar stand down) and each pane scrolls its own content the way a
 * code editor's do — the source fills the box in source mode, the grid
 * splits it in two in split mode, and the preview fills it in preview
 * mode (see 18-markdown.css, the full-bleed calc/margin pair).
 *
 * HOW IT OWNS THE HOST. The surface mounts a wrapper inside the #note
 * host and sets the host itself contenteditable=false — the textarea is
 * the editable. The html engine is parked for the duration
 * (ModelPort.setInert — see app.ts wiring) so its listeners never see
 * the markdown editor's events, and its getHtml() serves the parked html
 * model instead of absorbing this surface's markup. When an html note
 * opens again, the port's renderHtml repaints the host (which evicts
 * this wrapper); the next markdown display notices the detached root
 * and rebuilds.
 *
 * THE ANNOUNCE CONTRACT. Editing surfaces must speak the one input
 * signal the shell listens for: a bubbling `input` event on the host
 * (autosave, the word-count pill, the save indicator, typing effects all
 * follow it). The textarea's own input event bubbles to the host by the
 * DOM's own rules — the one path that mutates the note announces
 * itself for free. Task-checkbox toggles in the preview dispatch the
 * event by hand after rewriting the source (the click is a user edit
 * like any other).
 *
 * SECURITY (pinned by the torture suites): the markdown source is DATA
 * rendered through the owned renderer — its raw HTML meets the policy
 * (benign tags rebuilt sanitized, everything else escaped), its link and
 * image URLs meet the safe-href gate, and the preview's only live
 * gesture is the task checkbox. The stored source round-trips as text.
 */
import { htmlToText } from '../note-content';
import { getSetting, onChangeSetting } from '../../state/settings';
import { renderMathIn } from '../math';
import { isApplePlatform } from '../../lib/platform';
import { showToast } from '../../ui/toast';
import {
  registerNoteSurface,
  type NoteSurface,
  type SurfaceNote,
  type SurfaceViewport,
} from '../surface';
import type { MarkdownSelectionState } from './selection-state';
import { ensureMarkdownRenderer, renderMarkdownToHtmlIfLoaded } from './render-lazy';
import { renderMermaidIn } from './mermaid';
import {
  applyEdit,
  continueListOnEnter,
  dedupeTypedMarkerOverContinuation,
  indentLines,
  sourceSelectionState,
  toggleWrap,
} from './source-edit';
import {
  createNoteImageResolver,
  imageFilesFrom,
  imageMarkdownFor,
  pickImageFiles,
  prepareImageAttachment,
  type NoteImageResolver,
  type PrepareImageFailure,
} from '../note-images';

/** What the toolbar's pressed-state pass wants to know about the caret. */
export type { MarkdownSelectionState } from './selection-state';

/** One mounted surface: the host, the wrapper, and the two panes. */
interface LiveMarkdown {
  host: HTMLElement;
  /** The wrapper this surface owns inside the host. */
  root: HTMLElement;
  /** The source pane — the textarea the note edits through. */
  source: HTMLTextAreaElement;
  /** The preview pane (the owned renderer's output), rendered on demand. */
  preview: HTMLElement;
  /** The scroll fraction the last preview↔source flip carried across. */
  scrollFraction: number;
  /** The preview's image resolver — `padify-att:` refs → blob URLs. */
  resolver: NoteImageResolver;
}

let live: LiveMarkdown | null = null;

/**
 * One-entry render cache for visibleText: the last (source, text) pair.
 * Pill/statistics asks for the SAME unchanged document on every typing
 * pause and modal open — the cached answer skips a whole render pass.
 */
let visibleTextCache: { source: string; text: string } | null = null;

/**
 * The surface's three modes: 'source' (the textarea alone, the working
 * mode), 'split' (the source left, the renderer's live output right —
 * also a working mode), and 'preview' (the renderer's output alone — a
 * reading gesture; every new note display comes back to the last
 * working mode).
 */
export type MarkdownViewMode = 'source' | 'split' | 'preview';
// Split is the DEFAULT (issue #168): a fresh markdown note opens with
// the source and its rendered truth side by side. The last-working-mode
// memory still rides — a note that chose source stays on source.
let viewMode: MarkdownViewMode = 'split';
/** The mode preview resets back to (the last working one). */
let lastWorkingMode: MarkdownViewMode = 'split';

/** True when the raw-textarea pane owns the editing (source or split). */
function usesSourcePane(mode: MarkdownViewMode): boolean {
  return mode === 'source' || mode === 'split';
}

/** True while the source textarea is the live editing pane. */
export function markdownSourceActive(): boolean {
  return !!live && live.root.isConnected && usesSourcePane(viewMode);
}

/**
 * The live source textarea (the toolbar/context-menu seam); null when no
 * surface is mounted. Deliberately NOT gated on the view mode: the pane
 * is hidden in preview, not parked — the equation bubble's Apply writes
 * through this seam from a preview click, and every consumer that must
 * stand down in preview (the context menu's rows, the command buttons)
 * gates itself on markdownSourceActive().
 */
export function markdownSourceTextarea(): HTMLTextAreaElement | null {
  return live && live.root.isConnected ? live.source : null;
}

const selectionListeners = new Set<(state: MarkdownSelectionState) => void>();
const viewModeListeners = new Set<(mode: MarkdownViewMode) => void>();

/**
 * Puts the caret in the pane that owns the surface — the toolbar's view
 * buttons call this right after a flip (a click parks focus on the
 * button; without handing it back, the next Space would activate the
 * ARIA toolbar instead of typing). Preview parks it nowhere: a reading
 * surface holds no caret.
 */
export function focusMarkdownPane(): void {
  if (live && live.root.isConnected && usesSourcePane(viewMode)) {
    live.source.focus();
  }
}

/** Registers for caret-driven pressed-state updates; returns unlisten. */
export function onMarkdownSelection(fn: (state: MarkdownSelectionState) => void): () => void {
  selectionListeners.add(fn);
  return () => selectionListeners.delete(fn);
}

/** Registers for view-mode flips (the segmented control); returns unlisten. */
export function onMarkdownViewMode(fn: (mode: MarkdownViewMode) => void): () => void {
  viewModeListeners.add(fn);
  return () => viewModeListeners.delete(fn);
}

/**
 * Flips the view mode (source / split / preview). Entering split or
 * preview renders the read pane from the LIVE markdown; entering
 * preview carries the caret's scroll position across proportionally
 * and coming back to the source restores it, so a toggle round trip
 * lands where the reader was looking. Split's panes ride the same
 * one-way scroll sync (the source leads, the render follows).
 */
export function setMarkdownViewMode(mode: MarkdownViewMode): void {
  const previous = viewMode;
  viewMode = mode;
  if (mode !== 'preview') {
    lastWorkingMode = mode;
  }
  // The fraction rides across while the SOURCE still has geometry — a
  // pane about to hide (display:none) has no scroll range to read.
  if (live && live.root.isConnected && mode === 'preview' && mode !== previous) {
    live.scrollFraction = sourceScrollFraction(live.source);
  }
  // Panes take their places BEFORE anything measures them: the render
  // and the scroll carries below read scrollHeight/clientHeight, and a
  // hidden pane answers 0 for both.
  if (live) {
    live.root.classList.toggle('markdown-split-mode', mode === 'split');
    live.source.hidden = mode === 'preview';
    live.preview.hidden = mode !== 'split' && mode !== 'preview';
  }
  if (live && live.root.isConnected) {
    if (mode === 'preview') {
      renderLivePreview();
      scrollPreviewToFraction(live.preview, live.scrollFraction);
    } else if (mode === 'split') {
      renderLivePreview();
      if (markdownSyncScrollEnabled()) {
        syncSplitScroll(live.source, live.preview);
      }
    } else if (mode !== previous) {
      restoreSourceScroll(live.source, live.scrollFraction);
    }
  }
  viewModeListeners.forEach((fn) => fn(mode));
}

/** The current view mode (the toolbar's segmented control reads it). */
export function markdownViewMode(): MarkdownViewMode {
  return viewMode;
}

/** The mode preview resets back to — the top bar's eye returns here. */
export function markdownLastWorkingMode(): MarkdownViewMode {
  return lastWorkingMode;
}

// Turning the sync ON mid-session glues the panes at the reader's
// current position right away — not at the next scroll.
onChangeSetting('userChosenMarkdownSyncScroll', (change) => {
  if (change.value !== 'No') {
    resyncSplitFromLayout();
  }
});

/** The scroll fraction of the source pane (0 at top, 1 at bottom). */
function sourceScrollFraction(source: HTMLTextAreaElement): number {
  const range = source.scrollHeight - source.clientHeight;
  return range > 0 ? source.scrollTop / range : 0;
}

/** Scrolls the source pane to a fraction of its range. */
function restoreSourceScroll(source: HTMLTextAreaElement, fraction: number): void {
  const range = source.scrollHeight - source.clientHeight;
  if (range > 0) {
    source.scrollTop = fraction * range;
  }
}

/** Scrolls the preview pane to a fraction of its range (the flip's carry). */
function scrollPreviewToFraction(preview: HTMLElement, fraction: number): void {
  const range = preview.scrollHeight - preview.clientHeight;
  if (range > 0) {
    preview.scrollTop = fraction * range;
  }
}

/**
 * The split-pane scroll-sync setting (issue #168): ON unless the user
 * said No — a setting, default enabled.
 */
export function markdownSyncScrollEnabled(): boolean {
  return getSetting('userChosenMarkdownSyncScroll') !== 'No';
}

// ---------------------------------------------------------------------------
// Split scroll sync v2 — anchored, not proportional
// ---------------------------------------------------------------------------

/**
 * The anchor map of one rendered preview: each top-level block that
 * carries data-sl (the renderer's opt-in source-line stamp), in document
 * order. `line` is the 0-based source line where the block begins, `top`
 * its pixel offset inside the preview's scrolled content.
 */
interface PreviewAnchor {
  line: number;
  top: number;
  height: number;
}

/**
 * The mirror that solves the wrapping problem: a textarea soft-wraps,
 * so `scrollTop / lineHeight` counts VISUAL rows, not the LOGICAL lines
 * the renderer's data-sl speaks. A hidden div — same computed font,
 * padding and content width, one child div per logical line — lays the
 * source out exactly as the textarea does, so each logical line's true
 * pixel offset is measurable. Rebuilt on the render settle (debounced
 * with the preview), never per keystroke; capped (pathological
 * documents fall back to proportional sync rather than paying a
 * thousand-div layout on every beat).
 */
const MIRROR_LINE_CAP = 4000;
let sourceMirror: HTMLDivElement | null = null;
/** The mirror's per-line pixel tops; null while the cap or layout
 *  says "no anchor truth available". */
let mirrorLineTops: number[] | null = null;

/** (Re)builds the source mirror for the current source text. */
function rebuildSourceMirror(source: HTMLTextAreaElement): void {
  if (!live || live.source !== source || !source.isConnected) {
    return;
  }
  const lines = source.value.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length > MIRROR_LINE_CAP) {
    mirrorLineTops = null;
    if (sourceMirror) {
      sourceMirror.remove();
      sourceMirror = null;
    }
    return;
  }
  const style = window.getComputedStyle(source);
  const mirror = sourceMirror ?? document.createElement('div');
  sourceMirror = mirror;
  mirror.className = 'markdown-source-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  // Textarea content lays out under the same box model minus borders,
  // scrollbars and the resize handle; the font stack, letter spacing and
  // tab stops come straight from the live element, so wraps land where
  // the textarea wraps them.
  mirror.style.font = style.font;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.tabSize = style.tabSize;
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingTop = style.paddingTop;
  mirror.style.paddingBottom = style.paddingBottom;
  mirror.style.width = `${source.clientWidth}px`;
  // One child per logical line — offsetTop against the mirror reads the
  // line's true content offset (wrapping folded into each child's own
  // height, exactly like the textarea's own layout).
  const fragment = document.createDocumentFragment();
  for (const line of lines) {
    const row = document.createElement('div');
    row.textContent = line.length > 0 ? line : '\u200b';
    fragment.append(row);
  }
  mirror.replaceChildren(fragment);
  if (!mirror.isConnected) {
    live.root.append(mirror);
  }
  const tops: number[] = [];
  for (const child of Array.from(mirror.children)) {
    tops.push((child as HTMLElement).offsetTop);
  }
  mirrorLineTops = tops.length > 0 ? tops : null;
}

/** The first LOGICAL source line at or above the pane's top. */
function firstVisibleSourceLine(source: HTMLTextAreaElement): number | null {
  const tops = mirrorLineTops;
  if (!tops || tops.length === 0) {
    return null;
  }
  let low = 0;
  let high = tops.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (tops[mid]! <= source.scrollTop) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

/** The preview's anchor list from its data-sl blocks (empty when the
 *  render carried no anchors — engine cold, or a fallback <pre>). */
function previewAnchors(preview: HTMLElement): PreviewAnchor[] {
  const anchors: PreviewAnchor[] = [];
  for (const child of Array.from(preview.children)) {
    const el = child as HTMLElement;
    const line = Number(el.dataset.sl);
    if (Number.isInteger(line) && el.dataset.sl !== undefined) {
      anchors.push({ line, top: el.offsetTop, height: el.offsetHeight });
    }
  }
  return anchors;
}

/**
 * One-way scroll sync, ANCHORED (issue #168): the source pane leads, the
 * preview follows. The first visible SOURCE line is located exactly
 * (the mirror), the preview block whose data-sl anchor owns that line
 * is found (the anchors), and the preview scrolls to the same reading
 * position WITHIN that block — interpolated between the block's own
 * start line and the next block's. Late-loading images and hydrated
 * diagrams change the preview's heights; the resync triggers re-run this
 * against the source's CURRENT position, so the mapping re-derives
 * instead of yanking. Falls back to proportional when either side's
 * anchors are unavailable (engine cold, the mirror's cap, anchorless
 * fallback markup); clamps at both boundaries so the source's top is
 * the preview's top and its bottom is its bottom.
 */
function syncSplitScroll(source: HTMLTextAreaElement, preview: HTMLElement): void {
  const sourceRange = source.scrollHeight - source.clientHeight;
  if (sourceRange <= 0) {
    preview.scrollTop = 0;
    return;
  }
  const previewRange = preview.scrollHeight - preview.clientHeight;
  if (previewRange <= 0) {
    return;
  }
  const anchors = previewAnchors(preview);
  const firstLine = firstVisibleSourceLine(source);
  if (anchors.length === 0 || firstLine === null) {
    // Proportional fallback — honest, boundary-clamped.
    preview.scrollTop = (source.scrollTop / sourceRange) * previewRange;
    return;
  }
  // The anchor block: the last whose source line is at/above the
  // first visible line.
  let index = anchors.length - 1;
  for (let i = 0; i < anchors.length; i += 1) {
    if (anchors[i]!.line > firstLine) {
      index = i - 1;
      break;
    }
  }
  if (index < 0) {
    preview.scrollTop = 0; // above the first block (front matter, padding)
    return;
  }
  const block = anchors[index]!;
  const next = anchors[index + 1];
  const blockLines = next ? next.line - block.line : Math.max(1, block.line + 1 - block.line);
  const within = Math.min(1, Math.max(0, (firstLine - block.line) / Math.max(1, blockLines)));
  const target = block.top + within * block.height;
  // The source's last line maps into the final block's tail — the
  // boundary clamp lands the preview at its bottom exactly.
  if (source.scrollTop >= sourceRange - 1) {
    preview.scrollTop = previewRange;
    return;
  }
  preview.scrollTop = Math.min(previewRange, Math.max(0, target));
}

/** Resyncs the split panes from the source's current position — the
 *  layout-change answer (images loading late, mermaid hydrating, the
 *  divider re-ratioing) and the setting's ON flip. */
function resyncSplitFromLayout(): void {
  if (live && live.root.isConnected && viewMode === 'split' && markdownSyncScrollEnabled()) {
    syncSplitScroll(live.source, live.preview);
  }
}

/**
 * The Markdown editing surface for 'text' notes. One instance serves any
 * host (the registry contract): the wrapper's connectivity decides
 * whether the live editor still owns the host or a rebuild is needed.
 */
export class MarkdownNoteSurface implements NoteSurface {
  readonly kind = 'text' as const;
  readonly editable = true;

  display(host: HTMLElement, note: SurfaceNote | null): void {
    // A markdown note is showing — the renderer's warm trigger. Source
    // mode answers without it; the first preview/split render and the
    // pill's rendered count land when the chunk arrives.
    void ensureMarkdownRenderer();
    // The textarea is the editable; the host itself must not be one
    // (nested editables scramble the caret).
    host.setAttribute('contenteditable', 'false');
    const content = note?.content ?? '';

    if (live && live.root.isConnected && live.host === host) {
      this.apply(content);
    } else {
      this.mount(host, content);
    }
    // The caret takes the deterministic start spot on every display —
    // the same contract the rich surface holds across switches. A fresh
    // textarea otherwise parks at its value's END (and the end of a
    // table-led note is INSIDE the last row); the doc's first position is
    // where typing prepends and touches nothing structural.
    live?.source.setSelectionRange(0, 0);
    // Preview is a reading gesture, not a per-note setting — every
    // display resets it to the last WORKING mode, and a fresh mount
    // re-applies the current one (the wrapper starts unstyled: the
    // split's grid and the panes' visibility ride the mode pass).
    setMarkdownViewMode(viewMode === 'preview' ? lastWorkingMode : viewMode);
    host.scrollTop = 0;
  }

  capture(host: HTMLElement | null): string | null {
    if (!live || live.host !== host || !live.root.isConnected) {
      return null;
    }
    return live.source.value;
  }

  captureViewport(host: HTMLElement | null): SurfaceViewport | null {
    if (!live || live.host !== host || !live.root.isConnected) {
      return null;
    }
    return {
      caretAnchor: live.source.selectionStart,
      caretFocus: live.source.selectionEnd,
      // Both split panes as a pair — the sync derives the preview from
      // the source when it is ON; a stored preview answers when it is not.
      sourceScrollTop: live.source.scrollTop,
      previewScrollTop: live.preview.scrollTop,
    };
  }

  restoreViewport(host: HTMLElement | null, viewport: SurfaceViewport): void {
    if (!live || live.host !== host || !live.root.isConnected) {
      return;
    }
    const source = live.source;
    const valueLength = source.value.length;
    if (typeof viewport.caretAnchor === 'number' && typeof viewport.caretFocus === 'number') {
      // The note may have synced while it was away — clamp to the bytes
      // that are here now (display already parked the caret at 0).
      const anchor = Math.min(viewport.caretAnchor, valueLength);
      const focus = Math.min(viewport.caretFocus, valueLength);
      source.setSelectionRange(anchor, focus);
    }
    if (typeof viewport.sourceScrollTop === 'number') {
      source.scrollTop = viewport.sourceScrollTop;
    }
    if (viewMode === 'split' && markdownSyncScrollEnabled()) {
      // The pair rides the sync: the source's restored position drives
      // the preview (one place owns the mapping, #168's anchors).
      syncSplitScroll(source, live.preview);
    } else if (typeof viewport.previewScrollTop === 'number') {
      live.preview.scrollTop = viewport.previewScrollTop;
    }
  }

  visibleText(host: HTMLElement | null, note: SurfaceNote): string {
    // The rendered projection: the pill, statistics, the close prompt and
    // share word counts should count the words the reader SEES, not the
    // asterisks that produce them. The render is cached by source: the
    // pill asks on every 500ms typing pause and statistics on every open
    // — re-rendering an unchanged document each time was pure cost (and
    // pathological documents make that cost seconds; see
    // MAX_NESTING_DEPTH in the renderer).
    //
    // THE LAZY ENGINE: the renderer rides its own chunk (render-lazy.ts);
    // until it lands the SOURCE text answers (the honest pre-render
    // reading — and never memoized, so the first ask after the chunk
    // lands counts the rendered words like it always did).
    const source = this.capture(host) ?? note.content;
    const rendered = renderMarkdownToHtmlIfLoaded(source);
    if (rendered === null) {
      void ensureMarkdownRenderer();
      return source;
    }
    if (visibleTextCache && visibleTextCache.source === source) {
      return visibleTextCache.text;
    }
    const text = htmlToText(rendered).replace(/\u00a0/g, ' ');
    const trimmed = text.trim() === '' ? '' : text;
    visibleTextCache = { source, text: trimmed };
    return trimmed;
  }

  commit(host: HTMLElement | null, content: string): boolean {
    if (host) {
      this.display(host, { content });
    }
    // The caller owns the persist — no port channel exists for this kind.
    return false;
  }

  insertText(host: HTMLElement | null, text: string): boolean {
    if (!live || live.host !== host || !live.root.isConnected) {
      return false;
    }
    // The textarea's own edit path: native undo, input announce.
    const ta = live.source;
    applyEdit(ta, ta.selectionStart, ta.selectionEnd, text, ta.selectionStart + text.length);
    schedulePreviewRender();
    return true;
  }

  focusTarget(host: HTMLElement): HTMLElement | null {
    if (!live || live.host !== host || !live.root.isConnected) {
      return null;
    }
    // The pane that owns the surface: the textarea in source and split;
    // the preview holds no caret. The host itself is contenteditable=false
    // and cannot take the caret — focusing it landed on <body>, so the
    // first keystrokes after a switch went nowhere until the user clicked.
    return usesSourcePane(viewMode) ? live.source : null;
  }

  /**
   * The shell's stand-down call: another surface is about to paint the
   * host, so everything this surface keeps alive goes NOW — the pending
   * preview render above all (its timer would otherwise fire at a
   * detached pane, or worse, at the NEXT note's).
   */
  dismiss(host: HTMLElement): void {
    if (live && (live.host === host || !live.root.isConnected)) {
      teardown(live);
    }
  }

  clear(host: HTMLElement): void {
    // An empty markdown note is an empty markdown EDITOR — the surface
    // stays mounted (the manager writes the model and persists itself).
    this.display(host, { content: '' });
  }

  // ---- mounting -----------------------------------------------------------

  private mount(host: HTMLElement, content: string): void {
    if (live) {
      teardown(live);
    }

    // The html surface's DOM (the last html note) is evicted; its port
    // model is untouched and repaints when an html note opens again.
    host.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'markdown-surface';
    const source = buildSourcePane(host, content);
    const preview = document.createElement('div');
    preview.className = 'markdown-preview';
    preview.hidden = true;

    // The draggable split divider — a real grid track between the panes
    // (18-markdown.css turns --md-split-ratio into the column template).
    // Drag to re-ratio (clamped 20–80%), double-click resets, and the
    // last ratio persists for the session's next split. The pointer
    // handlers guard on viewMode, so the track is inert outside split;
    // CSS keeps it display:none there too (it is a flex child in the
    // single-pane modes and a 0-height one would still paint its handle).
    const SPLIT_RATIO_KEY = 'padify.mdSplitRatio';
    const divider = document.createElement('div');
    divider.className = 'markdown-split-divider';
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', 'vertical');
    divider.innerHTML = '<div class="markdown-split-divider-handle"></div>';
    root.append(source, divider, preview);
    host.append(root);

    const storedRatio = Number(localStorage.getItem(SPLIT_RATIO_KEY));
    if (Number.isFinite(storedRatio) && storedRatio >= 0.2 && storedRatio <= 0.8) {
      root.style.setProperty('--md-split-ratio', String(storedRatio));
    }

    let resizing = false;
    divider.addEventListener('pointerdown', (event) => {
      if (viewMode !== 'split') {
        return;
      }
      resizing = true;
      root.classList.add('is-resizing');
      divider.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    divider.addEventListener('pointermove', (event) => {
      if (!resizing) {
        return;
      }
      const rect = root.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      const ratio = (event.clientX - rect.left) / rect.width;
      const clamped = Math.min(0.8, Math.max(0.2, ratio));
      root.style.setProperty('--md-split-ratio', clamped.toFixed(4));
    });
    const endResize = (event: PointerEvent): void => {
      if (!resizing) {
        return;
      }
      resizing = false;
      root.classList.remove('is-resizing');
      try {
        divider.releasePointerCapture(event.pointerId);
      } catch {
        /* the capture may already be gone — nothing to release */
      }
      const current = root.style.getPropertyValue('--md-split-ratio');
      if (current) {
        localStorage.setItem(SPLIT_RATIO_KEY, current);
      }
    };
    divider.addEventListener('pointerup', endResize);
    divider.addEventListener('pointercancel', endResize);
    divider.addEventListener('dblclick', () => {
      root.style.removeProperty('--md-split-ratio');
      localStorage.removeItem(SPLIT_RATIO_KEY);
    });

    live = {
      host,
      root,
      source,
      preview,
      scrollFraction: 0,
      resolver: createNoteImageResolver(),
    };

    // The split preview follows the source pane's scroll — one-way
    // (the pane you type in leads), anchored, and only while the user
    // wants the panes glued (the setting, default on).
    source.addEventListener('scroll', () => {
      if (viewMode === 'split' && live?.preview && markdownSyncScrollEnabled()) {
        syncSplitScroll(source, live.preview);
      }
    });

    // The layout-change resync: a late image, a hydrated mermaid diagram
    // or a rendered equation changes the preview's heights UNDER the
    // current position — re-derive from the source instead of letting
    // the content yank. The source's own resize (the divider, a window
    // resize) re-wraps it — the mirror must follow before the next sync
    // reads it. One observer each, gated to split + the setting. (jsdom
    // has no ResizeObserver — the mount guard keeps tests running; the
    // resyncs there ride the render + scroll paths as before.)
    if (typeof ResizeObserver !== 'undefined') {
      const previewObserver = new ResizeObserver(() => resyncSplitFromLayout());
      previewObserver.observe(preview);
      const sourceObserver = new ResizeObserver(() => {
        if (live && viewMode === 'split') {
          rebuildSourceMirror(live.source);
        }
        resyncSplitFromLayout();
      });
      sourceObserver.observe(source);
    }

    // Ctrl/Cmd+K opens the link popover — the shortcuts reference and
    // the bubble button both advertise it, but the document-level binding
    // used to win and pop the keyboard-shortcuts modal instead. Claimed
    // here on the surface root so the textarea gets it.
    root.addEventListener('keydown', (event) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.code === 'KeyK'
      ) {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new CustomEvent('padify:open-link'));
      }
    });

    // Task checkboxes in the preview are LIVE — the one GFM gesture the
    // preview owns. The renderer emits them disabled (a preview is a
    // reading surface), so the pointer-events trick hands the click to
    // the list item, and the toggle is written back into the SOURCE —
    // then announced like any other user edit (autosave, word count, the
    // save pill all follow).
    preview.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const item = target.closest('li');
      if (item && item.querySelector(':scope > input[type="checkbox"]')) {
        if (togglePreviewTask(item)) {
          event.preventDefault();
          renderLivePreview();
        }
        return;
      }
      // A rendered equation opens the math bubble with its source — the
      // preview's editing affordance for `$$…$$` and `$…$` alike.
      const math = target.closest('.padify-math');
      if (math instanceof HTMLElement) {
        const latex = math.getAttribute('data-latex') ?? '';
        const kind = math.closest('.md-math-block') ? 'block' : 'inline';
        document.dispatchEvent(
          new CustomEvent('padify:md-math-click', { detail: { latex, kind } }),
        );
      }
    });
  }

  private apply(content: string): void {
    if (!live) {
      return;
    }
    // A fresh pane per wholesale content change: a fresh textarea carries
    // a fresh NATIVE undo stack, so undo can never resurrect the previous
    // note's words (the same doctrine the html surface's history reset
    // holds).
    rebuildSourcePane(content);
  }
}

/**
 * Builds the source pane (the raw-markdown textarea) — the note's editor.
 * The textarea inherits #note's spellcheck state — the Settings > Text
 * toggle reaches it live (the toggle rewrites the attribute; CSS and the
 * browser's own red squiggles follow).
 */
function buildSourcePane(host: HTMLElement, content: string): HTMLTextAreaElement {
  const source = document.createElement('textarea');
  source.className = 'markdown-source';
  source.value = content;
  source.setAttribute('aria-label', 'Markdown source');
  source.placeholder =
    host.dataset.placeholder ??
    'Type your notes here and when you come back all your notes will be right here...';
  wireSourcePane(source);
  return source;
}

/**
 * Replaces the source pane with a fresh one carrying the content — the
 * reliable way to reset the textarea's native undo stack between notes.
 */
function rebuildSourcePane(content: string): void {
  if (!live) {
    return;
  }
  const fresh = buildSourcePane(live.host, content);
  if (live.source.parentElement === live.root) {
    live.source.replaceWith(fresh);
  } else {
    live.root.prepend(fresh);
  }
  live.source = fresh;
}

/** The source pane's keyboard grammar (GitHub's source editor). */
function wireSourcePane(source: HTMLTextAreaElement): void {
  // Every keystroke that can move the caret or change the selection
  // refreshes the toolbar's pressed states.
  const notify = (): void => {
    if (markdownSourceTextarea() === source) {
      selectionListeners.forEach((fn) => fn(sourceSelectionState(source)));
    }
  };
  for (const type of ['keyup', 'mouseup', 'click', 'focus', 'input'] as const) {
    source.addEventListener(type, () => {
      notify();
      if (type === 'input') {
        // The read pane stays live for the edits that arrive while it is
        // showing (typing in split, dictation, the context menu, task
        // toggles) — direct typing reaches it through the debounce.
        schedulePreviewRender();
      }
    });
  }

  // The continuation dedupe's IME/mobile path — beforeinput carries the
  // composed text keydown never sees (the keydown hook below covers the
  // physical-key path; the one-shot slot makes the pair idempotent).
  source.addEventListener('beforeinput', (event) => {
    if (event.inputType === 'insertText') {
      dedupeTypedMarkerOverContinuation(source, event.data);
    }
  });

  // Image capture — paste and drop ride the attachment store (see
  // note-images.ts): the files compress and land offline-first, the
  // note's text carries a tiny `padify-att:` reference. A paste or drop
  // with NO image files keeps the textarea's native behavior untouched.
  source.addEventListener('paste', (event) => {
    const files = imageFilesFrom(event.clipboardData?.files);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    void insertMarkdownImageFiles(files);
  });
  source.addEventListener('dragover', (event) => {
    // Admit the drag only when it actually carries image files — every
    // other drag (text, links) keeps the browser's default semantics.
    const dataTransfer = event.dataTransfer;
    if (imageFilesFrom(dataTransfer?.files).length > 0) {
      event.preventDefault();
      if (dataTransfer) {
        dataTransfer.dropEffect = 'copy';
      }
    }
  });
  source.addEventListener('drop', (event) => {
    const files = imageFilesFrom(event.dataTransfer?.files);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    void insertMarkdownImageFiles(files);
  });

  source.addEventListener('keydown', (event) => {
    // The user's own typed marker right after a continuation replaces the
    // auto one (typing stays literal); the native insert then follows.
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      dedupeTypedMarkerOverContinuation(source, event.key);
      return;
    }
    // Ctrl/Cmd shortcuts — GitHub's source-editor set.
    if (event[isApplePlatform() ? 'metaKey' : 'ctrlKey'] && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        toggleWrap(source, '**');
        notify();
        return;
      }
      if (key === 'i') {
        event.preventDefault();
        toggleWrap(source, '*');
        notify();
        return;
      }
      if (key === 'e') {
        event.preventDefault();
        toggleWrap(source, '`');
        notify();
        return;
      }
      if (key === 'x' && event.shiftKey) {
        event.preventDefault();
        toggleWrap(source, '~~');
        notify();
        return;
      }
      return; // Ctrl+Z/Y and friends stay native.
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      indentLines(source, event.shiftKey ? -1 : 1);
      notify();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      if (continueListOnEnter(source)) {
        event.preventDefault();
        notify();
      }
    }
  });
}

/** Renders the preview pane from the live markdown. */
function renderLivePreview(): void {
  if (!live) {
    return;
  }
  // The engine rides its lazy chunk (render-lazy.ts); until it lands
  // the preview shows the source in a pre — the same fallback a
  // mermaid diagram leaves standing — and the load lands re-renders
  // for real. After the first load this branch is never taken again.
  const rendered = renderMarkdownToHtmlIfLoaded(live.source.value, {
    sourceLines: viewMode === 'split',
  });
  if (rendered === null) {
    live.preview.innerHTML = '';
    const pre = document.createElement('pre');
    pre.textContent = live.source.value;
    live.preview.append(pre);
    void ensureMarkdownRenderer().then(() => renderLivePreview());
    return;
  }
  live.preview.innerHTML = rendered;
  if (viewMode === 'split') {
    rebuildSourceMirror(live.source);
  }
  renderMathIn(live.preview);
  // The mermaid pass: ```mermaid containers hydrate into diagrams (the
  // engines ride a lazy chunk; the code fallback shows until then and
  // stands permanently for diagrams that fail to parse).
  void renderMermaidIn(live.preview);
  // The image pass: `padify-att:` srcs swap to their blob URLs (local
  // store first, the cloud's lazy pull when the bytes are another
  // device's); what cannot load reads as the missing-image placeholder.
  live.resolver.resolve(live.preview);
  if (viewMode === 'split') {
    if (markdownSyncScrollEnabled()) {
      syncSplitScroll(live.source, live.preview);
    }
    return;
  }
  // Preview mode renders anchorless — no mirror to keep warm.
  if (sourceMirror) {
    sourceMirror.remove();
    sourceMirror = null;
    mirrorLineTops = null;
  }
}

/**
 * The read pane's re-render debounce — for the edits that land while it
 * is showing beside or instead of the source (typing in split, dictation,
 * the context menu, checkbox toggles); a beat behind the typing, exactly
 * as the split pane's always been.
 */
const PREVIEW_RENDER_DEBOUNCE_MS = 250;
let previewRenderTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePreviewRender(): void {
  if (viewMode !== 'split' && viewMode !== 'preview') {
    return;
  }
  if (previewRenderTimer !== null) {
    clearTimeout(previewRenderTimer);
  }
  previewRenderTimer = setTimeout(() => {
    previewRenderTimer = null;
    if (viewMode === 'split' || viewMode === 'preview') {
      renderLivePreview();
    }
  }, PREVIEW_RENDER_DEBOUNCE_MS);
}

/**
 * Renders the preview NOW, cancelling any pending debounced render — for
 * the discrete gestures whose result the user's eye is already on. A
 * toolbar action is one event (unlike typing, where each keystroke
 * restarts the beat), so the debounce window reads as "the button did
 * nothing" — the reported "selecting text then clicking numbered list
 * doesn't always update the preview" was exactly this beat. Toolbar
 * actions, link/math applies and task toggles flush; typing keeps the
 * debounce.
 */
export function flushPreviewRender(): void {
  if (previewRenderTimer !== null) {
    clearTimeout(previewRenderTimer);
    previewRenderTimer = null;
  }
  if (viewMode === 'split' || viewMode === 'preview') {
    renderLivePreview();
  }
}

/**
 * The task-line scan for the preview toggle — the RENDERER's own grammar,
 * mirrored (C7). The old single regex disagreed with it on both ends:
 * it matched over-indented lines the renderer shows as code (indentWidth
 * >= 4 is content, never a list marker), and it skipped tab-padded items
 * the renderer shows as checkboxes (LIST_BULLET/LIST_ORDERED admit a tab
 * as the marker padding). Either drift moved the nth scan hit off the
 * nth rendered checkbox, and the nth click flipped the WRONG line. The
 * scan below follows matchListItem line for line: leading-space indent
 * under four, the same marker regexes, markerPadding's rule, the same
 * task-marker shape.
 */

/** The check character's source position and its current state. */
interface PreviewTaskHit {
  at: number;
  checked: boolean;
}

/** indentWidth's reading (render.ts): leading SPACES only — a tab is the
 *  first non-space character, so a tab-indented line is not indented. */
function previewIndentWidth(line: string): number {
  const firstOther = line.search(/[^ ]/);
  return firstOther === -1 ? line.length : firstOther;
}

/** markerPadding's rule (render.ts), one mirror: 1-4 spaces after the
 *  marker, five collapsing to one (the first space is the padding). */
function previewMarkerPadding(rest: string): number {
  let padding = 0;
  while (padding < 4 && rest[padding] === ' ') {
    padding += 1;
  }
  if (padding === 4 && rest[4] === ' ') {
    padding = 1;
  }
  return Math.max(padding, 1);
}

function scanPreviewTaskLines(source: string): PreviewTaskHit[] {
  const hits: PreviewTaskHit[] = [];
  let lineStart = 0;
  for (const line of source.split('\n')) {
    if (previewIndentWidth(line) < 4) {
      const stripped = line.replace(/^ +/, '');
      const bullet = /^([-*+])([ \t]+|$)/.exec(stripped);
      const ordered = /^(\d{1,9})([.)])([ \t]+|$)/.exec(stripped);
      if (bullet || ordered) {
        const markerLen = bullet ? bullet[1]!.length : ordered![1]!.length + ordered![2]!.length;
        const rest = stripped.slice(markerLen);
        const padding = previewMarkerPadding(rest);
        const taskMatch = /^\[([ xX])\](?:[ \t]+|$)/.exec(rest.slice(padding));
        if (taskMatch) {
          hits.push({
            // The check character sits one past the opening bracket.
            at: lineStart + (line.length - stripped.length) + markerLen + padding + 1,
            checked: taskMatch[1] !== ' ',
          });
        }
      }
    }
    lineStart += line.length + 1;
  }
  return hits;
}

/**
 * Flips the clicked task item's checkbox by rewriting the SOURCE: the nth
 * task marker in the markdown corresponds to the nth checkbox in the
 * render (both walk the document in order). Returns false when the source
 * holds no matching marker — a hand-mangled note renders checkboxes the
 * source cannot express, and those stay read-only.
 */
function togglePreviewTask(item: Element): boolean {
  if (!live) {
    return false;
  }
  const checkboxes = [...live.preview.querySelectorAll('input[type="checkbox"]')];
  const index = checkboxes.findIndex((box) => item === box.parentElement);
  if (index === -1) {
    return false;
  }
  const source = live.source.value;
  const hit = scanPreviewTaskLines(source)[index];
  if (!hit) {
    return false;
  }
  const toggled = source.slice(0, hit.at) + (hit.checked ? ' ' : 'x') + source.slice(hit.at + 1);
  applyToggledSource(toggled);
  return true;
}

/**
 * Writes a toggled source back into the textarea and announces the edit —
 * the click was a USER gesture, and autosave, the word count and the save
 * indicator follow exactly as if the user had typed it.
 */
function applyToggledSource(nextSource: string): void {
  if (!live || live.source.value === nextSource) {
    return;
  }
  live.source.value = nextSource;
  live.host.dispatchEvent(new Event('input', { bubbles: true }));
  // The checkbox the user just clicked is ON SCREEN — the flip must be
  // visible in the same frame, not one debounce beat later.
  flushPreviewRender();
}

/** Tears a surface down (a superseded mount or the shell's stand-down). */
function teardown(target: LiveMarkdown): void {
  if (live === target) {
    live = null;
    sourceMirror = null;
    mirrorLineTops = null;
  }
  if (previewRenderTimer !== null) {
    clearTimeout(previewRenderTimer);
    previewRenderTimer = null;
  }
  // The image resolver's blob URLs go with the surface — the next mount
  // re-resolves from the store (the URL cache must not outlive the DOM
  // it fed, or an img whose note was deleted would keep its bytes alive).
  target.resolver.release();
}

/**
 * The caret/selection's state snapshot, on demand — the context menu's
 * markdown layer (and tests) ask synchronously instead of subscribing.
 */
export function markdownSelectionStateNow(): MarkdownSelectionState | null {
  const source = markdownSourceTextarea();
  return source ? sourceSelectionState(source) : null;
}

/**
 * Recomputes and re-notifies the pressed-state listeners — the toolbar
 * calls this after every command it dispatches: a toggle does not move
 * the selection, so the selectionUpdated signal alone would leave the
 * buttons a beat behind the document.
 */
export function refreshMarkdownSelectionState(): void {
  const source = markdownSourceTextarea();
  if (!source) {
    return;
  }
  const state = sourceSelectionState(source);
  selectionListeners.forEach((fn) => fn(state));
}

/**
 * The single character before the caret ('' at the note's start) — the
 * dictation pass's smart spacing/capitalisation input, answered from the
 * live textarea.
 */
export function markdownCharBeforeCaret(): string {
  const source = markdownSourceTextarea();
  if (!source) {
    return '';
  }
  const { selectionStart, selectionEnd } = source;
  if (selectionStart !== selectionEnd || selectionStart === 0) {
    return '';
  }
  return source.value[selectionStart - 1] ?? '';
}

// ---------------------------------------------------------------------------
// Image capture — the shared insert path (paste, drop, the toolbar row)
// ---------------------------------------------------------------------------

/**
 * Captures image files into the attachment store and inserts their
 * markdown references at the caret — the paste and drop handlers and
 * the toolbar's image row all land here. Each file is independent: one
 * that fails (unsupported type, over the cap, no IndexedDB) says so in
 * a toast while the rest still insert.
 */
export async function insertMarkdownImageFiles(files: File[]): Promise<void> {
  if (!live || files.length === 0) {
    return;
  }
  const ta = live.source;
  const parts: string[] = [];
  for (const file of files) {
    const result = await prepareImageAttachment(file);
    if (!result.ok) {
      showToast(imageFailureMessage(file.name, result.reason));
      continue;
    }
    parts.push(imageMarkdownFor(result.image));
  }
  if (parts.length === 0) {
    return;
  }
  // The prepare loop awaits per file — the surface may have stood down and
  // remounted (a note switch mid-drag) while it ran. Every other async
  // path here re-checks after its awaits; this edit must too, or the
  // markdown lands in a detached textarea and the images are silently
  // lost. Honest answer on a stale surface: refuse + say so.
  if (!live || live.source !== ta || !ta.isConnected) {
    showToast('The note switched while the images prepared — they were not inserted.');
    return;
  }
  // The textarea's own edit path: native undo, the input announce rides
  // execCommand (applyEdit's fallback dispatches it by hand).
  const text = parts.join('\n');
  applyEdit(ta, ta.selectionStart, ta.selectionEnd, text, ta.selectionStart + text.length);
  schedulePreviewRender();
}

/** The toolbar's image row: the file picker, then the shared insert. */
export async function openMarkdownImagePicker(): Promise<void> {
  const files = await pickImageFiles();
  await insertMarkdownImageFiles(files);
}

/** The capture refusal's toast copy — honest about the why. */
function imageFailureMessage(name: string, reason: PrepareImageFailure): string {
  switch (reason) {
    case 'unsupported':
      return `"${name}" isn't an image Padify can store (png, jpeg, webp, gif).`;
    case 'too-large':
      return `"${name}" is too large — images are capped at 5 MB.`;
    case 'no-storage':
      return "This device can't store images (no IndexedDB) — the image was not added.";
    case 'failed':
      return `"${name}" couldn't be read as an image.`;
  }
}

// The registry entry — the seam everything already routes through.
registerNoteSurface('text', new MarkdownNoteSurface());
