/**
 * Scoped toast notifications for the music player modal.
 *
 * When the music modal is open, messages stay inside #musicPlayerModal
 * (bottom-center, hovering just above the player bar) so they never mix
 * with Padify's global editor #toast. When the modal is closed — e.g. a
 * sleep timer ending while the user is writing — messages fall back to
 * the global #toast so they are never silently dropped.
 */

import { showToast } from '../../ui/toast';

const DEFAULT_DURATION_MS = 2800;

let hideTimer: ReturnType<typeof setTimeout> | null = null;

/** Shows a music player notification, scoped to #musicPlayerModal when open. */
export function showMusicToast(message: string, durationMs = DEFAULT_DURATION_MS): void {
  const modal = document.getElementById('musicPlayerModal');
  const toast = document.getElementById('mpToast');
  const modalOpen = Boolean(
    modal &&
    (modal.classList.contains('in') || modal.classList.contains('show')) &&
    modal.getAttribute('aria-hidden') !== 'true',
  );

  if (!modalOpen || !toast) {
    showToast(message);
    return;
  }

  toast.textContent = message;
  toast.classList.add('is-visible');

  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    toast.classList.remove('is-visible');
    hideTimer = null;
  }, durationMs);
}
