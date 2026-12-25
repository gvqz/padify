import { describe, expect, it } from 'vitest';
import {
  CROSSFADE_MS,
  CROSSFADE_SETTING_MS,
  DEFAULT_CROSSFADE_SETTING,
  MIN_CROSSFADE_TRACK_MS,
  MIN_OVERLAP_MS,
  crossfadeWindowOpen,
  fadeOutVolume,
  fadeInVolume,
} from './crossfade';

/**
 * The crossfade's arithmetic — the window and the equal-power curves,
 * pinned. The engine's ramp machinery is only correct while these stay
 * correct, so they get their own little contract: the window opens inside
 * the tail, never for short clips, and the curves sum to a flat
 * perceived loudness.
 */
describe('crossfadeWindowOpen', () => {
  it('opens inside the tail of a long-enough track', () => {
    const total = 200_000;
    expect(crossfadeWindowOpen(total - CROSSFADE_MS, total, CROSSFADE_MS)).toBe(true);
    expect(crossfadeWindowOpen(total - CROSSFADE_MS - 1, total, CROSSFADE_MS)).toBe(false);
    expect(crossfadeWindowOpen(total - 1, total, CROSSFADE_MS)).toBe(true);
  });

  it('never opens without a duration', () => {
    expect(crossfadeWindowOpen(0, 0, CROSSFADE_MS)).toBe(false);
    expect(crossfadeWindowOpen(1000, -1, CROSSFADE_MS)).toBe(false);
  });

  it('never opens for tracks shorter than the minimum', () => {
    expect(crossfadeWindowOpen(9_999, 10_000, CROSSFADE_MS)).toBe(false);
    expect(crossfadeWindowOpen(13_999, 14_999, CROSSFADE_MS)).toBe(false);
    expect(
      crossfadeWindowOpen(
        MIN_CROSSFADE_TRACK_MS - CROSSFADE_MS,
        MIN_CROSSFADE_TRACK_MS,
        CROSSFADE_MS,
      ),
    ).toBe(true);
  });

  it('D9: a 0ms setting (Off) never opens the window, however long the tail', () => {
    expect(crossfadeWindowOpen(199_999, 200_000, 0)).toBe(false);
    expect(crossfadeWindowOpen(199_999, 200_000, CROSSFADE_SETTING_MS.off)).toBe(false);
  });

  it('D9: the window tracks the setting — short opens later than normal', () => {
    const total = 200_000;
    const short = CROSSFADE_SETTING_MS.short;
    const normal = CROSSFADE_SETTING_MS.normal;
    expect(short).toBeGreaterThan(0);
    expect(normal).toBeGreaterThan(short);
    // Outside the short window but inside the normal one.
    const pos = total - short - 100;
    expect(crossfadeWindowOpen(pos, total, short)).toBe(false);
    expect(crossfadeWindowOpen(pos, total, normal)).toBe(true);
  });
});

describe('the equal-power curves', () => {
  it('starts silent-in and full-out, ends the reverse', () => {
    expect(fadeOutVolume(0.7, 0)).toBeCloseTo(0.7);
    expect(fadeInVolume(0.7, 0)).toBe(0);
    expect(fadeOutVolume(0.7, 1)).toBe(0);
    expect(fadeInVolume(0.7, 1)).toBeCloseTo(0.7);
  });

  it('crosses at equal power — the perceived loudness stays flat', () => {
    // At the midpoint both elements sit at sqrt(0.5) of the user volume,
    // which is the point of an equal-power fade: no dip in the middle.
    expect(fadeOutVolume(1, 0.5)).toBeCloseTo(Math.sqrt(0.5));
    expect(fadeInVolume(1, 0.5)).toBeCloseTo(Math.sqrt(0.5));
    expect(fadeOutVolume(1, 0.5) ** 2 + fadeInVolume(1, 0.5) ** 2).toBeCloseTo(1);
  });

  it('clamps out-of-range progress', () => {
    expect(fadeOutVolume(0.5, 2)).toBe(0);
    expect(fadeInVolume(0.5, -1)).toBe(0);
    expect(fadeOutVolume(0.5, -1)).toBeCloseTo(0.5);
    expect(fadeInVolume(0.5, 2)).toBeCloseTo(0.5);
  });

  it('scales with the user volume', () => {
    expect(fadeOutVolume(0.4, 0)).toBeCloseTo(0.4);
    expect(fadeInVolume(0.4, 1)).toBeCloseTo(0.4);
  });
});

describe('the constants', () => {
  it('keeps the overlap in the owner’s 2–3s window and the floor above a click', () => {
    expect(CROSSFADE_MS).toBeGreaterThanOrEqual(2_000);
    expect(CROSSFADE_MS).toBeLessThanOrEqual(3_000);
    expect(MIN_OVERLAP_MS).toBeGreaterThan(100);
  });

  it('D9: the setting ladder is Off < Short < Normal, short by default', () => {
    expect(CROSSFADE_SETTING_MS.off).toBe(0);
    expect(CROSSFADE_SETTING_MS.short).toBeGreaterThan(0);
    expect(CROSSFADE_SETTING_MS.short).toBeLessThan(CROSSFADE_SETTING_MS.normal);
    expect(DEFAULT_CROSSFADE_SETTING).toBe('short');
  });
});
