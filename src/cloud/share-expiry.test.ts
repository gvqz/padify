import { describe, expect, it } from 'vitest';

import { DAY_MS, relativeExpiry } from './share-expiry';

/**
 * The share link's countdown copy — the hands-on review's off-by-one,
 * pinned: a link minted with a 30-day window spent nearly its whole
 * first hour announced as "Expires in 29 days" (floor of 29.99), one
 * day short of the promise the user watched the dialog make. Remaining
 * time rounds UP — the copy keeps the window the user chose.
 */
describe('relativeExpiry — the countdown keeps the promise the window made', () => {
  const NOW = new Date('2026-12-27T12:00:00Z').getTime();

  it('a fresh 30-day link says 30 days, not 29', () => {
    // One minute into a 30-day window: floor would read 29.
    const minted = NOW + 30 * DAY_MS - 60_000;
    expect(relativeExpiry({ expires_at: minted }, NOW)).toBe('Expires in 30 days');
  });

  it('the sub-day tail answers in hours, rounded up', () => {
    const expires = NOW + 30 * DAY_MS - 60_000;
    const aDayLater = NOW + 29 * DAY_MS + 1_800_000; // 29d + 30min elapsed
    expect(relativeExpiry({ expires_at: expires }, aDayLater)).toBe('Expires in 24 hours');
  });

  it('an exact-day remainder rounds to itself', () => {
    expect(relativeExpiry({ expires_at: NOW + 7 * DAY_MS }, NOW)).toBe('Expires in 7 days');
  });

  it('minutes left answer in hours, never zero', () => {
    expect(relativeExpiry({ expires_at: NOW + 5 * 60_000 }, NOW)).toBe('Expires in 1 hour');
    expect(relativeExpiry({ expires_at: NOW + 3_600_000 }, NOW)).toBe('Expires in 1 hour');
    expect(relativeExpiry({ expires_at: NOW + 3 * 3_600_000 + 1 }, NOW)).toBe('Expires in 4 hours');
  });

  it('expired names the calendar date', () => {
    const line = relativeExpiry({ expires_at: NOW - DAY_MS }, NOW);
    expect(line).toMatch(/^Expired /);
  });

  it('a cancelled link shows the original window, not a countdown', () => {
    const line = relativeExpiry({ expires_at: NOW + 30 * DAY_MS, revoked: true }, NOW);
    expect(line).toMatch(/^Was valid until /);
  });
});
