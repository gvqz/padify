import { $ } from './lib/q';
import { closeModal } from './ui/behavior/modal';
import { setModalMountedHook } from './ui/modals';
import { showToast } from './ui/toast';
import { stateGet, stateSet } from './storage';
import {
  TIMER_CHIMES,
  TIMER_CUSTOM_MAX_MINUTES,
  TIMER_CUSTOM_MIN_MINUTES,
} from './ui/modals/timer-modal-html';

/** The chime the user picked — its own key, not the on/off switch. */
const CHIME_STORAGE_KEY = 'timerChimeSound';
interface ChimeDef {
  id: string;
  name: string;
  file: string;
}

// Timer configuration — the session's runtime state. The MARKUP's own
// data (the presets it displays, the chime vocabulary, the stepper
// bounds) lives with the markup in ui/modals/timer-modal-html.ts; this
// keeps the playback truth only.
interface TimerConfig {
  timer: ReturnType<typeof setInterval> | null;
  isRunning: boolean;
  totalDurationSec: number;
  remainingTime: number;
  endTime: number | null;
  alarmSound: HTMLAudioElement | null;
}

export const timerConfig: TimerConfig = {
  timer: null,
  isRunning: false,
  totalDurationSec: 0,
  remainingTime: 0,
  endTime: null,
  alarmSound: null,
};

const LAST_CUSTOM_DURATION_KEY = 'lastCustomTimerMinutes';

const timerPillRightPositionWithoutWordCount = '1.4em';

function formatClock(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * The modal's mounted hook — runs once, when the lazy markup lands:
 * the chime checkbox + picker state, the persisted custom duration,
 * and the show-time refresh. Direct listeners live on the modal
 * element; re-mounts never re-run this (the registry's mounted set).
 */
function wireTimerModal(): void {
  if (stateGet('timerChime') && stateGet('timerChime') == 'true') {
    $('#timerChime').prop('checked', true);
  }

  $('#timerChime').change(function (this: HTMLElement) {
    const checkbox = this as HTMLInputElement;
    if (checkbox.checked) {
      stateSet('timerChime', 'true');
    } else {
      stateSet('timerChime', 'false');
    }
    refreshChimePicker();
  });

  // Chime sound selection — clicking a chime picks it and plays a preview.
  // Delegated on the document: the option buttons arrive with the modal.
  $(document).on('click', '.chime-option', function (this: HTMLElement) {
    const chimeId = $(this).data('chime') as string;
    stateSet(CHIME_STORAGE_KEY, chimeId);
    refreshChimeSelection();
    playChime(chimeId);
  });

  refreshChimeSelection();
  refreshChimePicker();

  const lastCustom = Number(stateGet(LAST_CUSTOM_DURATION_KEY));
  if (
    Number.isFinite(lastCustom) &&
    lastCustom >= TIMER_CUSTOM_MIN_MINUTES &&
    lastCustom <= TIMER_CUSTOM_MAX_MINUTES
  ) {
    $('#timerCustomMinutes').val(lastCustom);
  }

  // Reflect the running state every time the modal opens.
  $('#timerModal').on('show.bs.modal', function () {
    refreshTimerViews();
  });
}

/**
 * Boots the timer feature. Called by boot.ts.
 *
 * The DIALOG rides the lazy-mount system now: its markup (presets, chime
 * options, icons — ui/modals/timer-modal-html.ts) lands on first open
 * through ensureModalMounted, and wireTimerModal (the mounted hook)
 * does the DOM-dependent wiring exactly once. What stays HERE is what
 * must exist from boot: the persisted-volume injection, the delegated
 * document-level clicks (safe without the modal in the DOM — a click
 * on .timer-preset can only happen with the dialog open), and the
 * visibility refresh.
 */
export function initTimer(options: { musicVolume?: () => number } = {}): void {
  // The composition root (boot.ts) injects the persisted music volume —
  // the layering rule keeps features reachable only through seams, and
  // the timer owns nothing about the player except this one number.
  if (typeof options.musicVolume === 'function') {
    musicVolumeForChime = options.musicVolume;
  }

  setModalMountedHook('timerModal', () => wireTimerModal());

  $(document).on('click', '.timer-preset', function (this: HTMLElement) {
    const minutes = $(this).data('minutes') as number;
    startTimer(minutes);
    closeModal($('#timerModal').get(0));
    showToast(`Session started — ${minutes} minutes. Keep writing!`);
  });

  $(document).on('click', '#timerStartBtn', function () {
    const rawValue = Number(($('#timerCustomMinutes').val() as string | number | undefined) ?? 25);
    const minutes = clampCustomMinutes(rawValue);
    $('#timerCustomMinutes').val(minutes);
    stateSet(LAST_CUSTOM_DURATION_KEY, String(minutes));
    startTimer(minutes);
    closeModal($('#timerModal').get(0));
    showToast(`Session started — ${minutes} minutes. Keep writing!`);
  });

  $(document).on('click', '#timerMinusBtn', function () {
    const next = clampCustomMinutes(Number($('#timerCustomMinutes').val()) - 5);
    $('#timerCustomMinutes').val(next);
  });

  $(document).on('click', '#timerPlusBtn', function () {
    const next = clampCustomMinutes(Number($('#timerCustomMinutes').val()) + 5);
    $('#timerCustomMinutes').val(next);
  });

  $(document).on('click', '#timerAddFiveBtn', function () {
    addFiveMinutes();
  });

  $(document).on('click', '#timerStopBtn', function () {
    stopTimer();
    showToast('Session stopped.');
  });

  $(document).on('click', '#stopTimer', function () {
    stopTimer();
  });

  // Refresh immediately when returning to the tab. Browsers may pause or
  // heavily throttle interval callbacks while a page is hidden.
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && timerConfig.isRunning) {
      updateTimer();
    }
  });
}

// ---------------------------------------------------------------------------
// Chime helpers
// ---------------------------------------------------------------------------

function getSelectedChime(): ChimeDef {
  const stored = stateGet(CHIME_STORAGE_KEY);
  return TIMER_CHIMES.find((chime) => chime.id === stored) || TIMER_CHIMES[0];
}

function refreshChimeSelection(): void {
  const selected = getSelectedChime().id;
  document.querySelectorAll<HTMLElement>('.chime-option').forEach((option) => {
    const isSelected = option.dataset.chime === selected;
    option.classList.toggle('is-selected', isSelected);
    option.setAttribute('aria-checked', String(isSelected));
  });
}

function refreshChimePicker(): void {
  const enabled = $('#timerChime').prop('checked');
  $('#chimePicker').prop('hidden', !enabled);
}

function playChime(chimeId: string): void {
  const chime = TIMER_CHIMES.find((entry) => entry.id === chimeId) || TIMER_CHIMES[0];
  if (timerConfig.alarmSound) {
    timerConfig.alarmSound.pause();
    timerConfig.alarmSound.onended = null;
  }
  document.querySelectorAll<HTMLElement>('.chime-option.is-playing').forEach((option) => {
    option.classList.remove('is-playing');
  });
  const optionEl = document.querySelector<HTMLElement>(`.chime-option[data-chime="${chime.id}"]`);
  timerConfig.alarmSound = new Audio(chime.file);
  timerConfig.alarmSound.loop = false;
  // The chime is music, not UI feedback — it honors the SAME persisted
  // volume the music player restores from (issue #117: a player set to
  // 20% used to be answered by a 100% bell).
  timerConfig.alarmSound.volume = chimeVolume();
  if (optionEl) {
    timerConfig.alarmSound.onended = () => optionEl.classList.remove('is-playing');
    timerConfig.alarmSound.onpause = () => optionEl.classList.remove('is-playing');
    optionEl.classList.add('is-playing');
  }
  timerConfig.alarmSound.play().catch(() => {
    /* Autoplay policy — the session-end chime gets ONE gesture retry. */
    optionEl?.classList.remove('is-playing');
    retryChimeOnGesture(timerConfig.alarmSound!);
  });
}

/**
 * The persisted music volume the chime honors, injected by boot.ts (the
 * composition root) from the player's own sanitized state loader. The
 * fallback matches the player's shipped default; the clamp keeps a
 * corrupted provider answer in [0, 1], never NaN.
 */
const CHIME_FALLBACK_VOLUME = 0.7;
let musicVolumeForChime: () => number = () => CHIME_FALLBACK_VOLUME;

function chimeVolume(): number {
  const value = musicVolumeForChime();
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return CHIME_FALLBACK_VOLUME;
  }
  return Math.max(0, Math.min(1, value));
}

/**
 * One user-gesture retry for a chime the autoplay policy blocked: the
 * session-end bell rings while the user is away, and the comment that
 * used to live at the catch site promised this retry without shipping
 * it (issue #117). One shot, ANY gesture (pointer or key), then the
 * listeners go — and a two-minute cap keeps a stale bell from ringing
 * hours later.
 */
const CHIME_RETRY_WINDOW_MS = 2 * 60 * 1000;

function retryChimeOnGesture(audio: HTMLAudioElement): void {
  const retry = (): void => {
    cleanup();
    // A newer chime superseded this one — it plays on its own.
    if (timerConfig.alarmSound !== audio) return;
    audio.volume = chimeVolume();
    audio.play().catch(() => {
      /* a second refusal is final */
    });
  };
  const cleanup = (): void => {
    document.removeEventListener('pointerdown', retry, true);
    document.removeEventListener('keydown', retry, true);
    window.clearTimeout(expiry);
  };
  const expiry = window.setTimeout(cleanup, CHIME_RETRY_WINDOW_MS);
  document.addEventListener('pointerdown', retry, true);
  document.addEventListener('keydown', retry, true);
}

// Timer functions
export function startTimer(minutes: number): void {
  if (timerConfig.timer) {
    stopTimer();
  }

  const durationInSeconds = minutes * 60;
  timerConfig.endTime = Date.now() + durationInSeconds * 1000;
  timerConfig.remainingTime = durationInSeconds;
  timerConfig.totalDurationSec = durationInSeconds;
  timerConfig.isRunning = true;
  timerConfig.timer = setInterval(updateTimer, 1000);

  // Show timer pill
  $('.timer-pill').show().removeClass('timer-ending');
  updateTimerDisplay();

  // check if word-count-container is hidden and
  // based on that change right position of timer pill
  if ($('.word-count-container').is(':hidden')) {
    $('.timer-pill').css('right', timerPillRightPositionWithoutWordCount);
  }

  refreshTimerViews();
}

export function stopTimer(): void {
  if (timerConfig.timer) {
    clearInterval(timerConfig.timer);
  }
  timerConfig.timer = null;
  timerConfig.isRunning = false;
  timerConfig.remainingTime = 0;
  timerConfig.totalDurationSec = 0;
  timerConfig.endTime = null;
  $('.timer-pill').hide().removeClass('timer-ending');
  $('.timer-display').text('00:00');

  refreshTimerViews();
}

function addFiveMinutes(): void {
  if (!timerConfig.isRunning || timerConfig.endTime === null) {
    return;
  }

  timerConfig.endTime += 5 * 60 * 1000;
  timerConfig.totalDurationSec += 5 * 60;
  updateTimer();
  showToast('Added 5 minutes to your session.');
}

export function updateTimer(): void {
  // Interval callbacks can be throttled while the tab is in the background.
  // Calculate the remaining time from the deadline so that throttling only
  // delays the display update; it does not pause the timer itself.
  timerConfig.remainingTime = Math.max(0, Math.ceil((timerConfig.endTime! - Date.now()) / 1000));

  if (timerConfig.remainingTime <= 0) {
    if (stateGet('timerChime') && stateGet('timerChime') == 'true') {
      playChimeSound();
    }

    stopTimer();
    showToast('Writing session complete. Nice work!');
    return;
  }

  $('.timer-pill').toggleClass('timer-ending', timerConfig.remainingTime <= 10);
  updateTimerDisplay();
}

function updateTimerDisplay(): void {
  $('.timer-display').text(formatClock(timerConfig.remainingTime));

  // Live session view inside the modal
  $('#timerRunningClock').text(formatClock(timerConfig.remainingTime));

  const progress =
    timerConfig.totalDurationSec > 0
      ? Math.round(
          ((timerConfig.totalDurationSec - timerConfig.remainingTime) /
            timerConfig.totalDurationSec) *
            100,
        )
      : 0;
  $('#timerProgressBar').css('width', `${progress}%`);
}

function refreshTimerViews(): void {
  const isRunning = timerConfig.isRunning;

  $('#timerSelectView').prop('hidden', isRunning);
  $('#timerRunningView').prop('hidden', !isRunning);

  if (isRunning) {
    updateTimerDisplay();
  }
}

// Initialize alarm sound
function playChimeSound(): void {
  playChime(getSelectedChime().id);
}

function clampCustomMinutes(value: number): number {
  if (!Number.isFinite(value)) {
    return 25;
  }
  return Math.min(TIMER_CUSTOM_MAX_MINUTES, Math.max(TIMER_CUSTOM_MIN_MINUTES, Math.round(value)));
}
