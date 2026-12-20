/**
 * The one arrow-roving primitive for real-focus menus.
 *
 * The app's dropdown menus (the editor context menu, the rail's
 * right-click menu, the note-type menu) all rove focus through their
 * items with the same arithmetic: focus the item at index, wrapping at
 * both ends (ArrowUp on the first item lands on the last; a focus that
 * is not on any item — the menu was just opened — lands on the first via
 * index -1 + 1). Each menu keeps its own keydown flow (submenus, Tab,
 * Enter/Space activation differ); this is only the wrap discipline, so
 * the three flows cannot fork it — the wrap was hand-written three times
 * before this module existed (context-menu.ts, note-context-menu.ts,
 * note-type-menu.ts).
 *
 * Out of scope by design: aria-activedescendant list navigation (the
 * unicode picker, the unified search — those highlight a row, they do not
 * move focus) and tablist recipes (settings-nav) — different patterns,
 * deliberately not forced through this one.
 */

/** Focuses `items[index]`, wrapping at both ends. A no-op on an empty list. */
export function roveFocus(items: readonly HTMLElement[], index: number): void {
  if (items.length > 0) {
    items[(index + items.length) % items.length].focus();
  }
}
