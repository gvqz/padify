/**
 * The sleep timer's controller — the moon button, its badge, its popover
 * menu, and the 1 Hz countdown that fires the timer's decision.
 *
 * Extracted from MusicPlayerApp (index.ts) so the player controller
 * keeps only the ORCHESTRATION: what the timer means for the queue
 * ("this was the last song") stays in the app (handleFreeEnded,
 * engineCrossfadeTarget — they read stopsAfterTrack()); everything the
 * TIMER itself does — arming, ticking, expiring, cancelling, the badge,
 * the popover — lives here.
 *
 * The semantics (preset labels, the fire decision's inputs) live in
 * sleep-timer.ts, the pure module the tests pin; this controller adds
 * the DOM and the interval on top.
 *
 * The popover's DISMISSAL stays coordinated by the app: its Escape is
 * consumed at the modal level (one Escape dismisses the popover, not
 * the player behind it), and its outside-click story rides the app's
 * one dismissal registry (layers.ts) — the app registers this
 * controller's menu through menuOpen()/closeMenu().
 */

import { showMusicToast } from './music-toast';
import { isAmbientTrack } from './ambient';
import type { CatalogTrack } from './types';
import { sleepMenuItems } from './markup';
import {
  armSleepTimer,
  formatSleepCountdown,
  sleepFireAction,
  sleepPresetLabel,
  sleepRemainingMs,
  sleepTimerExpired,
} from './sleep-timer';

/** What the sleep controller needs to know about playback to fire. */
export interface SleepHost {
  /** The track that is playing right now (null when nothing is). */
  currentTrack(): CatalogTrack | null;
  /** Whether the player is mid-song. */
  isPlaying(): boolean;
  /** Pause whatever is playing (the timer's stop-now action). */
  pause(): void;
}

export class SleepController {
  private endsAt: number | null = null;
  private stopAfterTrack = false;
  private tick: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly host: SleepHost,
    private readonly btn: HTMLButtonElement,
    private readonly count: HTMLElement,
    private readonly menu: HTMLElement,
  ) {
    this.btn.addEventListener('click', () => {
      if (this.menuOpen()) this.closeMenu();
      else this.openMenu();
    });

    this.menu.addEventListener('click', (event) => {
      const item = (event.target as HTMLElement).closest<HTMLElement>('.mp-row-menu-item');
      if (!item) return;
      // The menu owns its dismissal (same reasoning as the row menu's
      // stopPropagation) — the document-level close never gets to race
      // the pick that closes it here.
      event.stopPropagation();
      const minutes = Number(item.dataset.minutes);
      if (Number.isFinite(minutes) && minutes > 0) this.arm(minutes);
      else if (item.dataset.action === 'end') this.armEndOfTrack();
      else if (item.dataset.action === 'off') this.disarm(true);
      this.closeMenu();
      this.btn.focus();
    });
  }

  /** Arms a preset countdown; the badge beside the moon starts running. */
  arm(minutes: number): void {
    this.endsAt = armSleepTimer(Date.now(), minutes);
    this.stopAfterTrack = false;
    this.startTick();
    this.updateVisuals();
    showMusicToast(`Sleep timer set for ${sleepPresetLabel(minutes)}.`);
  }

  /** The no-countdown arm: whatever is playing now is the last song. */
  armEndOfTrack(): void {
    this.stopTick();
    this.endsAt = null;
    this.stopAfterTrack = true;
    this.updateVisuals();
    showMusicToast('The player stops after this track.');
  }

  /** Clears any armed state; a real cancel announces itself, internal
   *  clears (the timer doing its job) do not. */
  disarm(announce: boolean): void {
    const wasActive = this.endsAt !== null || this.stopAfterTrack;
    this.stopTick();
    this.endsAt = null;
    this.stopAfterTrack = false;
    this.updateVisuals();
    if (announce && wasActive) showMusicToast('Sleep timer cancelled.');
  }

  armed(): boolean {
    return this.endsAt !== null || this.stopAfterTrack;
  }

  /** The queue-facing promise: a fired timer swore "this was the last
   *  song" — neither repeat-one, the next row, nor autoplay gets to
   *  keep the player going past it. */
  stopsAfterTrack(): boolean {
    return this.stopAfterTrack;
  }

  private startTick(): void {
    this.stopTick();
    this.tick = setInterval(() => this.onTick(), 1000);
  }

  private stopTick(): void {
    if (this.tick) {
      clearInterval(this.tick);
      this.tick = null;
    }
  }

  /** 1 Hz while a countdown runs: badge refresh, and the one-time
   *  expiry decision. The tick stops itself the moment the deadline is
   *  handled — an armed-but-expired timer must never keep waking up. */
  private onTick(): void {
    if (this.endsAt === null) {
      this.stopTick();
      return;
    }
    if (sleepTimerExpired(this.endsAt, Date.now())) {
      this.fire();
      return;
    }
    this.updateVisuals();
  }

  /** The deadline's decision: finish the current song first (the normal
   *  case), stop ambience at once (a loop's "end" never comes), or just
   *  disarm (nothing was playing). */
  private fire(): void {
    const track = this.host.currentTrack();
    const looping = track !== null && isAmbientTrack(track);
    const playing = this.host.isPlaying();
    switch (sleepFireAction(playing, looping)) {
      case 'stop-after-track':
        this.stopTick();
        this.endsAt = null;
        this.stopAfterTrack = true;
        this.updateVisuals();
        showMusicToast('Sleep timer ended — the player stops after this track.');
        return;
      case 'stop-now':
        this.host.pause();
        this.disarm(false);
        showMusicToast('Sleep timer ended.');
        return;
      case 'disarm':
        this.disarm(false);
        return;
    }
  }

  /** The moon's state: accent + live countdown, or a quiet "end" note. */
  updateVisuals(): void {
    const armed = this.armed();
    this.btn.classList.toggle('is-on', armed);
    this.btn.setAttribute('aria-pressed', String(armed));
    this.btn.title = armed ? 'Sleep timer on' : 'Sleep timer';
    const remaining = sleepRemainingMs(this.endsAt, Date.now());
    if (remaining !== null) {
      this.count.hidden = false;
      this.count.textContent = formatSleepCountdown(remaining);
    } else if (this.stopAfterTrack) {
      this.count.hidden = false;
      this.count.textContent = 'end';
    } else {
      this.count.hidden = true;
      this.count.textContent = '';
    }
  }

  // ---- the sleep menu (the moon's popover) ----

  openMenu(): void {
    this.closeMenu();
    this.menu.innerHTML = sleepMenuItems(this.stopAfterTrack, this.endsAt !== null);
    this.menu.hidden = false;
    this.btn.setAttribute('aria-expanded', 'true');
    this.menu.querySelector<HTMLElement>('.mp-row-menu-item')?.focus();
  }

  closeMenu(): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.menu.innerHTML = '';
    this.btn.setAttribute('aria-expanded', 'false');
  }

  menuOpen(): boolean {
    return !this.menu.hidden && this.menu.isConnected;
  }

  /** The popover element — the app's dismissal registry names it. */
  get menuElement(): HTMLElement {
    return this.menu;
  }

  /** The moon button — the registry's "inside" element. */
  get buttonElement(): HTMLButtonElement {
    return this.btn;
  }
}
