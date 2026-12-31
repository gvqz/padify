/**
 * The picker's dataset layer — loads the generated Unicode table once
 * per session and builds every index the query pipeline needs.
 *
 * Extracted from picker.ts (the 1,110-line closure monolith — see
 * VISUAL_REVIEW.md §33.2). The seams:
 *   - the SUCCESS is cached, the failure is not (a rejected promise cached
 *     here made the error state's retry button replay the same rejection
 *     forever — one offline moment at first open killed the picker for the
 *     whole session);
 *   - `charIndex` is the filter's O(1) char → global-index lookup (the
 *     linear `indexOf` inside the filter loop made every keystroke a
 *     ~29-million-comparison scan on the tablets this product targets);
 *   - `haystacks` is lowercased ONCE here (char + name + category +
 *     u+hex) so the lowercased query matches end to end — Title Case
 *     names ("Superscript two") must answer the placeholder's own
 *     suggestion ("superscript").
 */
import type { UnicodeSymbol } from './types';

export interface UnicodeCategoryInfo {
  label: string;
  /** Rail glyph (the first symbol of the category — see view.ts for the
   *  curated map that overrides this in the visual rail). */
  glyph: string;
  count: number;
}

export interface LoadedUnicodeData {
  symbols: UnicodeSymbol[];
  categories: UnicodeCategoryInfo[];
  byChar: Map<string, UnicodeSymbol>;
  /** symbol.char → its index in `symbols` (the dataset is codepoint-unique
   *  — the generator validates this — so the map is a bijection). */
  charIndex: Map<string, number>;
  haystacks: string[];
  totalCount: number;
}

let dataPromise: Promise<LoadedUnicodeData> | null = null;

function build(symbols: UnicodeSymbol[]): LoadedUnicodeData {
  const byChar = new Map<string, UnicodeSymbol>();
  const charIndex = new Map<string, number>();
  const categoryLabels: string[] = [];
  const categoryGlyphs = new Map<string, string>();
  const categoryCounts = new Map<string, number>();

  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i]!;
    byChar.set(symbol.char, symbol);
    charIndex.set(symbol.char, i);
    if (!categoryCounts.has(symbol.category)) {
      categoryLabels.push(symbol.category);
      categoryGlyphs.set(symbol.category, symbol.char);
      categoryCounts.set(symbol.category, 0);
    }
    categoryCounts.set(symbol.category, (categoryCounts.get(symbol.category) ?? 0) + 1);
  }

  const categories: UnicodeCategoryInfo[] = categoryLabels.map((label) => ({
    label,
    glyph: categoryGlyphs.get(label) ?? '•',
    count: categoryCounts.get(label) ?? 0,
  }));

  const haystacks = symbols.map((symbol) =>
    `${symbol.char} ${symbol.name} ${symbol.category} u+${symbol.codepoint.toString(16)}`.toLowerCase(),
  );

  return { symbols, categories, byChar, charIndex, haystacks, totalCount: symbols.length };
}

/** Loads the dataset lazily (off the boot payload); caches only success. */
export function loadUnicodeData(): Promise<LoadedUnicodeData> {
  if (!dataPromise) {
    dataPromise = import('./symbols-data')
      .then((mod) => build(mod.UNICODE_SYMBOLS))
      .catch((error: unknown) => {
        dataPromise = null;
        throw error;
      });
  }
  return dataPromise;
}
