/**
 * The music player's small helpers — element lookup, time formatting,
 * artist names, artwork picking, escaping. Pure functions the controller
 * and the markup builders share.
 */

import type { CatalogTrack } from './types';
import { escapeHtml } from '../../lib/escape';

// The one implementation lives in lib/escape.ts; re-exported here so the
// feature's row/markup builders keep importing it from their own helpers.
export { escapeHtml };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Music player markup missing #${id}`);
  return el as T;
}

/** D14: the listener's storefront, from the browser's own locale tags —
 *  'en-GB' reads GB, 'zh-Hans-CN' reads CN (the LAST two-letter subtag is
 *  the region; script subtags are four), a plain 'en' or a numeric UN
 *  region ('es-419') reads null, and the server's default answers.
 *  Never throws: a world without navigator still gets music. */
export function localeCountryTag(): string | null {
  try {
    if (typeof navigator === 'undefined') return null;
    const tags =
      navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : [navigator.language];
    for (const tag of tags) {
      if (typeof tag !== 'string' || !tag.includes('-')) continue;
      const parts = tag.split('-');
      for (let i = parts.length - 1; i >= 1; i -= 1) {
        const part = parts[i]!;
        if (/^[0-9]{3}$/.test(part)) return null; // a UN region — not a storefront
        if (/^[A-Za-z]{2}$/.test(part)) return part.toUpperCase();
      }
    }
  } catch {
    /* a hostile environment still gets the default storefront */
  }
  return null;
}

export function formatTime(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const ss = seconds.toString().padStart(2, '0');
  // The catalog is full of hour-long mixes — 240:00 misreads as four
  // minutes, so hours switch to the unambiguous H:MM:SS shape.
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${ss}`;
  }
  return `${minutes}:${ss}`;
}

export function formatMs(ms: number): string {
  return formatTime(Math.floor(ms / 1000));
}

/** Track row duration: never displays 0:00 for missing/unresolved track lengths. */
export function formatTrackDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--';
  return formatMs(ms);
}

/** Summarizes total runtime for playlist/chart headers (e.g. "31 min"). */
export function formatTotalDuration(tracks: readonly { duration_ms: number }[]): string {
  const totalMs = tracks.reduce(
    (sum, track) =>
      sum + (Number.isFinite(track.duration_ms) && track.duration_ms > 0 ? track.duration_ms : 0),
    0,
  );
  if (totalMs <= 0) return '';
  const totalMins = Math.round(totalMs / 60_000);
  if (totalMins < 1) return '<1 min';
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours} hr ${mins} min` : `${hours} hr`;
  }
  return `${totalMins} min`;
}

export function trackArtistNames(track: CatalogTrack): string {
  return track.artists.map((artist) => artist.name).join(', ');
}

export function pickImage(images: { url: string }[] | undefined, preferred = 2): string | null {
  if (!images || images.length === 0) return null;
  const candidate = images[Math.min(preferred, images.length - 1)]?.url?.trim();
  if (candidate) return candidate;
  for (const image of images) {
    const url = image?.url?.trim();
    if (url) return url;
  }
  return null;
}

function normalizeTrackField(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Collapses compilation / deluxe duplicates in search results when two rows
 * share the exact same normalized title, primary artist, and ~4s duration
 * bucket — while preserving remixes, live versions, and distinct edits.
 */
export function dedupeSearchTracks(tracks: readonly CatalogTrack[]): CatalogTrack[] {
  const seen = new Map<string, number>();
  const out: CatalogTrack[] = [];
  for (const track of tracks) {
    if (!track || !track.uri) continue;
    const title = normalizeTrackField(track.name ?? '');
    const artist = normalizeTrackField(track.artists?.[0]?.name ?? '');
    const durBucket =
      Number.isFinite(track.duration_ms) && track.duration_ms > 0
        ? Math.round(track.duration_ms / 4000)
        : 0;
    const key = title && artist ? `${artist}|${title}|${durBucket}` : '';
    if (!key) {
      out.push(track);
      continue;
    }
    const existingIdx = seen.get(key);
    if (existingIdx === undefined) {
      seen.set(key, out.length);
      out.push(track);
      continue;
    }
    const existing = out[existingIdx]!;
    const existingHasArt = Boolean(pickImage(existing.album?.images, 0));
    const candidateHasArt = Boolean(pickImage(track.album?.images, 0));
    if (!existingHasArt && candidateHasArt) {
      out[existingIdx] = track;
    }
  }
  return out;
}
