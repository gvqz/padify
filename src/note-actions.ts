/**
 * Note-level actions — "copy the note" and "delete the note".
 *
 * Menu/keyboard actions, wired from the shortcut sheet
 * (app-shortcuts.ts) and the topbar's Copy note button (app.ts). They
 * lived in context-menu.ts until that file grew into the editor
 * menu itself; this is their own small home — same shape as before
 * (tabs imports nothing from here; no cycle).
 */

import { confirmDialog } from './ui/dialog';
import { showToast } from './ui/toast';
import { getTabManager } from './tabs';
import { deriveTabTitle } from './editor/note-content';

export function copyNotesToClipboard(note: string): void {
  // The app's one toast (see ui/toast.ts) — the SweetAlert2 bottom-toast
  // this used to fire was a second notification system with its own
  // position, animation and off-palette icon. Neutral tone on purpose:
  // the copy confirmation reads as plain text — the success tone's
  // checkmark glyph (see 08-toasts.css) is noise next to a message that
  // already says exactly what happened.
  navigator.clipboard.writeText(note).then(
    function () {
      showToast('Notes copied to clipboard.');
    },
    function () {
      showToast('Fail to copy. Check permissions for clipboard.', 'error');
    },
  );
}

export async function deleteNotes(): Promise<void> {
  const tabs = getTabManager();
  const active = tabs?.getActive();
  if (!tabs || !active) {
    return;
  }
  const title = deriveTabTitle(active);
  const confirmed = await confirmDialog({
    title: 'Delete this note?',
    text: `"${title}" moves to the trash — restorable for 30 days, from the rail's trash button.`,
    danger: true,
    confirm: 'Move to trash',
    cancel: 'Keep it',
  });
  if (!confirmed) {
    return;
  }
  // The trash IS the safety net now: the note's full record (words,
  // name, type) moves to the trashed list, restorable under the same id —
  // the pre-trash flow snapshot-first-and-wipe was theater next to that.
  tabs.requestCloseTab(active.id);
}
