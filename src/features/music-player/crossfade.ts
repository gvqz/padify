/**
 * The crossfade — the last seconds of one track and the first of the
 * next, overlapping on two audio elements instead of meeting at a cliff.
 *
 * The engine owns the two elements and the volume ramps; the controller
 * decides *what* fades in (the queue's next row, or the autoplay pick
 * appended early). This module is the part both of them can share
 * without a DOM: the window arithmetic and the fade curves, pure and
 * pinnable.
 *
 * The overlap is deliberately short — a few seconds, the owner's 2–3s
 * window — because a free player's advances already start from warm
 * sources (the midpoint prefetch resolves the next stream, the hybrid
 * cache holds its bytes). What was missing was the *seam*: the dead
 * air and the volume cliff where one element stopped and the next
 * started. That seam is what these curves close.
 */

/** The crossfade setting (D9): Off / Short / Normal, persisted with the
 *  player state. Short is the default — a quick seam-close, not a radio
 *  sweep; the owner's 2–3s window lives on as "Normal". */
export type CrossfadeSetting = 'off' | 'short' | 'normal';
export const CROSSFADE_SETTINGS: CrossfadeSetting[] = ['off', 'short', 'normal'];
export const CROSSFADE_SETTING_MS: Record<CrossfadeSetting, number> = {
  off: 0,
  short: 1_500,
  normal: 3_000,
};
export const DEFAULT_CROSSFADE_SETTING: CrossfadeSetting = 'short';

/** The overlap cap when no host provides one (the legacy default). */
export const CROSSFADE_MS = 2_500;

/** A fade must not own most of the song: short clips (previews, stings)
 *  keep their hard cut. */
export const MIN_CROSSFADE_TRACK_MS = 15_000;

/** A fade shorter than this is a click, not a crossfade — when the
 *  window itself is this small, the advance stays a cut. */
export const MIN_OVERLAP_MS = 250;

/** True when playback is close enough to its end that an overlap of
 *  `fadeMs` should begin (0 = the setting is off — never). A total of 0
 *  (metadata not loaded, unknown duration) means "cannot tell" — no
 *  fade, same as the prefetch's rule. */
export function crossfadeWindowOpen(posMs: number, totalMs: number, fadeMs: number): boolean {
  if (fadeMs <= 0) return false;
  if (totalMs <= 0) return false;
  if (totalMs < MIN_CROSSFADE_TRACK_MS) return false;
  return posMs >= totalMs - fadeMs;
}

/**
 * The outgoing volume at fade progress t (0 → 1): equal-power curves —
 * linear amplitude ramps dip in the middle where both tracks are quiet;
 * sqrt curves keep the *perceived* loudness flat across the overlap,
 * which is the whole point of a crossfade nobody notices.
 */
export function fadeOutVolume(userVolume: number, t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return Math.max(0, userVolume * Math.sqrt(1 - clamped));
}

/** The incoming volume at fade progress t (0 → 1) — the other half of
 *  the equal-power pair. */
export function fadeInVolume(userVolume: number, t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return Math.max(0, userVolume * Math.sqrt(clamped));
}
