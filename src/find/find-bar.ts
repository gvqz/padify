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
 * THE UNIFIED CARD FACE (2026-12-08). Shares the floating 312px vertical
 * card anatomy with Drawingpad's Find on canvas: header ("Find in note" +
 * ×), 36px search field + Aa / ab option toggles, status count + [↑][↓]
 * navigation, and a live scrollable snippet result list with click-to-jump.
 *
 * THE TWO ENGINES. One face, two projection-specific engines behind it:
 *   - html kinds (plain, rich): the LIVE #note DOM is walked into a text
 *     map (each character carrying its node + offset), so matches can
 *     span inline boundaries (a bold span, a link). Logical hits track
 *     { start, end, ranges } 1:1 so a cross-element match counts as ONE
 *     hit (never double-counted by split text nodes), highlights all its
 *     ranges via the CSS Custom Highlight API, and renders one snippet row.
 *   - markdown: the source textarea is the truth, so valueHits tracks
 *     [start, end) in valueText and focuses with setSelectionRange + scroll;
 *     when the preview pane is visible its rendered DOM highlights too.
 */

import { markdownSourceTextarea, markdownViewMode } from '../editor/markdown/surface';
import { isMarkdownNote } from '../editor/note-types';
import type { TabManager } from '../tabs';
import {
  buildMatcher,
  buildMatchSnippet,
  collectText,
  findInText,
  MAX_MATCHES,
  rangesForMatch,
  type TextMap,
} from './matcher';
import { readFindOptions, writeFindOptions } from './find-options';

/** The typing debounce — the same rhythm the workspace palette uses. */
const SEARCH_DEBOUNCE_MS = 120;

/** Cap rendered snippet rows in the dropdown list so a massive search
 *  stays responsive while count + [↑][↓] step through all matches. */
const RESULT_LIST_CAP = 200;

/** The interface other modules use (the chord dispatcher, the shell). */
export interface FindBarHandle {
  open(prefill?: string): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
}

interface DomHit {
  start: number;
  end: number;
  ranges: Range[];
}

let handle: FindBarHandle | null = null;

/** Registered once by initFindBar (the composition root); a no-op
 * answer before boot finished, like every other surface. */
export function getFindBar(): FindBarHandle | null {
  return handle;
}

/**
 * Builds and wires the find card. Called once by app.ts after the tab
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

  const topRow = document.createElement('div');
  topRow.className = 'find-bar-top';
  const titleEl = document.createElement('span');
  titleEl.className = 'find-bar-title';
  titleEl.textContent = 'Find in note';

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
  topRow.append(titleEl, closeBtn);

  const body = document.createElement('div');
  body.className = 'find-bar-body';

  const controlsRow = document.createElement('div');
  controlsRow.className = 'find-bar-controls';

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

  const optionsGroup = document.createElement('div');
  optionsGroup.className = 'find-bar-options';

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
  toggleWord.textContent = 'ab';
  toggleWord.dataset.option = 'word';
  toggleWord.title = 'Match whole word';
  toggleWord.setAttribute('aria-label', 'Match whole word');
  toggleWord.setAttribute('aria-pressed', 'false');
  optionsGroup.append(toggleCase, toggleWord);

  controlsRow.append(field, optionsGroup);

  const statusRow = document.createElement('div');
  statusRow.className = 'find-bar-status';
  statusRow.hidden = true;

  const count = document.createElement('span');
  count.className = 'find-bar-count';
  count.setAttribute('aria-live', 'polite');

  const navGroup = document.createElement('div');
  navGroup.className = 'find-bar-navs';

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
  navGroup.append(prevBtn, nextBtn);

  statusRow.append(count, navGroup);

  const resultsList = document.createElement('div');
  resultsList.className = 'find-bar-results';
  resultsList.setAttribute('role', 'listbox');
  resultsList.setAttribute('aria-label', 'Matching snippets');
  resultsList.hidden = true;

  body.append(controlsRow, statusRow, resultsList);
  bar.append(topRow, body);
  stage.append(bar);

  // ---- state ------------------------------------------------------------
  let options = readFindOptions();
  let open = false;
  let debounceTimer: number | null = null;
  let domHits: DomHit[] = [];
  let domText = '';
  let valueHits: Array<[number, number]> = [];
  let valueText = '';
  let focused = -1;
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

  const totalMatches = (): number => (engine === 'textarea' ? valueHits.length : domHits.length);

  const formatResultsCount = (total: number): string => {
    if (total === 0) return 'No results';
    const capped = total >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(total);
    const noun = total === 1 ? 'result' : 'results';
    if (focused >= 0) {
      return `${focused + 1} / ${capped} ${noun}`;
    }
    return `${capped} ${noun}`;
  };

  const syncActiveResultRow = (): void => {
    const rows = resultsList.querySelectorAll<HTMLButtonElement>('.find-bar-result');
    rows.forEach((row, idx) => {
      const isCurrent = idx === focused;
      row.classList.toggle('is-active', isCurrent);
      row.setAttribute('aria-selected', String(isCurrent));
      if (isCurrent) {
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const renderResultsList = (): void => {
    resultsList.textContent = '';
    const total = totalMatches();
    if (total === 0 || input.value.trim() === '') {
      resultsList.hidden = true;
      return;
    }

    const sourceText = engine === 'textarea' ? valueText : domText;
    const spans: ReadonlyArray<readonly [number, number]> =
      engine === 'textarea' ? valueHits : domHits.map((hit) => [hit.start, hit.end] as const);

    const limit = Math.min(spans.length, RESULT_LIST_CAP);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < limit; i++) {
      const [start, end] = spans[i];
      const snippet = buildMatchSnippet(sourceText, start, end);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'find-bar-result';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === focused));
      if (i === focused) item.classList.add('is-active');
      item.dataset.matchIndex = String(i);

      const preview = document.createElement('span');
      preview.className = 'find-bar-result-text';
      if (snippet.moreBefore) preview.append('…');
      if (snippet.before) preview.append(snippet.before);
      const strong = document.createElement('strong');
      strong.textContent = snippet.match;
      preview.append(strong);
      if (snippet.after) preview.append(snippet.after);
      if (snippet.moreAfter) preview.append('…');

      item.append(preview);
      fragment.append(item);
    }
    if (spans.length > limit) {
      const note = document.createElement('div');
      note.className = 'find-bar-results-note';
      note.textContent = `Showing first ${limit} of ${spans.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : spans.length} results — use arrows to step all.`;
      fragment.append(note);
    }
    resultsList.append(fragment);
    resultsList.hidden = false;
  };

  const paintDom = (map: TextMap, hits: Array<[number, number]>): void => {
    domHits = [];
    domText = map.text;
    valueHits = [];
    const allRanges: Range[] = [];
    for (const [start, end] of hits) {
      const hitRanges = rangesForMatch(map, start, end);
      if (hitRanges.length > 0) {
        domHits.push({ start, end, ranges: hitRanges });
        allRanges.push(...hitRanges);
      }
    }
    if (typeof CSS !== 'undefined' && CSS.highlights && allRanges.length > 0) {
      CSS.highlights.set('padify-find', new Highlight(...allRanges));
    }
  };

  const paintTextarea = (matcher: RegExp): void => {
    domHits = [];
    domText = '';
    // The SOURCE lane keeps its own offsets: the textarea selection and
    // scroll (focusTextareaMatch) and the snippet rows speak source
    // coordinates, and findInText ran over valueText for them.
    valueHits = findInText(valueText, matcher);
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      const previewRoot = stage.querySelector('.markdown-preview');
      if (previewRoot && markdownViewMode() !== 'source') {
        // The PREVIEW lane matches its OWN text (COR-3): the hits above
        // are offsets into the markdown SOURCE, and the rendered preview
        // is a different string — a heading drops its '## ', a bullet its
        // '- ', a link renders its label only, emphasis strips its
        // markers. Mapping source offsets onto the preview's text map
        // shifted every subsequent highlight onto the wrong characters
        // (searching 'todo' in a note containing '## todo' garbled the
        // hit). Run the matcher over the preview's collected text
        // separately; the two lanes agree on WHICH words match, not on
        // byte offsets.
        const map = collectText(previewRoot);
        const previewHits = findInText(map.text, matcher);
        const previewRanges: Range[] = [];
        for (const [start, end] of previewHits) {
          previewRanges.push(...rangesForMatch(map, start, end));
        }
        if (previewRanges.length > 0) {
          CSS.highlights.set('padify-find', new Highlight(...previewRanges));
        }
      }
    }
  };

  const focusDomMatch = (index: number): void => {
    const hit = domHits[index];
    if (!hit || hit.ranges.length === 0) return;
    const first = hit.ranges[0];
    const last = hit.ranges[hit.ranges.length - 1];
    const selection = window.getSelection();
    if (selection) {
      const combined = document.createRange();
      try {
        combined.setStart(first.startContainer, first.startOffset);
        combined.setEnd(last.endContainer, last.endOffset);
        selection.removeAllRanges();
        selection.addRange(combined);
      } catch {
        selection.removeAllRanges();
        selection.addRange(first);
      }
    }
    const host = first.startContainer.parentElement;
    host?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  const focusTextareaMatch = (index: number): void => {
    const textarea = markdownSourceTextarea();
    const hit = valueHits[index];
    if (!textarea || !hit) return;
    const [start, end] = hit;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, end);
    const before = valueText.slice(0, start);
    const line = before.split('\n').length - 1;
    const lineHeight = parseFloat(window.getComputedStyle(textarea).lineHeight) || 20;
    const target = Math.max(0, line * lineHeight - textarea.clientHeight / 3);
    textarea.scrollTop = target;
  };

  const syncStatusChrome = (hasQuery: boolean): void => {
    const total = totalMatches();
    if (!hasQuery) {
      statusRow.hidden = true;
      count.textContent = '';
      navGroup.hidden = true;
      return;
    }
    statusRow.hidden = false;
    count.textContent = formatResultsCount(total);
    navGroup.hidden = total === 0;
  };

  const runSearch = (): void => {
    const query = input.value;
    clearPaint();
    domHits = [];
    domText = '';
    valueHits = [];
    valueText = '';
    focused = -1;

    const active = tabManager.getActive();
    const hasQuery = query.trim() !== '';
    if (!active || !hasQuery) {
      syncStatusChrome(false);
      renderResultsList();
      return;
    }

    const matcher = buildMatcher(query, options);
    if (!matcher) {
      syncStatusChrome(true);
      renderResultsList();
      return;
    }

    const noteHost = document.getElementById('note');
    if (isMarkdownNote(active)) {
      engine = 'textarea';
      const textarea = markdownSourceTextarea();
      if (!textarea) {
        syncStatusChrome(false);
        renderResultsList();
        return;
      }
      valueText = textarea.value;
      paintTextarea(matcher);
    } else if (noteHost) {
      engine = 'dom';
      const map = collectText(noteHost);
      const hits = findInText(map.text, matcher);
      paintDom(map, hits);
    } else {
      engine = 'dom';
      syncStatusChrome(false);
      renderResultsList();
      return;
    }

    syncStatusChrome(true);
    renderResultsList();
  };

  const paintFocus = (): void => {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      CSS.highlights.delete('padify-find-active');
      if (engine === 'dom' && focused >= 0 && domHits[focused]) {
        CSS.highlights.set('padify-find-active', new Highlight(...domHits[focused].ranges));
      }
    }
    syncStatusChrome(input.value.trim() !== '');
    syncActiveResultRow();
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
    } else if (event.key === 'ArrowDown' && totalMatches() > 0) {
      event.preventDefault();
      goToNext();
    } else if (event.key === 'ArrowUp' && totalMatches() > 0) {
      event.preventDefault();
      goToPrev();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });

  resultsList.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const row = target.closest<HTMLButtonElement>('.find-bar-result');
    const rawIndex = row?.dataset.matchIndex;
    if (rawIndex == null) return;
    const idx = Number(rawIndex);
    if (Number.isInteger(idx)) {
      goTo(idx);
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

  const noteHost = document.getElementById('note');
  noteHost?.addEventListener(
    'input',
    () => {
      if (open) scheduleSearch();
    },
    { passive: true },
  );

  tabManager.addActiveListener(() => {
    if (open) close();
  });

  // A resize drags across dozens of events per gesture; each one used to
  // re-run the FULL find (the Appendix-B slop entry — highlights repaint
  // and the results list rebuilds per tick). The paint lanes are
  // viewport-independent; the only thing a resize can move is the
  // on-screen visibility of highlight targets, and the debounced rhythm
  // the typing path already uses answers that just fine.
  window.addEventListener('resize', () => {
    if (open && input.value.trim() !== '') {
      scheduleSearch();
    }
  });

  handle = {
    open: openBar,
    close,
    toggle: toggleBar,
    isOpen: () => open,
  };
}
