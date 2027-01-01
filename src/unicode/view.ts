/**
 * The picker's view layer — pure markup builders.
 *
 * Extracted from picker.ts (VISUAL_REVIEW.md §33.2). Every function here
 * takes data in and returns strings/elements out; no state, no listeners,
 * no DOM reads. Escaping is centralized in these builders — a new template
 * cannot forget `escapeHtml` and ship a hole.
 *
 * The class names and status strings are the characterization suites'
 * contract (`.ucp-cat`, `.ucp-card`, `.ucp-glyph`, `.ucp-empty-title`,
 * `.ucp-btn[data-action]`, `.ucp-btn-star-label`, the localized counts and
 * the “match/matches for” phrasing) — changing them is a deliberate,
 * test-updating act.
 */
import { escapeHtml } from '../lib/escape';
import { CATEGORY_ALL, CATEGORY_FAVORITES, CATEGORY_RECENT } from './query';
import type { UnicodeSymbol } from './types';

// ---------------------------------------------------------------- utilities

export function codepointHex(symbol: UnicodeSymbol): string {
  return symbol.codepoint.toString(16).toUpperCase().padStart(4, '0');
}

/** Name with every search-token run wrapped in <mark> (longest first). */
export function highlightName(name: string, tokens: readonly string[]): string {
  const unique = [...new Set(tokens.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (unique.length === 0) return escapeHtml(name);
  const pattern = unique.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(pattern, 'gi');
  let out = '';
  let last = 0;
  for (const match of name.matchAll(re)) {
    const start = match.index ?? 0;
    const hit = match[0];
    if (hit.length === 0) break;
    out += `${escapeHtml(name.slice(last, start))}<mark>${escapeHtml(hit)}</mark>`;
    last = start + hit.length;
  }
  return out + escapeHtml(name.slice(last));
}

// ------------------------------------------------------------------ the grid

/** The card's DOM id (the listbox's aria-activedescendant target). */
export function cardId(symbol: UnicodeSymbol): string {
  return `ucp-opt-${symbol.codepoint}`;
}

export interface CardSlotView {
  isActive: boolean;
  isFav: boolean;
  nameHtml: string;
}

/**
 * Builds one virtualized card ELEMENT. Positioning rides the transform
 * (absolute tiles — the virtual grid moves them by flatIndex); content
 * patches go through updateCardElement.
 */
export function createCardElement(
  symbol: UnicodeSymbol,
  flatIndex: number,
  view: CardSlotView,
): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'ucp-card';
  el.setAttribute('role', 'option');
  el.dataset.fi = String(flatIndex);
  updateCardElement(el, symbol, flatIndex, view);
  return el;
}

/**
 * Patches a pooled card element to a new slot (content only when the
 * symbol changed, classes when their truth changed) — the scroll path:
 * pooled cards whose flatIndex kept its symbol cost zero DOM writes.
 */
export function updateCardElement(
  el: HTMLButtonElement,
  symbol: UnicodeSymbol,
  flatIndex: number,
  view: CardSlotView,
): void {
  const changed = el.dataset.cp !== String(symbol.codepoint);
  if (changed) {
    el.id = cardId(symbol);
    el.dataset.cp = String(symbol.codepoint);
    el.title = `${symbol.name} · U+${codepointHex(symbol)}`;
    el.setAttribute('aria-label', symbol.name);
    el.innerHTML =
      `<span class="ucp-glyph">${escapeHtml(symbol.char)}</span>` +
      `<span class="ucp-name">${view.nameHtml}</span>` +
      `<span class="ucp-star" aria-hidden="true">★</span>`;
  } else if (el.dataset.name !== view.nameHtml) {
    el.querySelector('.ucp-name')!.innerHTML = view.nameHtml;
  }
  el.dataset.name = view.nameHtml;

  el.dataset.fi = String(flatIndex);
  const active = view.isActive ? 'true' : 'false';
  if (el.getAttribute('aria-selected') !== active) {
    el.setAttribute('aria-selected', active);
    el.classList.toggle('is-active', view.isActive);
  }
  if (el.dataset.fav !== String(view.isFav)) {
    el.dataset.fav = String(view.isFav);
    el.classList.toggle('is-fav', view.isFav);
  }
}

/** The skeleton shimmer while the dataset chunk loads. */
export function renderSkeleton(
  inner: HTMLElement,
  count: number,
  metrics: { cardSize: number; gapSize: number; rowHeight: number; columns: number },
): void {
  const chunks: string[] = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / metrics.columns);
    const column = i % metrics.columns;
    chunks.push(
      `<div class="ucp-card is-skeleton" aria-hidden="true" style="transform: translate(${column * (metrics.cardSize + metrics.gapSize)}px, ${row * metrics.rowHeight}px);">` +
        `<span class="ucp-glyph"></span><span class="ucp-name"></span></div>`,
    );
  }
  inner.innerHTML = chunks.join('');
}

// ---------------------------------------------------------------- empty state

export type EmptyStateReason = 'search' | 'favorites' | 'recent' | 'plain';

export function emptyStateMarkup(reason: EmptyStateReason, query: string): string {
  if (reason === 'search') {
    return (
      `<div class="ucp-empty">` +
      `<div class="ucp-empty-title">No characters match “${escapeHtml(query)}”</div>` +
      `<div class="ucp-empty-hint">Try shorter words, or browse categories like Math, Arrows, Currency or Emoji.</div>` +
      `</div>`
    );
  }
  if (reason === 'favorites') {
    return (
      `<div class="ucp-empty">` +
      `<div class="ucp-empty-title">No favorites yet</div>` +
      `<div class="ucp-empty-hint">Hover a character and press <b>F</b> (or click ★) to pin it here.</div>` +
      `</div>`
    );
  }
  if (reason === 'recent') {
    return (
      `<div class="ucp-empty">` +
      `<div class="ucp-empty-title">No recently used characters</div>` +
      `<div class="ucp-empty-hint">Characters you insert are collected here for quick reuse.</div>` +
      `</div>`
    );
  }
  return `<div class="ucp-empty"><div class="ucp-empty-title">Nothing here</div></div>`;
}

/** Which empty-state copy answers the current picker state. */
export function emptyStateReason(tokens: readonly string[], category: string): EmptyStateReason {
  if (tokens.length > 0) return 'search';
  if (category === CATEGORY_FAVORITES) return 'favorites';
  if (category === CATEGORY_RECENT) return 'recent';
  return 'plain';
}

// ------------------------------------------------------------------- the rail

/**
 * Curated rail glyphs — one deliberate mark per category, instead of the
 * dataset's arbitrary first member (¡ answered for Latin-1, ⌂ for Misc
 * Symbols). A static map, not data: the glyph is iconography, and
 * iconography is a design decision.
 */
const CATEGORY_GLYPHS: Record<string, string> = {
  'Latin-1': 'Ã',
  'Latin Extended-A': 'ā',
  'Latin Extended-B': 'ǂ',
  'IPA (Phonetic)': 'ə',
  'Modifier Letters': 'ˆ',
  'Combining Accents': '◌́',
  'Greek & Coptic': 'Ω',
  Cyrillic: 'Я',
  Punctuation: '…',
  'Superscripts & Subscripts': '²',
  Currency: '€',
  Letterlike: '™',
  'Numbers & Roman Numerals': 'Ⅷ',
  Arrows: '→',
  Math: '∑',
  Technical: '⌘',
  'Control Pictures': '␀',
  'Enclosed Alphanumerics': 'ⓐ',
  'Box Drawing': '┼',
  'Block Elements': '▓',
  'Geometric Shapes': '▲',
  'Misc Symbols': '☀',
  Dingbats: '✦',
  'Misc Symbols & Arrows': '⭐',
  Braille: '⠿',
  'CJK Punctuation': '、',
  'Emoji — Nature & Objects': '🌸',
  'Emoji — Smileys & People': '🙂',
  'Emoji — Travel': '🚀',
  'Emoji — Supplemental': '🥑',
  'Emoji — Extended': '🪐',
};

/** The rail's section for a category (headers land at group transitions). */
function categoryGroup(label: string): 'letters' | 'symbols' | 'emoji' {
  if (label.startsWith('Emoji —')) return 'emoji';
  const letters = new Set([
    'Latin-1',
    'Latin Extended-A',
    'Latin Extended-B',
    'IPA (Phonetic)',
    'Modifier Letters',
    'Combining Accents',
    'Greek & Coptic',
    'Cyrillic',
  ]);
  return letters.has(label) ? 'letters' : 'symbols';
}

const GROUP_LABELS: Record<'letters' | 'symbols' | 'emoji', string> = {
  letters: 'Letters & marks',
  symbols: 'Symbols',
  emoji: 'Emoji',
};

/**
 * The whole category rail as one string. Chip order is pinned by the
 * characterization suite (favorites, recent, all, then the dataset's
 * first-appearance order) — group HEADERS ride between chips at group
 * transitions and carry no .ucp-cat class, so the pinned sequence and
 * the render-parity comment stay true.
 */
export function categoriesMarkup(
  categories: ReadonlyArray<{ label: string; glyph: string; count: number }>,
  activeCategory: string,
  favoritesCount: number,
  recentsCount: number,
  totalCount: number,
): string {
  const chips: string[] = [];

  chips.push(
    categoryMarkup(
      'favorites',
      '★',
      'Favorites',
      favoritesCount,
      activeCategory === CATEGORY_FAVORITES,
    ),
  );
  chips.push(
    categoryMarkup('recent', '↺', 'Recent', recentsCount, activeCategory === CATEGORY_RECENT),
  );
  chips.push(`<div class="ucp-cats-divider" role="separator"></div>`);
  chips.push(
    categoryMarkup('all', '☰', 'All characters', totalCount, activeCategory === CATEGORY_ALL),
  );
  chips.push(`<div class="ucp-cats-divider" role="separator"></div>`);

  let currentGroup: string | null = null;
  for (const category of categories) {
    const group = categoryGroup(category.label);
    if (group !== currentGroup) {
      currentGroup = group;
      chips.push(`<div class="ucp-cats-group">${GROUP_LABELS[group]}</div>`);
    }
    chips.push(
      categoryMarkup(
        category.label,
        CATEGORY_GLYPHS[category.label] ?? category.glyph,
        category.label,
        category.count,
        activeCategory === category.label,
      ),
    );
  }

  return chips.join('');
}

export function categoryMarkup(
  key: string,
  glyph: string,
  label: string,
  count: number,
  isActive: boolean,
): string {
  return (
    `<button type="button" class="ucp-cat${isActive ? ' is-active' : ''}" data-cat="${escapeHtml(key)}" ` +
    `aria-pressed="${isActive}">` +
    `<span class="ucp-cat-glyph" aria-hidden="true">${escapeHtml(glyph)}</span>` +
    `<span class="ucp-cat-name">${escapeHtml(label)}</span>` +
    `<span class="ucp-cat-count">${count}</span>` +
    `</button>`
  );
}

// -------------------------------------------------------------------- detail

export function detailMarkup(symbol: UnicodeSymbol, isFav: boolean, nameHtml: string): string {
  return (
    `<div class="ucp-detail-glyph" aria-hidden="true">${escapeHtml(symbol.char)}</div>` +
    `<div class="ucp-detail-name">${nameHtml}</div>` +
    `<div class="ucp-detail-chips">` +
    `<button type="button" class="ucp-chip" data-copy="U+${codepointHex(symbol)}" title="Copy code point">U+${codepointHex(symbol)}</button>` +
    `<button type="button" class="ucp-chip" data-copy="&#${symbol.codepoint};" title="Copy HTML entity">&amp;#${symbol.codepoint};</button>` +
    `<button type="button" class="ucp-chip is-cat" data-cat="${escapeHtml(symbol.category)}">${escapeHtml(symbol.category)}</button>` +
    `</div>` +
    `<div class="ucp-detail-actions">` +
    `<button type="button" class="ucp-btn ucp-btn-primary" data-action="insert">Insert</button>` +
    `<button type="button" class="ucp-btn" data-action="copy">Copy character</button>` +
    `<button type="button" class="ucp-btn ucp-btn-star${isFav ? ' is-fav' : ''}" data-action="star">` +
    `<span class="ucp-btn-star-icon" aria-hidden="true">${isFav ? '★' : '☆'}</span>` +
    `<span class="ucp-btn-star-label">${isFav ? 'Favorited' : 'Favorite'}</span>` +
    `</button>` +
    `</div>`
  );
}

export const DETAIL_PLACEHOLDER_HTML = `<div class="ucp-detail-placeholder">Select a character to preview it here.<br>Press <b>/</b> to jump to search.</div>`;

// -------------------------------------------------------------------- status

export function statusHtml(
  filteredCount: number,
  totalCount: number,
  tokens: readonly string[],
  query: string,
  active: UnicodeSymbol | undefined,
): string {
  const activeInfo = active
    ? ` · <span class="ucp-status-active">${escapeHtml(active.char)} U+${codepointHex(active)}</span>`
    : '';
  if (tokens.length > 0) {
    return (
      `${filteredCount.toLocaleString()} match${filteredCount === 1 ? '' : 'es'} for “${escapeHtml(query)}”` +
      ` of ${totalCount.toLocaleString()}${activeInfo}`
    );
  }
  return `${filteredCount.toLocaleString()} of ${totalCount.toLocaleString()} characters${activeInfo}`;
}

export const STATUS_LOADING_TEXT = 'Loading characters…';
