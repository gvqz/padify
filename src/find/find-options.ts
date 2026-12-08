/**
 * The find options — the one localStorage seam shared by BOTH engines:
 * the in-note find bar (find-bar.ts) and the vendor canvas search (the
 * fork's SearchMenu patch reads and writes the same key directly — the
 * vendor boundary cannot import app code, so the key's SHAPE is the
 * seam). One preference, one story: toggling Match case on the canvas
 * find is the same toggle on the note find bar.
 */

export const FIND_OPTIONS_KEY = 'padify.find.options';

export interface FindOptions {
  matchCase: boolean;
  wholeWord: boolean;
}

const DEFAULT_OPTIONS: FindOptions = { matchCase: false, wholeWord: false };

/** Reads the shared options; a corrupt or absent entry answers the
 * defaults (an options blob never breaks Find). */
export function readFindOptions(): FindOptions {
  try {
    const raw = window.localStorage.getItem(FIND_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<FindOptions>;
    return {
      matchCase: parsed.matchCase === true,
      wholeWord: parsed.wholeWord === true,
    };
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
}

export function writeFindOptions(next: FindOptions): void {
  try {
    window.localStorage.setItem(FIND_OPTIONS_KEY, JSON.stringify(next));
  } catch {
    // Storage can refuse (privacy mode, quota) — Find keeps its in-memory
    // state for the session; persistence is a courtesy, not a contract.
  }
}
