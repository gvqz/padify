/**
 * Modal markup lives as verbatim HTML partials next to this file.
 *
 * Most dialogs mount once at boot: their own ids are dereferenced by
 * feature wiring immediately, and they are small. The BIG surfaces —
 * Preferences (43 KB), the shortcuts sheet's sections (45 KB) and shell
 * (9.5 KB), Statistics, the unseen peek and the conflict review —
 * arrive on first open instead: their markup parses on demand (off the
 * boot DOM), their bytes ride lazy chunks (off the main bundle), and
 * their feature wiring runs exactly once through a mounted hook the
 * shell registers (setModalMountedHook) — the open paths await
 * ensureModalMounted() (the delegated data-toggle openers already do).
 *
 * The break-reminder popup is NOT a dialog and must exist from boot (the
 * rail can show it before Settings is ever opened), so it is mounted here
 * with the eager partials instead of riding the Preferences markup.
 */

import overlaysHtml from '../overlays.html?raw';
import snapshotsModalHtml from './snapshots-modal.html?raw';
import unicodePickerModalHtml from './unicode-picker-modal.html?raw';
import cloudModalHtml from './cloud-modal.html?raw';
import shareModalHtml from './share-modal.html?raw';
import unifiedSearchModalHtml from './unified-search-modal.html?raw';

/** Modal markup in the original document order (relative to each other). */
const EAGER_PARTIALS: string[] = [
  snapshotsModalHtml,
  unicodePickerModalHtml,
  cloudModalHtml,
  shareModalHtml,
  unifiedSearchModalHtml,
  overlaysHtml,
];

/** Dialogs whose markup arrives on first open. */
const LAZY_PARTIALS: Record<string, () => Promise<{ default: string }>> = {
  preferencesModal: () => import('./preferences-modal.html?raw'),
  keyboardShortcutsModal: () => import('./keyboard-shortcuts-modal.html?raw'),
  statisticsModal: () => import('./statistics-modal.html?raw'),
  aboutModal: () => import('./about-modal.html?raw'),
  unseenModal: () => import('./unseen-modal.html?raw'),
  conflictModal: () => import('./conflict-modal.html?raw'),
  // The writing-session dialog's markup is BUILT (presets, chime
  // options, icons), so its lazy source is a module default-exporting
  // the string — same contract as the raw partials, one lazy chunk.
  timerModal: () => import('./timer-modal-html'),
};

let mounted = false;
const lazyMounted = new Set<string>();
const lazyLoads = new Map<string, Promise<void>>();
/** Per-dialog wiring that can only run once the markup exists. */
const mountedHooks = new Map<string, () => void | Promise<void>>();

/** Mount all eager markup at the end of <body>, preserving document order. */
export function mountModals(): void {
  if (mounted) return;
  mounted = true;
  document.body.insertAdjacentHTML('beforeend', EAGER_PARTIALS.join('\n'));
}

/**
 * Registers the work that can only run once a lazy dialog's markup
 * exists. If the dialog was already mounted, the hook runs now.
 */
export function setModalMountedHook(id: string, hook: () => void | Promise<void>): void {
  mountedHooks.set(id, hook);
  if (lazyMounted.has(id)) {
    void hook();
  }
}

/**
 * Ensures one lazy dialog is in the document. Eager dialogs are a no-op.
 * A concurrent second open awaits the same import; the insert is guarded by
 * a live id check so it can never duplicate. A mounted dialog's hook has
 * already run for this mount — the registry's contract is "exactly once
 * per mount", so re-ensures are a straight return (a re-run would stack
 * duplicate show-time handlers).
 */
export async function ensureModalMounted(id: string): Promise<void> {
  if (document.getElementById(id)) {
    if (lazyMounted.has(id)) {
      return; // mounted AND wired — the hook already ran
    }
    const hook = mountedHooks.get(id);
    if (hook) {
      await hook();
    }
    lazyMounted.add(id);
    return;
  }
  const loader = LAZY_PARTIALS[id];
  if (!loader) return;
  let pending = lazyLoads.get(id);
  if (!pending) {
    pending = (async () => {
      const module = await loader();
      if (!document.getElementById(id)) {
        document.body.insertAdjacentHTML('beforeend', module.default);
      }
      lazyMounted.add(id);
      const hook = mountedHooks.get(id);
      if (hook) {
        await hook();
      }
    })().finally(() => {
      lazyLoads.delete(id);
    });
    lazyLoads.set(id, pending);
  }
  await pending;
}
