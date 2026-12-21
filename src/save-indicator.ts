import { $ } from './lib/q';
import type { NotepadUI } from './selector';
import type { TabManager } from './tabs';
import {
  onStorageSaveHealth,
  storageSaveHealth,
  type StorageSaveHealth,
} from './storage/persistence';

/**
 * Save-state indicator — "Saving…" appears while keystrokes are in
 * flight, "Saved" flips on when the debounced persist actually ran,
 * then quietly fades out.
 *
 * A failing save is NOT a quiet fact: the storage layer's save-health
 * signal turns the indicator into a persistent warning (no fade) that
 * stays until a write lands again. A quota failure reads "storage is
 * full" — the user needs to know their note stopped persisting, not
 * that some write "will be retried".
 *
 * The third state is the worst one: a boot whose notes READ failed
 * boots an empty-looking pad while the rows still exist in IndexedDB.
 * That warning is session-terminal — nothing may paint "Saved" over
 * it, and only a reload clears it.
 *
 * The delete receipt lives elsewhere now: the History button in the
 * top bar wears the trash flash (see trash-flash.ts) — the recovery
 * door announces what arrived at it, and this chip keeps to saves.
 */
export function initSaveIndicator(notepad: NotepadUI, tabManager: TabManager): void {
  const $saveState = $('#saveState');
  let saveFadeTimer: ReturnType<typeof setTimeout> | null = null;

  function stopFade(): void {
    if (saveFadeTimer) {
      clearTimeout(saveFadeTimer);
      saveFadeTimer = null;
    }
    $saveState.removeClass('fade');
  }

  notepad.note.on('input', function () {
    // While a save is failing — or the session is degraded — the warning
    // outranks "Saving…": the honest status of an unsaved note is the
    // failure, not the flight.
    if (storageSaveHealth().state !== 'healthy') {
      return;
    }
    stopFade();
    $saveState.addClass('saving').removeAttr('hidden').find('.save-state-text').text('Saving…');
  });

  tabManager.addPersistListener(function () {
    // This fires per persist cycle while the async write may still be
    // settling — only paint the success state when the session is fully
    // healthy; the write's own resolution drives the warning below.
    if (storageSaveHealth().state === 'healthy') {
      $saveState.removeClass('saving save-error').find('.save-state-text').text('Saved');
      // A still-pending fade belongs to the PREVIOUS "Saved" — back-to-back
      // persists must not fade the chip early relative to the newest one.
      if (saveFadeTimer) {
        clearTimeout(saveFadeTimer);
      }
      saveFadeTimer = setTimeout(function () {
        saveFadeTimer = null;
        $saveState.addClass('fade');
      }, 2000);
    }
  });

  const applyHealth = (health: StorageSaveHealth): void => {
    if (health.state === 'unreadable') {
      // The boot read failed: the pad came up empty-looking while the
      // rows still exist in IndexedDB. Nothing about this session is
      // allowed to paint "Saved" over the warning — only a reload (a
      // fresh read) gets to decide the truth.
      stopFade();
      $saveState
        .removeClass('saving fade')
        .addClass('save-error')
        .removeAttr('hidden')
        .find('.save-state-text')
        .text('Couldn\u2019t read your notes — reload the page');
      return;
    }
    if (health.state !== 'failing') {
      // Recovery: "Saved" fades out through the persist listener on the
      // next persist cycle — nothing to hold up here.
      $saveState.removeClass('save-error');
      return;
    }
    // The warning does not fade and does not clear on typing — the note
    // is NOT being saved, and pretending otherwise is the bug this fixes.
    stopFade();
    $saveState
      .removeClass('saving fade')
      .addClass('save-error')
      .removeAttr('hidden')
      .find('.save-state-text')
      .text(
        health.cause === 'quota'
          ? 'Save failed — storage is full'
          : 'Save failed — retrying on the next change',
      );
  };

  onStorageSaveHealth(applyHealth);
  // The transition may have happened BEFORE the wiring (a failed boot
  // read reports during storageReady, and this init runs after) — the
  // current state paints once up front, so a late subscriber never
  // misses the warning it exists to show.
  applyHealth(storageSaveHealth());
}
