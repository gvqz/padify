/**
 * The player's row markup — pure string builders.
 *
 * Every list in the player (favorites, the local playlist, search results,
 * ambience, the queue) renders through the same row shell. Row actions are
 * direct: the heart favorites, the + enqueues, and the ⋯ menu holds the
 * rest (add to playlist). A click anywhere else on the row plays the list.
 */

import type { SpotifyTrack } from './types';
import type { PopularPlaylist } from './music/client';
import { eqMarkup, ICONS } from './markup';
import { ambientIconFor } from './ambient';
import { formatMs, trackArtistNames, pickImage, escapeHtml } from './helpers';

/** Row art: catalog artwork, an ambience icon, or the note fallback. */
function rowArt(track: SpotifyTrack): string {
  const art = pickImage(track.album?.images, 2) ?? pickImage(track.album?.images, 0);
  if (art) return `<img src="${escapeHtml(art)}" alt="" loading="lazy">`;
  const ambient = ambientIconFor(track);
  if (ambient) return ambient;
  return ICONS.note;
}

const explicitBadge = (track: SpotifyTrack): string => (track.explicit ? ' · E' : '');

/** A track row in any list: play area, heart, enqueue, and the ⋯ menu. */
export function trackRow(track: SpotifyTrack, queueId: string): string {
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  // id/uri/queueId land in ATTRIBUTES — escaped like the visible text.
  // The queue round-trips through user-tamperable storage, so a crafted
  // id or uri used to inject straight into the row DOM.
  const trackId = escapeHtml(track.id);
  const trackUri = escapeHtml(track.uri ?? '');
  return `
        <div class="sp-row" role="listitem" data-queue-id="${escapeHtml(queueId)}" data-track-id="${trackId}" data-track-uri="${trackUri}">
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${formatMs(track.duration_ms)}</span>
            </button>
            <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            <button type="button" class="sp-row-queue" data-queue-add title="Add to queue" aria-label="Add ${name} to queue">${ICONS.plus}</button>
            <button type="button" class="sp-row-menu" data-menu aria-haspopup="true" aria-expanded="false" title="More options" aria-label="More options for ${name}">${ICONS.dots}</button>
        </div>`;
}

/** A Home playlist card: cover art, name, song count. Pure markup — the
 *  controller owns selection state and click handling. */
export function playlistCard(playlist: PopularPlaylist): string {
  const image = playlist.image
    ? `<img src="${escapeHtml(playlist.image)}" alt="" loading="lazy">`
    : ICONS.note;
  const count = playlist.tracks.length;
  const countLabel = count === 1 ? '1 song' : `${count} songs`;
  return `
        <button type="button" class="mp-popular-card" role="listitem" data-playlist-id="${escapeHtml(playlist.id)}" aria-pressed="false">
            <span class="mp-popular-card-art">${image}</span>
            <span class="mp-popular-card-name">${escapeHtml(playlist.name)}</span>
            <span class="mp-popular-card-sub">${countLabel}</span>
        </button>`;
}

/** Queue rows: same shell + a remove button instead of the menu. */
export function queueRow(track: SpotifyTrack, index: number): string {
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  return `
        <div class="sp-row" role="listitem" data-queue-index="${index}" data-track-id="${escapeHtml(track.id)}" data-track-uri="${escapeHtml(track.uri ?? '')}">
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${formatMs(track.duration_ms)}</span>
            </button>
            <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            <button type="button" class="sp-row-remove" data-remove title="Remove from queue" aria-label="Remove ${name} from queue">${ICONS.remove}</button>
        </div>`;
}

/**
 * The row action menu's items — pure markup from player state. The caller
 * owns mounting, focus, and teardown.
 */
export function rowMenuItems(options: { localPlaylistName: string | null }): string {
  return [
    `<button type="button" class="mp-row-menu-item" data-action="queue">${ICONS.queue}<span>Add to queue</span></button>`,
    `<button type="button" class="mp-row-menu-item" data-action="local-playlist">${ICONS.playlist}<span>${
      options.localPlaylistName
        ? `Add to ${escapeHtml(options.localPlaylistName)}`
        : 'Start your playlist'
    }</span></button>`,
  ].join('');
}
