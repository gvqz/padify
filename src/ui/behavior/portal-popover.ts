/**
 * Portal popovers — the shared escape from the clipping traps.
 *
 * A popover anchored INSIDE a scroll page (`.tkp`'s overflow-hidden
 * host, the hub's wells) that opens downward from the top of the page
 * paints itself out of existence: the viewport never scrolls, the host
 * never grows — the element is simply cut off. This helper renders the
 * popover into the body-level portal (#tkhPortal, mounted by the tasks
 * markup) and positions it FIXED against the trigger's rect: outside
 * every overflow ancestor, flipping above the trigger when the space
 * below is short, clamped to the viewport's edges.
 *
 * The caller keeps owning the element (content, listeners, close); the
 * portal only ever hosts it while open. Closing removes the element —
 * `pop.remove()` returns it out of the portal.
 */

/** The body-level portal's id (the tasks markup mounts it at boot). */
export const POPOVER_PORTAL_ID = 'tkhPortal';

/** The portal host, created on first need (idempotent). The tk-scope
 * class is the token root — popovers resolve their --tk-* palette
 * through it (see the tasks markup mount). */
export function mountPopoverPortal(id: string): HTMLElement {
  let portal = document.getElementById(id);
  if (!portal) {
    portal = document.createElement('div');
    portal.id = id;
    portal.className = 'tk-scope';
    document.body.append(portal);
  }
  return portal;
}

/** The fixed topbar's height (the app's --navbar-h token), 50 fallback. */
function navbarHeight(): number {
  const value = getComputedStyle(document.body).getPropertyValue('--navbar-h');
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 50;
}

/**
 * Anchors `popover` to `anchor` inside the portal: appends it, unhides
 * it, then positions it fixed against the anchor's rect — below when
 * the space fits, above when it does not, clamped to the viewport.
 * One synchronous block, so there is no unpositioned paint. Close with
 * `pop.remove()` (returns it out of the portal) + `pop.hidden = true`.
 */
export function portalPopoverToAnchor(popover: HTMLElement, anchor: Element, gap = 6): void {
  const portal = mountPopoverPortal(POPOVER_PORTAL_ID);
  portal.append(popover);
  popover.hidden = false;

  popover.style.position = 'fixed';
  const rect = anchor.getBoundingClientRect();
  const height = popover.offsetHeight || 0;
  const width = popover.offsetWidth || 0;

  // Vertical: below when it fits, above when it does not. A trigger at
  // the page's top (the quick-add) with a tall picker is the exact case
  // the old anchored version clipped. The clamp's floor is the fixed
  // topbar's height — a popover clamped to the viewport's top edge
  // slides UNDER the navbar (z 1030+ vs the popover's 40) and the bar
  // intercepts every click on its presets.
  const navbarH = navbarHeight();
  const below = rect.bottom + gap + height;
  let top: number;
  if (below <= window.innerHeight - 8 || rect.top - gap - height < navbarH) {
    top = rect.bottom + gap;
  } else {
    top = rect.top - gap - height;
  }
  top = Math.max(navbarH + 8, Math.min(top, window.innerHeight - height - 8));

  // Horizontal: follow the anchor's left edge, clamped.
  let left = rect.left;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));

  popover.style.top = `${Math.round(top)}px`;
  popover.style.left = `${Math.round(left)}px`;
}
