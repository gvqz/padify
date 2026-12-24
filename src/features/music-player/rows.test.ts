import { describe, expect, it } from 'vitest';
import {
  homeAmbienceTile,
  playlistCard,
  playlistPickerItems,
  playlistTile,
  queueRow,
  rowMenuItems,
  trackRow,
} from './rows';
import { formatTotalDuration, formatTrackDuration, pickImage } from './helpers';
import type { CatalogTrack } from './types';
import { AMBIENT_SOUNDS, ambientTracks } from './ambient';
import type { LocalPlaylist } from './music/library';

const images = (urls: string[]) => urls.map((url) => ({ url, height: 640, width: 640 }));

function track(overrides: Partial<CatalogTrack> = {}): CatalogTrack {
  return {
    id: 't1',
    uri: 'catalog:track:t1',
    name: 'Song',
    artists: [{ name: 'Artist', uri: 'catalog:artist:a' }],
    album: {
      id: 'alb1',
      uri: 'catalog:album:alb1',
      name: 'Album',
      artists: [{ name: 'Artist', uri: 'catalog:artist:a' }],
      images: images(['https://img/64', 'https://img/300', 'https://img/640']),
    },
    duration_ms: 200_000,
    preview_url: null,
    explicit: false,
    ...overrides,
  };
}

describe('trackRow', () => {
  it('wires the queue id, track id and uri into the row dataset', () => {
    const html = trackRow(track(), 'favorites');
    expect(html).toContain('data-queue-id="favorites"');
    expect(html).toContain('data-track-id="t1"');
    expect(html).toContain('data-track-uri="catalog:track:t1"');
  });

  it('prefers the smallest artwork (index 2 of the largest-first list), falling back to the largest', () => {
    // The catalog orders images largest-first; the row wants the thumbnail.
    const ordered = track({
      album: {
        ...track().album,
        images: images(['https://img/640', 'https://img/300', 'https://img/64']),
      },
    });
    expect(trackRow(ordered, 'q')).toContain('src="https://img/64"');
    const only = trackRow(track({ album: { ...track().album, images: images(['only']) } }), 'q');
    expect(only).toContain('src="only"');
    const noArt = trackRow(track({ album: undefined }), 'q');
    expect(noArt).not.toContain('<img');
  });

  it('escapes hostile track and artist names everywhere they appear', () => {
    const hostile = track({
      name: '"><script>alert(1)</script>',
      artists: [{ name: "<b>&'bad'", uri: 'x' }],
    });
    const html = trackRow(hostile, 'q');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('alert(1)');
  });

  it('marks explicit tracks and formats the duration', () => {
    const html = trackRow(track({ explicit: true, duration_ms: 61_000 }), 'q');
    expect(html).toContain('· E');
    expect(html).toContain('1:01');
  });

  it('formats hour-long durations as H:MM:SS — 240:00 misreads as four minutes', () => {
    const html = trackRow(track({ duration_ms: 4 * 3_600_000 }), 'q');
    expect(html).toContain('4:00:00');
    const justUnder = trackRow(track({ duration_ms: 3_599_000 }), 'q');
    expect(justUnder).toContain('59:59');
  });

  it('gives every row a heart, a direct enqueue button, the ⋯ menu and an equalizer', () => {
    const html = trackRow(track(), 'q');
    expect(html).toContain('data-like');
    expect(html).toContain('data-queue-add');
    expect(html).toContain('data-menu');
    expect(html).toMatch(/sp-row-eq/);
    // Heart sits rightmost so resting favorites hug the duration column instead of floating.
    expect(html.indexOf('data-menu')).toBeLessThan(html.indexOf('data-like'));
  });

  it('supports optional per-row remove buttons for Recent and user Playlists', () => {
    const recentHtml = trackRow(track(), 'recent', { removeKind: 'recent' });
    expect(recentHtml).toContain('data-recent-remove');
    expect(recentHtml.indexOf('data-recent-remove')).toBeLessThan(recentHtml.indexOf('data-like'));

    const plHtml = trackRow(track(), 'local-playlist:p1', {
      removeKind: 'playlist',
      sourceIndex: 4,
    });
    expect(plHtml).toContain('data-playlist-remove');
    expect(plHtml).toContain('data-source-index="4"');
  });

  it('renders ambience tracks with their per-sound icon instead of artwork', () => {
    const [rain] = ambientTracks();
    const html = trackRow(rain, 'ambience');
    expect(html).not.toContain('<img');
    expect(html).toContain('<svg');
    expect(html).toContain('data-track-id="ambient:rain"');
  });
});

describe('queueRow', () => {
  it('carries the queue position instead of a queue id, and removes instead of menus', () => {
    const html = queueRow(track(), 3);
    expect(html).toContain('data-queue-index="3"');
    expect(html).not.toContain('data-queue-id');
    expect(html).toContain('data-remove');
    expect(html).not.toContain('data-menu');
    // The direct enqueue affordance stays out of the queue itself.
    expect(html).not.toContain('data-queue-add');
  });
});

describe('rowMenuItems (the playlists menu opener)', () => {
  it('offers the queue and the playlist picker — no options object anymore', () => {
    const markup = rowMenuItems();
    expect(markup).toContain('data-action="queue"');
    expect(markup).toContain('data-action="playlist-picker"');
    expect(markup).toContain('Save to playlist');
  });
});

describe('playlistPickerItems (the playlists panel)', () => {
  const entry = (
    overrides: Partial<{ id: string; name: string; count: number; contains: boolean }> = {},
  ) => ({
    id: 'pl-a',
    name: 'A',
    count: 2,
    contains: false,
    ...overrides,
  });

  it('lists every playlist escaped, with a count, under a titled panel', () => {
    const markup = playlistPickerItems(
      [entry({ name: 'My <Mix> & Things' }), entry({ id: 'pl-b', name: 'B', count: 1 })],
      { canCreate: true },
    );
    expect(markup).toContain('Save to playlist');
    expect(markup).toContain('My &lt;Mix&gt; &amp; Things');
    expect(markup).not.toContain('<Mix>');
    expect(markup).toContain('data-playlist-id="pl-a"');
    expect(markup).toContain('data-playlist-id="pl-b"');
    expect(markup).toContain('1 song');
    expect(markup).toContain('2 songs');
    expect(markup).toContain('New playlist');
  });

  it('marks the playlists already holding the track', () => {
    const markup = playlistPickerItems([entry({ contains: true })], { canCreate: true });
    expect(markup).toContain('is-checked');
  });

  it('hides New playlist at the cap and says nothing when empty', () => {
    const full = playlistPickerItems([entry()], { canCreate: false });
    expect(full).not.toContain('New playlist');
    const empty = playlistPickerItems([], { canCreate: true });
    expect(empty).toContain('No playlists yet.');
    expect(empty).toContain('New playlist');
  });
});

describe('playlistCard (the Home card + its pin)', () => {
  const popular = {
    id: '37i9dQZF1',
    name: "Today's <Hits>",
    image: 'https://img/cover',
    tracks: [track({ id: 't1' }), track({ id: 't2' })],
  };

  it('wraps the card and pin as siblings — never a button in a button', () => {
    const markup = playlistCard(popular as never, false);
    expect(markup).toContain('mp-popular-card-wrap');
    expect(markup).toContain('data-pin-playlist="37i9dQZF1"');
    expect(markup).toContain('aria-pressed="false"');
    // The card button must close before the pin button opens.
    expect(markup.indexOf('</button>')).toBeLessThan(markup.indexOf('data-pin-playlist'));
  });

  it('escapes hostile names in the card AND the pin label', () => {
    const markup = playlistCard(popular as never, true);
    expect(markup).toContain('Today&#39;s &lt;Hits&gt;');
    expect(markup).not.toContain('<Hits>');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('Unpin');
  });
});

describe('playlistTile (the Playlists hub)', () => {
  it('renders a pinned playlist with its cover and a Pinned tag', () => {
    const pinned: LocalPlaylist = {
      id: 'pl-a',
      name: 'Chill Hits',
      tracks: [track({ id: 't1' })],
      source: { playlistId: '37i9dQZF1', image: 'https://img/cover' },
    };
    const markup = playlistTile(pinned);
    expect(markup).toContain('is-pinned');
    expect(markup).toContain('src="https://img/cover"');
    expect(markup).toContain('Pinned · 1 song');
    expect(markup).toContain('data-open-playlist="pl-a"');
  });

  it('renders a user playlist with the note fallback and no Pinned tag', () => {
    const plain: LocalPlaylist = { id: 'pl-b', name: 'Drive', tracks: [] };
    const markup = playlistTile(plain);
    expect(markup).not.toContain('is-pinned');
    expect(markup).not.toContain('Pinned');
    expect(markup).toContain('<svg');
  });
});

describe('duration helpers & home redesign builders', () => {
  it('renders numbered ranks and a fixed trail container when index is given', () => {
    const html = trackRow(track(), 'popular:us', { index: 1 });
    expect(html).toContain('class="sp-row-num"');
    expect(html).toContain('>01<');
    expect(html).toContain('class="sp-row-actions"');
    expect(html).toContain('class="sp-row-trail"');
  });

  it('never renders 0:00 on track rows when duration is missing or zero', () => {
    expect(formatTrackDuration(0)).toBe('--:--');
    expect(formatTrackDuration(-1)).toBe('--:--');
    expect(formatTrackDuration(Number.NaN)).toBe('--:--');
    const html = trackRow(track({ duration_ms: 0 }), 'q');
    expect(html).toContain('is-unknown-dur');
    expect(html).toContain('--:--');
    expect(html).not.toContain('>0:00<');
  });

  it('summarizes playlist total runtime cleanly', () => {
    expect(formatTotalDuration([])).toBe('');
    expect(formatTotalDuration([{ duration_ms: 20_000 }])).toBe('<1 min');
    expect(formatTotalDuration([{ duration_ms: 30_000 }])).toBe('1 min');
    expect(formatTotalDuration([{ duration_ms: 10 * 60_000 }])).toBe('10 min');
    expect(formatTotalDuration([{ duration_ms: 72 * 60_000 }])).toBe('1 hr 12 min');
  });

  it('builds escaped Focus Ambience tiles for Home', () => {
    const html = homeAmbienceTile(AMBIENT_SOUNDS[0]!);
    expect(html).toContain('mp-ambience-tile');
    expect(html).toContain('data-track-id="ambient:rain"');
    expect(html).toContain('Rain');
    expect(html).toContain('mp-ambience-tile-eq');
  });

  it('skips empty or whitespace-only image URLs in pickImage', () => {
    expect(pickImage([{ url: '' }, { url: '   ' }, { url: 'https://img/valid' }], 0)).toBe(
      'https://img/valid',
    );
    expect(pickImage([{ url: '' }, { url: '   ' }], 0)).toBeNull();
    expect(pickImage(undefined)).toBeNull();
  });
});
