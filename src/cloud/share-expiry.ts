/**
 * The share link's countdown copy — pure, clock-injected, testable.
 *
 * Extracted from share-ui.ts after the hands-on review caught its
 * rounding: a link created with a 30-day window announced "Expires in
 * 29 days" for nearly its whole first hour (floor of 29.99 days). A
 * countdown answers "how much time is LEFT", and remaining time rounds
 * UP: the promise the window was made on is what the copy keeps —
 * ceil(29 days 23 hours) = 30 days, exactly what the user picked when
 * they minted the link.
 */

/** The day block the window arithmetic rides — shared with the panel's
 *  own expiry math so one spelling of "a day" survives. */
export const DAY_MS = 86_400_000;

export type ExpiryRecordLike = {
  /** The instant the link stops answering (ISO string or epoch ms). */
  expires_at: string | number;
  /** A cancelled link shows the original window, never a countdown. */
  revoked?: boolean;
};

/**
 * The row's expiry line. Expired and revoked keep their calendar
 * answers; a live link counts UP in whole remaining days, then hours
 * (never "0 hours" — a link with minutes left says "Expires in 1
 * hour", which is the truth a countdown reader acts on).
 */
export function relativeExpiry(record: ExpiryRecordLike, now: number = Date.now()): string {
  const expires =
    typeof record.expires_at === 'number'
      ? record.expires_at
      : new Date(record.expires_at).getTime();
  const diff = expires - now;
  if (diff <= 0) {
    return `Expired ${formatExpiryDate(expires)}`;
  }
  if (record.revoked) {
    // Cancelled before its time — show the original window, not a countdown.
    return `Was valid until ${formatExpiryDate(expires)}`;
  }
  // At least one FULL day left → the day lane, counted by ceiling
  // (29d23h59m of a 30-day window says "30 days"). Anything shorter
  // answers in hours, again ceiling-rounded, never "0".
  if (diff >= DAY_MS) {
    const days = Math.ceil(diff / DAY_MS);
    return days === 1 ? 'Expires in 1 day' : `Expires in ${days} days`;
  }
  const hours = Math.max(1, Math.ceil(diff / 3_600_000));
  return hours === 1 ? 'Expires in 1 hour' : `Expires in ${hours} hours`;
}

/** The date the expired/revoked lines name — the same calendar face
 *  share-ui's own formatDate speaks (short month, day, year). */
function formatExpiryDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}
