/**
 * The sleep timer — playback that winds itself down at a wall-clock
 * deadline, the way every music app's "good night" button works.
 *
 * Semantics (the Spotify shape, deliberately):
 *
 *   • The countdown is wall-clock. Arming for 30 minutes means 30
 *     minutes from now — pausing does not pause the timer.
 *   • When it fires *while a song plays*, the song is allowed to
 *     finish; the player stops at that track's end instead of
 *     advancing. Nobody wants the music cut mid-chorus.
 *   • When it fires while nothing is playing, there is nothing to stop:
 *     the timer quietly disarms.
 *   • Ambience is the special case: those tracks loop forever, so
 *     "after this track" would mean "never" — the timer stops them
 *     immediately at the deadline.
 *
 * Pure functions, no DOM and no clock side effects: the controller owns
 * the ticking interval and the actual stopping, so these decisions pin
 * in tests. The timer deliberately does not persist — a reload is a new
 * session, and a stale "stop in 2 minutes" from yesterday's tab would
 * be a nasty surprise.
 */

/** The offered presets, minutes. Small enough to fit one menu. */
export const SLEEP_TIMER_PRESETS_MIN: readonly number[] = [5, 15, 30, 45, 60, 90, 120];

/** Arms the timer: returns the epoch-ms deadline for `minutes` from `now`. */
export function armSleepTimer(nowMs: number, minutes: number): number {
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
  return nowMs + Math.round(safe * 60_000);
}

/** The ms left on the clock, or null when no timer is armed. */
export function sleepRemainingMs(endsAt: number | null, nowMs: number): number | null {
  if (endsAt === null) return null;
  return Math.max(0, endsAt - nowMs);
}

/** True when the deadline has passed. A null timer never fires. */
export function sleepTimerExpired(endsAt: number | null, nowMs: number): boolean {
  return endsAt !== null && nowMs >= endsAt;
}

/**
 * The countdown as it renders beside the moon: `29:59`, or `1:59:59`
 * once hours enter. A null timer renders nothing (hidden badge).
 */
export function formatSleepCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.floor(remainingMs / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const two = (value: number): string => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/**
 * What a fired timer does, given what is playing at that moment:
 * a looping track (ambience) stops immediately — its "end" never comes;
 * a normal track finishes first; a silent player just disarms.
 */
export type SleepFireAction = 'stop-after-track' | 'stop-now' | 'disarm';

export function sleepFireAction(playing: boolean, looping: boolean): SleepFireAction {
  if (!playing) return 'disarm';
  return looping ? 'stop-now' : 'stop-after-track';
}

/** A preset's menu label — "30 min", "1 hour", "2 hours". */
export function sleepPresetLabel(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours > 1 ? 's' : ''}`;
  }
  return `${minutes} min`;
}
