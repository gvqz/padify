/**
 * The writing-session modal's markup — built once, on first open.
 *
 * The timer's dialog rides the lazy-mount system (ui/modals): this
 * module's default export is the built HTML string the mount inserts,
 * and it arrives as its own lazy chunk instead of living inline in
 * timer.ts (the markup plus the wiring there was the last self-built
 * modal HTML in the app).
 *
 * This module owns the MARKUP's data — the presets it displays, the
 * chime vocabulary (exported back as TIMER_CHIMES for the timer's own
 * playback lookup), the icons — so it imports nothing from timer.ts
 * (the cycle discipline: ui/modals imports this, timer.ts imports
 * ui/modals' behavior, nothing imports its own mounter).
 */

interface TimerPreset {
  minutes: number;
  label: string;
}

const PRESETS: TimerPreset[] = [
  { minutes: 10, label: 'Quick sprint' },
  { minutes: 15, label: 'Short focus' },
  { minutes: 25, label: 'Classic focus' },
  { minutes: 30, label: 'Half hour' },
  { minutes: 45, label: 'Deep work' },
  { minutes: 60, label: 'Full hour' },
];

const CUSTOM_MIN_MINUTES = 1;
const CUSTOM_MAX_MINUTES = 240;

// Chime sounds (loudness-normalized to the same perceived volume).
interface ChimeDef {
  id: string;
  name: string;
  file: string;
}

const CHIMES: ChimeDef[] = [
  { id: 'bells', name: 'Bells', file: 'sounds/chimes/bells.mp3' },
  { id: 'positive', name: 'Positive', file: 'sounds/chimes/positive.mp3' },
  { id: 'correct', name: 'Correct', file: 'sounds/chimes/correct.mp3' },
  { id: 'reward', name: 'Reward', file: 'sounds/chimes/reward.mp3' },
  { id: 'subtle', name: 'Subtle', file: 'sounds/chimes/subtle.mp3' },
  { id: 'plink', name: 'Plink', file: 'sounds/chimes/plink.mp3' },
];

/** The chime vocabulary, for the timer's own playback lookup. */
export const TIMER_CHIMES: readonly ChimeDef[] = CHIMES;
/** The custom stepper's bounds, for the timer's own clamp. */
export const TIMER_CUSTOM_MIN_MINUTES = CUSTOM_MIN_MINUTES;
export const TIMER_CUSTOM_MAX_MINUTES = CUSTOM_MAX_MINUTES;

const clockIconSvg = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9"></circle>
    <path d="M12 7v5l3.5 2"></path>
</svg>`;

const bellIconSvg = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path>
    <path d="M13.7 21a2 2 0 0 1-3.4 0"></path>
</svg>`;

const buildChimeOptions = (): string =>
  CHIMES.map(
    (chime) => `
        <button type="button" class="chime-option" data-chime="${chime.id}" role="radio" aria-checked="false" title="Select ${chime.name} chime">
            <span class="chime-option-icon" aria-hidden="true">${bellIconSvg}</span>
            <span class="chime-option-name">${chime.name}</span>
            <span class="chime-option-wave" aria-hidden="true"><span></span><span></span><span></span></span>
        </button>`,
  ).join('');

const timerModalHtml = `
    <div class="timer-modal modal fade" id="timerModal" tabindex="-1" role="dialog">
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <button type="button" class="close" data-dismiss="modal" aria-label="Close writing session"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
                    <div class="pref-header-copy">
                        <h4 class="modal-title custom-modal-title">Writing Session</h4>
                    </div>
                </div>
                <div class="modal-body">
                    <div id="timerSelectView">
                        <p class="timer-subtitle">How long do you want to write?</p>
                        <div class="timer-presets">
                            ${PRESETS.map(
                              (preset) => `
                                <button type="button" class="timer-preset" data-minutes="${preset.minutes}">
                                    <span class="timer-preset-clock" aria-hidden="true">${clockIconSvg}</span>
                                    <span class="timer-preset-minutes">${preset.minutes}<small>min</small></span>
                                    <span class="timer-preset-label">${preset.label}</span>
                                </button>
                            `,
                            ).join('')}
                        </div>
                        <div class="timer-custom">
                            <span class="timer-custom-label">Or set your own</span>
                            <div class="timer-stepper">
                                <button type="button" class="timer-stepper-btn" id="timerMinusBtn" aria-label="Decrease minutes">&minus;</button>
                                <input type="number" id="timerCustomMinutes" min="${CUSTOM_MIN_MINUTES}" max="${CUSTOM_MAX_MINUTES}" value="25" aria-label="Custom duration in minutes" inputmode="numeric" />
                                <span class="timer-stepper-unit">min</span>
                                <button type="button" class="timer-stepper-btn" id="timerPlusBtn" aria-label="Increase minutes">+</button>
                            </div>
                            <button type="button" class="btn btn-primary timer-start-btn" id="timerStartBtn">Start session</button>
                        </div>
                        <div class="chime-container">
                            <div class="checkbox checbox-switch">
                                <label>
                                    <input type="checkbox" id="timerChime" />
                                    <span></span>
                                </label>
                            </div>
                            <label for="timerChime" class="chime-label">Chime when the session ends</label>
                        </div>
                        <div class="chime-picker" id="chimePicker" role="radiogroup" aria-label="Session chime sound" hidden>
                            ${buildChimeOptions()}
                        </div>
                    </div>
                    <div id="timerRunningView" hidden>
                        <p class="timer-running-eyebrow">Session in progress</p>
                        <div class="timer-running-clock" id="timerRunningClock" aria-live="off">25:00</div>
                        <div class="timer-running-progress" role="progressbar" aria-label="Session progress">
                            <div class="timer-running-progress-fill" id="timerProgressBar"></div>
                        </div>
                        <p class="timer-running-hint">The timer keeps ticking in the bottom right corner. Keep writing!</p>
                        <div class="timer-running-actions">
                            <button type="button" class="btn btn-default" id="timerAddFiveBtn">+ 5 min</button>
                            <button type="button" class="btn btn-default" id="timerStopBtn">Stop session</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
`;

export default timerModalHtml;
