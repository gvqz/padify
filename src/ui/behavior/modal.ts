/**
 * Modal behavior controller — the owned replacement for Bootstrap 3's
 * modal plugin (the last piece of the jQuery/bootstrap-JS exit).
 *
 * Replicates the subset of bootstrap@3.4.1 modal.js this app uses, driven
 * by native events:
 *   - delegated openers:  [data-toggle="modal"] + data-target/href
 *   - delegated dismissers: [data-dismiss="modal"]
 *   - Escape closes shown modals; backdrop click closes (honours
 *     data-backdrop="static", data-keyboard="false")
 *   - body gets `modal-open` while a modal is shown, with the same
 *     scrollbar-width padding compensation bootstrap applied
 *   - the same CSS classes the vendored bootstrap stylesheet expects:
 *     .modal display block + .in, .modal-backdrop.fade.in
 *   - the same lifecycle events, as native CustomEvents with bootstrap's
 *     names (show/shown/hide/hidden.bs.modal; show/hide cancelable) so
 *     the existing listeners keep working untouched
 *
 * Timing matches bootstrap: with the .fade class, `shown` fires after the
 * 300ms dialog transition and `hidden` after it, `shown`/`hidden` land at
 * the transition boundary rather than instantly.
 */

import type { ElementOrDocument } from '../../lib/q';
import { ensureModalMounted } from '../modals';
import { closeAllPanels } from './panel';
import { popBackSurface, pushBackSurface, type BackSurface } from './back-navigation';

const MODAL_TRANSITION_MS = 300;
const BACKDROP_TRANSITION_MS = 150;

interface ModalState {
  isShown: boolean;
  backdrop: HTMLElement | null;
  opener: HTMLElement | null;
  /** This modal's Back-button presence (behavior/back-navigation.ts);\n   *  null while closed. */
  backSurface: BackSurface | null;
}

const states = new WeakMap<Element, ModalState>();
const shownModals = new Set<HTMLElement>();

function stateOf(el: HTMLElement): ModalState {
  let state = states.get(el);
  if (!state) {
    state = { isShown: false, backdrop: null, opener: null, backSurface: null };
    states.set(el, state);
  }
  return state;
}

/** Fires a bootstrap-named lifecycle event; returns false when canceled.
 *  The event is minted through the ELEMENT's own window: these fires run
 *  inside transition timers that can outlive a test environment, where
 *  the global CustomEvent is gone and a late global read is an uncaught
 *  ReferenceError that fails the whole run. A fire with no window left
 *  to hear it cancels nothing (true) — a dead room cannot veto a hide. */
function fire(el: HTMLElement, type: string, cancelable = false): boolean {
  const win = el.ownerDocument.defaultView;
  if (!win) return true;
  try {
    return el.dispatchEvent(new win.CustomEvent(type, { bubbles: false, cancelable }));
  } catch (error) {
    if (
      error &&
      (error as { name?: string }).name === 'TypeError' &&
      String((error as { message?: string }).message).includes('not of type')
    ) {
      return true;
    }
    throw error;
  }
}

function fadeDelay(el: HTMLElement): number {
  return el.classList.contains('fade') ? MODAL_TRANSITION_MS : 0;
}

// ---- scrollbar compensation (bootstrap parity) -------------------------------

let scrollbarWidth: number | undefined;

function measureScrollbar(): number {
  if (scrollbarWidth !== undefined) return scrollbarWidth;
  const probe = document.createElement('div');
  probe.className = 'modal-scrollbar-measure';
  probe.style.cssText = 'position:absolute;top:-9999px;width:50px;height:50px;overflow:scroll;';
  document.body.appendChild(probe);
  scrollbarWidth = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return scrollbarWidth;
}

function adjustScrollbar(): void {
  const bodyPad = parseInt(window.getComputedStyle(document.body).paddingRight || '0', 10);
  if (document.body.clientWidth < window.innerWidth) {
    document.body.style.paddingRight = `${bodyPad + measureScrollbar()}px`;
  }
}

/** Takes the body it clears BY PARAMETER: the hide timer that calls it
 * fires on the element's own document, never the global binding — a
 * late global read past a test teardown is an uncaught error (see the
 * show timer's comment). */
function resetScrollbar(body: HTMLElement): void {
  body.style.paddingRight = '';
}

// ---- show / hide --------------------------------------------------------------

export function openModal(
  target: ElementOrDocument | null | undefined,
  opener?: HTMLElement,
): void {
  const el = target instanceof HTMLElement ? target : null;
  if (!el) return;

  const state = stateOf(el);
  if (state.isShown || el.classList.contains('in')) return;

  if (!fire(el, 'show.bs.modal', true)) return;

  // A modal owns the screen — any topbar panel standing goes down first.
  closeAllPanels('modal');

  state.isShown = true;
  state.opener = opener ?? null;
  shownModals.add(el);

  // A modal is a room — Back closes it before Back ever leaves the app
  // (the marker pops again on any close path; see back-navigation.ts).
  const backSurface: BackSurface = {
    close: () => {
      closeModal(el);
    },
  };
  state.backSurface = backSurface;
  pushBackSurface(backSurface);

  document.body.classList.add('modal-open');
  adjustScrollbar();

  // Backdrop — created lazily per show, like bootstrap does.
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop fade';
  document.body.appendChild(backdrop);
  void backdrop.offsetWidth; // force reflow so the fade transition runs
  backdrop.classList.add('in');
  state.backdrop = backdrop;

  // The vendored stylesheet hides .modal with display:none; bootstrap shows
  // it inline, then flips .in after a reflow to run the dialog transition.
  el.style.display = 'block';
  el.removeAttribute('aria-hidden');
  void el.offsetWidth; // reflow
  el.classList.add('in');

  window.setTimeout(() => {
    // Focus lands in the dialog when it opens — unless the user already
    // moved focus somewhere inside it during the fade (a "/" shortcut
    // into a search field, a Tab): the delayed focus() must not steal
    // it back from the element the user chose.
    //
    // The document is reached THROUGH the element, never the global
    // binding — the timer outlives the test environment on a fast
    // teardown, and a late global `document` read is an uncaught
    // ReferenceError that fails the whole run (the coverage job's
    // 2026-12-24 flake). ownerDocument answers even for a detached
    // dialog; activeElement on a torn-down window is simply null.
    const doc = el.ownerDocument;
    if (!el.contains(doc.activeElement)) {
      el.focus();
    }
    fire(el, 'shown.bs.modal');
  }, fadeDelay(el));
}

export function closeModal(target: ElementOrDocument | null | undefined): void {
  const el = target instanceof HTMLElement ? target : null;
  if (!el) return;

  const state = stateOf(el);
  if (!state.isShown) return;

  if (!fire(el, 'hide.bs.modal', true)) return;

  state.isShown = false;
  shownModals.delete(el);
  el.classList.remove('in');

  // The room's Back marker leaves with the room (a canceled hide above
  // keeps both standing).
  if (state.backSurface) {
    popBackSurface(state.backSurface);
    state.backSurface = null;
  }

  window.setTimeout(() => {
    el.style.display = 'none';
    el.setAttribute('aria-hidden', 'true');

    if (state.backdrop) {
      state.backdrop.classList.remove('in');
      const backdrop = state.backdrop;
      // The backdrop's removal rides one more transition tick —
      // scheduled through the ELEMENT's window, never the global
      // binding: this inner timer can fire past a test teardown too
      // (the discipline the outer hide timer already learned), and a
      // late global `window` read is an uncaught ReferenceError that
      // fails the whole run. A window that is already gone removes the
      // backdrop now — there is nothing left to animate.
      const win = el.ownerDocument.defaultView;
      if (win) {
        win.setTimeout(() => backdrop.remove(), BACKDROP_TRANSITION_MS);
      } else {
        backdrop.remove();
      }
      state.backdrop = null;
    }

    if (shownModals.size === 0) {
      // Same discipline as the show timer: reach the body through the
      // element, so the hide timer firing past a teardown (a test that
      // never closed its modal) reads a dead window instead of a
      // missing global.
      const body = el.ownerDocument.body;
      body.classList.remove('modal-open');
      resetScrollbar(body);
    }

    fire(el, 'hidden.bs.modal');

    // Bootstrap 3.4 restores focus to the element that opened the modal.
    state.opener?.focus();
    state.opener = null;
  }, fadeDelay(el));
}

export function closeAllModals(): void {
  Array.from(shownModals).forEach((el) => closeModal(el));
}

/** True while any bootstrap modal is on stage — the keyboard dispatcher's
 * "does this Escape belong to the app?" answer: an open modal's Escape
 * closes IT (and wins the chord against the drawing canvas's global
 * handler, see app-shortcuts.ts); a quiet page's Escape passes through to
 * whatever has focus (the canvas deselects, vendor dialogs close). */
export function hasOpenModal(): boolean {
  return shownModals.size > 0;
}

// ---- delegated wiring -----------------------------------------------------------

function modalIdFromTrigger(trigger: HTMLElement): string | null {
  const selector = trigger.getAttribute('data-target') ?? trigger.getAttribute('href');
  if (!selector || selector === '#' || !selector.startsWith('#')) return null;
  return selector.slice(1);
}

/**
 * Opens a dialog by id, awaiting the lazy markup first. The delegated
 * openers use this; direct callers that only know a selector use
 * openModal().
 */
export async function openModalById(id: string, opener?: HTMLElement): Promise<void> {
  if (!id) return;
  try {
    await ensureModalMounted(id);
  } catch {
    return; // the dialog's chunk could not load; leave the page usable
  }
  openModal(document.getElementById(id), opener);
}

export function initModalBehavior(): void {
  // Openers (anchors/buttons with data-target="#id" or href="#id").
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const trigger = target.closest<HTMLElement>('[data-toggle="modal"]');
    if (!trigger) return;
    event.preventDefault();
    const id = modalIdFromTrigger(trigger);
    if (id) {
      void openModalById(id, trigger);
    } else {
      openModal(null, trigger);
    }
  });

  // Dismissers (× buttons, Cancel, footer buttons — 17 in the markup).
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const dismiss = target.closest<HTMLElement>('[data-dismiss="modal"]');
    if (!dismiss) return;
    const modal = dismiss.closest('.modal');
    if (modal) closeModal(modal);
  });

  // Click on the backdrop area itself (the .modal element, not the dialog).
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (!target.classList.contains('modal')) return;
    const state = states.get(target);
    if (!state?.isShown) return;
    if (target.getAttribute('data-backdrop') === 'static') return;
    closeModal(target);
  });

  // Escape closes shown modals unless data-keyboard="false".
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    Array.from(shownModals).forEach((el) => {
      if (el.getAttribute('data-keyboard') !== 'false') closeModal(el);
    });
  });
}
