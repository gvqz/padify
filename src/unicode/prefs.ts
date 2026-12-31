/**
 * The picker's persisted preferences — favorites and recents.
 *
 * Extracted from picker.ts (VISUAL_REVIEW.md §33.2). Both ride the raw kv
 * keys (`unicodeFavorites` / `recentUnicodeSymbols` — legacy-listed keys,
 * deliberately outside the settings choke point; the characterization suite
 * pins this). Both store raw BASE characters, resolved against the symbol
 * table at runtime — an entry whose char is absent from the current dataset
 * silently drops out of the rendered list but stays persisted.
 */
import { stateGet, stateSet } from '../storage';

const RECENT_KEY = 'recentUnicodeSymbols'; // key used by the original picker
const FAVORITES_KEY = 'unicodeFavorites';

/** The recents list is capped, most-recent-first, deduped. */
export const RECENT_LIMIT = 24;

export function loadFavoriteChars(): Set<string> {
  try {
    const raw = stateGet(FAVORITES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((c) => typeof c === 'string') : []);
  } catch {
    return new Set();
  }
}

export function loadRecentChars(): string[] {
  try {
    const raw = stateGet(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && !seen.has(item)) {
        seen.add(item);
        out.push(item);
        if (out.length >= RECENT_LIMIT) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function persistFavoriteChars(chars: Iterable<string>): void {
  try {
    stateSet(FAVORITES_KEY, JSON.stringify([...chars]));
  } catch {
    /* storage unavailable — keep in-memory state */
  }
}

export function persistRecentChars(chars: readonly string[]): void {
  try {
    stateSet(RECENT_KEY, JSON.stringify(chars));
  } catch {
    /* storage unavailable — keep in-memory state */
  }
}
