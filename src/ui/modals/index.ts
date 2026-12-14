/**
 * Modal markup lives as verbatim HTML partials next to this file.
 *
 * Most dialogs mount once at boot: their own ids are dereferenced by
 * feature wiring immediately, and they are small. The Preferences dialog is
 * the exception — 43 KB of controls bound at boot would otherwise be parsed
 * and carried in the main chunk for every visitor. It lives behind
 * ensureModalMounted(); the shell's opener awaits that before opening, and
 * the mounted-hook runs the preference wiring exactly once (see app.ts).
 *
 * The break-reminder popup is NOT a dialog and must exist from boot (the
 * rail can show it before Settings is ever opened), so it is mounted here
 * with the eager partials instead of riding the Preferences markup.
 */

import overlaysHtml from '../overlays.html?raw';
import aboutModalHtml from './about-modal.html?raw';
import snapshotsModalHtml from './snapshots-modal.html?raw';
import conflictModalHtml from './conflict-modal.html?raw';
import unseenModalHtml from './unseen-modal.html?raw';
import keyboardShortcutsModalHtml from './keyboard-shortcuts-modal.html?raw';
import unicodePickerModalHtml from './unicode-picker-modal.html?raw';
import cloudModalHtml from './cloud-modal.html?raw';
import shareModalHtml from './share-modal.html?raw';
import statisticsModalHtml from './statistics-modal.html?raw';
import unifiedSearchModalHtml from './unified-search-modal.html?raw';

/** Modal markup in the original document order (relative to each other). */
const EAGER_PARTIALS: string[] = [
  aboutModalHtml,
  snapshotsModalHtml,
  conflictModalHtml,
  unseenModalHtml,
  keyboardShortcutsModalHtml,
  unicodePickerModalHtml,
  cloudModalHtml,
  shareModalHtml,
  statisticsModalHtml,
  unifiedSearchModalHtml,
  overlaysHtml,
];

/** Dialogs whose markup arrives on first open. */
const LAZY_PARTIALS: Record<string, () => Promise<{ default: string }>> = {
  preferencesModal: () => import('./preferences-modal.html?raw'),
};

let mounted = false;
const lazyMounted = new Set<string>();
const lazyLoads = new Map<string, Promise<void>>();
let preferencesMountedHook: (() => void | Promise<void>) | null = null;

/** Mount all eager markup at the end of <body>, preserving document order. */
export function mountModals(): void {
  if (mounted) return;
  mounted = true;
  document.body.insertAdjacentHTML('beforeend', EAGER_PARTIALS.join('\n'));
}

/**
 * Registers the work that can only run once the Preferences markup exists.
 * If the dialog was already mounted (a very early open), the hook runs now.
 */
export function setModalMountedHook(hook: () => void | Promise<void>): void {
  preferencesMountedHook = hook;
  if (lazyMounted.has('preferencesModal')) {
    void preferencesMountedHook();
  }
}

/**
 * Ensures one lazy dialog is in the document. Eager dialogs are a no-op.
 * A concurrent second open awaits the same import; the insert is guarded by
 * a live id check so it can never duplicate.
 */
export async function ensureModalMounted(id: string): Promise<void> {
  if (document.getElementById(id)) {
    if (id === 'preferencesModal' && preferencesMountedHook) {
      await preferencesMountedHook();
    }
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
    })().finally(() => {
      lazyLoads.delete(id);
    });
    lazyLoads.set(id, pending);
  }
  await pending;
  if (id === 'preferencesModal' && preferencesMountedHook) {
    await preferencesMountedHook();
  }
}
