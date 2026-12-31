/**
 * The picker's virtualization engine — a flatIndex-keyed slot pool.
 *
 * Extracted from picker.ts (VISUAL_REVIEW.md §33.2/§33.3). The old window
 * rebuilt its entire visible range with `gridInnerEl.innerHTML = …` on
 * every scroll frame — ~50–100 destroyed and recreated buttons per rAF,
 * even when the row window had not moved.
 *
 * The insight that makes the pool cheap: a card's position derives from
 * its flatIndex (`row * columns + column` → x, y), and scrolling changes
 * NEITHER — it only slides which flatIndexes are in view. So pooled cards
 * keep their identity while scrolling (zero DOM writes for the steady
 * window); only the entering rows pull spares, and a spare costs one
 * content patch. Layout changes (columns/metrics) patch every transform.
 *
 * DOM order is kept = flatIndex order (tab order through the cards) with
 * an insert-before cursor — re-attached spares splice in front of the
 * next connected card, no full re-sort.
 */
import { createCardElement, updateCardElement, type CardSlotView } from './view';
import type { UnicodeSymbol } from './types';

const OVERSCAN_ROWS = 3;
const GRID_PAD = 12; // mirrors the grid element's CSS padding

export interface GridMetrics {
  cardSize: number;
  gapSize: number;
  rowHeight: number;
  columns: number;
}

/**
 * Measures the grid from live CSS (the --ucp-card / --ucp-gap custom
 * properties are the single source of card geometry; the JS math and the
 * stylesheet never disagree because both read one value).
 */
export function measureGrid(gridEl: HTMLElement, innerEl: HTMLElement): GridMetrics {
  const styles = window.getComputedStyle(gridEl);
  const cardSize = parseFloat(styles.getPropertyValue('--ucp-card')) || 86;
  const gapSize = parseFloat(styles.getPropertyValue('--ucp-gap')) || 8;
  const rowHeight = cardSize + gapSize;
  const available = innerEl.clientWidth || gridEl.clientWidth - GRID_PAD * 2;
  const columns = Math.max(1, Math.floor((available + gapSize) / (cardSize + gapSize)));
  return { cardSize, gapSize, rowHeight, columns };
}

/**
 * What the engine needs per reconcile — the controller's state, read-only
 * through these two thunks.
 */
export interface SlotSource {
  total: number;
  symbolAt(flatIndex: number): UnicodeSymbol | undefined;
  slotView(symbol: UnicodeSymbol, flatIndex: number): CardSlotView;
}

export interface VirtualGrid {
  metrics: GridMetrics;
  /** Re-reads card geometry from CSS into the live metrics object. */
  remeasure(): void;
  /** Reconciles the pooled window against scrollTop/viewport. */
  renderWindow(): void;
  /** Toggles the active paint on two pooled slots (keyboard navigation). */
  syncActive(previousIndex: number, nextIndex: number): void;
  /** Detaches every pooled card (the inner element is repurposed). */
  clearSlots(): void;
}

export function createVirtualGrid(
  gridEl: HTMLElement,
  innerEl: HTMLElement,
  source: SlotSource,
): VirtualGrid {
  const metrics = measureGrid(gridEl, innerEl);
  /** flatIndex → the pooled card element currently occupying that slot. */
  const slots = new Map<number, HTMLButtonElement>();
  /** Detached card elements, reused for entering rows. */
  const spare: HTMLButtonElement[] = [];

  function slotFor(flatIndex: number, symbol: UnicodeSymbol): HTMLButtonElement {
    let el = slots.get(flatIndex);
    if (!el) {
      el = spare.pop() ?? createCardElement(symbol, flatIndex, source.slotView(symbol, flatIndex));
      slots.set(flatIndex, el);
    }
    // Patch content only when the symbol at this slot changed; paint flags
    // (active/fav) reconcile through their own dataset caches inside.
    updateCardElement(el, symbol, flatIndex, source.slotView(symbol, flatIndex));
    return el;
  }

  function place(el: HTMLButtonElement, flatIndex: number): void {
    const row = Math.floor(flatIndex / metrics.columns);
    const column = flatIndex % metrics.columns;
    const x = column * (metrics.cardSize + metrics.gapSize);
    const y = row * metrics.rowHeight;
    const transform = `translate(${x}px, ${y}px)`;
    if (el.dataset.pos !== transform) {
      el.dataset.pos = transform;
      el.style.transform = transform;
    }
  }

  function clearSlots(): void {
    for (const el of slots.values()) {
      el.remove();
      spare.push(el);
    }
    slots.clear();
  }

  function renderWindow(): void {
    const total = source.total;
    if (total === 0) {
      clearSlots();
      return;
    }

    const rows = Math.ceil(total / metrics.columns);
    const scrollTop = gridEl.scrollTop;
    const viewportHeight = gridEl.clientHeight;
    const startRow = Math.max(0, Math.floor(scrollTop / metrics.rowHeight) - OVERSCAN_ROWS);
    const endRow = Math.min(
      rows,
      Math.ceil((scrollTop + viewportHeight) / metrics.rowHeight) + OVERSCAN_ROWS,
    );
    const first = startRow * metrics.columns;
    const last = endRow * metrics.columns; // exclusive

    // Retire pooled slots that left the window (back to the spare pool —
    // an element is one allocation, forever).
    for (const [index, el] of slots) {
      if (index < first || index >= last) {
        slots.delete(index);
        el.remove();
        spare.push(el);
      }
    }

    // Fill the window in flatIndex order, splicing re-attached spares in
    // front of the next connected card so tab order stays = index order.
    let anchor: ChildNode | null = innerEl.firstChild;
    for (let index = first; index < last; index++) {
      const symbol = source.symbolAt(index);
      if (!symbol) break;
      const el = slotFor(index, symbol);
      if (el.parentNode !== innerEl) {
        innerEl.insertBefore(el, anchor);
      } else {
        // Advance the cursor past the already-connected card.
        while (anchor && anchor !== el) anchor = anchor.nextSibling;
        if (anchor === el) anchor = anchor.nextSibling;
      }
      place(el, index);
    }
  }

  function syncActive(previousIndex: number, nextIndex: number): void {
    const previous = slots.get(previousIndex);
    if (previous) {
      previous.classList.remove('is-active');
      previous.setAttribute('aria-selected', 'false');
    }
    const next = slots.get(nextIndex);
    if (next) {
      next.classList.add('is-active');
      next.setAttribute('aria-selected', 'true');
    }
  }

  return {
    metrics,
    remeasure(): void {
      Object.assign(metrics, measureGrid(gridEl, innerEl));
    },
    renderWindow,
    syncActive,
    clearSlots,
  };
}
