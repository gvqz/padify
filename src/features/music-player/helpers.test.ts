import { describe, expect, it } from 'vitest';
import { dedupeSearchTracks, formatTotalDuration, formatTrackDuration } from './helpers';
import type { CatalogTrack } from './types';

function makeTrack(id: string, name: string, artist: string, durationMs = 200_000): CatalogTrack {
  return {
    id,
    uri: `itunes:track:${id}`,
    name,
    artists: [{ name: artist, uri: '' }],
    album: {
      id: '',
      uri: '',
      name: 'Album',
      images: [{ url: `https://example.com/${id}.jpg`, width: 300, height: 300 }],
      artists: [],
    },
    duration_ms: durationMs,
    preview_url: null,
    explicit: false,
    is_playable: true,
  };
}

describe('dedupeSearchTracks', () => {
  it('collapses identical title/artist/duration compilation duplicates', () => {
    const t1 = makeTrack('1', 'Blinding Lights', 'The Weeknd', 200_040);
    const t2 = makeTrack('2', 'Blinding Lights', 'The Weeknd', 200_120);
    const remix = makeTrack('3', 'Blinding Lights (Remix)', 'The Weeknd', 210_000);
    const out = dedupeSearchTracks([t1, t2, remix]);
    expect(out.map((t) => t.id)).toEqual(['1', '3']);
  });

  it('prefers the duplicate that has artwork when the first entry lacks one', () => {
    const noArt = makeTrack('1', 'Around the World', 'Daft Punk', 429_000);
    noArt.album.images = [];
    const withArt = makeTrack('2', 'Around the World', 'Daft Punk', 429_500);
    const out = dedupeSearchTracks([noArt, withArt]);
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('2');
  });

  it('formats track and total durations cleanly', () => {
    expect(formatTrackDuration(0)).toBe('--:--');
    expect(formatTrackDuration(200_000)).toBe('3:20');
    expect(formatTotalDuration([{ duration_ms: 180_000 }, { duration_ms: 120_000 }])).toBe('5 min');
  });
});
