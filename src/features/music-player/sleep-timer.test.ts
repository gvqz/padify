import { describe, expect, it } from 'vitest';
import {
  armSleepTimer,
  formatSleepCountdown,
  sleepFireAction,
  sleepPresetLabel,
  sleepRemainingMs,
  sleepTimerExpired,
} from './sleep-timer';

/**
 * The sleep timer's decisions, pinned. The module is pure — the controller
 * owns the ticking — so what these tests hold is the semantics the
 * controller will one day be audited against: the deadline math, the
 * countdown rendering, and the fired-timer matrix (finish the song vs
 * stop ambience now vs disarm quietly).
 */

describe('armSleepTimer', () => {
  it('computes the deadline from the minutes', () => {
    expect(armSleepTimer(1_000, 30)).toBe(1_000 + 30 * 60_000);
    expect(armSleepTimer(1_000, 5)).toBe(1_000 + 5 * 60_000);
  });

  it('rejects nonsense minutes as "zero" — a 0-minute deadline is already expired', () => {
    expect(armSleepTimer(1_000, -5)).toBe(1_000);
    expect(armSleepTimer(1_000, Number.NaN)).toBe(1_000);
  });
});

describe('sleepRemainingMs / sleepTimerExpired', () => {
  it('counts down to the deadline and never below zero', () => {
    const endsAt = 10_000;
    expect(sleepRemainingMs(endsAt, 4_000)).toBe(6_000);
    expect(sleepRemainingMs(endsAt, 10_000)).toBe(0);
    expect(sleepRemainingMs(endsAt, 25_000)).toBe(0);
  });

  it('fires exactly at the deadline, not before', () => {
    expect(sleepTimerExpired(10_000, 9_999)).toBe(false);
    expect(sleepTimerExpired(10_000, 10_000)).toBe(true);
  });

  it('a disarmed timer never has a countdown and never fires', () => {
    expect(sleepRemainingMs(null, 5_000)).toBeNull();
    expect(sleepTimerExpired(null, 5_000)).toBe(false);
  });
});

describe('formatSleepCountdown', () => {
  it('renders minutes:seconds under an hour', () => {
    expect(formatSleepCountdown(0)).toBe('0:00');
    expect(formatSleepCountdown(59_000)).toBe('0:59');
    expect(formatSleepCountdown(5 * 60_000 + 9_000)).toBe('5:09');
    expect(formatSleepCountdown(30 * 60_000)).toBe('30:00');
  });

  it('rolls into hours once the hour marks', () => {
    expect(formatSleepCountdown(60 * 60_000)).toBe('1:00:00');
    expect(formatSleepCountdown(2 * 60 * 60_000 + 5 * 60_000 + 1_000)).toBe('2:05:01');
  });
});

describe('sleepFireAction — what a fired timer does', () => {
  it('lets a normal song finish first', () => {
    expect(sleepFireAction(true, false)).toBe('stop-after-track');
  });

  it('stops a looping track at once — a loop has no "after this track"', () => {
    expect(sleepFireAction(true, true)).toBe('stop-now');
  });

  it('disarms quietly when nothing was playing', () => {
    expect(sleepFireAction(false, false)).toBe('disarm');
    expect(sleepFireAction(false, true)).toBe('disarm');
  });
});

describe('sleepPresetLabel', () => {
  it('labels the presets the way the menu shows them', () => {
    expect(sleepPresetLabel(5)).toBe('5 min');
    expect(sleepPresetLabel(45)).toBe('45 min');
    expect(sleepPresetLabel(60)).toBe('1 hour');
    expect(sleepPresetLabel(120)).toBe('2 hours');
    // 90 is not whole hours — it stays minutes.
    expect(sleepPresetLabel(90)).toBe('90 min');
  });
});
