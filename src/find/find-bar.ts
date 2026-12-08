/**
 * The find bar — ONE in-note Find over every note kind the editor can
 * open, entered by Ctrl/Cmd+F (the chord dispatcher routes it here; the
 * drawing keeps the vendor's own Find on canvas and the task list keeps
 * its reminders rail filter — the two kinds whose surfaces own their
 * search seams already).
 *
 * WHAT IT ANSWERS. The workspace palette (search.ts, Ctrl+P) answers
 * "which NOTE says this"; this bar answers "where in THIS note" — the
 * Chrome-and-text-editor gesture the vendor's canvas search delivers on
 * drawings and the html/markdown surfaces had no answer for at all (bare
 * Ctrl+F used to fall through to the browser, whose find cannot see a
 * contenteditable's overflow or a textarea's soft wraps).
 *
 * THE TWO ENGINES. One face, two projection-specific engines behind it:
 *   - html kinds (plain, rich): the LIVE #note DOM is walked into a text
 *     map (each character carrying its node + offset), so matches can
 *     span inline boundaries (a bold span, a link) — the same
 *     cross-boundary honesty the word count's canonical reader already
 *     speaks. Matches highlight through the CSS Custom Highlight API
 *     (a paint-only registry: nothing enters the note's DOM, so the
 *     sanitizer, the autosave and the model port never see it), and the
 *     focused match is selected with a real Selection and scrolled to
 *     center. The KaTeX accessibility clone (.katex-mathml) is skipped —
 *     the same trap the statistics modal already dodges.
 *   - markdown: the source textarea is the truth (the surface's own
 *     doctrine), so the value is searched and the focused match takes a
 *     real setSelectionRange + scroll; when the preview pane is visible
 *     its rendered DOM highlights too, so a reader in preview mode still
 *     sees what matched.
 *
 * THE OPTIONS. Match case and Match whole word, persisted under one
 * localStorage key shared with the vendor canvas search (the vendor
 * reads the same shape directly — the vendor's boundary cannot import
 * app code, so the KEY is the seam). Both engines honor both options.
 *
 * THE DISCIPLINES (the repo's own): the bar mounts ONCE at boot and
 * binds every listener once (the singleton-page rule); its dynamic
 * content is textContent only — no HTML passes through innerHTML, so no
 * escape discipline is needed; the note's DOM is never mutated (the
 * Highlight API paints, the Selection selects, setSelectionRange moves a
 * caret — none of it dirties the note or its undo stack); Escape and the
 * arrows ride the bar's own keydown, the chord dispatcher's Ctrl+F
 * refocuses the field when the bar is already open.
 */

import { markdownSourceTextarea, markdownViewMode } from '../editor/markdown/surface';
import { isMarkdownNote } from '../editor/note-types';
import type { TabManager } from '../tabs';
import {
  buildMatcher,
  collectText,
  findInText,
  MAX_MATCHES,
  rangesForMatch,
  type TextMap,
} from './matcher';
import { readFindOptions, writeFindOptions } from './find-options';

/** The typing debounce — the same rhythm the workspace palette uses. */
const SEARCH_DEBOUNCE_MS = 120;

/** The interface other modules use (the chord dispatcher, the shell). */
export interface FindBarHandle {
  open(prefill?: string): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
}

let handle: FindBarHandle | null = null;

/** Registered once by initFindBar (the composition root); a no-op
 * answer before boot finished, like every other surface. */
export function getFindBar(): FindBarHandle | null {
  return handle;
}

/**
 * Builds and wires the find bar. Called once by app.ts after the tab
 * manager exists; safe to call twice (the second call is a no-op).
 */
export function initFindBar(deps: { tabManager: TabManager }): void {
  if (handle) return;
  const { tabManager } = deps;

  const stage = document.querySelector<HTMLElement>('#textareaContainer .starter-template');
  if (!stage) return;

  // ---- the face (built once; textContent everywhere) -------------------
  const bar = document.createElement('div');
  bar.className = 'find-bar';
  bar.hidden = true;
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', 'Find in note');

  const field = document.createElement('div');
  field.className = 'find-bar-field';

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('width', '14');
  icon.setAttribute('height', '14');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '2');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('aria-hidden', 'true');
  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  circle.setAttribute('cx', '11');
  circle.setAttribute('cy', '11');
  circle.setAttribute('r', '7');
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  arrow.setAttribute('d', 'm21 21-4.3-4.3');
  icon.append(circle, arrow);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'find-bar-input';
  input.placeholder = 'Find in note…';
  input.setAttribute('aria-label', 'Find in note');
  input.spellcheck = false;
  input.autocomplete = 'off';

  field.append(icon, input);

  const count = document.createElement('span');
  count.className = 'find-bar-count';
  count.setAttribute('aria-live', 'polite');

  const toggleCase = document.createElement('button');
  toggleCase.type = 'button';
  toggleCase.className = 'find-bar-toggle';
  toggleCase.textContent = 'Aa';
  toggleCase.title = 'Match case';
  toggleCase.setAttribute('aria-label', 'Match case');
  toggleCase.setAttribute('aria-pressed', 'false');

  const toggleWord = document.createElement('button');
  toggleWord.type = 'button';
  toggleWord.className = 'find-bar-toggle';
  // The glyph is the canvas find's own: `ab` with the underline bar (the
  // CSS carries the line) — one vocabulary across every find face.
  toggleWord.textContent = 'ab';
  toggleWord.dataset.option = 'word';
  toggleWord.title = 'Match whole word';
  toggleWord.setAttribute('aria-label', 'Match whole word');
  toggleWord.setAttribute('aria-pressed', 'false');

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'find-bar-nav';
  prevBtn.title = 'Previous match (Shift+Enter)';
  prevBtn.setAttribute('aria-label', 'Previous match');
  const upSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  upSvg.setAttribute('viewBox', '0 0 24 24');
  upSvg.setAttribute('width', '13');
  upSvg.setAttribute('height', '13');
  upSvg.setAttribute('fill', 'none');
  upSvg.setAttribute('stroke', 'currentColor');
  upSvg.setAttribute('stroke-width', '2.2');
  upSvg.setAttribute('stroke-linecap', 'round');
  upSvg.setAttribute('aria-hidden', 'true');
  const upPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  upPath.setAttribute('d', 'm18 15-6-6-6 6');
  upSvg.append(upPath);
  prevBtn.append(upSvg);

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'find-bar-nav';
  nextBtn.title = 'Next match (Enter)';
  nextBtn.setAttribute('aria-label', 'Next match');
  const downSvg = upSvg.cloneNode(true) as SVGSVGElement;
  downSvg.querySelector('path')?.setAttribute('d', 'm6 9 6 6 6-6');
  nextBtn.append(downSvg);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'find-bar-close';
  closeBtn.title = 'Close (Escape)';
  closeBtn.setAttribute('aria-label', 'Close find');
  const closeSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  closeSvg.setAttribute('viewBox', '0 0 24 24');
  closeSvg.setAttribute('width', '13');
  closeSvg.setAttribute('height', '13');
  closeSvg.setAttribute('fill', 'none');
  closeSvg.setAttribute('stroke', 'currentColor');
  closeSvg.setAttribute('stroke-width', '2.2');
  closeSvg.setAttribute('stroke-linecap', 'round');
  closeSvg.setAttribute('aria-hidden', 'true');
  const closePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  closePath.setAttribute('d', 'M6 6l12 12M18 6 6 18');
  closeSvg.append(closePath);
  closeBtn.append(closeSvg);

  bar.append(field, count, toggleCase, toggleWord, prevBtn, nextBtn, closeBtn);
  stage.append(bar);

  // ---- state ------------------------------------------------------------
  let options = readFindOptions();
  let open = false;
  let debounceTimer: number | null = null;
  /** The current engine's matches, in document order. */
  let ranges: Range[] = [];
  /** For the textarea engine: value-space [start, end] pairs + its text. */
  let valueHits: Array<[number, number]> = [];
  let valueText = '';
  let focused = -1;
  /** The engine the CURRENT note uses (re-derived on every run). */
  let engine: 'dom' | 'textarea' = 'dom';

  const syncToggles = (): void => {
    toggleCase.classList.toggle('is-active', options.matchCase);
    toggleCase.setAttribute('aria-pressed', String(options.matchCase));
    toggleWord.classList.toggle('is-active', options.wholeWord);
    toggleWord.setAttribute('aria-pressed', String(options.wholeWord));
  };
  syncToggles();

  const clearPaint = (): void => {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      CSS.highlights.delete('padify-find');
      CSS.highlights.delete('padify-find-active');
    }
  };

  const paintDom = (map: TextMap, hits: Array<[number, number]>): void => {
    ranges = [];
    valueHits = [];
    for (const [start, end] of hits) {
      ranges.push(...rangesForMatch(map, start, end));
    }
    if (typeof CSS !== 'undefined' && CSS.highlights && ranges.length > 0) {
      CSS.highlights.set('padify-find', new Highlight(...ranges));
    }
  };

  const paintTextarea = (hits: Array<[number, number]>): void => {
    ranges = [];
    valueHits = hits;
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      // The preview pane (when visible) paints the same matches; the
      // source pane needs no registry — the caret IS the focus there.
      const previewRoot = stage.querySelector('.markdown-preview');
      if (previewRoot && markdownViewMode() !== 'source') {
        const map = collectText(previewRoot);
        const previewRanges: Range[] = [];
        for (const [start, end] of hits) {
          previewRanges.push(...rangesForMatch(map, start, end));
        }
        if (previewRanges.length > 0) {
          CSS.highlights.set('padify-find', new Highlight(...previewRanges));
        }
      }
    }
  };

  const focusDomMatch = (index: number): void => {
    const range = ranges[index];
    if (!range) return;
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    const host = range.startContainer.parentElement;
    host?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  const focusTextareaMatch = (index: number): void => {
    const textarea = markdownSourceTextarea();
    const hit = valueHits[index];
    if (!textarea || !hit) return;
    const [start, end] = hit;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, end);
    // The browser scrolls the caret into view when the selection moves
    // on a focused textarea; the line math is the belt to its braces.
    const before = valueText.slice(0, start);
    const line = before.split('\n').length - 1;
    const lineHeight = parseFloat(window.getComputedStyle(textarea).lineHeight) || 20;
    const target = Math.max(0, line * lineHeight - textarea.clientHeight / 3);
    textarea.scrollTop = target;
  };

  const totalMatches = (): number => (engine === 'textarea' ? valueHits.length : ranges.length);

  const runSearch = (): void => {
    const query = input.value;
    clearPaint();
    ranges = [];
    valueHits = [];
    valueText = '';
    focused = -1;

    const active = tabManager.getActive();
    if (!active || query.trim() === '') {
      count.textContent = '';
      return;
    }

    const matcher = buildMatcher(query, options);
    if (!matcher) {
      count.textContent = '0 / 0';
      return;
    }

    const noteHost = document.getElementById('note');
    if (isMarkdownNote(active)) {
      engine = 'textarea';
      const textarea = markdownSourceTextarea();
      if (!textarea) {
        count.textContent = '';
        return;
      }
      valueText = textarea.value;
      const hits = findInText(valueText, matcher);
      paintTextarea(hits);
      count.textContent = hits.length === 0 ? 'No matches' : `0 / ${hits.length}`;
    } else if (noteHost) {
      engine = 'dom';
      const map = collectText(noteHost);
      const hits = findInText(map.text, matcher);
      paintDom(map, hits);
      const capped = hits.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(hits.length);
      count.textContent = hits.length === 0 ? 'No matches' : `0 / ${capped}`;
    } else {
      engine = 'dom';
      count.textContent = '';
    }
  };

  const paintFocus = (): void => {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      CSS.highlights.delete('padify-find-active');
      if (engine === 'dom' && focused >= 0 && ranges[focused]) {
        CSS.highlights.set('padify-find-active', new Highlight(ranges[focused]));
      }
    }
    const total = totalMatches();
    if (total === 0) {
      count.textContent = input.value.trim() === '' ? '' : 'No matches';
      return;
    }
    const capped = total >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(total);
    count.textContent = `${focused + 1} / ${capped}`;
  };

  const goTo = (index: number): void => {
    const total = totalMatches();
    if (total === 0) return;
    focused = ((index % total) + total) % total;
    if (engine === 'textarea') {
      focusTextareaMatch(focused);
    } else {
      focusDomMatch(focused);
    }
    paintFocus();
  };

  const goToNext = (): void => goTo(focused + 1);
  const goToPrev = (): void => goTo(focused - 1);

  const scheduleSearch = (): void => {
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      runSearch();
      // A fresh search lands on the first match, like every editor.
      if (input.value.trim() !== '') goTo(0);
    }, SEARCH_DEBOUNCE_MS);
  };

  const close = (): void => {
    if (!open) return;
    open = false;
    bar.hidden = true;
    clearPaint();
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    // The match selection is paint-only, and the note's caret comes
    // back — the model never moved, so nothing persists.
    tabManager.focusEditor();
  };

  const openBar = (prefill?: string): void => {
    const active = tabManager.getActive();
    if (!active) return;
    open = true;
    bar.hidden = false;
    if (typeof prefill === 'string') {
      input.value = prefill;
    }
    syncToggles();
    runSearch();
    if (input.value.trim() !== '' && prefill !== undefined) {
      goTo(0);
    }
    input.focus();
    input.select();
  };

  const toggleBar = (): void => {
    if (open) close();
    else openBar();
  };

  // ---- the one-time bindings --------------------------------------------
  input.addEventListener('input', scheduleSearch);

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      goToNext();
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      goToPrev();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });

  toggleCase.addEventListener('click', () => {
    options = { ...options, matchCase: !options.matchCase };
    writeFindOptions(options);
    syncToggles();
    runSearch();
    if (input.value.trim() !== '') goTo(0);
    input.focus();
  });

  toggleWord.addEventListener('click', () => {
    options = { ...options, wholeWord: !options.wholeWord };
    writeFindOptions(options);
    syncToggles();
    runSearch();
    if (input.value.trim() !== '') goTo(0);
    input.focus();
  });

  prevBtn.addEventListener('click', goToPrev);
  nextBtn.addEventListener('click', goToNext);
  closeBtn.addEventListener('click', close);

  // Edits while the bar is open re-run the search: the announce contract
  // (one bubbling `input` on the #note host) covers both engines — the
  // markdown textarea's input bubbles to the host by the DOM's own rules.
  const noteHost = document.getElementById('note');
  noteHost?.addEventListener(
    'input',
    () => {
      if (open) scheduleSearch();
    },
    { passive: true },
  );

  // A tab switch closes the bar — a find is per-note, like a selection.
  tabManager.addActiveListener(() => {
    if (open) close();
  });

  // A resize can re-wrap the markdown preview (its highlights are
  // positions over rendered text) — refresh cheaply while open.
  window.addEventListener('resize', () => {
    if (open && input.value.trim() !== '') {
      runSearch();
    }
  });

  handle = {
    open: openBar,
    close,
    toggle: toggleBar,
    isOpen: () => open,
  };
}
