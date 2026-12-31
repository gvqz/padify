/**
 * The picker's query pipeline — pure functions over the loaded dataset.
 *
 * Extracted from picker.ts (VISUAL_REVIEW.md §33.2). Everything here is
 * side-free: the controller owns the mutable state, this module answers
 * "given a category, tokens and the persisted char lists, what matches".
 *
 * The widening fallback (a search that dies inside the current category
 * but lives across all characters auto-switches the scope so a user never
 * hits a dead end) runs as ONE combined pass: the old pipeline filtered
 * the base, probed the whole dataset with `symbols.some`, then re-filtered
 * after widening — up to three full scans per keystroke.
 */
import type { LoadedUnicodeData } from './data';
import type { UnicodeSymbol } from './types';

export const CATEGORY_ALL = 'all';
export const CATEGORY_FAVORITES = 'favorites';
export const CATEGORY_RECENT = 'recent';

/** Lowercase + collapse internal whitespace + trim (the token source). */
export function normalizeQuery(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The normalized query split into non-empty tokens (AND semantics). */
export function tokenizeQuery(normalized: string): string[] {
  return normalized ? normalized.split(' ') : [];
}

/** The base list for a category key, before search narrowing. */
export function categoryBaseSymbols(
  data: LoadedUnicodeData | null,
  category: string,
  favoriteChars: readonly string[],
  recentChars: readonly string[],
): UnicodeSymbol[] {
  if (!data) return [];
  switch (category) {
    case CATEGORY_FAVORITES:
      return favoriteChars
        .map((char) => data.byChar.get(char))
        .filter((symbol): symbol is UnicodeSymbol => Boolean(symbol));
    case CATEGORY_RECENT:
      return recentChars
        .map((char) => data.byChar.get(char))
        .filter((symbol): symbol is UnicodeSymbol => Boolean(symbol));
    case CATEGORY_ALL:
      return data.symbols;
    default:
      return data.symbols.filter((s) => s.category === category);
  }
}

export interface FilterResult {
  symbols: UnicodeSymbol[];
  /** True when a dead search inside a category widened to All characters. */
  widenedToAll: boolean;
}

/**
 * Filters the base by the AND-of-tokens haystack rule, and — when the
 * search dies inside the current category but lives across all characters —
 * answers the widened global result instead, so the caller can flip the
 * category in the same pass.
 */
export function filterSymbols(
  data: LoadedUnicodeData | null,
  category: string,
  tokens: readonly string[],
  favoriteChars: readonly string[],
  recentChars: readonly string[],
): FilterResult {
  const base = categoryBaseSymbols(data, category, favoriteChars, recentChars);
  if (tokens.length === 0 || !data) {
    return { symbols: base, widenedToAll: false };
  }

  const matchesAt = (index: number): boolean => {
    const haystack = data.haystacks[index];
    if (haystack === undefined) return false;
    return tokens.every((token) => haystack.includes(token));
  };

  const inBase = base.filter((symbol) => {
    const index = data.charIndex.get(symbol.char) ?? -1;
    return index >= 0 && matchesAt(index);
  });
  if (inBase.length > 0 || category === CATEGORY_ALL) {
    return { symbols: inBase, widenedToAll: false };
  }

  // The category is a dead end — one global pass answers BOTH whether the
  // search lives anywhere and, if it does, the widened result itself.
  const global: UnicodeSymbol[] = [];
  for (let i = 0; i < data.symbols.length; i++) {
    if (matchesAt(i)) global.push(data.symbols[i]!);
  }
  if (global.length > 0) {
    return { symbols: global, widenedToAll: true };
  }
  return { symbols: [], widenedToAll: false };
}
