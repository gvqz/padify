/**
 * The Unicode character picker — the composition root.
 *
 * A virtualized, searchable character picker behind Ctrl/Cmd+Shift+O,
 * backed by the generated Unicode dataset (lazily loaded so the initial
 * app payload stays small).
 *
 * This file is the CONTROLLER only — see the split (VISUAL_REVIEW.md
 * §33.2): data loading/indexing in data.ts, the pure query pipeline in
 * query.ts, persisted preferences in prefs.ts, markup builders in
 * view.ts, the slot-pool virtualization engine in virtual-grid.ts, the
 * insertion ladder in insert.ts. Everything mutable lives in the state
 * object below, and every event funnels through ONE pipeline —
 * refresh() — so no site can hand-roll a render sequence that drifts
 * out of sync with the others (the stale-detail-after-reopen bug the
 * old six hand-assembled call sites produced).
 */
import { $ } from '../lib/q';
import { openModal, closeModal } from '../ui/behavior/modal';
import type { NotepadUI } from '../selector';
import type { UnicodeSymbol } from './types';
import { showToast } from '../ui/toast';
import { loadUnicodeData, type LoadedUnicodeData } from './data';
import {
  CATEGORY_ALL,
  CATEGORY_FAVORITES,
  CATEGORY_RECENT,
  filterSymbols,
  normalizeQuery,
  tokenizeQuery,
} from './query';
import {
  loadFavoriteChars,
  loadRecentChars,
  persistFavoriteChars,
  persistRecentChars,
  RECENT_LIMIT,
} from './prefs';
import {
  categoryMarkup,
  detailMarkup,
  DETAIL_PLACEHOLDER_HTML,
  emptyStateMarkup,
  emptyStateReason,
  highlightName,
  renderSkeleton,
  statusHtml,
  STATUS_LOADING_TEXT,
} from './view';
import { createVirtualGrid } from './virtual-grid';
import { insertSymbolText } from './insert';

export interface UnicodePickerHandle {
  /** Opens the character picker modal and focuses the search input. */
  open(): void;
  /** Inserts the given symbol at the caret in the note textarea. */
  insertSymbol(symbol: UnicodeSymbol, keepOpen?: boolean): void;
}

const SEARCH_DEBOUNCE_MS = 60;

export function initUnicodePicker(notepad: NotepadUI): UnicodePickerHandle {
  const $modal = $('#unicodePickerModal');
  const searchInput = document.getElementById('unicodeSearch') as HTMLInputElement;
  const searchClear = document.getElementById('unicodeSearchClear') as HTMLButtonElement;
  const categoriesEl = document.getElementById('unicodeCategories') as HTMLElement;
  const gridEl = document.getElementById('unicodeGrid') as HTMLElement;
  const gridInnerEl = document.getElementById('unicodeGridInner') as HTMLElement;
  const detailEl = document.getElementById('unicodeDetail') as HTMLElement;
  const statusEl = document.getElementById('unicodeStatus') as HTMLElement;

  if (
    !searchInput ||
    !searchClear ||
    !categoriesEl ||
    !gridEl ||
    !gridInnerEl ||
    !detailEl ||
    !statusEl
  ) {
    return {
      open() {
        /* markup missing — no-op */
      },
      insertSymbol() {
        /* no-op */
      },
    };
  }

  let data: LoadedUnicodeData | null = null;
  let ready = false;
  let hasOpenedOnce = false;
  let renderQueued = false;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  const state = {
    query: '',
    tokens: [] as string[],
    category: CATEGORY_ALL as string,
    filtered: [] as UnicodeSymbol[],
    activeIndex: 0,
    favorites: loadFavoriteChars(),
    recents: loadRecentChars(),
  };

  // ------------------------------------------------------------- the grid

  const virtualGrid = createVirtualGrid(gridEl, gridInnerEl, {
    get total(): number {
      return state.filtered.length;
    },
    symbolAt(index: number): UnicodeSymbol | undefined {
      return state.filtered[index];
    },
    slotView(symbol: UnicodeSymbol, index: number) {
      return {
        isActive: index === state.activeIndex,
        isFav: state.favorites.has(symbol.char),
        nameHtml: highlightName(symbol.name, state.tokens),
      };
    },
  });

  // ---------------------------------------------------------------- helpers

  function getActiveSymbol(): UnicodeSymbol | undefined {
    return state.filtered[state.activeIndex];
  }

  function activeOptionId(): string {
    const symbol = getActiveSymbol();
    return symbol ? `ucp-opt-${symbol.codepoint}` : '';
  }

  function totalRows(): number {
    return Math.ceil(state.filtered.length / virtualGrid.metrics.columns);
  }

  function setGridHeight(): void {
    const rows = Math.max(1, totalRows());
    gridInnerEl.style.height = `${rows * virtualGrid.metrics.rowHeight - virtualGrid.metrics.gapSize}px`;
  }

  function scheduleWindowRender(): void {
    if (renderQueued) return;
    renderQueued = true;
    window.requestAnimationFrame(() => {
      renderQueued = false;
      virtualGrid.renderWindow();
    });
  }

  // ------------------------------------------------------------ the pipeline

  /**
   * THE render pipeline — every event funnels here. Filters (with the
   * category-widening fallback), then repaints window, rail counts,
   * detail and status. `resetTop` scrolls the grid home (a new result
   * list must not inherit the old scroll position).
   */
  function refresh(resetTop = false): void {
    if (data) {
      const result = filterSymbols(
        data,
        state.category,
        state.tokens,
        [...state.favorites],
        state.recents,
      );
      state.filtered = result.symbols;
      if (result.widenedToAll) {
        state.category = CATEGORY_ALL;
        renderCategories();
      }
    } else {
      state.filtered = [];
    }
    state.activeIndex = 0;

    if (resetTop) {
      gridEl.scrollTop = 0;
    }
    virtualGrid.remeasure();
    setGridHeight();
    if (!ready || !data) {
      renderLoadingState();
    } else if (state.filtered.length === 0) {
      renderEmptyState();
    } else {
      removeEmptyState();
      virtualGrid.renderWindow();
      gridEl.setAttribute('aria-activedescendant', activeOptionId());
    }
    renderDetail();
    renderStatus();
  }

  // ------------------------------------------------------------ rendering

  function renderLoadingState(): void {
    virtualGrid.clearSlots();
    // Measured columns, not the pre-measure default: the first open used
    // to paint a single vertical stack of shimmer cards.
    virtualGrid.remeasure();
    renderSkeleton(gridInnerEl, Math.max(24, virtualGrid.metrics.columns * 5), {
      cardSize: virtualGrid.metrics.cardSize,
      gapSize: virtualGrid.metrics.gapSize,
      rowHeight: virtualGrid.metrics.rowHeight,
      columns: virtualGrid.metrics.columns,
    });
    statusEl.textContent = STATUS_LOADING_TEXT;
  }

  function renderEmptyState(): void {
    virtualGrid.clearSlots();
    gridInnerEl.innerHTML = '';
    // Replace any empty state already on screen: the reason for
    // emptiness changes (empty category → dead search → cleared search),
    // and a stale early-return copy outlives the state that produced it.
    const stale = gridEl.querySelector('.ucp-empty');
    const wrapper = document.createElement('div');
    wrapper.innerHTML = emptyStateMarkup(
      emptyStateReason(state.tokens, state.category),
      state.query,
    );
    const element = wrapper.firstElementChild as HTMLElement;
    if (stale) {
      stale.replaceWith(element);
    } else {
      gridEl.appendChild(element);
    }
    gridEl.removeAttribute('aria-activedescendant');
  }

  function removeEmptyState(): void {
    gridEl.querySelectorAll('.ucp-empty').forEach((el) => el.remove());
  }

  function renderCategories(): void {
    if (!data) return;
    const chips: string[] = [];

    const special: Array<[string, string, string, number]> = [
      [CATEGORY_FAVORITES, '★', 'Favorites', state.favorites.size],
      [CATEGORY_RECENT, '↺', 'Recent', state.recents.length],
    ];
    for (const [key, glyph, label, count] of special) {
      chips.push(categoryMarkup(key, glyph, label, count, state.category === key));
    }
    chips.push(`<div class="ucp-cats-divider" role="separator"></div>`);
    chips.push(
      categoryMarkup(
        CATEGORY_ALL,
        '☰',
        'All characters',
        data.totalCount,
        state.category === CATEGORY_ALL,
      ),
    );
    chips.push(`<div class="ucp-cats-divider" role="separator"></div>`);

    for (const category of data.categories) {
      chips.push(
        categoryMarkup(
          category.label,
          category.glyph,
          category.label,
          category.count,
          state.category === category.label,
        ),
      );
    }

    categoriesEl.innerHTML = chips.join('');
  }

  function renderDetail(): void {
    const symbol = getActiveSymbol();
    if (!symbol) {
      detailEl.innerHTML = DETAIL_PLACEHOLDER_HTML;
      return;
    }
    detailEl.innerHTML = detailMarkup(
      symbol,
      state.favorites.has(symbol.char),
      highlightName(symbol.name, state.tokens),
    );
  }

  function renderStatus(): void {
    if (!data) {
      statusEl.textContent = STATUS_LOADING_TEXT;
      return;
    }
    statusEl.innerHTML = statusHtml(
      state.filtered.length,
      data.totalCount,
      state.tokens,
      state.query,
      getActiveSymbol(),
    );
  }

  /** Update favorite/recent chip counts in place (no rail rebuild). */
  function refreshDynamicCounts(): void {
    const favCount = categoriesEl.querySelector('[data-cat="favorites"] .ucp-cat-count');
    if (favCount) favCount.textContent = String(state.favorites.size);
    const recentCount = categoriesEl.querySelector('[data-cat="recent"] .ucp-cat-count');
    if (recentCount) recentCount.textContent = String(state.recents.length);
  }

  // ------------------------------------------------------------- navigation

  function setActive(index: number, options?: { scroll?: boolean }): void {
    const count = state.filtered.length;
    if (count === 0) {
      state.activeIndex = 0;
      renderDetail();
      renderStatus();
      return;
    }
    const previousIndex = state.activeIndex;
    const wrapped = ((index % count) + count) % count;
    if (wrapped === previousIndex && options?.scroll !== true) {
      renderDetail();
      return;
    }
    state.activeIndex = wrapped;

    virtualGrid.syncActive(previousIndex, wrapped);
    gridEl.setAttribute('aria-activedescendant', activeOptionId());

    if (options?.scroll !== false) {
      scrollActiveIntoView();
    }
    renderDetail();
    renderStatus();
  }

  function scrollActiveIntoView(): void {
    const count = state.filtered.length;
    if (count === 0) return;
    const row = Math.floor(state.activeIndex / virtualGrid.metrics.columns);
    const cardTop = row * virtualGrid.metrics.rowHeight;
    const cardBottom = cardTop + virtualGrid.metrics.rowHeight;
    const viewTop = gridEl.scrollTop;
    const viewBottom = viewTop + gridEl.clientHeight;

    if (cardTop < viewTop) {
      gridEl.scrollTop = cardTop;
      scheduleWindowRender();
    } else if (cardBottom > viewBottom) {
      gridEl.scrollTop = cardBottom - gridEl.clientHeight;
      scheduleWindowRender();
    }
  }

  function moveActive(delta: number): void {
    if (state.filtered.length === 0) return;
    setActive(state.activeIndex + delta);
  }

  function pageDelta(): number {
    const visibleRows = Math.max(
      1,
      Math.floor(gridEl.clientHeight / virtualGrid.metrics.rowHeight),
    );
    return visibleRows * virtualGrid.metrics.columns;
  }

  // ------------------------------------------------------------ insert/copy

  /**
   * The typed/copied form of a symbol: the base char plus U+FE0F when the
   * entry carries the flag (a text-presentation emoji — VS16 is what asks
   * for the color rendering, the same rule the gemoji table applies).
   * Recents/favorites keep the BASE char — the dataset key — so lookups
   * never miss.
   */
  function symbolInsertText(symbol: UnicodeSymbol): string {
    return symbol.char + (symbol.fe0f ? '\uFE0F' : '');
  }

  function insertSymbol(symbol: UnicodeSymbol, keepOpen = false): void {
    const outcome = insertSymbolText(notepad, symbolInsertText(symbol));
    if (outcome === 'no-host') return;
    if (outcome === 'refused') {
      showToast("Symbols can't be typed into this note.");
      return;
    }

    pushRecent(symbol.char);

    if (!keepOpen) {
      close();
      return;
    }
    // The insertion focused the note under the modal — bring focus back or
    // the advertised keep-open flow is unusable: arrows move the note's
    // caret, Enter inserts newlines into the note, and the F/C shortcuts
    // are dead. Search input first: it is where the user's hands already
    // are.
    if (state.category === CATEGORY_RECENT) {
      refresh();
    }
    searchInput.focus();
  }

  function close(): void {
    closeModal($modal.get(0));
  }

  function pushRecent(char: string): void {
    state.recents = [char, ...state.recents.filter((c) => c !== char)].slice(0, RECENT_LIMIT);
    persistRecentChars(state.recents);
    refreshDynamicCounts();
  }

  function toggleFavorite(char: string): void {
    if (state.favorites.has(char)) {
      state.favorites.delete(char);
    } else {
      state.favorites.add(char);
    }
    persistFavoriteChars(state.favorites);

    const isFav = state.favorites.has(char);
    gridInnerEl.querySelectorAll('.ucp-card[data-cp]').forEach((node) => {
      const el = node as HTMLElement;
      const symbol = data?.byChar.get(char);
      if (symbol && el.dataset.cp === String(symbol.codepoint)) {
        el.classList.toggle('is-fav', isFav);
        el.dataset.fav = String(isFav);
      }
    });
    renderDetail();
    refreshDynamicCounts();

    if (state.category === CATEGORY_FAVORITES) {
      refresh();
    }
  }

  function copyText(text: string, label: string): void {
    const fallbackCopy = (): boolean => {
      const scratch = document.createElement('textarea');
      scratch.value = text;
      scratch.setAttribute('readonly', 'true');
      scratch.style.position = 'fixed';
      scratch.style.opacity = '0';
      document.body.appendChild(scratch);
      scratch.select();
      let succeeded = false;
      try {
        succeeded = document.execCommand('copy');
      } catch {
        // execCommand threw — succeeded stays false.
      }
      scratch.remove();
      return succeeded;
    };

    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast(`Copied ${label}`))
        .catch(() => {
          showToast(fallbackCopy() ? `Copied ${label}` : 'Copy failed');
        });
    } else {
      showToast(fallbackCopy() ? `Copied ${label}` : 'Copy failed');
    }
  }

  // ---------------------------------------------------------------- search

  function syncSearchClear(): void {
    searchClear.hidden = searchInput.value.length === 0;
  }

  function applyQuery(value: string): void {
    searchInput.value = value;
    state.query = value;
    state.tokens = tokenizeQuery(normalizeQuery(value));
    refresh(true);
  }

  // ---------------------------------------------------------------- events

  function bindEvents(): void {
    $('#unicodePickerTrigger').on('click', (event) => {
      event.preventDefault();
      open();
    });

    $modal.on('shown.bs.modal', () => {
      searchInput.focus();
      void ensureReady();
    });

    $modal.on('hidden.bs.modal', () => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      applyQuery('');
      syncSearchClear();
    });

    searchInput.addEventListener('input', () => {
      syncSearchClear();
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        applyQuery(searchInput.value);
      }, SEARCH_DEBOUNCE_MS);
    });

    searchClear.addEventListener('click', () => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      applyQuery('');
      syncSearchClear();
      searchInput.focus();
    });

    categoriesEl.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('[data-cat]') as HTMLElement | null;
      if (!target) return;
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      state.category = target.dataset.cat ?? CATEGORY_ALL;
      renderCategories();
      refresh(true);
    });

    gridEl.addEventListener('scroll', scheduleWindowRender);

    gridInnerEl.addEventListener('click', (event) => {
      const star = (event.target as HTMLElement).closest('.ucp-star') as HTMLElement | null;
      const card = (event.target as HTMLElement).closest('.ucp-card') as HTMLElement | null;
      if (!card) return;
      const symbol = resolveCardSymbol(card);
      if (!symbol) return;

      if (star) {
        toggleFavorite(symbol.char);
        return;
      }
      insertSymbol(symbol, (event as MouseEvent).shiftKey);
    });

    gridInnerEl.addEventListener('mouseover', (event) => {
      const card = (event.target as HTMLElement).closest('.ucp-card') as HTMLElement | null;
      if (!card || card.classList.contains('is-skeleton')) return;
      const flatIndex = Number(card.dataset.fi);
      if (!Number.isFinite(flatIndex)) return;
      if (flatIndex >= 0 && flatIndex < state.filtered.length && flatIndex !== state.activeIndex) {
        setActive(flatIndex, { scroll: false });
      }
    });

    detailEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;

      const copyChip = target.closest('[data-copy]') as HTMLElement | null;
      if (copyChip) {
        copyText(copyChip.dataset.copy ?? '', copyChip.dataset.copy ?? '');
        return;
      }

      const catChip = target.closest('[data-cat]') as HTMLElement | null;
      if (catChip) {
        state.category = catChip.dataset.cat ?? CATEGORY_ALL;
        renderCategories();
        refresh(true);
        return;
      }

      const actionButton = target.closest('[data-action]') as HTMLElement | null;
      if (actionButton) {
        const symbol = getActiveSymbol();
        if (!symbol) return;
        switch (actionButton.dataset.action) {
          case 'insert':
            insertSymbol(symbol, (event as MouseEvent).shiftKey);
            break;
          case 'copy':
            copyText(symbolInsertText(symbol), `${symbol.char} (${symbol.name})`);
            break;
          case 'star':
            toggleFavorite(symbol.char);
            break;
        }
      }
    });

    function handleNavigation(event: KeyboardEvent): boolean {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          moveActive(virtualGrid.metrics.columns);
          return true;
        case 'ArrowUp':
          event.preventDefault();
          moveActive(-virtualGrid.metrics.columns);
          return true;
        case 'ArrowRight':
          event.preventDefault();
          moveActive(1);
          return true;
        case 'ArrowLeft':
          event.preventDefault();
          moveActive(-1);
          return true;
        case 'PageDown':
          event.preventDefault();
          moveActive(pageDelta());
          return true;
        case 'PageUp':
          event.preventDefault();
          moveActive(-pageDelta());
          return true;
        case 'Home':
          event.preventDefault();
          setActive(0);
          gridEl.scrollTop = 0;
          return true;
        case 'End':
          event.preventDefault();
          setActive(state.filtered.length - 1);
          return true;
        case 'Enter': {
          event.preventDefault();
          const symbol = getActiveSymbol();
          if (symbol) insertSymbol(symbol, event.shiftKey);
          return true;
        }
        case 'f':
        case 'F': {
          const symbol = getActiveSymbol();
          if (symbol) {
            event.preventDefault();
            toggleFavorite(symbol.char);
          }
          return true;
        }
        case 'c':
        case 'C': {
          const symbol = getActiveSymbol();
          if (symbol) {
            event.preventDefault();
            copyText(symbolInsertText(symbol), `${symbol.char} (${symbol.name})`);
          }
          return true;
        }
        default:
          return false;
      }
    }

    searchInput.addEventListener('keydown', (event) => {
      // While typing in search, arrows navigate the grid; Enter inserts.
      if (
        [
          'ArrowDown',
          'ArrowUp',
          'ArrowLeft',
          'ArrowRight',
          'PageDown',
          'PageUp',
          'Home',
          'End',
          'Enter',
        ].includes(event.key)
      ) {
        handleNavigation(event);
      }
    });

    gridEl.addEventListener('keydown', (event) => {
      handleNavigation(event);
    });

    // "/" anywhere inside the modal jumps to search.
    $modal.on('keydown', (event) => {
      const keyEvent = event.originalEvent as KeyboardEvent | undefined;
      if (!keyEvent) return;
      if (keyEvent.key === '/' && keyEvent.target !== searchInput) {
        keyEvent.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!ready || !gridEl.offsetParent) return;
      virtualGrid.remeasure();
      setGridHeight();
      scheduleWindowRender();
    });
    resizeObserver.observe(gridEl);
  }

  function resolveCardSymbol(card: HTMLElement): UnicodeSymbol | undefined {
    const flatIndex = Number(card.dataset.fi);
    if (Number.isFinite(flatIndex)) {
      const symbol = state.filtered[flatIndex];
      if (symbol && String(symbol.codepoint) === card.dataset.cp) return symbol;
    }
    const codepoint = Number(card.dataset.cp);
    const symbol = state.filtered.find((s) => s.codepoint === codepoint);
    return symbol ?? data?.byChar.get(String.fromCodePoint(codepoint));
  }

  // ------------------------------------------------------------------ init

  function ensureReady(): Promise<void> {
    if (ready) return Promise.resolve();
    renderLoadingState();
    return loadUnicodeData()
      .then((loaded) => {
        data = loaded;
        ready = true;
        virtualGrid.clearSlots();
        gridInnerEl.innerHTML = '';
        renderCategories();
        refresh();
      })
      .catch((error: unknown) => {
        // A failed lazy-chunk load (offline edge, corrupted storage) used
        // to leave a silent hole with "Loading characters…" forever and an
        // unhandled rejection. Show the failure and a way out — the retry
        // re-runs the load (ready never flipped, the promise cache was
        // cleared on rejection).
        console.warn('[unicode] character data failed to load', error);
        renderLoadErrorState();
      });
  }

  /** The dataset-failure surface (see ensureReady's catch). */
  function renderLoadErrorState(): void {
    virtualGrid.clearSlots();
    gridInnerEl.innerHTML = '';
    gridInnerEl.style.height = '';
    const wrapper = document.createElement('div');
    wrapper.innerHTML =
      `<div class="ucp-empty">` +
      `<div class="ucp-empty-title">Characters didn’t load</div>` +
      `<div class="ucp-empty-hint">The character list could not be read — the connection may have dropped.</div>` +
      `<button type="button" class="ucp-retry">Try again</button>` +
      `</div>`;
    const element = wrapper.firstElementChild as HTMLElement;
    gridEl.appendChild(element);
    const retry = element.querySelector('.ucp-retry');
    retry?.addEventListener('click', () => {
      element.remove();
      renderLoadingState();
      void ensureReady();
    });
    gridEl.removeAttribute('aria-activedescendant');
  }

  bindEvents();
  renderDetail();
  renderStatus();

  function open(): void {
    openModal($modal.get(0));
    void ensureReady().then(() => {
      // On the first open of a session, land the user on their recently
      // used characters (their most likely intent) when any exist.
      if (!hasOpenedOnce) {
        hasOpenedOnce = true;
        const recentSymbols = state.recents
          .map((char) => data?.byChar.get(char))
          .filter((symbol): symbol is UnicodeSymbol => Boolean(symbol));
        if (state.category === CATEGORY_ALL && recentSymbols.length > 0) {
          state.category = CATEGORY_RECENT;
          renderCategories();
          refresh(true);
        }
      }
    });
  }

  return {
    open,
    insertSymbol,
  };
}
