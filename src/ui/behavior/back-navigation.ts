/**
 * The Back button closes the top surface — then the app exits.
 *
 * In a long-lived PWA where overlays are the primary navigation, browser
 * Back used to be a one-way exit: open Settings on a phone, press Back,
 * and the app is replaced by about:blank — the note surface underneath
 * never got its turn. The fix (docs/APP-SHELL.md §5.2): surfaces that
 * feel like rooms claim a marker history entry while open, and the
 * popstate that arrives when the user presses Back closes the TOP
 * surface instead of leaving the page.
 *
 * The surfaces that participate (a room you visit): the bootstrap modals
 * (behavior/modal.ts), the topbar panels (behavior/panel.ts — a bottom
 * sheet on narrow viewports), the export center's native <dialog>, and
 * the Tasks hub. Micro-popovers (context menus, row menus, the brand
 * and note-type menus, the sleep popover) deliberately do NOT: they are
 * tools you grab, and Back should close the room behind them, not the
 * tool.
 *
 * THE DISCIPLINE: never call history.back(). A queued traversal pins
 * its target when it is queued and applies asynchronously — a pushState
 * that lands in between is TRUNCATED out of the history list when the
 * traversal applies (measured in Chromium: open a room over a swept
 * room, the sweep's pop-back truncated the new room's marker and the
 * next Back left the app). Instead:
 *
 *  - Open: push one marker entry (`{ padifySurface: true }`) — UNLESS
 *    the current entry is a dead tag (see below), which is REUSED by
 *    re-marking it. Each room over a room gets its OWN entry, so Back
 *    unwinds them one at a time.
 *  - Close leaving rooms still standing: nothing — the rooms below
 *    still have their own entries beneath in the list.
 *  - Close emptying the stack while sitting on the marker: replace it
 *    with a dead tag (`{ padifyClosed: true }`). The entry cannot be
 *    removed without back(), but the tag makes it inert (a popstate
 *    landing on it closes nothing) and reusable (the next open re-marks
 *    it instead of growing the list).
 *
 * The one accepted cost: after a UI-closed room, the dead entry sits in
 * front of the page's base entry — the user's next Back is a silent
 * no-op (the popstate closes nothing) and the Back after that exits.
 * One dead press per closed session, never a wrong close, never a
 * trap, never an accidental exit — the previous behavior was the
 * accidental exit. A stacked session also leaves its inner markers as
 * inert forward entries: Forward onto one closes nothing (the stack is
 * the truth, not the history state) — and a Forward onto a stale
 * marker while a room still stands closes that room; rare enough to
 * document, wrong enough to know about.
 */

/** One participating surface's presence on the back stack. */
export interface BackSurface {
  /** Closes the surface through its own path (idempotent; the registry
   *  never opens, it only closes). */
  close(): void;
}

interface MarkerState {
  padifySurface?: boolean;
  padifyClosed?: boolean;
}

interface StackEntry {
  surface: BackSurface;
}

const stack: StackEntry[] = [];
let wired = false;

function ensureWiring(): void {
  if (wired) return;
  wired = true;
  window.addEventListener('popstate', () => {
    const top = stack[stack.length - 1];
    if (!top) {
      return; // a dead tag, the base entry, or a stale forward marker — nothing to close
    }
    top.surface.close();
  });
}

/**
 * Registers a surface's marker: call on open, after the surface's own
 * show path has succeeded (a canceled show must not leave a marker).
 */
export function pushBackSurface(surface: BackSurface): void {
  ensureWiring();
  stack.push({ surface });
  const state = history.state as MarkerState | null;
  if (state?.padifyClosed) {
    // Reuse the dead entry instead of growing the list — the previous
    // session's close left it here for exactly this.
    history.replaceState({ padifySurface: true }, '');
  } else {
    history.pushState({ padifySurface: true }, '');
  }
}

/**
 * Drops the surface from the stack: call from the surface's own close
 * path, whatever closed it (UI, sweep, or the Back handler itself). An
 * unknown surface (never pushed, or already popped) is a no-op.
 */
export function popBackSurface(surface: BackSurface): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].surface === surface) {
      stack.splice(i, 1);
      // Rooms still standing keep the marker alive.
      if (stack.length > 0) return;
      const state = history.state as MarkerState | null;
      if (state?.padifySurface) {
        history.replaceState({ padifyClosed: true }, '');
      }
      return;
    }
  }
}
